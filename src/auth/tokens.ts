import crypto from 'crypto';
import fs from 'fs/promises';
import path from 'path';
import { SignJWT, jwtVerify } from 'jose';
import { config } from '../config.js';
import type { AuthUser } from './types.js';

/**
 * The two tokens.
 *
 * **Access token** — a short-lived HS256 JWT the browser keeps in memory and sends as
 * `Authorization: Bearer`. Stateless: verifying it is a signature check, no disk read.
 * That is also why it is short — there is no way to revoke one early, so its lifetime
 * *is* the revocation delay.
 *
 * **Refresh token** — long-lived, single-use, rotating, and stored server-side under
 * `WORKSPACE_DIR/.auth/refresh/` (files-as-truth, like everything else here). Only the
 * hash is stored, so the file set is not a pile of working credentials.
 *
 * Rotation buys reuse detection: each refresh mints a replacement in the same *family*
 * and marks the old one used. A used token coming back means two parties hold the same
 * one — the legitimate client and a thief — and there is no way to tell which is which,
 * so the whole family is revoked and both are forced to sign in again.
 */

const ISSUER = 'yagent';
const AUDIENCE = 'yagent-web';

function secretKey(): Uint8Array {
  if (!config.authJwtSecret) throw new Error('AUTH_JWT_SECRET is not set');
  return new TextEncoder().encode(config.authJwtSecret);
}

function refreshDir(): string {
  return path.join(config.workspaceDir, '.auth', 'refresh');
}

// ---------------------------------------------------------------- access token

export async function signAccessToken(user: AuthUser): Promise<string> {
  return new SignJWT({ email: user.email, name: user.name, picture: user.picture })
    .setProtectedHeader({ alg: 'HS256' })
    .setSubject(user.sub)
    .setIssuer(ISSUER)
    .setAudience(AUDIENCE)
    .setIssuedAt()
    .setExpirationTime(`${config.authAccessTtlSec}s`)
    .sign(secretKey());
}

/** Verify an access token. Returns the user, or null for anything that isn't valid. */
export async function verifyAccessToken(token: string): Promise<AuthUser | null> {
  try {
    // `algorithms` is not optional politeness: without it a token could name its own
    // algorithm, which is the classic JWT confusion bug.
    const { payload } = await jwtVerify(token, secretKey(), {
      issuer: ISSUER,
      audience: AUDIENCE,
      algorithms: ['HS256'],
    });
    if (!payload.sub || typeof payload.email !== 'string') return null;
    return {
      sub: payload.sub,
      email: payload.email,
      name: typeof payload.name === 'string' ? payload.name : undefined,
      picture: typeof payload.picture === 'string' ? payload.picture : undefined,
    };
  } catch {
    return null;
  }
}

// -------------------------------------------------- short-lived signed state blob

/**
 * Sign an arbitrary payload for a few minutes — used for the OAuth `state`/PKCE cookie,
 * so the login handshake needs no server-side session table of its own.
 */
export async function signShortLived(payload: Record<string, string>, ttlSec: number): Promise<string> {
  return new SignJWT(payload)
    .setProtectedHeader({ alg: 'HS256' })
    .setIssuer(ISSUER)
    .setAudience('yagent-oauth')
    .setIssuedAt()
    .setExpirationTime(`${ttlSec}s`)
    .sign(secretKey());
}

export async function verifyShortLived(token: string): Promise<Record<string, string> | null> {
  try {
    const { payload } = await jwtVerify(token, secretKey(), {
      issuer: ISSUER,
      audience: 'yagent-oauth',
      algorithms: ['HS256'],
    });
    return payload as Record<string, string>;
  } catch {
    return null;
  }
}

// --------------------------------------------------------------- refresh token

interface RefreshRecord {
  id: string;
  familyId: string;
  /** sha256 of the secret half. The secret itself is never written down. */
  hash: string;
  user: AuthUser;
  createdAt: number;
  expiresAt: number;
  /** Set the moment it is spent. A second presentation after this is a replay. */
  usedAt?: number;
}

const b64url = (b: Buffer) => b.toString('base64url');
const sha256 = (s: string) => crypto.createHash('sha256').update(s).digest('hex');

function recordPath(id: string): string {
  // Ids are generated here and are base64url, but this is a filename: keep the same
  // belt-and-braces sanitising sessionKey gets, since a path is a path.
  return path.join(refreshDir(), `${id.replace(/[^a-zA-Z0-9_-]/g, '_')}.json`);
}

async function readRecord(id: string): Promise<RefreshRecord | null> {
  try {
    return JSON.parse(await fs.readFile(recordPath(id), 'utf8')) as RefreshRecord;
  } catch {
    return null;
  }
}

