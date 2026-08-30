/**
 * Turning a task's gate opening into a notification.
 *
 * Fired on the transition **into** a gate, not on every task change. Two reasons.
 * A gate-to-gate move (accept → the feedback gate) happens while the person is looking
 * at the screen that caused it, so notifying is telling them what they just did. And a
 * notification per change would put the backlog in their pocket — the same argument
 * that keeps `backlog`/`manual` out of the badge: a channel that fires constantly is a
 * channel that gets muted, and then the three that mattered are gone too.
 */

import { awaitsHuman, GATE_LABEL, type TaskGate } from '../tasks/flow.js';
import { getTaskStore } from '../tasks/index.js';
import type { Owner } from '../owner.js';
import type { Task } from '../tasks/types.js';
import { sendToOwner } from './send.js';

/**
 * The lock screen shows this to whoever is holding the phone, so it carries the task's
 * *name* and what is wanted — never its content. The body is business-sensitive; the
 * fact that something needs approving is not.
 */
export async function notifyGateOpened(task: Task, gate: TaskGate, owner: Owner): Promise<void> {
  try {
    const open = (await getTaskStore().list({ awaitingHuman: true }, owner)).length;
    await sendToOwner(owner, {
      title: GATE_LABEL[gate],
      body: task.title,
      url: `/?task=${encodeURIComponent(task.id)}`,
      badge: open,
      // One notification per task: a second update about the same one replaces it
      // rather than stacking, so the shade shows what is true now.
      tag: `task:${task.id}`,
    });
  } catch (err) {
    // A notification is an enhancement. It must never take down the transition that
    // triggered it — the task moving is the thing that actually matters.
    console.error('[push] 通知送出失敗:', err instanceof Error ? err.message : err);
  }
}

export { awaitsHuman };
