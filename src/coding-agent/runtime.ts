import type { ChildProcess } from 'child_process';
import { normalizeSessionKey } from '../session.js';
import type { Owner } from '../owner.js';

/**
 * Track spawned harness child processes so they can be force-killed — on shutdown (same
 * contract as the sandbox executors) or when the session that started them is cancelled.
 *
 * A dispatch is the expensive part of a turn: cancelling the agent loop while a Claude/Codex
 * run keeps going would stop the visible work and keep burning the budget underneath. So each
 * child remembers which session it belongs to — and, since session keys are only unique
 * *within* an owner, which owner too. Matching on the key alone would let one person's 停止
 * SIGKILL another person's harness run, which is minutes of paid work destroyed.
 *
 * (The local name `owner` inside `killSession` used to mean "the session that owns this
 * child"; it is spelled `ownerKey` now, because `owner` means a person everywhere else in
 * this codebase and two meanings in one function is how the wrong one gets compared.)
 */
interface Origin {
  sessionKey?: string;
  ownerSub?: string;
}

const children = new Map<ChildProcess, Origin>();

export function track(child: ChildProcess, sessionKey?: string, ownerSub?: string) {
  children.set(child, { sessionKey, ownerSub });
  child.once('close', () => children.delete(child));
}

function kill(child: ChildProcess) {
  try {
    child.kill('SIGKILL');
  } catch {
    /* already gone */
  }
}

/**
 * Kill the harness processes started by a session — including its delegate sub-sessions
 * (`<caller>::<role>`), which is where a runaway dispatch usually lives.
 * Returns how many were killed, so the caller can report whether anything was really stopped.
 */
export function killSession(sessionKey: string, owner: Owner): number {
  const me = normalizeSessionKey(sessionKey);
  let killed = 0;
  for (const [child, origin] of children) {
    if (origin.ownerSub !== owner.sub) continue;
    const ownerKey = origin.sessionKey ? normalizeSessionKey(origin.sessionKey) : undefined;
    if (ownerKey && (ownerKey === me || ownerKey.startsWith(`${me}__`))) {
      kill(child);
      children.delete(child);
      killed++;
    }
  }
  return killed;
}

export function killAll() {
  for (const c of children.keys()) kill(c);
  children.clear();
}