async function writeRecord(rec: RefreshRecord): Promise<void> {
  await fs.mkdir(refreshDir(), { recursive: true });
  await fs.writeFile(recordPath(rec.id), JSON.stringify(rec, null, 2));
}

/** Mint a refresh token. `familyId` continues an existing chain; omit it to start one. */
export async function issueRefreshToken(user: AuthUser, familyId?: string): Promise<string> {
  const id = b64url(crypto.randomBytes(12));
  const secret = b64url(crypto.randomBytes(32));
  const now = Date.now();
  await writeRecord({
    id,
    familyId: familyId ?? b64url(crypto.randomBytes(12)),
    hash: sha256(secret),
    user,
    createdAt: now,
    expiresAt: now + config.authRefreshTtlDays * 86400_000,
  });
  // id first so a lookup needs no scan; the secret is what makes it unguessable.
  return `${id}.${secret}`;
}

/** Delete every token in a family — a logout, or a detected replay. */
export async function revokeFamily(familyId: string): Promise<number> {
  let dropped = 0;
  let files: string[];
  try {
    files = await fs.readdir(refreshDir());
  } catch {
    return 0;
  }
  for (const f of files) {
    if (!f.endsWith('.json')) continue;
    const rec = await readRecord(f.replace(/\.json$/, ''));
    if (rec?.familyId === familyId) {
      await fs.rm(recordPath(rec.id), { force: true });
      dropped++;
    }
  }
  return dropped;
}

export type RotateResult =
  | { ok: true; user: AuthUser; refreshToken: string }
  | { ok: false; reason: 'invalid' | 'expired' | 'reused' };

/**
 * Spend a refresh token and hand back its replacement.
 *
 * Every failure is deliberately coarse to the caller — a client that guessed wrong and
 * a client holding a stolen token both just sign in again — but they are distinguished
 * here because `reused` is the one worth logging: it means a token leaked.
 */
export async function rotateRefreshToken(presented: string): Promise<RotateResult> {
  const at = presented.indexOf('.');
  if (at < 1) return { ok: false, reason: 'invalid' };
  const id = presented.slice(0, at);
  const secret = presented.slice(at + 1);

  const rec = await readRecord(id);
  if (!rec) return { ok: false, reason: 'invalid' };

  // Compare the hashes, not the secrets, and in constant time — the stored value is a
  // hash, and a length-varying early return leaks how much of a guess was right.
  const a = Buffer.from(rec.hash, 'utf8');
  const b = Buffer.from(sha256(secret), 'utf8');
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return { ok: false, reason: 'invalid' };

  if (rec.usedAt) {
    // Two holders, no way to tell which is the thief. Burn the family.
    await revokeFamily(rec.familyId);
    return { ok: false, reason: 'reused' };
  }
  if (Date.now() > rec.expiresAt) {
    await fs.rm(recordPath(rec.id), { force: true });
    return { ok: false, reason: 'expired' };
  }

  rec.usedAt = Date.now();
  await writeRecord(rec);
  const next = await issueRefreshToken(rec.user, rec.familyId);
  return { ok: true, user: rec.user, refreshToken: next };
}

/** The family a token belongs to, for logout. Null if it isn't a token we know. */
export async function familyOf(presented: string): Promise<string | null> {
  const at = presented.indexOf('.');
  if (at < 1) return null;
  return (await readRecord(presented.slice(0, at)))?.familyId ?? null;
}

/**
 * Drop spent and expired records. Called opportunistically on refresh rather than on a
 * timer: the directory only grows when someone signs in, so that is exactly when it is
 * worth a sweep. Spent tokens are kept for a grace window so a genuine replay still
 * *finds* a record and trips the reuse check — deleting them immediately would make a
 * stolen-token replay indistinguishable from a typo.
 */
export async function pruneRefreshTokens(): Promise<number> {
  const REPLAY_GRACE_MS = 86400_000;
  let files: string[];
  try {
    files = await fs.readdir(refreshDir());
  } catch {
    return 0;
  }
  const now = Date.now();
  let dropped = 0;
  for (const f of files) {
    if (!f.endsWith('.json')) continue;
    const rec = await readRecord(f.replace(/\.json$/, ''));
    if (!rec) continue;
    const dead = now > rec.expiresAt || (rec.usedAt != null && now - rec.usedAt > REPLAY_GRACE_MS);
    if (dead) {
      await fs.rm(recordPath(rec.id), { force: true });
      dropped++;
    }
  }
  return dropped;
}
