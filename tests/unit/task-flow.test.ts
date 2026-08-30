import { describe, expect, it } from 'vitest';
import { applyAction, awaitsHuman, describeRefusal, MAX_REJECTS } from '../../src/tasks/flow.js';
import type { Task, TaskStatus } from '../../src/tasks/types.js';

/**
 * The task state machine is the one piece both backends share, so its guards are
 * asserted here rather than through a store. Two of them are load-bearing in ways a
 * reading of the happy path would not show: a task can only leave a state it is
 * actually in (the approve button is on a phone, and a double tap would otherwise
 * start a billable turn twice), and a rejection loop is capped (each redraft is a
 * full metered turn).
 */

function task(over: Partial<Task> = {}): Task {
  return {
    id: 't1',
    title: '測試任務',
    status: 'draft',
    content: '使用者原始需求',
    spec: '',
    rejectCount: 0,
    ownerSub: 'owner-1',
    createdAt: 1,
    updatedAt: 1,
    ...over,
  };
}

describe('task flow — happy path', () => {
  it('walks 內容 → 任務 → 審核 → 執行 → 成果 → 編輯 → 存檔 → 回饋', () => {
    let t = task();

    const spec = applyAction(t, 'submit_spec', { spec: '步驟一、步驟二' });
    expect(spec).toEqual({ ok: true, patch: expect.objectContaining({ status: 'pending_approval' }) });
    t = { ...t, ...(spec as { patch: Partial<Task> }).patch } as Task;
    expect(awaitsHuman(t)).toBe('approval');

    const approved = applyAction(t, 'approve');
    t = { ...t, ...(approved as { patch: Partial<Task> }).patch } as Task;
    expect(t.status).toBe('running');
    expect(awaitsHuman(t)).toBeNull(); // nothing waits on a person while it runs

    const submitted = applyAction(t, 'submit_result');
    t = { ...t, ...(submitted as { patch: Partial<Task> }).patch } as Task;
    expect(awaitsHuman(t)).toBe('review');

    const accepted = applyAction(t, 'accept');
    t = { ...t, ...(accepted as { patch: Partial<Task> }).patch } as Task;
    expect(t.status).toBe('archived');
    // Archived is terminal, but the feedback gate is still open.
    expect(awaitsHuman(t)).toBe('feedback');

    const fb = applyAction(t, 'give_feedback', { feedback: '下次先問預算' });
    t = { ...t, ...(fb as { patch: Partial<Task> }).patch } as Task;
    expect(t.status).toBe('archived'); // feedback closes a gate, it is not a transition
    expect(awaitsHuman(t)).toBeNull();
  });
});

describe('task flow — guards', () => {
  it('refuses an action from a state the task is not in', () => {
    // The shape of a double-tapped approve button: the first one already moved it.
    const running = task({ status: 'running' });
    const second = applyAction(running, 'approve');
    expect(second.ok).toBe(false);
    expect(second.ok === false && second.error).toMatch(/cannot approve/);
  });

  it('will not open the approval gate on an empty spec', () => {
    expect(applyAction(task(), 'submit_spec', { spec: '   ' }).ok).toBe(false);
  });

  it('requires a reason to reject, so the redraft has something to work from', () => {
    const pending = task({ status: 'pending_approval', spec: 'x' });
    expect(applyAction(pending, 'reject').ok).toBe(false);
    expect(applyAction(pending, 'reject', { reason: '範圍太大，只要今年的' }).ok).toBe(true);
  });

  it('refuses a verdict that is not a reason', () => {
    // Measured: 「取消」 was accepted, then replayed verbatim into every redraft, and
    // the agent spent seven turns asking what it meant. Requiring *a* reason and
    // requiring a *usable* one are different checks; only the first one existed.
    const pending = task({ status: 'pending_approval', spec: 'x' });
    for (const verdict of ['取消', '不行', 'no']) {
      const out = applyAction(pending, 'reject', { reason: verdict });
      expect(out.ok).toBe(false);
      expect(out.ok === false && out.error).toMatch(/太短/);
    }
    expect(applyAction(pending, 'reject', { reason: '族群設定錯了，這是給 BNI 的' }).ok).toBe(true);
  });

  it('sends a rejected task back to draft, counting the round', () => {
    const pending = task({ status: 'pending_approval', spec: 'x' });
    const out = applyAction(pending, 'reject', { reason: '範圍太大，只要今年的' });
    expect(out).toEqual({
      ok: true,
      patch: { status: 'draft', rejectCount: 1, rejectReason: '範圍太大，只要今年的' },
    });
  });

  it('fails the task instead of looping once rejections hit the cap', () => {
    // Each redraft is a metered turn; "reject → redraft → reject" is exactly the
    // shape that bills forever. At the cap the disagreement is about the request.
    const pending = task({ status: 'pending_approval', spec: 'x', rejectCount: MAX_REJECTS - 1 });
    const out = applyAction(pending, 'reject', { reason: '還是不對，方向整個錯' });
    expect(out.ok).toBe(true);
    expect(out.ok === true && out.patch.status).toBe('failed');
    expect(out.ok === true && out.patch.error).toMatch(/退回/);
  });

  it('only lets a failed task be retried by an explicit action', () => {
    const failed = task({ status: 'failed', error: 'boom' });
    expect(applyAction(failed, 'approve').ok).toBe(false);
    const retried = applyAction(failed, 'retry');
    expect(retried).toEqual({ ok: true, patch: { status: 'draft', error: undefined } });
  });
});

