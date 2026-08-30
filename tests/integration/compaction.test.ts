import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { fakeLlm } from '../fakes/index.js';
import { captureEvents, clearWorkspace, loadStack } from '../helpers/stack.js';
import { SOLO_OWNER } from '../../src/owner.js';

/**
 * History compaction — the half of the context meter that acts.
 *
 * The invariant under test is the pairing one: every `tool` message needs the
 * `assistant` that issued its call. A cut in the wrong place poisons the session
 * permanently, and it is silent until the next provider call rejects the history.
 */

type Msg = { role: string; content?: any; tool_calls?: any[]; tool_call_id?: string };

/** `pairs` groups of (assistant-with-tool_call, tool-result), preceded by a user turn. */
function transcript(pairs: number): Msg[] {
  const out: Msg[] = [{ role: 'user', content: '原始請求：把 A 改成 B' }];
  for (let i = 0; i < pairs; i++) {
    out.push({
      role: 'assistant',
      content: null,
      tool_calls: [{ id: `c${i}`, type: 'function', function: { name: 'read_file', arguments: '{}' } }],
    });
    out.push({ role: 'tool', tool_call_id: `c${i}`, content: `結果 ${i}` });
  }
  return out;
}

describe('compactHistory', () => {
  beforeEach(async () => {
    fakeLlm().reset();
    await clearWorkspace();
  });
  afterEach(async () => {
    await clearWorkspace();
  });

  it('does nothing when there is too little history to be worth it', async () => {
    await loadStack();
    const { compactHistory } = await import('../../src/context/compact.js');

    const outcome = await compactHistory({
      messages: [{ role: 'system', content: 'sys' } as any, ...(transcript(2) as any)],
      sessionKey: 'cp-1',
      channelName: 'test',
      ownerSub: 'solo',
    });

    expect(outcome.messages).toBeNull();
    expect(outcome.removed).toBe(0);
    expect(fakeLlm().requests).toHaveLength(0); // and it costs nothing
  });

  it('replaces the oldest stretch with one summary and keeps the recent tail', async () => {
    await loadStack();
    const { compactHistory } = await import('../../src/context/compact.js');
    fakeLlm().enqueue({ text: '摘要：使用者要把 A 改成 B，已經讀過 20 個檔案。' });

    const messages = [{ role: 'system', content: 'sys' } as any, ...(transcript(15) as any)];
    const outcome = await compactHistory({ messages, sessionKey: 'cp-2', channelName: 'test', ownerSub: 'solo' });

    expect(outcome.messages).not.toBeNull();
    expect(outcome.removed).toBeGreaterThan(0);
    expect(outcome.messages!.length).toBeLessThan(messages.length);
    expect(outcome.messages![0]).toMatchObject({ role: 'system' });
    expect(JSON.stringify(outcome.messages![1])).toContain('摘要');
  });

  it('never leaves a tool message without the assistant that called it', async () => {
    await loadStack();
    const { compactHistory } = await import('../../src/context/compact.js');
    fakeLlm().enqueue({ text: '摘要' });

    const messages = [{ role: 'system', content: 'sys' } as any, ...(transcript(15) as any)];
    const outcome = await compactHistory({ messages, sessionKey: 'cp-3', channelName: 'test', ownerSub: 'solo' });

    // Walk the kept tail: a tool message may only follow an assistant that called it.
    const kept = outcome.messages!.slice(2) as Msg[];
    const open = new Set<string>();
    for (const m of kept) {
      if (m.role === 'assistant') for (const tc of m.tool_calls ?? []) open.add(tc.id);
      if (m.role === 'tool') {
        expect(open.has(m.tool_call_id!), `orphan tool result ${m.tool_call_id}`).toBe(true);
      }
    }
    expect(kept[0].role === 'user' || kept[0].role === 'assistant').toBe(true);
  });

  /**
   * Compaction has to survive the shape a chat actually has: many short turns, each
   * one a single iteration.
   *
   * The trigger lives at the top of a loop iteration, which is the only point where
   * the history is provably consistent. But the reading it tests — how full the window
   * was on the last call — used to be a per-turn local that started `undefined`, so on
   * iteration 1 the condition could not be true. A turn that answers in one iteration
   * has no iteration 2. So a session that grows by short turns never compacted at all,
   * however full it got, and just died when the provider refused.
   *
   * The reading survives the turn on disk (`.context/<key>.json`) because the meter
   * already persists it for the UI. Seeding from there is what makes this pass.
   */
  it('compacts across turns, not only inside one long turn', async () => {
    const { runTurn, bus, ToolRegistry } = await loadStack({
      MODEL_CONTEXT_TOKENS: '10000',
      COMPACT_AT_PCT: '0.5',
    });
    const cap = captureEvents(bus);

    // Twelve single-iteration turns: no turn ever reaches an iteration 2, and each one
    // reports a window that is already 80% full.
    for (let i = 0; i < 12; i++) {
      fakeLlm().enqueue({ text: `回答 ${i}`, usage: { prompt_tokens: 8000, completion_tokens: 50 } });
    }
    // The summary the compaction call itself will produce.
    fakeLlm().enqueue({ text: '先前做過的事：回答了一串問題。' });

    for (let i = 0; i < 12; i++) {
      await runTurn(new ToolRegistry(), { owner: SOLO_OWNER, sessionKey: 'cp-turns', text: `第 ${i} 個問題` });
    }

    expect(cap.ofType('context:compact').length).toBeGreaterThan(0);
    cap.stop();
  });

  it('does not judge this turn against the window of a model it is not using', async () => {
    // The reading carries across turns; the denominator must not. A session whose last
    // turn ran the vision model (524288) would otherwise measure a 204800-window model
    // against the bigger number and skip a compaction it needed.
    const { runTurn, bus, ToolRegistry, readContextState } = await loadStack({
      MODEL_CONTEXT_TOKENS: '10000',
      COMPACT_AT_PCT: '0.5',
    });

    for (let i = 0; i < 12; i++) {
      fakeLlm().enqueue({ text: `回答 ${i}`, usage: { prompt_tokens: 8000, completion_tokens: 50 } });
    }
    for (let i = 0; i < 12; i++) {
      await runTurn(new ToolRegistry(), { owner: SOLO_OWNER, sessionKey: 'cp-model', text: `第 ${i} 個問題` });
    }
    expect((await readContextState('cp-model', SOLO_OWNER))!.model).toBe('test/model-a');

    // Same session, different model: the carried reading must be ignored, so the first
    // iteration has nothing to judge against and does not compact on stale numbers.
    const cap = captureEvents(bus);
    fakeLlm().enqueue({ text: 'ok', usage: { prompt_tokens: 10, completion_tokens: 5 } });
    await runTurn(new ToolRegistry(), { owner: SOLO_OWNER, sessionKey: 'cp-model', text: '換一個模型', model: 'test/model-b' });

    expect(cap.ofType('context:compact')).toHaveLength(0);
    cap.stop();
  });

  it('keeps the full history when the summariser call fails', async () => {
    // Losing the transcript is worse than an oversized one.
    await loadStack();
    const { compactHistory } = await import('../../src/context/compact.js');
    fakeLlm().enqueue({ kind: 'raw', status: 200, body: { error: { message: 'summariser died' } } });

    const outcome = await compactHistory({
      messages: [{ role: 'system', content: 'sys' } as any, ...(transcript(15) as any)],
      sessionKey: 'cp-4',
      channelName: 'test',
      ownerSub: 'solo',
    });

    expect(outcome.messages).toBeNull();
  });

  it('meters the summariser call like any other spend', async () => {
    await loadStack();
    const { compactHistory } = await import('../../src/context/compact.js');
    const { readUsage } = await import('../../src/usage/ledger.js');
    fakeLlm().enqueue({ text: '摘要', usage: { prompt_tokens: 5000, completion_tokens: 100 } });

    await compactHistory({
      messages: [{ role: 'system', content: 'sys' } as any, ...(transcript(15) as any)],
      sessionKey: 'cp-5',
      channelName: 'test',
      ownerSub: 'solo',
    });

    const ledger = await readUsage(0);
    expect(ledger).toHaveLength(1);
    expect(ledger[0].inputTokens).toBe(5000);
  });
});

