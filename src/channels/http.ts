import http from 'http';
import { config } from '../config.js';

/**
 * The small HTTP plumbing `web.ts` and `auth/routes.ts` both need. Extracted so the auth
 * routes can answer requests without importing the channel that mounts them.
 */

/** Whisper's per-request limit, and the default body cap. */
export const MAX_AUDIO_BYTES = 25 * 1024 * 1024;
/** Images are downscaled client-side before upload; this only catches a client that didn't. */
export const MAX_IMAGE_BYTES = 8 * 1024 * 1024;

/** Collect a request body into a Buffer, rejecting bodies over the cap. */
export function readBody(req: http.IncomingMessage, cap = MAX_AUDIO_BYTES): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (c: Buffer) => {
      size += c.length;
      if (size > cap) {
        reject(new Error(`body too large (cap ${Math.round(cap / 1024 / 1024)}MB)`));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

/**
 * The configured origins. Comma-separated, so several frontends can coexist — one
 * machine legitimately serves the Vite dev server, a tunnel a phone reaches, and the
 * monolith at the same time, and a single value silently breaks the two it is not.
 */
export function allowedOrigins(): string[] {
  return config.webOrigin
    .split(',')
    .map((o) => o.trim().replace(/\/+$/, ''))
    .filter(Boolean);
}

export function isAllowedOrigin(origin: string | undefined): boolean {
  if (!origin) return false;
  const list = allowedOrigins();
  return list.includes('*') || list.includes(origin.replace(/\/+$/, ''));
}

/**
 * Allow a separately-served web UI to call the API cross-origin.
 *
 * Credentials (the refresh cookie) are only offered to an origin named explicitly in
 * `WEB_ORIGIN`. With the `'*'` default they are not, and that is not a limitation to
 * work around: `Allow-Credentials` plus a *reflected* origin would let any page on the
 * internet call /api/auth/refresh with the visitor's cookie and read back a working
 * access token. Echoing back a listed origin is a different thing entirely — the list
 * is the check. The monolith deploy is same-origin and needs none of this.
 */
export function setCors(res: http.ServerResponse, req?: http.IncomingMessage) {
  const list = allowedOrigins();
  const allowAll = list.includes('*');
  const origin = req?.headers.origin;
  if (allowAll) {
    res.setHeader('Access-Control-Allow-Origin', '*');
  } else if (isAllowedOrigin(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin!);
    res.setHeader('Access-Control-Allow-Credentials', 'true');
    // The response varies by request origin, so a shared cache must not reuse it.
    res.setHeader('Vary', 'Origin');
  } else {
    // Not on the list. Answer with the first configured origin rather than the
    // requester's — reflecting an arbitrary origin *with* credentials would let any
    // page call /api/auth/refresh with the visitor's cookie and read back a token.
    res.setHeader('Access-Control-Allow-Origin', list[0] ?? '');
    res.setHeader('Access-Control-Allow-Credentials', 'true');
    res.setHeader('Vary', 'Origin');
  }
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
}

export function sendJson(res: http.ServerResponse, status: number, body: unknown, req?: http.IncomingMessage) {
  const payload = JSON.stringify(body);
  setCors(res, req);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  res.end(payload);
}

/** Parse a Cookie header into a plain map. Absent or malformed → empty. */
export function parseCookies(req: http.IncomingMessage): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of (req.headers.cookie ?? '').split(';')) {
    const at = part.indexOf('=');
    if (at < 1) continue;
    const k = part.slice(0, at).trim();
    if (k) out[k] = decodeURIComponent(part.slice(at + 1).trim());
  }
  return out;
}

export interface CookieOptions {
  maxAgeSec?: number;
  path?: string;
  secure?: boolean;
  sameSite?: 'Strict' | 'Lax' | 'None';
}

/** Append a Set-Cookie header, preserving any already queued on this response. */
export function setCookie(res: http.ServerResponse, name: string, value: string, opts: CookieOptions = {}) {
  const parts = [`${name}=${encodeURIComponent(value)}`, 'HttpOnly', `Path=${opts.path ?? '/'}`];
  if (opts.maxAgeSec != null) parts.push(`Max-Age=${opts.maxAgeSec}`);
  // SameSite=None is meaningless (and rejected) without Secure, so they travel together.
  const sameSite = opts.sameSite ?? 'Lax';
  parts.push(`SameSite=${sameSite}`);
  if (opts.secure || sameSite === 'None') parts.push('Secure');
  const existing = res.getHeader('Set-Cookie');
  const all = Array.isArray(existing) ? [...existing] : existing ? [String(existing)] : [];
  all.push(parts.join('; '));
  res.setHeader('Set-Cookie', all);
}

export function clearCookie(res: http.ServerResponse, name: string, path = '/') {
  setCookie(res, name, '', { maxAgeSec: 0, path });
}
