import type { LlmResult } from '../llm.js';
import { llmProvider, meterLlm } from '../usage/meter.js';

/** Provider/key the GEO job bills against (all probes route via the configured endpoint). */
export const GEO_PROVIDER = llmProvider();

/**
 * Meter one GEO probe/judge/synth call. Attributed to the `geo:<id>` session with no
 * role — GEO is a job, not a role — but to a real **owner**.
 *
 * The owner travels in a `GeoMeter` alongside the session key rather than as a fourth
 * positional argument, because it was previously absent altogether: `runGeoDiagnosis`
 * took an `Owner` and used it for `budgetGate` and `saveReport`, then handed the three
 * helpers a bare `sessionKey` string, so every entry a GEO run wrote said `solo`. The
 * consequence was worse than mis-attribution — the gate checked the caller's total
 * while the spend accrued to someone else, so a user's GEO runs never counted against
 * their own cap. Bundling the two values means a caller cannot supply one and forget
 * the other.
 *
 * This used to be its own hand-rolled `UsageEntry`, and it had drifted: it dropped
 * `cachedInputTokens` and `upstream`, and it priced from the local table
 * (`computeLlmCost`) even when the gateway reported a real cost. Now it is the shared
 * `meterLlm`, so a GEO run's ledger entries look like every other LLM call's — which
 * also means its reported cost can now differ from before on any provider that reports
 * one. That difference is the correction, not a regression.
 */
export interface GeoMeter {
  /** `geo:<id>` — the pseudo-session a GEO run bills against. */
  sessionKey: string;
  /** Who asked for the run. */
  ownerSub: string;
}

export async function meterCompletion(meter: GeoMeter, model: string, res: LlmResult): Promise<number> {
  return meterLlm(res, { sessionKey: meter.sessionKey, ownerSub: meter.ownerSub, model, channelName: 'web' });
}
