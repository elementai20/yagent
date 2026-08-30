import { beforeEach, describe, expect, it } from 'vitest';
import { fakeLlm } from '../fakes/index.js';
import { loadStack } from '../helpers/stack.js';
import { SOLO_OWNER } from '../../src/owner.js';

/**
 * What `src/llm.ts` puts **on the wire**, and what it makes of what comes back.
 *
 * The request-side assertions here are contract-stable: whatever client library sits
 * inside `llm.ts`, an OpenAI-compatible endpoint must still receive tools in this
 * shape, `stream_options.include_usage` when streaming, and OpenRouter's `provider`
 * routing block when a pin is configured. Those must pass before and after the swap.
 *
 * The response-side assertions are the exception in this suite, and the only ones that
 * changed in the pi swap: `complete()` now returns a normalized `LlmResult`
 * (`res.message`, `res.usage.inputTokens`) instead of a raw `ChatCompletion` — see
 * DESIGN-new-core-pi.md §5. Nothing in `tests/integration/` changed.
 */

const TOOLS = [
  {
    type: 'function' as const,
    function: {
      name: 'read_file',
      description: 'Read a file',
      parameters: {
        type: 'object',
        properties: { path: { type: 'string', description: 'Path' } },
        required: ['path'],
      },
    },
  },
];

describe('llm.ts — request contract', () => {
  beforeEach(() => fakeLlm().reset());

  it('sends model, messages and tools in OpenAI shape', async () => {
    const { llm } = await loadStack();
    fakeLlm().enqueue({ text: 'hi' });

    await llm.complete([{ role: 'user', content: 'hello' }], TOOLS, 'test/model-a');

    const body = fakeLlm().lastRequest()!.body;
    expect(body.model).toBe('test/model-a');
    expect(body.messages).toEqual([{ role: 'user', content: 'hello' }]);
    expect(body.tools).toHaveLength(1);
    expect(body.tools[0].function.name).toBe('read_file');
    // The JSON Schema must arrive intact — this is what the model actually reads.
    expect(body.tools[0].function.parameters).toEqual(TOOLS[0].function.parameters);
    expect(body.tool_choice).toBe('auto');
  });

  it('omits tools entirely when the caller passes none', async () => {
    const { llm } = await loadStack();
    fakeLlm().enqueue({ text: 'hi' });

    await llm.complete([{ role: 'user', content: 'hello' }], []);

    const body = fakeLlm().lastRequest()!.body;
    expect(body.tools).toBeUndefined();
    expect(body.tool_choice).toBeUndefined();
  });

  it('requests usage in the stream, or the ledger and the meter go blind', async () => {
    const { llm } = await loadStack();
    fakeLlm().enqueue({ text: 'streamed' });

    await llm.completeStreaming([{ role: 'user', content: 'hi' }], [], 'test/model-a');

    const body = fakeLlm().lastRequest()!.body;
    expect(body.stream).toBe(true);
    expect(body.stream_options).toEqual({ include_usage: true });
  });

  it('pins the OpenRouter upstream per model, not globally', async () => {
    const { llm } = await loadStack({
      OPENROUTER_PROVIDER_ONLY: 'test/model-a:DeepInfra,test/model-a:CoreWeave',
    });
    fakeLlm().enqueue({ text: 'a' }, { text: 'b' });

    await llm.complete([{ role: 'user', content: 'x' }], [], 'test/model-a');
    expect(fakeLlm().lastRequest()!.body.provider).toEqual({ only: ['DeepInfra', 'CoreWeave'] });

    // A model with no entry of its own must NOT inherit another model's pin: DeepInfra
    // serves some models and not others, and a wrong pin 404s the whole turn.
    await llm.complete([{ role: 'user', content: 'x' }], [], 'test/model-b');
    expect(fakeLlm().lastRequest()!.body.provider).toBeUndefined();
  });

  it('applies a bare pin as the default for models without their own entry', async () => {
    const { llm } = await loadStack({ OPENROUTER_PROVIDER_ONLY: 'DeepInfra' });
    fakeLlm().enqueue({ text: 'a' });

    await llm.complete([{ role: 'user', content: 'x' }], [], 'test/model-b');

    expect(fakeLlm().lastRequest()!.body.provider).toEqual({ only: ['DeepInfra'] });
  });

  it('sends no routing block when nothing is pinned', async () => {
    const { llm } = await loadStack({ OPENROUTER_PROVIDER_ONLY: '' });
    fakeLlm().enqueue({ text: 'a' });

    await llm.complete([{ role: 'user', content: 'x' }], [], 'test/model-a');

    expect(fakeLlm().lastRequest()!.body.provider).toBeUndefined();
  });
});

