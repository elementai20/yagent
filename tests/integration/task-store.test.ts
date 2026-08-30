import { describe, expect, it } from 'vitest';
import { createLocalTaskStore } from '../../src/tasks/local.js';
import type { Owner } from '../../src/tasks/types.js';

/**
 * The `local` backend's one structural claim: tasks are laid out per owner from the
 * first commit, so the multi-user version of this subsystem is a filter and not a
 * migration. That is only true if one owner genuinely cannot see or touch another's
 * tasks *through the store itself* — not merely because the API layer remembers to
 * check. This asserts the former.
 */
describe('local task store', () => {
  const store = createLocalTaskStore();
  const yale: Owner = { sub: 'owner-yale' };
  const other: Owner = { sub: 'owner-other' };

  it('keeps each owner\'s tasks invisible to the other', async () => {
    const mine = await store.create({ title: '我的任務', content: '需求 A' }, yale);
    await store.create({ title: '別人的任務', content: '需求 B' }, other);

    expect((await store.list({}, yale)).map((t) => t.title)).toEqual(['我的任務']);
    expect((await store.list({}, other)).map((t) => t.title)).toEqual(['別人的任務']);

    // Knowing the id is not enough — the path itself is scoped.
    expect(await store.get(mine.id, other)).toBeNull();
    expect(await store.update(mine.id, { status: 'archived' }, other)).toBeNull();
    expect((await store.get(mine.id, yale))?.status).toBe('backlog');
  });

  it('refuses an owner id it would have to mangle, rather than mangling it', async () => {
    // Sanitizing is lossy, so two subs differing only in a stripped character would
    // collapse into one directory and share tasks. On the isolation boundary that is
    // worse than a hard failure, so this rejects instead of cleaning.
    await expect(store.create({ title: 'x', content: 'y' }, { sub: '' })).rejects.toThrow(/refusing owner\.sub/);
    await expect(store.create({ title: 'x', content: 'y' }, { sub: '../..' })).rejects.toThrow(/refusing owner\.sub/);
  });

  it('clears a field when a patch sets it to undefined', async () => {
    // flow.ts drops a stale rejectReason/error this way; a spread-and-filter update
    // would silently keep the old value and show a fixed task as still-rejected.
    const t = await store.create({ title: 'x', content: 'y' }, yale);
    await store.update(t.id, { rejectReason: '太大', error: 'boom' }, yale);
    const cleared = await store.update(t.id, { rejectReason: undefined, error: undefined }, yale);
    expect(cleared?.rejectReason).toBeUndefined();
    expect(cleared?.error).toBeUndefined();
  });

  it('stores results as their own collection, scoped to the owner', async () => {
    const t = await store.create({ title: '有成果的任務', content: 'z' }, yale);
    const r1 = await store.addResult(t.id, { title: '報告', kind: 'report', body: '內文' }, yale);
    await store.addResult(t.id, { title: '連結', kind: 'link', url: 'https://example.com' }, yale);

    expect(await store.listResults(t.id, yale)).toHaveLength(2);
    expect(await store.listResults(t.id, other)).toHaveLength(0);

    // The review gate edits a deliverable in place and records that a human did it.
    const edited = await store.updateResult(t.id, r1.id, { body: '改過的內文', editedByHuman: true }, yale);
    expect(edited?.body).toBe('改過的內文');
    expect(edited?.editedByHuman).toBe(true);
  });

  it('filters to the tasks a person still owes an answer on', async () => {
    const fresh: Owner = { sub: 'owner-filter' };
    const a = await store.create({ title: '等審核', content: 'a' }, fresh);
    await store.update(a.id, { status: 'pending_approval', spec: 's' }, fresh);
    await store.create({ title: '還在草稿', content: 'b' }, fresh);

    const waiting = await store.list({ awaitingHuman: true }, fresh);
    expect(waiting.map((t) => t.title)).toEqual(['等審核']);
  });
});

/**
 * Regression from the first real-model run: the model answered `kind: "REPORT"` even
 * though the tool schema declares lowercase, almost certainly carrying over the ERP
 * tools' uppercase enums. Nothing rejected it, so a value outside the declared union
 * reached disk and any consumer switching on `kind` would have missed it silently.
 */
describe('add_task_result — kind coming off a model', () => {
  it('folds a case-mismatched kind back onto the enum instead of storing it raw', async () => {
    const { addTaskResultTool } = await import('../../src/tools/tasks.js');
    const store = createLocalTaskStore();
    const owner: Owner = { sub: 'owner-kind' };
    const t = await store.create({ title: 'k', content: 'k' }, owner);
    const ctx = { sessionKey: 's', workspaceDir: '.', channel: 'test', owner };

    await addTaskResultTool.run({ taskId: t.id, title: '報告', kind: 'REPORT' }, ctx);
    await addTaskResultTool.run({ taskId: t.id, title: '不認識的種類', kind: 'diagram' }, ctx);

    const kinds = (await store.listResults(t.id, owner)).map((r) => r.kind);
    expect(kinds).toEqual(['report', 'note']);
  });
});
