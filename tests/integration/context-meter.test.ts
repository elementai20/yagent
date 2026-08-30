import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { fakeLlm } from '../fakes/index.js';
import { captureEvents, clearWorkspace, loadStack } from '../helpers/stack.js';
import { SOLO_OWNER } from '../../src/owner.js';

/**
 * The context meter: how full the window was on the last call.
 *
 * There is no tokenizer here — `usage.prompt_tokens` *is* the reading. After the pi
 * swap the number arrives as `usage.input` and the denominator comes from pi's model
 * catalog instead of OpenRouter's `/api/v1/models` (DESIGN §6 D6). The reading itself,
 * the emitted event and the persisted file must not change.
 */
describe('context meter', () => {
  beforeEach(async () => {
    fakeLlm().reset();
    await clearWorkspace();
  });
  afterEach(async () => {
    await clearWorkspace();
  });

  it('reports the prompt tokens of each call against the model window', async () => {
    const { runTurn, bus, ToolRegistry } = await loadStack({ MODEL_CONTEXT_TOKENS: '200000' });
    const cap = captureEvents(bus);
    fakeLlm().enqueue({ text: 'x', usage: { prompt_tokens: 4321, completion_tokens: 12 } });

    await runTurn(new ToolRegistry(), { owner: SOLO_OWNER, sessionKey: 'cm-1', text: 'go' });

    const [update] = cap.ofType('context:update');
    expect(update).toMatchObject({
      sessionKey: 'cm-1',
      contextWindow: 200000,
      promptTokens: 4321,
      completionTokens: 12,
      totalTokens: 4333,
      iteration: 1,
    });
    cap.stop();
  });

  it('emits a reading for every iteration so a long turn visibly fills the bar', async () => {
    const { runTurn, bus, ToolRegistry } = await loadStack();
    const registry = new ToolRegistry();
    registry.register({
      name: 'read_file',
      description: 'stub',
      parameters: { type: 'object', properties: {} },
      async run() {
        return 'more';
      },
    });
    const cap = captureEvents(bus);

    fakeLlm().enqueue(
      { kind: 'toolCalls', toolCalls: [{ name: 'read_file', args: {} }], usage: { prompt_tokens: 100, completion_tokens: 5 } },
      { text: 'done', usage: { prompt_tokens: 900, completion_tokens: 5 } },
    );

    await runTurn(registry, { owner: SOLO_OWNER, sessionKey: 'cm-2', text: 'go' });

    const updates = cap.ofType('context:update');
    expect(updates.map((u) => u.promptTokens)).toEqual([100, 900]);
    expect(updates.map((u) => u.iteration)).toEqual([1, 2]);
    cap.stop();
  });

  it('persists the last reading so a page reload is not blank', async () => {
    const { runTurn, ToolRegistry, readContextState } = await loadStack();
    fakeLlm().enqueue({ text: 'x', usage: { prompt_tokens: 777, completion_tokens: 3 } });

    await runTurn(new ToolRegistry(), { owner: SOLO_OWNER, sessionKey: 'cm-3', text: 'go' });

    const state = await readContextState('cm-3', SOLO_OWNER);
    expect(state).toMatchObject({ sessionKey: 'cm-3', promptTokens: 777, model: 'test/model-a' });
  });
});

/**
 * Where the denominator comes from.
 *
 * These three used to test `context/window.ts`'s `getContextWindow()` — env override,
 * then a live 6-hourly fetch of openrouter.ai's model list, then a hand-maintained
 * regex table. All of it is gone (DESIGN §6 D6): pi's `Model` carries `contextWindow`,
 * so the answer is built in `llm/providers.ts` and rides back on every `LlmResult`.
 * The rules being tested are the same three; only the module changed.
 */
describe('context window resolution', () => {
  it('honours the explicit override above everything else', async () => {
    await loadStack({ MODEL_CONTEXT_TOKENS: '123456' });
    const { modelFor } = await import('../../src/llm/providers.js');
    expect(modelFor('anything/at-all').contextWindow).toBe(123456);
  });

  it("reads a known model's window out of the catalog with nothing configured", async () => {
    await loadStack({ MODEL_CONTEXT_TOKENS: '0', OPENAI_BASE_URL: 'http://127.0.0.1:1/v1' });
    const { modelFor } = await import('../../src/llm/providers.js');
    // Bare OpenAI ids and namespaced OpenRouter ones both resolve, whatever the base
    // URL says — the two catalogs' keys don't collide, so both are consulted.
    expect(modelFor('gpt-4o-mini').contextWindow).toBe(128000);
    expect(modelFor('gpt-5').contextWindow).toBe(400000);
    // The model this stack actually runs. The old built-in table never knew it; the
    // live fetch did, and this is what replaced that fetch.
    expect(modelFor('minimax/minimax-m3').contextWindow).toBe(524288);
  });

  it('leaves the window unset rather than inventing a denominator', async () => {
    // ⚠️ Narrower than the old regex table on purpose: lookup is by exact id now, so
    // `gpt-5-something` no longer inherits `gpt-5`'s window. A guessed denominator is
    // a silently wrong percentage; `MODEL_CONTEXT_TOKENS` is the answer for an id no
    // catalog knows.
    const { runTurn, bus, ToolRegistry } = await loadStack({ MODEL_CONTEXT_TOKENS: '0' });
    const cap = captureEvents(bus);
    fakeLlm().enqueue({ text: 'x', usage: { prompt_tokens: 50, completion_tokens: 5 } });

    await runTurn(new ToolRegistry(), { owner: SOLO_OWNER, sessionKey: 'cm-4', text: 'go', model: 'some/unknown-model' });

    const [update] = cap.ofType('context:update');
    // The reading still happens — tokens with no bar, not a missing meter.
    expect(update.promptTokens).toBe(50);
    expect(update.contextWindow).toBeUndefined();
    cap.stop();
  });
});
