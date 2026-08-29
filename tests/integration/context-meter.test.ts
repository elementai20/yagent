import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { fakeLlm } from '../fakes/index.js';
import { captureEvents, clearWorkspace, loadStack } from '../helpers/stack.js';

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

    await runTurn(new ToolRegistry(), { sessionKey: 'cm-1', text: 'go' });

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

    await runTurn(registry, { sessionKey: 'cm-2', text: 'go' });

    const updates = cap.ofType('context:update');
    expect(updates.map((u) => u.promptTokens)).toEqual([100, 900]);
    expect(updates.map((u) => u.iteration)).toEqual([1, 2]);
    cap.stop();
  });

  it('persists the last reading so a page reload is not blank', async () => {
    const { runTurn, ToolRegistry, readContextState } = await loadStack();
    fakeLlm().enqueue({ text: 'x', usage: { prompt_tokens: 777, completion_tokens: 3 } });

    await runTurn(new ToolRegistry(), { sessionKey: 'cm-3', text: 'go' });

    const state = await readContextState('cm-3');
    expect(state).toMatchObject({ sessionKey: 'cm-3', promptTokens: 777, model: 'test/model-a' });
  });
});

describe('context window resolution', () => {
  it('honours the explicit override above everything else', async () => {
    await loadStack({ MODEL_CONTEXT_TOKENS: '123456' });
    const { getContextWindow } = await import('../../src/context/window.js');
    expect(await getContextWindow('anything/at-all')).toBe(123456);
  });

  it('falls back to the built-in table for known ids when nothing else answers', async () => {
    // A non-OpenRouter base URL, so nothing reaches for a remote catalog.
    await loadStack({ MODEL_CONTEXT_TOKENS: '0', OPENAI_BASE_URL: 'http://127.0.0.1:1/v1' });
    const { getContextWindow } = await import('../../src/context/window.js');
    expect(await getContextWindow('gpt-4o-mini')).toBe(128000);
    expect(await getContextWindow('gpt-5-something')).toBe(400000);
  });

  it('returns undefined rather than inventing a denominator', async () => {
    await loadStack({ MODEL_CONTEXT_TOKENS: '0', OPENAI_BASE_URL: 'http://127.0.0.1:1/v1' });
    const { getContextWindow } = await import('../../src/context/window.js');
    expect(await getContextWindow('some/unknown-model')).toBeUndefined();
  });
});
