/**
 * The one path a task transition may take.
 *
 * Tools (the agent submitting into a gate) and REST (a human passing one) both go
 * through `act`, so the guard check, the persist and the bus event happen in one
 * place. Wiring them separately is how a UI ends up not refreshing after an action
 * that only the other caller knew to announce.
 */

import { bus } from '../events.js';
import { getTaskStore } from './index.js';
import { applyAction, awaitsHuman } from './flow.js';
import { notifyGateOpened } from '../push/notify.js';
import type { ActionPayload, TaskAction } from './flow.js';
import type { Owner, Task } from './types.js';

export interface ActResult {
  ok: boolean;
  task?: Task;
  error?: string;
}

/** Announce a task's current state. Also called on creation, where there is no action. */
export function emitTaskUpdate(task: Task, opts: { channel: string; action?: TaskAction }): void {
  bus.emitEvent({
    type: 'task:update',
    taskId: task.id,
    title: task.title,
    status: task.status,
    gate: awaitsHuman(task),
    action: opts.action,
    // Task events belong to the conversation that produced the task when there is
    // one, so a UI already watching that session sees them without a second channel.
    sessionKey: task.sessionKey ?? `task:${task.id}`,
    channel: opts.channel,
    roleId: task.roleId,
    ts: Date.now(),
  });
}

export async function act(
  taskId: string,
  action: TaskAction,
  payload: ActionPayload,
  owner: Owner,
  channel = 'api',
): Promise<ActResult> {
  const store = getTaskStore();
  const task = await store.get(taskId, owner);
  if (!task) return { ok: false, error: `unknown task "${taskId}"` };

  const outcome = applyAction(task, action, payload);
  if (!outcome.ok) return { ok: false, error: outcome.error };

  const gateBefore = awaitsHuman(task);
  const updated = await store.update(taskId, outcome.patch, owner);
  if (!updated) return { ok: false, error: `task "${taskId}" vanished mid-update` };

  emitTaskUpdate(updated, { channel, action });

  // Only on the transition *into* a gate. `act` is the single path every transition
  // takes, which is what makes "did a gate just open?" answerable in one place instead
  // of being re-derived by each caller.
  const gateAfter = awaitsHuman(updated);
  if (!gateBefore && gateAfter) void notifyGateOpened(updated, gateAfter, owner);

  return { ok: true, task: updated };
}
