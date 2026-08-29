import type OpenAI from 'openai';
import { config } from './config.js';
import {
  thinkingOf,
  toLlmUsage,
  toOpenAiMessage,
  toPiContext,
  type LlmResult,
  type LlmUsage,
} from './llm/adapters.js';
import { models, modelFor } from './llm/providers.js';
import { createSniffer } from './llm/sniff.js';

export type { LlmResult, LlmUsage };

/**
 * The single swap point between yagent and whatever talks to the model.
 *
 * The engine underneath is `@earendil-works/pi-ai`, which exists here for one reason:
 * compatibility with endpoints we don't control. Selling this system on-premise means
 * a customer's Azure deployment, their Bedrock, or a llama.cpp box, and their tool
 * calling is a minefield — some don't return `finish_reason`, some need `name` on a
 * tool result, thinking comes in a dozen formats. pi models all of that as per-model
 * `compat` switches. That is blood we would otherwise keep shedding forever on
 * something that is not our product.
 *
 * Everything above this file is unchanged: history is still OpenAI-shaped, tools still
 * carry plain JSON Schema, `.sessions/` still holds the same JSON. The translation
 * lives in `llm/adapters.ts`.
 *
 * **There is one code path now.** pi is stream-first — a non-streaming completion is
 * just a stream consumed to the end — so `complete()` and `completeStreaming()` differ
 * only in whether a delta callback is passed. The ~60 lines that reassembled chunked
 * tool calls by `index` are gone with the second path, and `ENABLE_STREAMING` now
 * controls only whether the UI gets `llm:delta` events.
 */
async function run(
  messages: OpenAI.Chat.ChatCompletionMessageParam[],
  tools: OpenAI.Chat.ChatCompletionTool[],
  modelId: string,
  onTextDelta?: (delta: string) => void,
): Promise<LlmResult> {
  const model = modelFor(modelId);
  const sniffer = createSniffer();

  const stream = models.stream(model, toPiContext(messages, tools, modelId), {
    // Only when there are tools to choose from — an endpoint given `tool_choice` and
    // no `tools` is entitled to reject the request.
    ...(tools.length > 0 ? { toolChoice: 'auto' as const } : {}),
    // pi disables the SDK's own retries and runs its own, so this is the same knob
    // `LLM_MAX_RETRIES` always was: 429/5xx/connection, with backoff.
    maxRetries: config.llmMaxRetries,
    fetch: sniffer.fetch,
  });

  let final: import('@earendil-works/pi-ai').AssistantMessage | undefined;
  // The argument text exactly as the model emitted it, per tool call. pi's final
  // message only carries the *parsed* object, and it parses leniently mid-stream —
  // see `toOpenAiMessage` for why handing that to a tool would be wrong.
  const rawArgs = new Map<number, string>();

  for await (const event of stream) {
    if (event.type === 'text_delta') onTextDelta?.(event.delta);
    else if (event.type === 'toolcall_delta') {
      rawArgs.set(event.contentIndex, (rawArgs.get(event.contentIndex) ?? '') + event.delta);
    } else if (event.type === 'done') final = event.message;
    else if (event.type === 'error') final = event.error;
  }

  if (!final) throw new Error('LLM stream ended without a final message.');

  /**
   * pi's `StreamFn` contract is explicit that request/model/runtime failures are *not*
   * thrown — they arrive as a final message with `stopReason: 'error'`. So this
   * replaces the old `ensureUsable()`, which existed to catch OpenRouter reporting an
   * upstream failure as HTTP 200 with an `error` body and no `choices` (the caller
   * then died on `choices[0]` of undefined, naming nothing). Measured: the upstream's
   * own wording survives — `Provider returned error: upstream is down` comes through
   * verbatim — so this is the same diagnosis with the responsibility moved.
   */
  if (final.stopReason === 'error') {
    throw new Error(`LLM upstream error: ${final.errorMessage ?? 'the provider reported a failure with no message.'}`);
  }

  const thinking = thinkingOf(final);

  return {
    message: toOpenAiMessage(final, rawArgs),
    usage: toLlmUsage(final.usage, await sniffer.result()),
    ...(model.contextWindow > 0 ? { contextWindow: model.contextWindow } : {}),
    stopReason: final.stopReason,
    ...(final.errorMessage ? { errorMessage: final.errorMessage } : {}),
    ...(final.responseId ? { responseId: final.responseId } : {}),
    ...(thinking ? { thinking } : {}),
  };
}

export async function complete(
  messages: OpenAI.Chat.ChatCompletionMessageParam[],
  tools: OpenAI.Chat.ChatCompletionTool[],
  model: string = config.model,
): Promise<LlmResult> {
  return run(messages, tools, model);
}

/**
 * Same call, with text handed to `onTextDelta` as it arrives so the UI can render a
 * reply while it is still being produced.
 */
export async function completeStreaming(
  messages: OpenAI.Chat.ChatCompletionMessageParam[],
  tools: OpenAI.Chat.ChatCompletionTool[],
  model: string = config.model,
  onTextDelta?: (delta: string) => void,
): Promise<LlmResult> {
  return run(messages, tools, model, onTextDelta);
}
