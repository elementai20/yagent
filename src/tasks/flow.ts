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

/**
 * Shortest rejection that can plausibly steer a redraft.
 *
 * Not about typing effort: the redraft prompt is built from this string, so a verdict
 * with no content in it ("cancel", "no") produces a turn that has to guess, and the
 * guess costs the same as a real attempt.
 */
export const MIN_REJECT_REASON = 6;

/** What a human is being asked for. `null` means nothing is waiting on a person. */
export type TaskGate = 'approval' | 'review' | 'failure' | 'feedback' | 'input';

export const GATE_LABEL: Record<TaskGate, string> = {
  approval: '等你審核',
  review: '等你確認成果',
  failure: '執行失敗，等你處理',
  feedback: '等你回饋',
  input: '等你回答',
};

export type TaskAction =
  /** Decide how a backlog item gets done: hand it to a role, or keep it yourself. */
  | 'route_to_agent'
  | 'route_to_manual'
  /** A person finished a `manual` task and recorded what came out of it. */
  | 'complete_manual'
  /** The agent needs something only the user knows before it can go on. */
  | 'ask_user'
  | 'answer'
  | 'drop'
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
  question?: string;
  answer?: string;
  error?: string;
  feedback?: string;
}

export type FlowOutcome = { ok: true; patch: TaskPatch } | { ok: false; error: string };

/**
 * What a rejected transition should say to the *agent*.
 *
 * A guard rejection is not an obstacle to route around, and left as a bare error the
 * model treats it as one. Measured, once: told `cannot submit_spec a task in "failed"`,
 * it opened a second task with `create_task`, tried to submit to that, delegated to
 * another role asking it to "change the task status" (which sent that role off to the
 * ERP, an unrelated system), and finally wrote three spec files into the workspace —
 * six turns of work, none of it the work.
 *
 * Same failure as a coding harness with no credentials, and the same fix: say that the
 * state is not yours to change, and that stopping is the correct move.
 */
export function describeRefusal(error: string): string {
  return (
    `Error: ${error}\n\n` +
    `這是任務狀態機擋下來的，**不是你能繞過的東西**。不要開一張新任務、` +
    `也不要把產出寫成檔案當作替代 —— 狀態只有使用者能推動。\n` +
    `也不要委派給別的成員去「改任務狀態」—— 沒有任何成員有那個能力，而他們會跑去打 eai-erp，` +
    `那是完全無關的另一套系統。\n` +
    `停下來，在回覆裡告訴使用者：這張任務現在的狀態不允許這個動作，以及你想做什麼。`
  );
}

/** Which state each action may be taken from. Anything else is rejected by `applyAction`. */
const ALLOWED_FROM: Record<TaskAction, TaskStatus[]> = {
  route_to_agent: ['backlog'],
  route_to_manual: ['backlog'],
  complete_manual: ['manual'],
  // Only from the two phases an agent actually runs in. Asking from anywhere else
  // would mean the agent is answering a question nobody is waiting on.
  ask_user: ['draft', 'running'],
  answer: ['awaiting_input'],
  // Anything not yet finished can be pruned. A backlog you cannot prune stops being a
  // backlog and becomes a list you avoid opening.
  drop: ['backlog', 'manual', 'draft', 'failed'],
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
  route_to_agent: 'human',
  route_to_manual: 'human',
  complete_manual: 'human',
  ask_user: 'agent',
  answer: 'human',
  drop: 'human',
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
    // `backlog` and `manual` deliberately return null.
    //
    // The badge counts *decisions*, not *work*. Approving, reviewing and giving
    // feedback are all seconds long and they unblock something already in flight —
    // that is what deserves a number on a sidebar. A backlog is thirty things you
    // wrote down; counting them makes the badge permanently large, and a badge that
    // is always large is one you stop reading, which costs you the three that
    // actually needed you. `manual` is the same argument from the other side: it is
    // not a pending decision, it is work in progress — the human's `running`.
    // Both are visible in the todo list and the monitor, neither is a gate.
    case 'backlog':
    case 'manual':
    case 'dropped':
      return null;
    case 'awaiting_input':
      return 'input';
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

    case 'ask_user': {
      const question = (payload.question ?? '').trim();
      if (!question) return { ok: false, error: 'ask_user needs a question' };
      return {
        ok: true,
        patch: {
          status: 'awaiting_input',
          question,
          // Remembered rather than inferred on the way back: resuming into the wrong
          // phase would re-run drafting on an approved task, or execution on a draft.
          questionFrom: task.status === 'running' ? 'running' : 'draft',
        },
      };
    }

    case 'answer': {
      const answer = (payload.answer ?? '').trim();
      if (!answer) return { ok: false, error: 'answer is empty' };
      return { ok: true, patch: { status: task.questionFrom ?? 'draft', question: undefined } };
    }

    case 'route_to_agent': {
      // Routing is also where the executing role is chosen, since that is the same
      // decision: "who does this" and "does an agent do this" are one question.
      if (!payload.roleId) return { ok: false, error: 'route_to_agent needs a roleId — who should do it?' };
      return { ok: true, patch: { status: 'draft', roleId: payload.roleId, ...(payload.tag ? { tag: payload.tag } : {}) } };
    }

    case 'route_to_manual':
      return { ok: true, patch: { status: 'manual' } };

    case 'complete_manual':
      // Converges on the same review gate an agent's work goes through. The point of
      // keeping a hand-done task in the system at all is its result and its feedback;
      // routing it around the gate would throw away both.
      return { ok: true, patch: { status: 'pending_review' } };

    case 'drop':
      return { ok: true, patch: { status: 'dropped' } };

    case 'approve':
      return { ok: true, patch: { status: 'running', error: undefined } };

    case 'reject': {
      const reason = (payload.reason ?? '').trim();
      if (!reason) {
        // A bare "no" gives the redraft nothing to work from, so the next attempt is
        // a coin flip that costs another turn.
        return { ok: false, error: 'a rejection needs a reason — the redraft has nothing to work from without one' };
      }
      if (reason.length < MIN_REJECT_REASON) {
        // Measured: a two-character 「取消」 was accepted, then replayed into every
        // redraft, and the agent spent seven turns asking what it meant. Requiring *a*
        // reason and requiring a *usable* one are different checks, and only the first
        // one existed. A length floor is crude, but it catches the whole observed
        // failure class — a word that names a verdict rather than a problem.
        return {
          ok: false,
          error: `退回理由太短了（至少 ${MIN_REJECT_REASON} 個字）。「取消」「不行」這種只說了結論，沒說哪裡不對 —— 重擬的人只能再猜一次。寫清楚是哪一段、要改成什麼。`,
        };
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
