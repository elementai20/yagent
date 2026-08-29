import { describe, expect, it } from 'vitest';
import type OpenAI from 'openai';
import type { AssistantMessage, Usage } from '@earendil-works/pi-ai';
import { toLlmUsage, toOpenAiMessage, toPiMessages, toPiTools } from '../../src/llm/adapters.js';

/**
 * The seam itself: OpenAI's message shape ↔ pi's.
 *
 * `tests/unit/llm-wire.test.ts` proves the two ends agree over a socket; this file
 * pins the translation directly, because three of its rules are invisible failures —
 * nothing throws, nothing 500s, the numbers or the arguments are just wrong. All four
 * functions are pure, so none of this needs a server, a config or a module reset.
 */

function usage(over: Partial<Usage> = {}): Usage {
  return {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    ...over,
  };
}

function assistant(content: AssistantMessage['content']): AssistantMessage {
  return {
    role: 'assistant',
    content,
    api: 'openai-completions',
    provider: 'yagent',
    model: 'test/model-a',
    usage: usage(),
    stopReason: 'stop',
    timestamp: 0,
  };
}

describe('toPiMessages', () => {
  it('lifts system messages out of the list and into the system prompt', async () => {
    const { systemPrompt, messages } = toPiMessages(
      [
        { role: 'system', content: 'persona' },
        { role: 'user', content: 'hi' },
      ],
      'test/model-a',
    );

    // pi carries the system prompt beside the messages, not as one of them.
    expect(systemPrompt).toBe('persona');
    expect(messages).toEqual([{ role: 'user', content: 'hi', timestamp: 0 }]);
  });

  it('converts a pasted image from a data URL into pi image content', () => {
    const { messages } = toPiMessages(
      [
        {
          role: 'user',
          content: [
            { type: 'text', text: '這張圖' },
            { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAB' } },
          ],
        },
      ],
      'test/model-a',
    );

    expect(messages[0]).toMatchObject({
      role: 'user',
      content: [
        { type: 'text', text: '這張圖' },
        { type: 'image', data: 'AAAB', mimeType: 'image/png' },
      ],
    });
  });

  it('degrades a remote image URL to a visible note rather than dropping it', () => {
    // pi's ImageContent carries bytes, not links. Silently dropping the part would
    // leave the model answering about an image it was never shown.
    const { messages } = toPiMessages(
      [{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'https://example.com/a.png' } }] }],
      'test/model-a',
    );

    expect(messages[0]).toMatchObject({ content: [{ type: 'text' }] });
    expect(JSON.stringify(messages[0])).toMatch(/image not inlined/);
  });

  it('round-trips a tool call and its result, recovering the tool name for the result', () => {
    // OpenAI's `tool` message has no name on it; some endpoints (llama.cpp among them)
    // require one. It is recoverable from the call that asked, so recover it.
    const { messages } = toPiMessages(
      [
        {
          role: 'assistant',
          content: null,
          tool_calls: [
            { id: 'c1', type: 'function', function: { name: 'read_file', arguments: '{"path":"a.md"}' } },
          ],
        },
        { role: 'tool', tool_call_id: 'c1', content: 'file contents' },
      ],
      'test/model-a',
    );

    expect(messages[0]).toMatchObject({
      role: 'assistant',
      content: [{ type: 'toolCall', id: 'c1', name: 'read_file', arguments: { path: 'a.md' } }],
      stopReason: 'toolUse',
    });
    expect(messages[1]).toMatchObject({
      role: 'toolResult',
      toolCallId: 'c1',
      toolName: 'read_file',
      content: [{ type: 'text', text: 'file contents' }],
      isError: false,
    });
  });

  it('survives malformed argument JSON already sitting in a saved session', () => {
    // `.sessions/*.json` predates this code and can hold whatever a model once emitted.
    // Re-reading a session must not throw on the way into the next turn.
    const { messages } = toPiMessages(
      [
        {
          role: 'assistant',
          content: null,
          tool_calls: [{ id: 'c1', type: 'function', function: { name: 'read_file', arguments: '{"q": ' } }],
        },
      ],
      'test/model-a',
    );

    expect(messages[0]).toMatchObject({ content: [{ type: 'toolCall', arguments: {} }] });
  });
});

