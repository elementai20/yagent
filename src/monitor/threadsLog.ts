import fs from 'fs/promises';
import path from 'path';
import { config } from '../config.js';
import type { Owner } from '../owner.js';

/**
 * Monitor log for the threads_trend tool (files-as-truth, like sessions/usage).
 *
 * Every real call to the Threads API — success or failure — appends one line to
 * `.monitor/threads.jsonl`. This is what powers the sidebar "Monitor" panel and,
 * crucially, lets us report the *actual* call count instead of letting the model
 * guess (it was hallucinating "已用 4 次"). It also records the raw HTTP status and
 * a preview of what came back, so quota-exhaustion (HTTP 495) is visible at a glance.
 */

export interface ThreadsLogEntry {
  ts: number;
  keyword: string;
  sort: 'top' | 'recent';
  /** Which backend served this call: 'ensembledata' | 'browser'. */
  source: string;
  ok: boolean;
  /** HTTP status; 0 = the request never completed (network/timeout). */
  httpStatus: number;
  /** Posts parsed out of a successful response. */
  resultCount: number;
  /** Units the API says it charged, when it reports them. */
  units?: number;
  /** Error detail when !ok (e.g. the quota-exceeded message). */
  error?: string;
  /** Short preview of the returned data (top posts) for the log UI. */
  preview?: string;
  /** Who made the call. Absent on entries written before ownership was recorded. */
  ownerSub?: string;
}

/**
 * **One shared file, filtered on read** — the same split the usage ledger makes, for
 * the same reason.
 *
 * The itemised calls are private (your search keywords say what you are working on).
 * But `countToday()` answers "how much of today's EnsembleData quota is gone", and that
 * quota belongs to **the token**, not to a person: a per-owner count would tell the
 * second user they have 0 calls today while the shared allowance is already spent, and
 * then the failure arrives with no explanation anywhere.
 *
 * Read through a function rather than a module-level const: the const captured
 * `config.workspaceDir` at import time, which is the shape the design doc named as the
 * easiest thing to get wrong and the hardest to notice in a test.
 */
function logFile(): string {
  return path.join(config.workspaceDir, '.monitor', 'threads.jsonl');
}

export async function appendThreadsLog(entry: ThreadsLogEntry): Promise<void> {
  const file = logFile();
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.appendFile(file, JSON.stringify(entry) + '\n', 'utf8');
}

/** Read one owner's calls, newest-first, capped at `limit` entries. */
export async function readThreadsLog(limit = 200, owner?: Owner): Promise<ThreadsLogEntry[]> {
  let raw: string;
  try {
    raw = await fs.readFile(logFile(), 'utf8');
  } catch {
    return [];
  }
  const entries = raw
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      try {
        return JSON.parse(line) as ThreadsLogEntry;
      } catch {
        return null;
      }
    })
    .filter((e): e is ThreadsLogEntry => e != null)
    // `owner` omitted = every entry, which is what `countToday` wants. Entries written
    // before ownership was recorded have no `ownerSub` and therefore belong to nobody's
    // filtered view — better than showing them to whoever asks first.
    .filter((e) => !owner || e.ownerSub === owner.sub);
  return entries.reverse().slice(0, limit);
}

/**
 * How many calls were made so far today (local date), for the "第 N 次" counter.
 *
 * Deliberately **not** per owner: this is the shared token's daily allowance, and the
 * free tier counts units across everyone using that key. A per-person count would tell
 * the second user they are on call 1 of the day while the quota is already gone.
 */
export async function countToday(): Promise<number> {
  const entries = await readThreadsLog(1000);
  const today = new Date().toDateString();
  return entries.filter((e) => new Date(e.ts).toDateString() === today).length;
}
