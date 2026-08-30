import http from 'http';
import { config } from '../config.js';
import { allowedOrigins, isAllowedOrigin } from '../channels/http.js';
import { clearCookie, parseCookies, sendJson, setCookie, setCors } from '../channels/http.js';
import { consentUrl, createPkce, exchangeCode, isAllowed, randomState } from './google.js';
import { authenticate, isAuthEnabled } from './guard.js';
import {
  familyOf,
  issueRefreshToken,
  pruneRefreshTokens,
  revokeFamily,
  rotateRefreshToken,
  signAccessToken,
  signShortLived,
  verifyShortLived,
} from './tokens.js';

/**
 * `/api/auth/*` — the only routes that answer without a token.
 *
 * The refresh token lives in an HttpOnly cookie and the access token does not: script on
 * the page can read whatever it is handed, so the long-lived half is kept where script
 * cannot reach it and the short-lived half is held in memory only. Putting the refresh
 * token in localStorage would make one XSS a permanent account takeover instead of a
 * fifteen-minute one.
 */

/** Scoped so the cookie is only ever attached to the handful of routes that need it. */
const REFRESH_COOKIE = 'yagent_rt';
const REFRESH_COOKIE_PATH = '/api/auth';
/** Carries state + PKCE verifier across the redirect to Google and back. */
const OAUTH_COOKIE = 'yagent_oauth';
const OAUTH_TTL_SEC = 600;

/**
 * A cross-origin frontend needs `SameSite=None` (which forces `Secure`); the monolith
 * deploy is same-origin, where `Lax` is both sufficient and stricter.
 */
function cookieSameSite(): 'Lax' | 'None' {
  return config.webOrigin && config.webOrigin !== '*' ? 'None' : 'Lax';
}

/**
 * Where Google sends the browser back. Derived from the request when unset, which works
 * on a bare host and quietly breaks behind a proxy that terminates TLS — hence the
 * x-forwarded-proto read, and hence AUTH_REDIRECT_URI existing at all. Google compares
 * this byte for byte against the registered value.
 */
/** This request's own origin, honouring the proxy header a tunnel sets. */
function originOf(req: http.IncomingMessage): string {
  const proto = (req.headers['x-forwarded-proto'] as string | undefined)?.split(',')[0] ?? 'http';
  return `${proto}://${req.headers.host ?? 'localhost'}`;
}

function redirectUri(req: http.IncomingMessage): string {
  if (config.authRedirectUri) return config.authRedirectUri;
  const proto = (req.headers['x-forwarded-proto'] as string | undefined)?.split(',')[0] ?? 'http';
  return `${proto}://${req.headers.host ?? 'localhost'}/api/auth/google/callback`;
}

/**
 * Where the browser lands after the handshake, success or failure.
 *
 * Falls back to `WEB_ORIGIN` before falling back to `/`. Without that step, telling the
 * server where the UI lives for CORS purposes and then forgetting AUTH_SUCCESS_REDIRECT
 * drops the user on the *backend's* root after a sign-in that actually worked — in dev
 * that is the "this port is the API, not the UI" notice, which reads like a failure and
 * isn't one. Two variables for one fact, where one of them can imply the other.
 */
function appUrl(params?: Record<string, string>, from?: string): string {
  // `from` is where the sign-in started, when we know it. Falling back to the first
  // configured origin keeps the old single-value behaviour for the paths that have no
  // parked state to read (an error before the cookie could be verified).
  const configured = allowedOrigins().filter((o) => o !== '*')[0] ?? '';
  const base = from || config.authSuccessRedirect || configured || '/';
  if (!params) return base;
  // A bare origin has no path, so naive concatenation yields `http://host?x=1`. Browsers
  // cope, but the Location header should be the URL the user would have typed.
  try {
    const u = new URL(base);
    for (const [k, v] of Object.entries(params)) u.searchParams.set(k, v);
    return u.toString();
  } catch {
    // Relative base ('/'), which URL() cannot parse without an origin.
    const q = new URLSearchParams(params).toString();
    return base.includes('?') ? `${base}&${q}` : `${base}?${q}`;
  }
}

function redirect(res: http.ServerResponse, location: string) {
  res.writeHead(302, { location });
  res.end();
}

/**
 * Handle an `/api/auth/*` request. Returns false if the path isn't ours, so the caller
 * falls through to the rest of the API.
 */
