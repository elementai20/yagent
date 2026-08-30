/**
 * Is a coding harness actually usable right now?
 *
 * The one rule that makes this worth having: **probe through the same code path a real
 * dispatch takes.** Checking `which claude`, or reading a credentials file, or opening
 * the CLI yourself in a terminal, all answer a different question than "will the child
 * process this server spawns be able to work".
 *
 * That is not hypothetical. On 2026-08-30 the CLI ran fine in the operator's terminal
 * while a spawned one failed, and two different environments produced two different
 * error strings for the same underlying state (an empty credentials record). A check
 * that had looked at the binary, or at the operator's own session, would have reported
 * green while every dispatch failed.
 *
 * A probe therefore costs a real (tiny) run. It is never automatic: `/api/agents` only
 * probes when explicitly asked, because four spawns is not something a page load should
 * be doing.
 */

import fs from 'fs/promises';
import path from 'path';
import { spawn } from 'child_process';
import { config } from '../config.js';
import { getCodingAgent, listCodingAgents } from './index.js';
import { classifyFailure, type HarnessUnusable } from './failures.js';
import { killSession } from './runtime.js';
import { SOLO_OWNER } from '../owner.js';

export interface HarnessHealth {
  name: string;
  /** Usable — a trivial task ran and the harness did not report itself broken. */
  ok: boolean;
  kind?: HarnessUnusable['kind'] | 'timeout';
  detail?: string;
  /** What a person must do. Absent when ok. */
  remedy?: string;
  ms: number;
}

/** Long enough for a cold start, short enough that a hung harness doesn't hold the request. */
const PROBE_TIMEOUT_MS = 45_000;

/**
 * A throwaway git repo to probe inside.
 *
 * Two things a probe directory has to be, both learned the hard way while building
 * this. It must **exist** — a spawn whose cwd is missing fails with ENOENT, which is
 * indistinguishable from a missing binary, and the first clean-environment run
 * reported all four harnesses as uninstalled when the only thing missing was the
 * folder. And it must be a **git repo** — `codex` refuses to run outside one
 * ("Not inside a trusted directory"), so a plain empty folder makes a perfectly
 * healthy harness show red.
 *
 * A false red on a health panel is worse than no panel: it sends someone to fix a
 * thing that was never broken.
 */
async function probeDir(): Promise<string> {
  const dir = path.join(config.workspaceDir, '.health');
  await fs.mkdir(dir, { recursive: true });
  try {
    await fs.access(path.join(dir, '.git'));
  } catch {
    await new Promise<void>((resolve) => {
      const child = spawn('git', ['init', '--quiet'], { cwd: dir, stdio: 'ignore' });
      child.on('close', () => resolve());
      child.on('error', () => resolve()); // no git — probe in a plain dir and let the harness say so
    });
  }
  return dir;
}

export async function probeHarness(name: string): Promise<HarnessHealth> {
  const started = Date.now();
  const sessionKey = `health:${name}:${started}`;
  try {
    const cwd = await probeDir();
    const agent = getCodingAgent(name);
    const run = agent.run(
      {
        // Deliberately a no-op: this measures reachability and credentials, not ability.
        prompt: 'Reply with exactly: OK. Do not use any tools and do not read or write files.',
        cwd,
        sessionKey,
        // Must match the owner `killSession` is called with below. Leaving it undefined
        // compiles fine and then quietly never matches, so a timed-out probe's child
        // would outlive the request — the exact failure the kill exists to prevent.
        ownerSub: SOLO_OWNER.sub,
      },
      () => {},
    );
    const timeout = new Promise<'timeout'>((r) => setTimeout(() => r('timeout'), PROBE_TIMEOUT_MS));
    const result = await Promise.race([run, timeout]);

    if (result === 'timeout') {
      // The probe is the server's own run, not anyone's turn — solo owner both places.
      killSession(sessionKey, SOLO_OWNER); // otherwise the child outlives the request that started it
      return { name, ok: false, kind: 'timeout', detail: `no answer in ${PROBE_TIMEOUT_MS / 1000}s`, remedy: `${name} 沒有在時間內回應 —— 手動跑一次看看它卡在哪`, ms: Date.now() - started };
    }

    const unusable = classifyFailure(name, result);
    if (unusable) {
      return { name, ok: false, kind: unusable.kind, detail: unusable.detail, remedy: unusable.remedy, ms: Date.now() - started };
    }
    // An ordinary error on a prompt this trivial still means something is wrong, but it
    // is not one of the known-unusable shapes — report it without inventing a remedy.
    if (result.isError) {
      return { name, ok: false, detail: result.summary.slice(0, 300), ms: Date.now() - started };
    }
    return { name, ok: true, ms: Date.now() - started };
  } catch (err) {
    return {
      name,
      ok: false,
      kind: 'missing',
      detail: err instanceof Error ? err.message : String(err),
      remedy: `${name} 無法啟動 —— 確認它有裝、而且在這個 server 的 PATH 上`,
      ms: Date.now() - started,
    };
  }
}

/** Probe every registered harness at once. */
export async function probeAll(): Promise<HarnessHealth[]> {
  return Promise.all(listCodingAgents().map(probeHarness));
}