describe('the loop compacts when the window fills', () => {
  beforeEach(async () => {
    fakeLlm().reset();
    await clearWorkspace();
  });

  it('compacts at the top of an iteration once past COMPACT_AT_PCT', async () => {
    const { runTurn, bus, ToolRegistry } = await loadStack({
      MODEL_CONTEXT_TOKENS: '1000',
      COMPACT_AT_PCT: '0.7',
      MAX_ITERATIONS: '4',
    });
    const { saveSession } = await import('../../src/session.js');
    await saveSession('cp-loop', transcript(15), SOLO_OWNER);

    const registry = new ToolRegistry();
    registry.register({
      name: 'read_file',
      description: 'stub',
      parameters: { type: 'object', properties: {} },
      async run() {
        return 'ok';
      },
    });
    const cap = captureEvents(bus);

    fakeLlm().enqueue(
      // Iteration 1: fills the window to 90%.
      { kind: 'toolCalls', toolCalls: [{ name: 'read_file', args: {} }], usage: { prompt_tokens: 900, completion_tokens: 10 } },
      // The summariser call compaction makes at the top of iteration 2.
      { text: '摘要：先前讀過很多檔案' },
      // Iteration 2 proper.
      { text: '結論' },
    );

    const out = await runTurn(registry, { owner: SOLO_OWNER, sessionKey: 'cp-loop', text: '繼續' });

    expect(out).toBe('結論');
    const compacted = cap.ofType('context:compact');
    expect(compacted).toHaveLength(1);
    expect(compacted[0].removed).toBeGreaterThan(0);
    expect(compacted[0].after).toBeLessThan(compacted[0].before);

    // The post-compaction call must carry the summary and be shorter than the pre one.
    const [first, , third] = fakeLlm().requests;
    expect(third.body.messages.length).toBeLessThan(first.body.messages.length);
    expect(JSON.stringify(third.body.messages)).toContain('摘要');
    cap.stop();
  });

  it('does not compact while the window is comfortable', async () => {
    const { runTurn, bus, ToolRegistry } = await loadStack({ MODEL_CONTEXT_TOKENS: '1000', COMPACT_AT_PCT: '0.7' });
    const { saveSession } = await import('../../src/session.js');
    await saveSession('cp-loop-2', transcript(15), SOLO_OWNER);

    const registry = new ToolRegistry();
    registry.register({
      name: 'read_file',
      description: 'stub',
      parameters: { type: 'object', properties: {} },
      async run() {
        return 'ok';
      },
    });
    const cap = captureEvents(bus);

    fakeLlm().enqueue(
      { kind: 'toolCalls', toolCalls: [{ name: 'read_file', args: {} }], usage: { prompt_tokens: 100, completion_tokens: 10 } },
      { text: '結論' },
    );

    await runTurn(registry, { owner: SOLO_OWNER, sessionKey: 'cp-loop-2', text: '繼續' });

    expect(cap.ofType('context:compact')).toHaveLength(0);
    cap.stop();
  });
});
