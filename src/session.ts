import fs from 'fs/promises';
import path from 'path';
import { ownedDir, type Owner } from './owner.js';

const locks = new Map<string, Promise<void>>();

export async function withSessionLock<T>(sessionKey: string, fn: () => Promise<T>): Promise<T> {
  const prev = locks.get(sessionKey) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((r) => { release = r; });
  locks.set(sessionKey, current);
  try {
    await prev;
    return await fn();
  } finally {
    release();
  }
}

/**
 * Filename-safe form of a session key. Note this is lossy: a delegate sub-session
 * `parent::role` lands on disk as `parent__role`, so anything that reads keys back from the
 * filesystem (the /api/sessions listing, hence the UI) sees the underscore spelling while the
 * runtime still uses `::`. Compare keys through here rather than with `===`.
 */
export function normalizeSessionKey(sessionKey: string): string {
  return sessionKey.replace(/[^a-zA-Z0-9_-]/g, '_');
}

/**
 * `.sessions/<ownerSub>/<key>.json`.
 *
 * The owner is a *directory*, never part of the key — which is what keeps the lossy
 * `normalizeSessionKey` above off the isolation boundary. A key supplied by a client
 * can be any string it likes; the worst it can do is name a file inside its own
 * owner's directory. That is isolation by path rather than by check: a handler that
 * forgets to compare owners still cannot read someone else's history.
 */
function sessionPath(sessionKey: string, owner: Owner) {
  return ownedDir('.sessions', owner, `${normalizeSessionKey(sessionKey)}.json`);
}

/** Every key this owner has a history file for. Naturally scoped — one readdir. */
export async function listSessionKeys(owner: Owner): Promise<string[]> {
  try {
    const files = await fs.readdir(ownedDir('.sessions', owner));
    return files.filter((f) => f.endsWith('.json')).map((f) => f.replace(/\.json$/, ''));
  } catch {
    return [];
  }
}

export async function loadSession(sessionKey: string, owner: Owner): Promise<unknown[]> {
  try {
    const raw = await fs.readFile(sessionPath(sessionKey, owner), 'utf8');
    return (JSON.parse(raw) as { messages: unknown[] }).messages ?? [];
  } catch {
    return [];
  }
}

export async function saveSession(sessionKey: string, messages: unknown[], owner: Owner) {
  const p = sessionPath(sessionKey, owner);
  await fs.mkdir(path.dirname(p), { recursive: true });
  await fs.writeFile(p, JSON.stringify({ messages }, null, 2));
}

/**
 * Drop a session's history file. Used when the thing that owned the session goes
 * away (deleting a room takes its members' `room:<id>::<roleId>` sub-sessions with
 * it) — otherwise they linger in the /api/sessions listing as orphans. Missing
 * file is not an error.
 */
export async function deleteSession(sessionKey: string, owner: Owner): Promise<void> {
  await fs.rm(sessionPath(sessionKey, owner), { force: true });
}
