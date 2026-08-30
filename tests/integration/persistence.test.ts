import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { fakeLlm } from '../fakes/index.js';
import { clearWorkspace, loadStack } from '../helpers/stack.js';
import { SOLO_OWNER } from '../../src/owner.js';

/**
 * What a turn leaves on disk, and what the next turn does with it.
 *
 * `.sessions/<key>.json` is the transcript the UI lists and the loop replays. Its
 * shape is OpenAI `ChatCompletionMessageParam[]`, and the pi swap deliberately does
 * **not** migrate it (DESIGN §1) — so these assertions are also the check that no
 * pi-shaped message ever leaks into storage.
 */
describe('session persistence', () => {
  beforeEach(async () => {
    fakeLlm().reset();
    await clearWorkspace();
  });
  afterEach(async () => {
    await clearWorkspace();
  });

  it('saves the transcript without the system prompt', async () => {
    const { runTurn, ToolRegistry, loadSession } = await loadStack();
    fakeLlm().enqueue({ text: '回答' });

    await runTurn(new ToolRegistry(), { owner: SOLO_OWNER, sessionKey: 'p-1', text: '問題' });

    const saved = (await loadSession('p-1', SOLO_OWNER)) as any[];
    expect(saved.some((m) => m.role === 'system')).toBe(false);
    expect(saved[0]).toMatchObject({ role: 'user', content: '問題' });
    expect(saved.at(-1)).toMatchObject({ role: 'assistant', content: '回答' });
  });

  it('replays saved history into the next turn', async () => {
    const { runTurn, ToolRegistry } = await loadStack();
    fakeLlm().enqueue({ text: '第一次' }, { text: '第二次' });

    await runTurn(new ToolRegistry(), { owner: SOLO_OWNER, sessionKey: 'p-2', text: '一' });
    await runTurn(new ToolRegistry(), { owner: SOLO_OWNER, sessionKey: 'p-2', text: '二' });

    const second = fakeLlm().requests[1].body.messages;
    expect(second[0].role).toBe('system');
    expect(second.slice(1)).toMatchObject([
      { role: 'user', content: '一' },
      { role: 'assistant', content: '第一次' },
      { role: 'user', content: '二' },
    ]);
  });

  it('keeps every tool_call paired with its result in the saved transcript', async () => {
    // An unpaired tool_call poisons every later turn on the session — the provider
    // rejects the history outright.
    const { runTurn, ToolRegistry, loadSession } = await loadStack();
    const registry = new ToolRegistry();
    registry.register({
      name: 'read_file',
      description: 'stub',
      parameters: { type: 'object', properties: {} },
      async run() {
        return 'ok';
      },
    });

    fakeLlm().enqueue(
      { kind: 'toolCalls', toolCalls: [{ id: 'c1', name: 'read_file', args: {} }, { id: 'c2', name: 'read_file', args: {} }] },
      { text: 'done' },
    );

    await runTurn(registry, { owner: SOLO_OWNER, sessionKey: 'p-3', text: 'go' });

    const saved = (await loadSession('p-3', SOLO_OWNER)) as any[];
    const callIds = saved.flatMap((m) => (m.role === 'assistant' ? (m.tool_calls ?? []).map((t: any) => t.id) : []));
    const resultIds = saved.filter((m) => m.role === 'tool').map((m) => m.tool_call_id);
    expect(callIds.sort()).toEqual(resultIds.sort());
  });

  it('still saves the transcript when the turn dies mid-flight', async () => {
    const { runTurn, ToolRegistry, loadSession } = await loadStack();
    const registry = new ToolRegistry();
    registry.register({
      name: 'read_file',
      description: 'stub',
      parameters: { type: 'object', properties: {} },
      async run() {
        return 'partial work';
      },
    });

    fakeLlm().enqueue(
      { kind: 'toolCalls', toolCalls: [{ id: 'c1', name: 'read_file', args: {} }] },
      { kind: 'raw', status: 200, body: { error: { message: 'died' } } },
    );

    const out = await runTurn(registry, { owner: SOLO_OWNER, sessionKey: 'p-4', text: 'go' });

    expect(out).toMatch(/^\[agent error\]/);
    const saved = (await loadSession('p-4', SOLO_OWNER)) as any[];
    expect(saved.some((m) => m.role === 'tool' && m.content === 'partial work')).toBe(true);
  });

  it('isolates sessions from each other', async () => {
    const { runTurn, ToolRegistry, loadSession } = await loadStack();
    fakeLlm().enqueue({ text: 'a' }, { text: 'b' });

    await runTurn(new ToolRegistry(), { owner: SOLO_OWNER, sessionKey: 'p-a', text: 'to a' });
    await runTurn(new ToolRegistry(), { owner: SOLO_OWNER, sessionKey: 'p-b', text: 'to b' });

    const a = (await loadSession('p-a', SOLO_OWNER)) as any[];
    const b = (await loadSession('p-b', SOLO_OWNER)) as any[];
    expect(a.map((m) => m.content)).toContain('to a');
    expect(a.map((m) => m.content)).not.toContain('to b');
    expect(b.map((m) => m.content)).toContain('to b');
  });
});
