/**
 * Turn accounting for the phase log.
 *
 * Wraps one dispatch and watches the bus for the events that explain what that phase
 * actually did: how many iterations it took, how many of its tool calls came back as
 * errors, and what it cost. Those three answer most of "why did this stage go wrong"
 * without opening the transcript — and the tool-error count in particular is what
 * would have surfaced, at a glance, an agent that spent six turns being refused.
 *
 * Watching the bus rather than instrumenting the loop keeps this additive: the loop
 * already emits everything needed, and a phase log that required threading state
 * through `runTurn` would be a second thing to keep in sync.
 */

import { bus } from '../events.js';
import { note } from './service.js';
import type { Owner } from '../owner.js';

export type TurnPhase = 'drafting' | 'executing';

/**
 * The last thing each task turn said, kept until someone reads it.
 *
 * A turn that ends in plain text has, by the flow's rules, produced nothing — but the
 * text is not necessarily worthless. Measured: an execution turn ended by asking which
 * of two course formats to build, in prose rather than through `ask_user`. The task was
 * marked failed and the question evaporated. Failing is still right; losing what it
 * said is not.
 */
const lastText = new Map<string, string>();

export function takeLastText(taskId: string): string | undefined {
  const t = lastText.get(taskId);
  lastText.delete(taskId);
  return t;
}

export async function recordTurn<T>(
  taskId: string,
  phase: TurnPhase,
  owner: Owner,
  run: () => Promise<T>,
): Promise<T> {
  const sessionKey = `task:${taskId}`;
  let iterations = 0;
  let toolErrors = 0;
  let costUSD = 0;

  const off = bus.onEvent((ev) => {
    if (ev.sessionKey !== sessionKey) return;
    if (ev.type === 'turn:end') {
      iterations = ev.iterations;
      if (ev.finalText?.trim()) lastText.set(taskId, ev.finalText.trim());
    }
    // Tool failures are returned as strings, not thrown — see ToolRegistry.run.
    if (ev.type === 'tool:result' && ev.result.startsWith('Error:')) toolErrors++;
    if (ev.type === 'cost:update') costUSD += ev.entry.costUSD ?? 0;
  });

  await note(taskId, owner, { kind: 'turn:start', actor: 'agent', detail: phase === 'drafting' ? '擬稿' : '執行' });
  try {
    return await run();
  } finally {
    off();
    await note(taskId, owner, {
      kind: 'turn:end',
      actor: 'agent',
      detail: phase === 'drafting' ? '擬稿回合結束' : '執行回合結束',
      iterations,
      toolErrors,
      costUSD: Number(costUSD.toFixed(6)),
    });
  }
}
