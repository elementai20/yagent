import OpenAI from 'openai';
import { config } from './config.js';

const openai = new OpenAI({
  apiKey: config.openaiApiKey,
  // The SDK already retries 429/5xx/connection errors with backoff and honours
  // retry-after; this only makes the count tunable. It is NOT what protects us
  // from the failure below.
  maxRetries: config.llmMaxRetries,
  ...(config.openaiBaseUrl ? { baseURL: config.openaiBaseUrl } : {}),
});

/**
 * OpenRouter-only routing controls, merged into the request body.
 *
 * Not a micro-optimisation: OpenRouter silently picks an upstream per request, and the
 * same model on different upstreams is measurably different money. On
 * minimax/minimax-m3 the same 1440x900 image costs 719 prompt tokens on DeepInfra and
 * 1,895 on Together — and Together never caches the image, so replaying it across a
 * turn's iterations re-bills it in full every time (4 identical sends: $0.00042 vs
 * $0.00223). Leaving this unset means the bill moves for reasons nothing in this repo
 * can explain.
 *
 * Two things this got wrong first time round, both now encoded here:
 *
 * 1. **The pin is per model**, because which upstreams exist is per model. A single
 *    global `only` list applies to `OPENAI_MODEL` too, and DeepInfra serves
 *    minimax-m3 but not minimax-m2.5 — so pinning the *vision* model's upstream made
 *    every agent turn die with `404 No allowed providers are available for the
 *    selected model`. Hence `pinsFor(model)`, not one list for everything.
 * 2. **It stays `only`, not `order` + `allow_fallbacks`.** The fail-open version looks
 *    like the safer fix and isn't a fix at all: measured on m3, `order: [DeepInfra]`
 *    served CoreWeave in 4 of 5 calls. A preference is not a pin, and a pin that
 *    silently doesn't hold is worse than none, because you stop checking.
 *
 * The field is non-standard, hence the cast at each call site.
 */
function routing(model: string): Record<string, unknown> {
  if (!config.openaiBaseUrl.includes('openrouter')) return {};
  const { byModel, any } = config.openrouterProviderOnly;
  const only = byModel[model] ?? any;
  if (only.length === 0) return {};
  return { provider: { only } };
}

/** The error-shaped body an OpenAI-compatible gateway can return alongside HTTP 200. */
interface MaybeErrorBody {
  error?: { message?: string; code?: string | number; metadata?: unknown };
  choices?: unknown[];
}

/**
 * Turn a successful-looking failure into a real error.
 *
 * OpenRouter reports an upstream provider failure as **HTTP 200 with an `error`
 * body and no `choices`**. The SDK's retry logic never sees it — as far as HTTP
 * is concerned the request succeeded — so the caller reads `choices[0].message`
 * off `undefined` and the whole turn dies as a bare `TypeError` that names
 * nothing about what actually broke.
 *
 * Throwing here instead means the agent loop's catch reports the upstream
 * message, and the (already saved) transcript stays diagnosable.
 */
function ensureUsable(res: OpenAI.Chat.ChatCompletion): OpenAI.Chat.ChatCompletion {
  const body = res as unknown as MaybeErrorBody;
  if (body.error) {
    const code = body.error.code ? ` (${body.error.code})` : '';
    throw new Error(`LLM upstream error${code}: ${body.error.message ?? JSON.stringify(body.error)}`);
  }
  if (!Array.isArray(body.choices) || body.choices.length === 0) {
    throw new Error('LLM returned no choices — the upstream provider produced an empty completion.');
  }
  return res;
}

export async function complete(
  messages: OpenAI.Chat.ChatCompletionMessageParam[],
  tools: OpenAI.Chat.ChatCompletionTool[],
  model: string = config.model,
) {
  const res = await openai.chat.completions.create({
    model,
    messages,
    tools: tools.length > 0 ? tools : undefined,
    tool_choice: tools.length > 0 ? 'auto' : undefined,
    ...routing(model),
  } as OpenAI.Chat.ChatCompletionCreateParamsNonStreaming);
  return ensureUsable(res);
}

