/**
 * The task state machine — every transition, in one place, above the store.
 *
 * `applyAction` is pure: task + action → patch, or an error string. It touches no
 * storage, so it is trivially testable and, more importantly, it is the *only* thing
 * that knows the rules. A backend that implemented "approve" for itself would drift
 * from the other one the first time a guard changed, and the drift would stay
 * invisible until someone switched stores mid-project.
 */

import type { Task, TaskPatch, TaskStatus } from './types.js';

/**
 * How many times a human may send a spec back before the task is declared failed.
 *
 * Not a style preference: each redraft is a full metered turn, and "reject → redraft
 * → reject" is exactly the shape that loops forever while billing every round. When
 * the third one comes back, the disagreement is about the request, not the draft, and
 * the useful thing to do is stop and say so.
 */
export const MAX_REJECTS = 3;

/** What a human is being asked for. `null` means nothing is waiting on a person. */
export type TaskGate = 'approval' | 'review' | 'failure' | 'feedback';

export const GATE_LABEL: Record<TaskGate, string> = {
  approval: '等你審核',
  review: '等你確認成果',
  failure: '執行失敗，等你處理',
  feedback: '等你回饋',
};

export type TaskAction =
  | 'submit_spec'
  | 'approve'
  | 'reject'
  | 'submit_result'
  | 'accept'
  | 'fail'
  | 'retry'
  | 'give_feedback';

export interface ActionPayload {
  spec?: string;
  title?: string;
  roleId?: string;
  tag?: string;
  reason?: string;
  error?: string;
  feedback?: string;
}

export type FlowOutcome = { ok: true; patch: TaskPatch } | { ok: false; error: string };

/** Which state each action may be taken from. Anything else is rejected by `applyAction`. */
const ALLOWED_FROM: Record<TaskAction, TaskStatus[]> = {
  submit_spec: ['draft'],
  approve: ['pending_approval'],
  reject: ['pending_approval'],
  submit_result: ['running'],
  accept: ['pending_review'],
  // Also from `draft`: a drafting turn that ended without submitting a spec has failed
  // in exactly the same way an execution turn that produced nothing has. Leaving it in
  // `draft` renders as "still working on it" forever, which is the ambiguity the four
  // gates exist to remove — and it hides the reason, which is usually actionable.
  fail: ['draft', 'running'],
  retry: ['failed'],
  give_feedback: ['archived'],
};

/** Who may take each action — the boundary that stops the agent approving its own work. */
export const ACTOR: Record<TaskAction, 'agent' | 'human' | 'system'> = {
  submit_spec: 'agent',
  approve: 'human',
  reject: 'human',
  submit_result: 'agent',
  accept: 'human',
  fail: 'system',
  retry: 'human',
  give_feedback: 'human',
};

/**
 * Is anyone waiting on a person, and for what?
 *
 * This is the value the badge counts, the notification quotes, and the task list
 * sorts by — so it is derived here once rather than re-implemented in each of them.
 *
 * Note `archived` without feedback counts as an open gate but is **not** a blocking
 * state: the task is finished either way. Requiring feedback to close a task would
 * only teach the user to type something, anything, to clear the badge — and garbage
 * feedback does not merely waste a field, it is injected into later prompts and makes
 * the assistant worse. An optional gate that is sometimes skipped beats a mandatory
 * one that is always satisfied dishonestly.
 */
export function awaitsHuman(task: Task): TaskGate | null {
  switch (task.status) {
    case 'pending_approval':
      return 'approval';
    case 'pending_review':
      return 'review';
    case 'failed':
      return 'failure';
    case 'archived':
      return task.feedback ? null : 'feedback';
    default:
      return null;
  }
}

/**
 * Apply an action to a task, returning the patch to persist.
 *
 * Every action validates the state it is coming *from*, which is not ceremony: the
 * approve button lives on a phone, and a double tap — or the same task open on a
 * second device — would otherwise start execution twice, on real budget. The guard
 * makes the second one a no-op error instead.
 */
export function applyAction(task: Task, action: TaskAction, payload: ActionPayload = {}): FlowOutcome {
  const allowed = ALLOWED_FROM[action];
  if (!allowed) return { ok: false, error: `unknown action "${action}"` };
  if (!allowed.includes(task.status)) {
    return {
      ok: false,
      error: `cannot ${action} a task in "${task.status}" (expected: ${allowed.join(' | ')})`,
    };
  }

  switch (action) {
    case 'submit_spec': {
      const spec = (payload.spec ?? '').trim();
      if (!spec) return { ok: false, error: 'spec is empty — there is nothing to approve' };
      return {
        ok: true,
        patch: {
          status: 'pending_approval',
          spec,
          ...(payload.title ? { title: payload.title } : {}),
          ...(payload.roleId ? { roleId: payload.roleId } : {}),
          ...(payload.tag ? { tag: payload.tag } : {}),
          // A fresh submission answers whatever the last rejection said.
          rejectReason: undefined,
        },
      };
    }

    case 'approve':
      return { ok: true, patch: { status: 'running', error: undefined } };

    case 'reject': {
      const reason = (payload.reason ?? '').trim();
      if (!reason) {
        // A bare "no" gives the redraft nothing to work from, so the next attempt is
        // a coin flip that costs another turn.
        return { ok: false, error: 'a rejection needs a reason — the redraft has nothing to work from without one' };
      }
      const count = task.rejectCount + 1;
      if (count >= MAX_REJECTS) {
        return {
          ok: true,
          patch: {
            status: 'failed',
            rejectCount: count,
            rejectReason: reason,
            error: `退回 ${count} 次仍未通過審核，停在這裡。分歧可能在需求本身，不在草稿 —— 改「內容」再重開一張。`,
          },
        };
      }
      return { ok: true, patch: { status: 'draft', rejectCount: count, rejectReason: reason } };
    }

    case 'submit_result':
      // The deliverable itself goes through addResult(); this only opens the gate.
      return { ok: true, patch: { status: 'pending_review' } };

    case 'accept':
      return { ok: true, patch: { status: 'archived' } };

    case 'fail':
      return { ok: true, patch: { status: 'failed', error: payload.error ?? 'execution failed' } };

    case 'retry':
      // Always an explicit human action. An automatic retry re-bills a whole turn to
      // fail the same way — the failures worth retrying are the ones a person looked at.
      return { ok: true, patch: { status: 'draft', error: undefined } };

    case 'give_feedback': {
      const feedback = (payload.feedback ?? '').trim();
      if (!feedback) return { ok: false, error: 'feedback is empty' };
      // Stays archived — feedback closes a gate, it is not a state change.
      return { ok: true, patch: { feedback } };
    }
  }
}
