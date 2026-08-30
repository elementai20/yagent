/**
 * Web Push subscriptions, files-as-truth, laid out per owner.
 *
 * `.push/<ownerSub>/<endpointHash>.json` — same shape as `.tasks/`, and per-owner from
 * the first commit for the same reason: the notification is the most personal thing
 * this system sends, and "whose phone does this go to" must be a property of the path
 * rather than of whoever remembered to filter.
 *
 * Keyed by a hash of the endpoint because the endpoint *is* the identity of a
 * subscription (one per browser install), it is a URL too long for a filename, and
 * re-subscribing from the same browser should replace rather than accumulate.
 */

import crypto from 'crypto';
import fs from 'fs/promises';
import path from 'path';
import { config } from '../config.js';
import type { Owner } from '../tasks/types.js';

export interface PushSub {
  endpoint: string;
  keys: { p256dh: string; auth: string };
  ownerSub: string;
  /** For pruning by hand and for telling two of the user's devices apart in a listing. */
  userAgent?: string;
  createdAt: number;
}

const SAFE_SUB = /^[a-zA-Z0-9_-]+$/;

function ownerDir(owner: Owner): string {
  // Validated, not sanitized — the same argument as tasks/local.ts: a lossy transform
  // on an isolation boundary lets two different owners collide into one directory.
  if (!SAFE_SUB.test(owner.sub)) throw new Error(`[push] refusing owner.sub ${JSON.stringify(owner.sub)}`);
  return path.join(config.workspaceDir, '.push', owner.sub);
}

const idFor = (endpoint: string) => crypto.createHash('sha256').update(endpoint).digest('hex').slice(0, 32);

export async function saveSub(sub: Omit<PushSub, 'ownerSub' | 'createdAt'>, owner: Owner): Promise<PushSub> {
  const record: PushSub = { ...sub, ownerSub: owner.sub, createdAt: Date.now() };
  const dir = ownerDir(owner);
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, `${idFor(sub.endpoint)}.json`), JSON.stringify(record, null, 2));
  return record;
}

export async function listSubs(owner: Owner): Promise<PushSub[]> {
  try {
    const dir = ownerDir(owner);
    const files = (await fs.readdir(dir)).filter((f) => f.endsWith('.json'));
    const out: PushSub[] = [];
    for (const f of files) {
      try {
        out.push(JSON.parse(await fs.readFile(path.join(dir, f), 'utf8')) as PushSub);
      } catch {
        /* a half-written record must not stop the others being notified */
      }
    }
    return out;
  } catch {
    return [];
  }
}

export async function deleteSub(endpoint: string, owner: Owner): Promise<void> {
  await fs.rm(path.join(ownerDir(owner), `${idFor(endpoint)}.json`), { force: true });
}

/** Every owner with a subscription on disk — the sender has no signed-in user to ask. */
export async function listSubscribedOwners(): Promise<Owner[]> {
  try {
    const dirs = await fs.readdir(path.join(config.workspaceDir, '.push'), { withFileTypes: true });
    return dirs.filter((d) => d.isDirectory()).map((d) => ({ sub: d.name }));
  } catch {
    return [];
  }
}
