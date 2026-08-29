/**
 * The two OpenRouter fields pi's parser throws away, recovered from the raw response.
 *
 * Both are non-standard, both are load-bearing here, and both are cheap to keep:
 *
 * - **`provider`** — which upstream actually served the call. Not cosmetic: measured on
 *   `minimax/minimax-m3`, one 1440x900 image costs 719 prompt tokens on DeepInfra and
 *   1,895 on Together, and Together never caches it, so a turn that replays the image
 *   across iterations re-bills it in full. Without this field in the ledger, a bill
 *   that moves 2.6x overnight has no explanation anywhere.
 * - **`usage.cost`** — what OpenRouter actually charged. The local price table bills
 *   every input token at full rate, which is wrong whenever prompt caching hits: a
 *   measured turn reported 9,480 input tokens of which 9,280 were cached, so the table
 *   overstated it ~8x. pi replaces this with its own price table, which is a *second*
 *   pricing rule — so we take the gateway's number back and leave `billing.json` as the
 *   only fallback.
 *
 * The mechanism is a `fetch` wrapper: pi accepts one per request, so the response body
 * is `tee()`d and one branch is read for these two keys while pi consumes the other.
 * Nothing is parsed as a protocol and nothing is re-implemented — this does not touch
 * SSE framing, tool-call assembly or error handling, all of which stay pi's job.
 *
 * DESIGN §6 D3 costed this at "1 day, fire-and-forget backfill via
 * `/api/v1/generation?id=`". That is still worth doing for OpenRouter's *settled*
 * cost, and `LlmResult.responseId` is carried for it. This is the cheaper half that
 * keeps today's precision today.
 */

export interface Sniffed {
  upstream?: string;
  costUSD?: number;
}

export interface Sniffer {
  /** Hand this to pi as the request's `fetch`. */
  fetch: typeof globalThis.fetch;
  /** What the response carried. Waits for the body to finish being read; never rejects. */
  result(): Promise<Sniffed>;
}

/** Pull the fields out of one decoded body, SSE frames or a plain JSON object. */
function scan(text: string, into: Sniffed): void {
  const bodies: string[] = [];
  for (const frame of text.matchAll(/^data: (.+)$/gm)) bodies.push(frame[1]);
  if (bodies.length === 0) bodies.push(text);

  for (const body of bodies) {
    if (body === '[DONE]') continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(body);
    } catch {
      continue;
    }
    const obj = parsed as { provider?: unknown; usage?: { cost?: unknown } };
    if (typeof obj?.provider === 'string') into.upstream = obj.provider;
    const cost = obj?.usage?.cost;
    if (typeof cost === 'number' && Number.isFinite(cost)) into.costUSD = cost;
  }
}

export function createSniffer(): Sniffer {
  const found: Sniffed = {};
  // One entry per attempt, because pi retries a failed request through the same
  // `fetch`: the last attempt is the one that produced the response pi returned, and
  // awaiting all of them is simpler — and correct — than guessing which that was.
  const reads: Promise<void>[] = [];

  const wrapped: typeof globalThis.fetch = async (input, init) => {
    const res = await fetch(input, init);
    if (!res.body) return res;

    const [forPi, forUs] = res.body.tee();
    reads.push(
      (async () => {
        try {
          scan(await new Response(forUs).text(), found);
        } catch {
          // A cancelled or truncated stream tells us nothing, and must never be the
          // reason a turn fails.
        }
      })(),
    );

    // `tee` hands back two fresh streams, so the response has to be re-wrapped.
    // Status, headers and statusText all carry over — the OpenAI SDK reads all three.
    return new Response(forPi, { status: res.status, statusText: res.statusText, headers: res.headers });
  };

  return {
    fetch: wrapped,
    async result() {
      await Promise.all(reads);
      return found;
    },
  };
}
