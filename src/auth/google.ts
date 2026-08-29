import crypto from 'crypto';
import { decodeJwt } from 'jose';
import { config } from '../config.js';
import type { AuthUser } from './types.js';

/**
 * The Google side of sign-in: Authorization Code + PKCE.
 *
 * PKCE on a confidential client (we do hold a client secret) is belt-and-braces, but it
 * is cheap and it closes the window where an intercepted `code` is enough on its own.
 * The verifier never leaves this server — it rides in the signed state cookie.
 */

const AUTH_ENDPOINT = 'https://accounts.google.com/o/oauth2/v2/auth';
const TOKEN_ENDPOINT = 'https://oauth2.googleapis.com/token';

export interface Pkce {
  verifier: string;
  challenge: string;
}

export function createPkce(): Pkce {
  const verifier = crypto.randomBytes(32).toString('base64url');
  const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
  return { verifier, challenge };
}

export function randomState(): string {
  return crypto.randomBytes(16).toString('base64url');
}

export function consentUrl(opts: { state: string; challenge: string; redirectUri: string }): string {
  const u = new URL(AUTH_ENDPOINT);
  u.searchParams.set('client_id', config.authGoogleClientId);
  u.searchParams.set('redirect_uri', opts.redirectUri);
  u.searchParams.set('response_type', 'code');
  u.searchParams.set('scope', 'openid email profile');
  u.searchParams.set('state', opts.state);
  u.searchParams.set('code_challenge', opts.challenge);
  u.searchParams.set('code_challenge_method', 'S256');
  // We never call a Google API on the user's behalf, so there is no refresh token to
  // ask for and no reason to prompt for offline access. Our own refresh token is what
  // keeps the session alive.
  u.searchParams.set('prompt', 'select_account');
  return u.toString();
}

/**
 * Trade the code for an id_token and read the user out of it.
 *
 * The id_token arrives on a direct TLS call to Google's own token endpoint, so its
 * signature is not re-verified here — Google documents that as sufficient, and fetching
 * JWKS would add a network dependency to every login for no gain. The claims that *do*
 * need checking are checked: audience (this token was minted for us), issuer, and a
 * verified email (an unverified one is just a string the account holder typed).
 */
export async function exchangeCode(opts: {
  code: string;
  verifier: string;
  redirectUri: string;
}): Promise<AuthUser> {
  const res = await fetch(TOKEN_ENDPOINT, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      code: opts.code,
      client_id: config.authGoogleClientId,
      client_secret: config.authGoogleClientSecret,
      redirect_uri: opts.redirectUri,
      grant_type: 'authorization_code',
      code_verifier: opts.verifier,
    }),
  });
  const body = (await res.json().catch(() => ({}))) as { id_token?: string; error?: string; error_description?: string };
  if (!res.ok || !body.id_token) {
    throw new Error(`google token exchange failed (${res.status}): ${body.error_description ?? body.error ?? 'no id_token'}`);
  }

  const claims = decodeJwt(body.id_token) as {
    sub?: string;
    email?: string;
    email_verified?: boolean | string;
    name?: string;
    picture?: string;
    aud?: string | string[];
    iss?: string;
  };
  const aud = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  if (!aud.includes(config.authGoogleClientId)) throw new Error('id_token audience mismatch');
  if (claims.iss !== 'accounts.google.com' && claims.iss !== 'https://accounts.google.com') {
    throw new Error('id_token issuer mismatch');
  }
  // Google sends this as a real boolean, but it has historically been a string; accept both.
  if (claims.email_verified !== true && claims.email_verified !== 'true') {
    throw new Error('google account email is not verified');
  }
  if (!claims.sub || !claims.email) throw new Error('id_token is missing sub/email');

  return { sub: claims.sub, email: claims.email.toLowerCase(), name: claims.name, picture: claims.picture };
}

/**
 * The allowlist check — the entire access-control model.
 *
 * An empty list denies everyone on purpose. The tempting reading ("nothing configured,
 * so let everyone in") turns a missing env var into an open public URL, which is the
 * exact failure this feature exists to prevent.
 */
export function isAllowed(email: string): boolean {
  return config.authAllowedEmails.includes(email.trim().toLowerCase());
}
