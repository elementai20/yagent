import type OpenAI from 'openai';
import type {
  AssistantMessage,
  Context,
  ImageContent,
  Message,
  TextContent,
  Tool,
  ToolCall,
  TSchema,
  Usage,
} from '@earendil-works/pi-ai';

/**
 * The two-way translation between the shape the rest of yagent speaks (OpenAI's
 * `ChatCompletionMessageParam[]`) and the shape pi speaks.
 *
 * This file exists so the swap stops at `llm.ts`. History stays OpenAI-shaped
 * everywhere — `.sessions/*.json` on disk, `agent.ts`'s `messages[]`, compaction's
 * renderer, the web store — so there is no data migration and no reducer to rewrite.
 * The cost of that decision is exactly these ~150 lines, and it is a good trade:
 * everything here is a pure function with a unit test, whereas a format migration is
 * a one-way door.
 */

/** Normalised usage. Field names follow pi's `Usage`, not OpenAI's snake_case. */
export interface LlmUsage {
  /**
   * Every input token this call was charged for, cache hits included — i.e. exactly
   * OpenAI's `prompt_tokens`, and exactly "how full was the window" for the meter.
   * See `toLlmUsage` for why this is a sum and not a field.
   */
  inputTokens: number;
  outputTokens: number;
  /** Of `inputTokens`, how many the provider served from its prompt cache. */
  cachedInputTokens: number;
  cacheWriteTokens: number;
  reasoningTokens?: number;
  /**
   * What the gateway said this call cost, when it says at all. `undefined` means
   * "nobody reported one" — `usage/meter.ts` then prices from `billing.json`.
   * Deliberately not pi's `usage.cost`: that is pi's own price table, and one ledger
   * gets one pricing rule.
   */
  costUSD?: number;
  /** Which upstream actually served the call (OpenRouter's non-standard `provider`). */
  upstream?: string;
}

/** What `complete()` / `completeStreaming()` return. */
export interface LlmResult {
  /** Still OpenAI-shaped, so it can be pushed straight onto `messages[]`. */
  message: OpenAI.Chat.ChatCompletionMessage;
  /** Absent when the provider reported no usage — see `toLlmUsage`. */
  usage?: LlmUsage;
  /** This model's window, when known. */
  contextWindow?: number;
  stopReason: AssistantMessage['stopReason'];
  errorMessage?: string;
  /** The provider's id for this response, kept for after-the-fact reconciliation. */
  responseId?: string;
  /**
   * What the model thought, when it reports thinking at all.
   *
   * **Diagnostics only — this never enters history**, which is why it is a field beside
   * the message rather than part of it: `.sessions/*.json` stays exactly the shape it
   * was, and nothing downstream has to learn about a second kind of content.
   *
   * It exists because of a measured failure: a model can end a turn having emitted
   * thinking and *nothing else* — no text, no tool call, `finish_reason: stop`. Before
   * pi that was a total black box, because the OpenAI SDK path only ever read
   * `delta.content`; the turn just died empty. Now the reasoning is right there, so the
   * loop can say what the model was doing instead of guessing.
   */
  thinking?: string;
}

type OpenAiMessage = OpenAI.Chat.ChatCompletionMessageParam;

/** Flatten OpenAI's `string | ContentPart[]` down to text. */
function textOf(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((part) => (part && typeof part === 'object' && 'text' in part ? String((part as { text: unknown }).text) : ''))
    .join('');
}

/**
 * `data:image/png;base64,AAAA` → pi's `ImageContent`.
 *
 * Only data URLs convert. A remote URL has nowhere to go — pi's `ImageContent` carries
 * bytes, not a link — and silently dropping the image would leave the model answering
 * about an image it never saw, so it degrades to a visible note instead. In practice
 * this never fires: the only image path in this repo is `vision.ts`, which builds the
 * data URL itself.
 */
function imageOf(url: string): ImageContent | TextContent {
  const match = /^data:([^;,]+);base64,(.*)$/s.exec(url);
  if (!match) return { type: 'text', text: `(image not inlined: ${url.slice(0, 80)})` };
  return { type: 'image', data: match[2], mimeType: match[1] };
}

