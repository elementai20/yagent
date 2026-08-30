import { describe, expect, it } from 'vitest';
import { applyAction, awaitsHuman, MAX_REJECTS } from '../../src/tasks/flow.js';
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
    expect(applyAction(pending, 'reject', { reason: '範圍太大' }).ok).toBe(true);
  });

  it('sends a rejected task back to draft, counting the round', () => {
    const pending = task({ status: 'pending_approval', spec: 'x' });
    const out = applyAction(pending, 'reject', { reason: '範圍太大' });
    expect(out).toEqual({
      ok: true,
      patch: { status: 'draft', rejectCount: 1, rejectReason: '範圍太大' },
    });
  });

  it('fails the task instead of looping once rejections hit the cap', () => {
    // Each redraft is a metered turn; "reject → redraft → reject" is exactly the
    // shape that bills forever. At the cap the disagreement is about the request.
    const pending = task({ status: 'pending_approval', spec: 'x', rejectCount: MAX_REJECTS - 1 });
    const out = applyAction(pending, 'reject', { reason: '還是不對' });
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

describe('awaitsHuman', () => {
  it('reports the open gate for every state', () => {
    const cases: [TaskStatus, string | null][] = [
      // The badge counts decisions, not work — see the note in flow.ts.
      ['backlog', null],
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