export async function handleAuthApi(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  url: URL,
): Promise<boolean> {
  const { pathname } = url;
  if (!pathname.startsWith('/api/auth/')) return false;

  // Whether the gate exists at all. Public and unauthenticated on purpose: the SPA has
  // to know whether to render a sign-in screen before it has any credentials.
  if (pathname === '/api/auth/config') {
    sendJson(res, 200, { enabled: isAuthEnabled(), signInPath: '/api/auth/google/start' }, req);
    return true;
  }

  if (!isAuthEnabled()) {
    sendJson(res, 503, { error: 'auth is not configured on this server' }, req);
    return true;
  }

  // Start: mint state + PKCE, park them in a signed short-lived cookie, bounce to Google.
  if (pathname === '/api/auth/google/start') {
    const state = randomState();
    const { verifier, challenge } = createPkce();
    // Park where this sign-in came from. With WEB_ORIGIN now a list, a fixed landing
    // spot would bounce whoever signed in on one frontend over to a different one —
    // the phone on a tunnel and the desktop on a dev server are both correct at once,
    // and only the request knows which is which. Same principle as redirectUri().
    const from = (isAllowedOrigin(req.headers.origin) ? req.headers.origin : undefined) ?? originOf(req);
    const blob = await signShortLived({ state, verifier, from }, OAUTH_TTL_SEC);
    setCookie(res, OAUTH_COOKIE, blob, {
      maxAgeSec: OAUTH_TTL_SEC,
      path: '/api/auth',
      sameSite: 'Lax', // must survive Google's cross-site redirect back to us
      secure: config.authCookieSecure,
    });
    redirect(res, consentUrl({ state, challenge, redirectUri: redirectUri(req) }));
    return true;
  }

  // Callback: verify state, trade the code, check the allowlist, issue our own tokens.
  if (pathname === '/api/auth/google/callback') {
    const err = url.searchParams.get('error');
    if (err) {
      // The user pressed cancel, or Google refused. Not a server problem.
      redirect(res, appUrl({ auth_error: err }));
      return true;
    }
    const code = url.searchParams.get('code') ?? '';
    const state = url.searchParams.get('state') ?? '';
    const blob = parseCookies(req)[OAUTH_COOKIE] ?? '';
    const parked = blob ? await verifyShortLived(blob) : null;
    clearCookie(res, OAUTH_COOKIE, '/api/auth');
    // Where this sign-in started. Absent on a blob that failed to verify, which is
    // exactly the case that has to fall back to the configured origin.
    const from = typeof parked?.from === 'string' ? parked.from : undefined;

    // A missing or mismatched state is a login this browser never started — the CSRF
    // case the parameter exists for. Expiry lands here too (the blob no longer verifies),
    // which is the same remedy: start again.
    if (!code || !parked || parked.state !== state) {
      redirect(res, appUrl({ auth_error: 'bad_state' }, from));
      return true;
    }

    try {
      const user = await exchangeCode({ code, verifier: parked.verifier, redirectUri: redirectUri(req) });
      if (!isAllowed(user.email)) {
        console.warn(`[auth] rejected sign-in for ${user.email} (not in AUTH_ALLOWED_EMAILS)`);
        redirect(res, appUrl({ auth_error: 'not_allowed' }, from));
        return true;
      }
      const refresh = await issueRefreshToken(user);
      setCookie(res, REFRESH_COOKIE, refresh, {
        maxAgeSec: config.authRefreshTtlDays * 86400,
        path: REFRESH_COOKIE_PATH,
        sameSite: cookieSameSite(),
        secure: config.authCookieSecure,
      });
      console.log(`[auth] signed in ${user.email}`);
      // No token in the URL: the browser lands on the app and exchanges the cookie for
      // an access token. A token in a redirect leaks through history and referrers.
      redirect(res, appUrl(undefined, from));
    } catch (e) {
      console.error('[auth] callback failed:', e instanceof Error ? e.message : e);
      redirect(res, appUrl({ auth_error: 'exchange_failed' }, from));
    }
    return true;
  }

  // Refresh: spend the cookie, hand back a fresh access token and a rotated cookie.
  // Also the app's "am I signed in?" call on load — there is nothing else to ask.
  if (pathname === '/api/auth/refresh' && req.method === 'POST') {
    const presented = parseCookies(req)[REFRESH_COOKIE];
    if (!presented) {
      sendJson(res, 401, { error: 'not signed in' }, req);
      return true;
    }
    const result = await rotateRefreshToken(presented);
    if (!result.ok) {
      if (result.reason === 'reused') {
        console.warn('[auth] refresh token replay detected — family revoked, everyone in it must sign in again');
      }
      clearCookie(res, REFRESH_COOKIE, REFRESH_COOKIE_PATH);
      sendJson(res, 401, { error: `refresh rejected (${result.reason})` }, req);
      return true;
    }
    // The allowlist is re-checked on every refresh, not just at sign-in: removing an
    // email from the env has to take effect within one access-token lifetime, otherwise
    // revoking someone means waiting up to a month for their refresh token to lapse.
    if (!isAllowed(result.user.email)) {
      const fam = await familyOf(result.refreshToken);
      if (fam) await revokeFamily(fam);
      clearCookie(res, REFRESH_COOKIE, REFRESH_COOKIE_PATH);
      console.warn(`[auth] ${result.user.email} is no longer allowed — session revoked`);
      sendJson(res, 403, { error: 'not allowed' }, req);
      return true;
    }
    setCookie(res, REFRESH_COOKIE, result.refreshToken, {
      maxAgeSec: config.authRefreshTtlDays * 86400,
      path: REFRESH_COOKIE_PATH,
      sameSite: cookieSameSite(),
      secure: config.authCookieSecure,
    });
    void pruneRefreshTokens().catch(() => {});
    sendJson(
      res,
      200,
      {
        accessToken: await signAccessToken(result.user),
        expiresIn: config.authAccessTtlSec,
        user: result.user,
      },
      req,
    );
    return true;
  }

  if (pathname === '/api/auth/logout' && req.method === 'POST') {
    const presented = parseCookies(req)[REFRESH_COOKIE];
    if (presented) {
      const fam = await familyOf(presented);
      if (fam) await revokeFamily(fam);
    }
    clearCookie(res, REFRESH_COOKIE, REFRESH_COOKIE_PATH);
    sendJson(res, 200, { ok: true }, req);
    return true;
  }

  if (pathname === '/api/auth/me') {
    const user = await authenticate(req);
    if (!user) sendJson(res, 401, { error: 'unauthenticated' }, req);
    else sendJson(res, 200, { user }, req);
    return true;
  }

  setCors(res, req);
  sendJson(res, 404, { error: 'not found' }, req);
  return true;
}
