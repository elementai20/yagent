import http from 'http';
import type { AddressInfo } from 'net';

/**
 * A fake OpenAI-compatible `/chat/completions` endpoint.
 *
 * This is the backbone of the suite, and the reason it is an HTTP server rather
 * than a module mock: the whole point of these tests is to survive `src/llm.ts`
 * being reimplemented on a different client library. A mock of the `openai` SDK
 * would pin the *implementation*; a fake endpoint pins the *wire contract*, which
 * is the thing that must not change. The same tests therefore run unmodified
 * before and after the pi swap.
 *
 * It also records every request body, so a test can assert on what was sent —
 * `stream_options.include_usage`, the serialized tool schemas, and OpenRouter's
 * non-standard `provider` routing block all live there.
 */

/** A plain text reply. */
export interface ScriptedText {
  kind?: 'text';
  text: string;
  usage?: Partial<FakeUsage>;
  /** OpenRouter's non-standard upstream attribution, echoed on the response. */
  upstream?: string;
  finishReason?: string;
  /**
   * Thinking, streamed as `delta.reasoning` the way OpenRouter sends it.
   *
   * Worth modelling because of the shape it makes possible: `{ text: '', reasoning: '…' }`
   * is a real, measured failure — a model that thinks, decides what to do, and then ends
   * its turn having emitted no text and no tool call.
   */
  reasoning?: string;
}

/** A reply that calls tools. `text` may accompany the calls. */
export interface ScriptedToolCalls {
  kind: 'toolCalls';
  text?: string;
  toolCalls: { id?: string; name: string; args: unknown | string }[];
  usage?: Partial<FakeUsage>;
  upstream?: string;
}

/**
 * An arbitrary body at an arbitrary status. The case that matters:
 * HTTP 200 with an `error` body and no `choices`, which is how OpenRouter
 * reports an upstream failure.
 *
 * When the request asked to stream, the body is delivered as a single SSE frame
 * rather than as a JSON document. That is not a convenience — it is what a gateway
 * actually does: a request that asked for `text/event-stream` is answered with one,
 * and an upstream failure OpenRouter cannot report any other way once it has already
 * sent 200 arrives as `data: {"error": ...}`. Handing a stream request a bare JSON
 * body models nothing real, and an SSE parser reading it sees an empty stream, so the
 * scenario each `raw` test means to set up would quietly stop being tested.
 */
export interface ScriptedRaw {
  kind: 'raw';
  status?: number;
  body: unknown;
}

/**
 * An error delivered *inside* an SSE stream — `data: {"error": ...}` and no
 * `finish_reason`. This is how a gateway reports an upstream failure once the
 * response has already been committed to streaming, and it is a different shape from
 * `ScriptedRaw`'s HTTP-200-with-an-error-body.
 */
export interface ScriptedStreamError {
  kind: 'streamError';
  message: string;
  code?: number;
}

export type Scripted = ScriptedText | ScriptedToolCalls | ScriptedRaw | ScriptedStreamError;

export interface FakeUsage {
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
  prompt_tokens_details?: { cached_tokens?: number };
  /** Provider-reported authoritative cost, when the gateway sends one. */
  cost?: number;
}

export interface RecordedRequest {
  path: string;
  headers: http.IncomingHttpHeaders;
  body: any;
}

export interface FakeLlm {
  /** Base URL to hand to `OPENAI_BASE_URL`. Contains "openrouter" so the
   *  openrouter-only code paths (provider pin, upstream attribution) are live. */
  readonly url: string;
  readonly requests: RecordedRequest[];
  /** Body of the most recent request. */
  lastRequest(): RecordedRequest | undefined;
  enqueue(...responses: Scripted[]): void;
  reset(): void;
  close(): Promise<void>;
}

const DEFAULT_USAGE: FakeUsage = {
  prompt_tokens: 100,
  completion_tokens: 20,
  total_tokens: 120,
  prompt_tokens_details: { cached_tokens: 0 },
};

function usageOf(s: ScriptedText | ScriptedToolCalls): FakeUsage {
  return { ...DEFAULT_USAGE, ...(s.usage ?? {}) };
}

function argsOf(call: { args: unknown | string }): string {
  return typeof call.args === 'string' ? call.args : JSON.stringify(call.args ?? {});
}

/** Split a string into `n` roughly equal pieces, so streaming emits several deltas. */
function chunkify(text: string, n = 3): string[] {
  if (!text) return [];
  const size = Math.max(1, Math.ceil(text.length / n));
  const out: string[] = [];
  for (let i = 0; i < text.length; i += size) out.push(text.slice(i, i + size));
  return out;
}

function nonStreamingBody(s: ScriptedText | ScriptedToolCalls, model: string) {
  const isTools = s.kind === 'toolCalls';
  const toolCalls = isTools
    ? (s as ScriptedToolCalls).toolCalls.map((c, i) => ({
        id: c.id ?? `call_${i + 1}`,
        type: 'function',
        function: { name: c.name, arguments: argsOf(c) },
      }))
    : undefined;

  return {
    id: 'chatcmpl-fake',
    object: 'chat.completion',
    created: 1_700_000_000,
    model,
    ...(s.upstream ? { provider: s.upstream } : {}),
    choices: [
      {
        index: 0,
        message: {
          role: 'assistant',
          content: (isTools ? (s as ScriptedToolCalls).text : (s as ScriptedText).text) ?? null,
          ...(toolCalls ? { tool_calls: toolCalls } : {}),
        },
        finish_reason: isTools ? 'tool_calls' : ((s as ScriptedText).finishReason ?? 'stop'),
      },
    ],
    usage: usageOf(s),
  };
}

