/**
 * A task's phase log — what happened at each stage, kept on disk.
 *
 * The gap this fills was found by debugging a real failure: a task that went wrong
 * across seven turns left nothing behind but its final state and a 57-message
 * transcript. The transitions themselves — who moved it, from what, why, and which
 * attempts were refused — existed only as `task:update` events on the bus, which is to
 * say they existed until the browser tab closed.
 *
 * Two levels, deliberately not overlapping:
 *   - **this log** answers "what happened between phases" (the shape of the flow)
 *   - **the session transcript** answers "what happened inside one turn" (every tool call)
 *
 * So this records transitions and the handful of within-turn events that explain a
 * transition — a refused tool call, a harness that could not run, what a turn cost.
 * Logging every tool call here too would be a second copy of the transcript, and two
 * copies of one truth drift.
 */

import type { TaskStatus } from './types.js';

export type LogKind =
  /** A phase transition. */
  | 'transition'
  /** A turn started for this task (drafting or executing). */
  | 'turn:start'
  /** A turn ended — with what it produced, or with nothing. */
  | 'turn:end'
  /** The state machine refused something the agent tried. The smoking gun, usually. */
  | 'refused'
  /** Anything worth seeing that is not a transition (a harness that could not run). */
  | 'note';

export interface TaskLogEntry {
  ts: number;
  kind: LogKind;
  /** Who caused it. `system` covers startup recovery and stuck-turn detection. */
  actor: 'agent' | 'human' | 'system';
  from?: TaskStatus;
  to?: TaskStatus;
  /** The flow action, when there was one. */
  action?: string;
  /** One line a person can read. */
  detail?: string;
  /** Turn accounting, on `turn:end`. */
  iterations?: number;
  costUSD?: number;
  /** How many tool calls the turn made that came back as errors. */
  toolErrors?: number;
}

/**
 * Kept bounded. A task that loops — which is exactly the case worth logging — would
 * otherwise grow its own record without limit, and the record is rewritten in full on
 * every update. The oldest entries are the least useful once a task is in trouble.
 */
export const MAX_LOG_ENTRIES = 200;

export function appendLog(log: TaskLogEntry[] | undefined, entry: TaskLogEntry): TaskLogEntry[] {
  const next = [...(log ?? []), entry];
  return next.length > MAX_LOG_ENTRIES ? next.slice(next.length - MAX_LOG_ENTRIES) : next;
}