/** Tolerant argument parse: history written before this code could hold malformed JSON. */
function parseArgs(raw: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(raw || '{}') as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

/**
 * OpenAI messages → pi messages, plus the system prompt pi carries separately.
 *
 * `modelId` is stamped onto reconstructed assistant messages so pi's "same model?"
 * check (which governs whether opaque thinking blocks may be replayed) sees the truth.
 * We never carry thinking blocks, so it changes nothing today — it is here so it stays
 * correct if we ever do.
 */
export function toPiMessages(
  messages: OpenAiMessage[],
  modelId: string,
): { systemPrompt?: string; messages: Message[] } {
  const systems: string[] = [];
  const out: Message[] = [];
  // A `tool` message has no tool name in OpenAI's shape, but some endpoints (llama.cpp
  // among them) require one on the way back. Recover it from the call that asked.
  const toolNames = new Map<string, string>();
  const timestamp = 0; // Not persisted anywhere; a stable value keeps this pure.

  for (const m of messages) {
    if (m.role === 'system' || m.role === 'developer') {
      systems.push(textOf(m.content));
      continue;
    }

    if (m.role === 'user') {
      if (typeof m.content === 'string') {
        out.push({ role: 'user', content: m.content, timestamp });
        continue;
      }
      const content = (m.content ?? []).map((part): TextContent | ImageContent =>
        part.type === 'image_url' ? imageOf(part.image_url.url) : { type: 'text', text: textOf([part]) },
      );
      out.push({ role: 'user', content, timestamp });
      continue;
    }

    if (m.role === 'assistant') {
      const content: (TextContent | ToolCall)[] = [];
      const text = textOf(m.content);
      if (text) content.push({ type: 'text', text });
      for (const tc of m.tool_calls ?? []) {
        if (tc.type !== 'function') continue;
        toolNames.set(tc.id, tc.function.name);
        content.push({ type: 'toolCall', id: tc.id, name: tc.function.name, arguments: parseArgs(tc.function.arguments) });
      }
      out.push({
        role: 'assistant',
        content,
        api: 'openai-completions',
        provider: 'yagent',
        model: modelId,
        usage: emptyUsage(),
        stopReason: content.some((c) => c.type === 'toolCall') ? 'toolUse' : 'stop',
        timestamp,
      });
      continue;
    }

    if (m.role === 'tool') {
      out.push({
        role: 'toolResult',
        toolCallId: m.tool_call_id,
        toolName: toolNames.get(m.tool_call_id) ?? '',
        content: [{ type: 'text', text: textOf(m.content) }],
        isError: false,
        timestamp,
      });
    }
  }

  return { ...(systems.length > 0 ? { systemPrompt: systems.join('\n\n') } : {}), messages: out };
}

/**
 * OpenAI tools → pi tools. Near-identity, and that is the point: pi hands
 * `tool.parameters` to the provider untouched, so all 32 tools in `src/tools/` keep
 * their plain JSON Schema and none of them changed for this refactor. The cast is
 * because pi's type says TypeBox, which at runtime *is* JSON Schema.
 */
export function toPiTools(tools: OpenAI.Chat.ChatCompletionTool[]): Tool[] {
  return tools.map((t) => ({
    name: t.function.name,
    description: t.function.description ?? '',
    parameters: (t.function.parameters ?? { type: 'object', properties: {} }) as unknown as TSchema,
  }));
}

export function toPiContext(messages: OpenAiMessage[], tools: OpenAI.Chat.ChatCompletionTool[], modelId: string): Context {
  const { systemPrompt, messages: piMessages } = toPiMessages(messages, modelId);
  return {
    ...(systemPrompt ? { systemPrompt } : {}),
    messages: piMessages,
    ...(tools.length > 0 ? { tools: toPiTools(tools) } : {}),
  };
}

/**
 * pi's assistant message → the OpenAI one the loop pushes onto history.
 *
 * The trap: pi hands back `arguments` already parsed into an object, while `agent.ts`
 * treats `tool_calls[].function.arguments` as a JSON *string* (it is one, on the wire).
 * So it has to be serialised back.
 *
 * `rawArgs` — the argument text as the model actually emitted it, accumulated from the
 * stream and keyed by content index — is preferred when we have it, and that is not a
 * detail. pi parses argument JSON leniently while it streams, so a model that emits
 * `{"q": ` arrives here as a *plausible object*: re-serialising that would hand the
 * tool invented arguments and silently run it. Keeping the model's own bytes means a
 * malformed call still fails to parse in `agent.ts`, which feeds the parse error back
 * as that call's tool result so the model can see its mistake and retry — the recovery
 * path `tests/integration/agent-loop.test.ts` pins. It also keeps `.sessions/` files
 * byte-identical to the ones written before the swap.
 *
 * Thinking blocks are dropped, which matches the old behaviour: the OpenAI SDK path
 * only ever read `delta.content`.
 */
export function toOpenAiMessage(
  msg: AssistantMessage,
  rawArgs?: ReadonlyMap<number, string>,
): OpenAI.Chat.ChatCompletionMessage {
  let text = '';
  const toolCalls: OpenAI.Chat.ChatCompletionMessageToolCall[] = [];

  msg.content.forEach((block, index) => {
    if (block.type === 'text') text += block.text;
    else if (block.type === 'toolCall') {
      toolCalls.push({
        id: block.id,
        type: 'function',
        function: {
          name: block.name,
          arguments: rawArgs?.get(index) ?? JSON.stringify(block.arguments ?? {}),
        },
      });
    }
  });

  return {
    role: 'assistant',
    content: text || null,
    refusal: null,
    ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
  };
}

/**
 * The model's thinking, concatenated. Separate from `toOpenAiMessage` on purpose: that
 * function builds the message that goes into history, and thinking must not.
 */
export function thinkingOf(msg: AssistantMessage): string | undefined {
  const text = msg.content
    .filter((b): b is Extract<typeof b, { type: 'thinking' }> => b.type === 'thinking')
    .map((b) => b.thinking)
    .join('\n')
    .trim();
  return text || undefined;
}

function emptyUsage(): Usage {
  return {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
}

/**
 * pi's `Usage` → ours.
 *
 * ⚠️ The arithmetic is the whole point. pi's `usage.input` **excludes** cache hits
 * (`input = prompt_tokens - cacheRead - cacheWrite`), while OpenAI's `prompt_tokens`
 * — which is what `UsageEntry.inputTokens` and the context meter's `promptTokens` both
 * mean — **includes** them. Measured on the fake endpoint: `prompt_tokens: 1000` with
 * `cached_tokens: 640` comes out of pi as `input: 360, cacheRead: 640`. Using
 * `usage.input` directly would under-report the ledger *and* the meter, and nothing
 * would break — the numbers would just be wrong. So the sum is restored here, and
 * `tests/integration/usage-ledger.test.ts` pins it.
 *
 * Returns `undefined` when the provider reported nothing. pi always hands back a
 * `Usage` object and leaves it zeroed in that case, whereas the OpenAI SDK left
 * `usage` absent — and "absent" is load-bearing downstream: `meterLlm` writes no
 * ledger entry and `agent.ts` emits no context reading. A real call never reports a
 * zero-token prompt, so a zero total is that signal.
 */
export function toLlmUsage(
  usage: Usage | undefined,
  extra: { costUSD?: number; upstream?: string } = {},
): LlmUsage | undefined {
  if (!usage || usage.totalTokens <= 0) return undefined;
  return {
    inputTokens: usage.input + usage.cacheRead + usage.cacheWrite,
    outputTokens: usage.output,
    cachedInputTokens: usage.cacheRead,
    cacheWriteTokens: usage.cacheWrite,
    ...(usage.reasoning !== undefined ? { reasoningTokens: usage.reasoning } : {}),
    ...(extra.costUSD !== undefined ? { costUSD: extra.costUSD } : {}),
    ...(extra.upstream ? { upstream: extra.upstream } : {}),
  };
}
