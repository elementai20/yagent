import http from 'http';
import { config } from '../config.js';
import { verifyAccessToken } from './tokens.js';
import type { AuthUser } from './types.js';

/**
 * The gate itself: is auth on, and who is this request from.
 *
 * Deliberately self-disabling, like `ALLOW_SHELL` and every other optional subsystem —
 * with no Google client configured the server behaves exactly as it did before. The
 * danger in that default is that it fails *open*, so `describeAuthState()` exists to
 * make sure a deployment can never be quietly unguarded without saying so at startup.
 */

export function isAuthEnabled(): boolean {
  return Boolean(config.authGoogleClientId && config.authGoogleClientSecret && config.authJwtSecret);
}

/**
 * Refuse to start on a half-configured gate.
 *
 * A partial config is worse than none: someone who set two of the three variables
 * believes the door is locked. The empty-allowlist case is *not* an error — it locks
 * everyone out, which is the safe direction — but it is worth shouting about, because
 * the symptom (every sign-in rejected) otherwise looks like a Google problem.
 */
export function assertAuthConfig(): void {
  const present = [
    config.authGoogleClientId && 'AUTH_GOOGLE_CLIENT_ID',
    config.authGoogleClientSecret && 'AUTH_GOOGLE_CLIENT_SECRET',
    config.authJwtSecret && 'AUTH_JWT_SECRET',
  ].filter(Boolean) as string[];
  if (present.length === 0 || present.length === 3) return;
  const missing = ['AUTH_GOOGLE_CLIENT_ID', 'AUTH_GOOGLE_CLIENT_SECRET', 'AUTH_JWT_SECRET'].filter(
    (k) => !present.includes(k),
  );
  throw new Error(
    `[auth] half-configured: ${present.join(', ')} set but ${missing.join(', ')} missing. ` +
      `Set all three to turn the gate on, or none to leave it off. ` +
      `A secret: openssl rand -hex 32`,
  );
}

/** One line at startup saying, unambiguously, whether anything is guarding this port. */
export function describeAuthState(): string {
  if (!isAuthEnabled()) {
    return '[auth] DISABLED — /ws and /api/* are open to anyone who can reach this port. Do not expose it publicly.';
  }
  const n = config.authAllowedEmails.length;
  return n === 0
    ? '[auth] enabled, but AUTH_ALLOWED_EMAILS is EMPTY — every sign-in will be rejected.'
    : `[auth] enabled — Google sign-in, ${n} allowed email(s), access token ${config.authAccessTtlSec}s.`;
}

/**
 * Paths that must work before anyone has a token. Everything under /api/ that is not
 * listed here needs a valid access token — an allowlist rather than a blocklist, so a
 * new endpoint is guarded by default instead of by whoever remembers.
 */
export function isPublicApiPath(pathname: string): boolean {
  return pathname === '/api/auth/config' || pathname.startsWith('/api/auth/google/') || pathname === '/api/auth/refresh' || pathname === '/api/auth/logout';
}

/** The signed-in user for this request, from `Authorization: Bearer`. Null if absent/bad. */
export async function authenticate(req: http.IncomingMessage): Promise<AuthUser | null> {
  const header = req.headers.authorization ?? '';
  const m = header.match(/^Bearer\s+(.+)$/i);
  if (!m) return null;
  return verifyAccessToken(m[1].trim());
}

/**
 * The WebSocket's token, which has to travel in the query string.
 *
 * Browsers cannot set headers on a WebSocket handshake, so `Authorization` is not an
 * option. The query string is visible in server logs, which is exactly why the access
 * token is the short-lived half of the pair and the refresh token never goes near a URL.
 */
export async function authenticateUpgrade(req: http.IncomingMessage): Promise<AuthUser | null> {
  const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);
  const token = url.searchParams.get('token');
  return token ? verifyAccessToken(token) : null;
}