describe('toPiTools', () => {
  it('passes the JSON Schema through untouched', () => {
    // This is why all 32 tools in src/tools/ needed no change: pi hands
    // `tool.parameters` to the provider as-is.
    const parameters = { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] };
    const tools: OpenAI.Chat.ChatCompletionTool[] = [
      { type: 'function', function: { name: 'read_file', description: 'Read a file', parameters } },
    ];

    expect(toPiTools(tools)).toEqual([{ name: 'read_file', description: 'Read a file', parameters }]);
  });
});

describe('toOpenAiMessage', () => {
  it('flattens content blocks back into content plus tool_calls', () => {
    const msg = toOpenAiMessage(
      assistant([
        { type: 'text', text: 'let me look' },
        { type: 'toolCall', id: 'c1', name: 'read_file', arguments: { path: '深/路徑.md' } },
      ]),
    );

    expect(msg.content).toBe('let me look');
    expect(msg.tool_calls).toHaveLength(1);
    // A JSON *string*, because that is what the wire carries and what `agent.ts` parses.
    expect(typeof msg.tool_calls![0].function.arguments).toBe('string');
    expect(JSON.parse(msg.tool_calls![0].function.arguments)).toEqual({ path: '深/路徑.md' });
  });

  it('keeps the argument text the model actually emitted, malformed included', () => {
    // pi parses argument JSON leniently while streaming, so `{"q": ` reaches us as a
    // plausible object. Re-serialising *that* would hand the tool invented arguments
    // and run it. The raw text keeps the failure a failure, which is what lets
    // `agent.ts` feed the parse error back and let the model retry.
    const msg = toOpenAiMessage(
      assistant([{ type: 'toolCall', id: 'c1', name: 'read_file', arguments: { q: '' } }]),
      new Map([[0, '{"q": ']]),
    );

    expect(msg.tool_calls![0].function.arguments).toBe('{"q": ');
  });

  it('reports no content rather than an empty string when the model only called tools', () => {
    const msg = toOpenAiMessage(assistant([{ type: 'toolCall', id: 'c1', name: 'x', arguments: {} }]));
    expect(msg.content).toBeNull();
  });
});

describe('toLlmUsage', () => {
  it('puts cache hits back into the input count', () => {
    // ⚠️ The one that fails silently. pi's `input` EXCLUDES cache hits; OpenAI's
    // `prompt_tokens` — what `UsageEntry.inputTokens` and the context meter both mean
    // — INCLUDES them. Measured: prompt_tokens 1000 / cached 640 → input 360.
    const got = toLlmUsage(usage({ input: 360, output: 50, cacheRead: 640, totalTokens: 1050 }));

    expect(got).toMatchObject({ inputTokens: 1000, outputTokens: 50, cachedInputTokens: 640 });
  });

  it('counts cache writes as input too, so the sum is still prompt_tokens', () => {
    const got = toLlmUsage(usage({ input: 100, cacheRead: 20, cacheWrite: 30, totalTokens: 150 }));
    expect(got!.inputTokens).toBe(150);
    expect(got!.cacheWriteTokens).toBe(30);
  });

  it('carries the gateway cost and upstream through when the response had them', () => {
    const got = toLlmUsage(usage({ input: 10, totalTokens: 10 }), { costUSD: 0.000042, upstream: 'DeepInfra' });
    expect(got).toMatchObject({ costUSD: 0.000042, upstream: 'DeepInfra' });
  });

  it('reports nothing at all when the provider reported nothing', () => {
    // pi always hands back a Usage object and leaves it zeroed; the OpenAI SDK left
    // `usage` absent. "Absent" is load-bearing: meterLlm writes no ledger entry and
    // agent.ts emits no context reading.
    expect(toLlmUsage(usage())).toBeUndefined();
    expect(toLlmUsage(undefined)).toBeUndefined();
  });
});