/**
 * SSE chunks for one scripted reply.
 *
 * Two details here are load-bearing, because they are exactly what the current
 * reassembly code in `completeStreaming` handles and what any replacement must
 * keep handling:
 *
 *  1. Text arrives as several `delta.content` fragments.
 *  2. A tool call is split across chunks where **only the first carries `id` and
 *     `name`** and the rest append `arguments` fragments — so `index`, not `id`,
 *     is the only field that identifies the slot being filled.
 */
function streamingChunks(s: ScriptedText | ScriptedToolCalls, model: string): unknown[] {
  const head = {
    id: 'chatcmpl-fake',
    object: 'chat.completion.chunk',
    created: 1_700_000_000,
    model,
    ...(s.upstream ? { provider: s.upstream } : {}),
  };
  const chunks: unknown[] = [];
  const emit = (delta: unknown, finish: string | null = null) =>
    chunks.push({ ...head, choices: [{ index: 0, delta, finish_reason: finish }] });

  emit({ role: 'assistant', content: '' });

  if (s.kind !== 'toolCalls' && s.reasoning) {
    for (const piece of chunkify(s.reasoning)) emit({ reasoning: piece });
  }

  const text = s.kind === 'toolCalls' ? (s.text ?? '') : s.text;
  for (const piece of chunkify(text)) emit({ content: piece });

  if (s.kind === 'toolCalls') {
    s.toolCalls.forEach((call, i) => {
      const raw = argsOf(call);
      const cut = Math.ceil(raw.length / 2);
      // First fragment: carries id + name + the head of `arguments`.
      emit({
        tool_calls: [
          { index: i, id: call.id ?? `call_${i + 1}`, type: 'function', function: { name: call.name, arguments: raw.slice(0, cut) } },
        ],
      });
      // Second fragment: `index` only — no id, no name.
      emit({ tool_calls: [{ index: i, function: { arguments: raw.slice(cut) } }] });
    });
    emit({}, 'tool_calls');
  } else {
    emit({}, s.finishReason ?? 'stop');
  }

  // What `stream_options: { include_usage: true }` buys: a final chunk with no
  // choices carrying the usage block. Without it the ledger and the meter go blind.
  chunks.push({ ...head, choices: [], usage: usageOf(s) });
  return chunks;
}

export async function startFakeLlm(): Promise<FakeLlm> {
  const queue: Scripted[] = [];
  const requests: RecordedRequest[] = [];

  const server = http.createServer((req, res) => {
    const body: Buffer[] = [];
    req.on('data', (c) => body.push(c));
    req.on('end', () => {
      let parsed: any = {};
      try {
        parsed = JSON.parse(Buffer.concat(body).toString('utf8') || '{}');
      } catch {
        /* record it as-is; a test asserting on the body will fail loudly */
      }
      requests.push({ path: req.url ?? '', headers: req.headers, body: parsed });

      const next = queue.shift();
      if (!next) {
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            error: {
              message:
                'fake-llm: no scripted response left. Did the code under test make more LLM calls than the test enqueued?',
            },
          }),
        );
        return;
      }

      if (next.kind === 'raw') {
        const status = next.status ?? 200;
        // A non-200 stays a plain JSON body: an HTTP-level failure never reaches the
        // point of streaming, and the client is expected to read the status.
        if (parsed.stream && status === 200) {
          res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
          res.write(`data: ${JSON.stringify(next.body)}\n\n`);
          res.write('data: [DONE]\n\n');
          res.end();
          return;
        }
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(next.body));
        return;
      }

      const model = parsed.model ?? 'fake-model';

      if (next.kind === 'streamError') {
        // A gateway that already sent 200 and then hit an upstream failure.
        if (parsed.stream) {
          res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
          res.write(`data: ${JSON.stringify({ error: { message: next.message, code: next.code ?? 502 } })}\n\n`);
          res.end();
        } else {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: { message: next.message, code: next.code ?? 502 } }));
        }
        return;
      }

      if (parsed.stream) {
        res.writeHead(200, {
          'content-type': 'text/event-stream',
          'cache-control': 'no-cache',
          connection: 'keep-alive',
        });
        for (const chunk of streamingChunks(next, model)) res.write(`data: ${JSON.stringify(chunk)}\n\n`);
        res.write('data: [DONE]\n\n');
        res.end();
        return;
      }

      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(nonStreamingBody(next, model)));
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;

  return {
    // The path segment is not cosmetic: `agent.ts`, `vision.ts`, `compact.ts` and
    // `geo/meter.ts` all decide provider/keyId with
    // `config.openaiBaseUrl.includes('openrouter')`, and the provider pin in
    // `llm.ts` is gated on the same check. Putting it in the path keeps those
    // branches live without pointing anything at the real gateway.
    url: `http://127.0.0.1:${port}/openrouter/api/v1`,
    requests,
    lastRequest: () => requests[requests.length - 1],
    enqueue: (...responses: Scripted[]) => queue.push(...responses),
    reset: () => {
      queue.length = 0;
      requests.length = 0;
    },
    close: () =>
      new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve()))),
  };
}
