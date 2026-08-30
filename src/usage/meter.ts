import { config } from '../config.js';
import type { LlmResult } from '../llm.js';
import { computeLlmCost, loadBilling } from './billing.js';
import { recordUsage } from './index.js';
import type { UsageEntry } from './types.js';

/**
 * The single place an orchestrator LLM call becomes a ledger entry.
 *
 * This block used to exist six times — `agent.ts`, `triage.ts`, `vision.ts`,
 * `context/compact.ts`, `rooms/orchestrator.ts` and `geo/meter.ts` — each one
 * re-deriving the provider, re-loading billing and re-assembling the same
 * `UsageEntry` by hand. Five of them had drifted into agreement; the sixth (GEO)
 * had not, and was quietly dropping `cachedInputTokens` and `upstream` and pricing
 * from the table even when the gateway reported a real cost.
 *
 * Copies of an accounting rule are how a ledger stops being trustworthy: the next
 * field added to `UsageEntry` gets filled in five places and forgotten in the sixth,
 * and nothing fails — the number is just wrong. One function, one contract.
 */

/**
 * Which account this spend lands on.
 *
 * Derived from the base URL because that is what actually decides where the request
 * went. Kept here so the five callers can't disagree about it.
 */
export function llmProvider(): string {
  return config.openaiBaseUrl.includes('openrouter') ? 'openrouter' : 'openai';
}

export interface MeterContext {
  sessionKey: string;
  /** The model id that was billed — not necessarily `config.model`. */
  model: string;
  /** Originating channel, for the `cost:update` event. */
  channelName: string;
  /** The role this spend is attributed to, when the call belongs to one. */
  roleId?: string;
  /**
   * Who the spend belongs to.
   *
   * Required. It was optional with the comment "every caller has it" — and
   * `geo/meter.ts` did not, so every GEO run's entries were attributed to `solo`.
   * A claim about all callers belongs in the type, where it is checked.
   */
  ownerSub: string;
  /** Defaults to `'llm'`; a coding-harness dispatch passes its own. */
  source?: UsageEntry['source'];
}

/**
 * Append one LLM call to the ledger and return what it cost.
 *
 * A response with no `usage` block costs nothing and writes nothing — that is not an
 * error, it is a provider that didn't report (or a streamed call made without
 * `stream_options.include_usage`, which is a bug elsewhere).
 */
export async function meterLlm(res: LlmResult, ctx: MeterContext): Promise<number> {
  if (!res.usage) return 0;
  const usage = res.usage;

  const provider = llmProvider();
  const { pricing } = await loadBilling();
  // Prefer the number the gateway reports over the local price table: measured on this
  // stack, a turn reported 9,480 input tokens of which 9,280 were cached, so the table
  // overstated that call ~8x. The table bills every input token at full rate and cannot
  // know about a cache hit, so for a system whose pitch is controllable cost, a ledger
  // that systematically over-reports is worse than no ledger.
  const costUSD = usage.costUSD ?? computeLlmCost(pricing, ctx.model, usage.inputTokens, usage.outputTokens);

  await recordUsage(
    {
      ts: Date.now(),
      sessionKey: ctx.sessionKey,
      roleId: ctx.roleId,
      ownerSub: ctx.ownerSub,
      source: ctx.source ?? 'llm',
      provider,
      keyId: provider,
      model: ctx.model,
      inputTokens: usage.inputTokens,
      outputTokens: usage.outputTokens,
      cachedInputTokens: usage.cachedInputTokens,
      // OpenRouter puts the serving upstream on the response as a non-standard field.
      // Without it a bill that moves 2.6x overnight has no explanation in the ledger.
      upstream: usage.upstream,
      costUSD,
    },
    { channel: ctx.channelName },
  );

  return costUSD;
}