describe('routing out of the backlog', () => {
  it('starts a request in the backlog, not in a drafting turn', () => {
    // Recording and starting are different acts. Conflating them means every note
    // taken spends a metered turn, and presumes an agent is the one who will do it —
    // which is not knowable when the request arrives.
    const t = task({ status: 'backlog' });
    expect(awaitsHuman(t)).toBeNull();
    expect(applyAction(t, 'approve').ok).toBe(false);
  });

  it('needs to know who, when routing to an agent', () => {
    const t = task({ status: 'backlog' });
    expect(applyAction(t, 'route_to_agent').ok).toBe(false);
    const out = applyAction(t, 'route_to_agent', { roleId: 'engineer' });
    expect(out).toEqual({ ok: true, patch: expect.objectContaining({ status: 'draft', roleId: 'engineer' }) });
  });

  it('sends hand-done work through the same review gate', () => {
    // The reason a phone call stays in the system at all is its result and its
    // feedback; routing it around the gate would throw both away.
    let t = task({ status: 'backlog' });
    t = { ...t, ...(applyAction(t, 'route_to_manual') as { patch: Partial<Task> }).patch } as Task;
    expect(t.status).toBe('manual');
    // Work in progress, not a pending decision — so it must not sit in the badge.
    expect(awaitsHuman(t)).toBeNull();

    t = { ...t, ...(applyAction(t, 'complete_manual') as { patch: Partial<Task> }).patch } as Task;
    expect(t.status).toBe('pending_review');
    expect(awaitsHuman(t)).toBe('review');
  });

  it('prunes anything unfinished, and nothing finished', () => {
    for (const status of ['backlog', 'manual', 'draft', 'failed'] as const) {
      expect(applyAction(task({ status }), 'drop').ok).toBe(true);
    }
    expect(applyAction(task({ status: 'archived' }), 'drop').ok).toBe(false);
    expect(applyAction(task({ status: 'running' }), 'drop').ok).toBe(false);
  });
});

describe('asking instead of failing', () => {
  it('treats a question as a way to end a turn, not as a failure', () => {
    // Measured: a drafting turn that ended by asking what a one-word rejection meant
    // was marked failed, and the agent then spent six turns fighting that state —
    // opening a second task, delegating to another role to "change the status", and
    // writing three spec files into the workspace instead.
    let t = task({ status: 'draft' });
    const out = applyAction(t, 'ask_user', { question: '「取消」是指整個任務作廢，還是這版 spec 作廢？' });
    expect(out.ok).toBe(true);
    t = { ...t, ...(out as { patch: Partial<Task> }).patch } as Task;
    expect(t.status).toBe('awaiting_input');
    expect(awaitsHuman(t)).toBe('input');
    // Remembered, not inferred on the way back: resuming into the wrong phase would
    // re-run drafting on an approved task.
    expect(t.questionFrom).toBe('draft');
  });

  it('resumes the phase that asked', () => {
    const fromRunning = task({ status: 'running' });
    const asked = { ...fromRunning, ...(applyAction(fromRunning, 'ask_user', { question: 'x' }) as { patch: Partial<Task> }).patch } as Task;
    expect(asked.questionFrom).toBe('running');
    const back = applyAction(asked, 'answer', { answer: '用 A 方案' });
    expect(back).toEqual({ ok: true, patch: { status: 'running', question: undefined } });
  });

  it('only lets the agent ask from a phase it actually runs in', () => {
    for (const status of ['backlog', 'pending_approval', 'archived', 'manual'] as const) {
      expect(applyAction(task({ status }), 'ask_user', { question: 'x' }).ok).toBe(false);
    }
  });

  it('refuses an empty question or an empty answer', () => {
    expect(applyAction(task({ status: 'draft' }), 'ask_user', { question: '  ' }).ok).toBe(false);
    expect(applyAction(task({ status: 'awaiting_input' }), 'answer', { answer: '' }).ok).toBe(false);
  });
});

describe('a refused transition tells the agent to stop', () => {
  it('says the state is not the agent\'s to change', () => {
    // The bare error was read as an obstacle to route around. It is not one.
    const text = describeRefusal('cannot submit_spec a task in "failed"');
    expect(text).toMatch(/不是你能繞過的/);
    expect(text).toMatch(/不要開一張新任務/);
    expect(text).toMatch(/不要委派給別的成員去「改任務狀態」/);
    // Names the wrong system by name: the delegate that was asked to "change the task
    // status" went off to eai-erp and reported back that the user should log into its
    // admin panel. None of that was true.
    expect(text).toMatch(/eai-erp/);
  });
});

describe('awaitsHuman', () => {
  it('reports the open gate for every state', () => {
    const cases: [TaskStatus, string | null][] = [
      // The badge counts decisions, not work — see the note in flow.ts.
      ['backlog', null],
      ['awaiting_input', 'input'],
      ['manual', null],
      ['dropped', null],
      ['draft', null],
      ['pending_approval', 'approval'],
      ['running', null],
      ['pending_review', 'review'],
      ['failed', 'failure'],
      ['archived', 'feedback'],
    ];
    for (const [status, gate] of cases) {
      expect(awaitsHuman(task({ status }))).toBe(gate);
    }
    // ...and an archived task that already got feedback is finished.
    expect(awaitsHuman(task({ status: 'archived', feedback: '很好' }))).toBeNull();
  });
});