/**
 * Streaming variant, used by the agent loop so the user sees text as it is
 * produced instead of waiting for the whole turn.
 *
 * It returns the *same* `ChatCompletion` shape as `complete()`, reassembled from
 * the chunks, so every caller downstream — history, metering, the context meter —
 * is unchanged. The fiddly part is tool calls: a provider streams one call across
 * many chunks, where only the first carries `id` and `name` and the rest append
 * fragments of `arguments`. `index` is the only field present on every fragment,
 * so it, not `id`, is what identifies the slot being filled.
 *
 * `stream_options.include_usage` is required — without it the final usage block
 * never arrives and both the ledger and the context meter go blind.
 */
export async function completeStreaming(
  messages: OpenAI.Chat.ChatCompletionMessageParam[],
  tools: OpenAI.Chat.ChatCompletionTool[],
  model: string = config.model,
  onTextDelta?: (delta: string) => void,
): Promise<OpenAI.Chat.ChatCompletion> {
  const stream = await openai.chat.completions.create({
    model,
    messages,
    tools: tools.length > 0 ? tools : undefined,
    tool_choice: tools.length > 0 ? 'auto' : undefined,
    stream: true,
    stream_options: { include_usage: true },
    ...routing(model),
  } as OpenAI.Chat.ChatCompletionCreateParamsStreaming);

  const slots: OpenAI.Chat.ChatCompletionMessageToolCall[] = [];
  let content = '';
  let finishReason: string | null = null;
  let usage: OpenAI.CompletionUsage | undefined;
  let id = '';
  let created = Math.floor(Date.now() / 1000);
  let respModel = model;
  // Which upstream actually served this call. OpenRouter puts it on the chunks as a
  // non-standard `provider` field, and it has to be carried onto the assembled response
  // or the ledger loses it for exactly the calls that matter most — the agent loop is
  // the streaming one, so before this the only entries with an `upstream` were triage,
  // compaction and vision.
  let upstream: string | undefined;

  for await (const chunk of stream) {
    const errored = chunk as unknown as MaybeErrorBody;
    if (errored.error) {
      const code = errored.error.code ? ` (${errored.error.code})` : '';
      throw new Error(`LLM upstream error${code}: ${errored.error.message ?? JSON.stringify(errored.error)}`);
    }
    if (chunk.id) id = chunk.id;
    if (chunk.created) created = chunk.created;
    if (chunk.model) respModel = chunk.model;
    if (chunk.usage) usage = chunk.usage;
    const served = (chunk as unknown as { provider?: string }).provider;
    if (served) upstream = served;

    const choice = chunk.choices?.[0];
    if (!choice) continue;
    if (choice.finish_reason) finishReason = choice.finish_reason;

    const delta = choice.delta;
    if (!delta) continue;
    if (delta.content) {
      content += delta.content;
      onTextDelta?.(delta.content);
    }
    for (const fragment of delta.tool_calls ?? []) {
      const slot = (slots[fragment.index] ??= {
        id: '',
        type: 'function',
        function: { name: '', arguments: '' },
      });
      if (fragment.id) slot.id = fragment.id;
      if (fragment.function?.name) slot.function.name = fragment.function.name;
      if (fragment.function?.arguments) slot.function.arguments += fragment.function.arguments;
    }
  }

  // `slots` is sparse if the provider numbered indices with gaps.
  const toolCalls = slots.filter(Boolean);

  if (!content && toolCalls.length === 0 && !finishReason) {
    throw new Error('LLM stream ended without producing content, tool calls, or a finish reason.');
  }

  const message: OpenAI.Chat.ChatCompletionMessage = {
    role: 'assistant',
    content: content || null,
    refusal: null,
    ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
  };

  return {
    id,
    created,
    model: respModel,
    object: 'chat.completion',
    choices: [
      {
        index: 0,
        message,
        finish_reason: (finishReason ?? 'stop') as 'stop' | 'length' | 'tool_calls' | 'content_filter',
        logprobs: null,
      },
    ],
    usage,
    provider: upstream,
  } as OpenAI.Chat.ChatCompletion;
}