describe('llm.ts — response handling', () => {
  beforeEach(() => fakeLlm().reset());

  it('returns the assistant message and usage from a non-streaming call', async () => {
    const { llm } = await loadStack();
    fakeLlm().enqueue({
      text: 'the answer',
      usage: { prompt_tokens: 321, completion_tokens: 45, prompt_tokens_details: { cached_tokens: 100 } },
      upstream: 'DeepInfra',
    });

    const res = await llm.complete([{ role: 'user', content: 'q' }], []);

    expect(res.message.content).toBe('the answer');
    // `inputTokens` is `prompt_tokens`, cache hits included. pi reports the two
    // separately (input 221 + cacheRead 100) and the adapter puts them back together;
    // using its `input` unchanged would under-report the ledger and the meter alike.
    expect(res.usage!.inputTokens).toBe(321);
    expect(res.usage!.outputTokens).toBe(45);
    expect(res.usage!.cachedInputTokens).toBe(100);
  });

  it('streams text deltas in order and assembles the full content', async () => {
    const { llm } = await loadStack();
    fakeLlm().enqueue({ text: 'abcdefghi' });

    const deltas: string[] = [];
    const res = await llm.completeStreaming([{ role: 'user', content: 'q' }], [], undefined, (d) => deltas.push(d));

    expect(deltas.length).toBeGreaterThan(1);
    expect(deltas.join('')).toBe('abcdefghi');
    expect(res.message.content).toBe('abcdefghi');
  });

  it('reassembles a tool call split across chunks, where only the first carries id and name', async () => {
    const { llm } = await loadStack();
    fakeLlm().enqueue({
      kind: 'toolCalls',
      toolCalls: [
        { id: 'call_a', name: 'read_file', args: { path: 'notes/長路徑-中文.md' } },
        { id: 'call_b', name: 'list_files', args: { dir: '.' } },
      ],
    });

    const res = await llm.completeStreaming([{ role: 'user', content: 'q' }], TOOLS);

    const calls = res.message.tool_calls!;
    expect(calls).toHaveLength(2);
    expect(calls[0].id).toBe('call_a');
    expect(calls[0].function.name).toBe('read_file');
    expect(JSON.parse(calls[0].function.arguments)).toEqual({ path: 'notes/長路徑-中文.md' });
    expect(calls[1].id).toBe('call_b');
    expect(JSON.parse(calls[1].function.arguments)).toEqual({ dir: '.' });
  });

  it('carries the serving upstream onto a streamed response', async () => {
    const { llm } = await loadStack();
    fakeLlm().enqueue({ text: 'x', upstream: 'Together' });

    const res = await llm.completeStreaming([{ role: 'user', content: 'q' }], []);

    expect(res.usage!.upstream).toBe('Together');
  });

  it('reports usage on a streamed response', async () => {
    const { llm } = await loadStack();
    fakeLlm().enqueue({ text: 'x', usage: { prompt_tokens: 11, completion_tokens: 22 } });

    const res = await llm.completeStreaming([{ role: 'user', content: 'q' }], []);

    expect(res.usage!.inputTokens).toBe(11);
    expect(res.usage!.outputTokens).toBe(22);
  });

  it('turns an HTTP 200 with an error body and no choices into a real error', async () => {
    // How OpenRouter reports an upstream failure. Without a guard this is a bare
    // TypeError from reading `.choices[0]` of undefined, far from the cause.
    const { llm } = await loadStack();
    fakeLlm().enqueue({ kind: 'raw', status: 200, body: { error: { message: 'upstream is down', code: 502 } } });

    await expect(llm.complete([{ role: 'user', content: 'q' }], [])).rejects.toThrow(/upstream is down/i);
  });
});

describe('llm.ts — mid-stream upstream failure', () => {
  beforeEach(() => fakeLlm().reset());

  /**
   * A gateway that already answered 200 and *then* hit an upstream failure reports it
   * inside the SSE stream: `data: {"error": ...}`, no `finish_reason`, no `[DONE]`.
   *
   * Swallowing that would end the turn with an empty reply and no usage, which reads
   * to the user as "the agent said nothing" rather than "the provider failed". Both
   * the current reassembler and pi's StreamFn contract turn it into a real error —
   * this pins that they agree.
   */
  it('surfaces an error that arrives inside the stream', async () => {
    const { llm } = await loadStack();
    fakeLlm().enqueue({ kind: 'streamError', message: 'Provider returned error: upstream is down' });

    await expect(llm.completeStreaming([{ role: 'user', content: 'q' }], [])).rejects.toThrow(
      /upstream is down/i,
    );
  });

  it('does not leave a half-assembled reply behind when the stream errors', async () => {
    const { runTurn, ToolRegistry } = await loadStack({ ENABLE_STREAMING: 'true' });
    fakeLlm().enqueue({ kind: 'streamError', message: 'upstream is down' });

    const out = await runTurn(new ToolRegistry(), { owner: SOLO_OWNER, sessionKey: 'stream-err', text: 'go' });

    expect(out).toMatch(/^\[agent error\]/);
    expect(out).toMatch(/upstream is down/i);
  });
});
