import type OpenAI from 'openai';
import { llmProvider, meterLlm } from '../usage/meter.js';

/** Provider/key the GEO job bills against (all probes route via the configured endpoint). */
export const GEO_PROVIDER = llmProvider();

/**
 * Meter one GEO probe/judge/synth call. Attributed to the `geo:<id>` session with no
 * role — GEO is a job, not a role.
 *
 * This used to be its own hand-rolled `UsageEntry`, and it had drifted: it dropped
 * `cachedInputTokens` and `upstream`, and it priced from the local table
 * (`computeLlmCost`) even when the gateway reported a real cost. Now it is the shared
 * `meterLlm`, so a GEO run's ledger entries look like every other LLM call's — which
 * also means its reported cost can now differ from before on any provider that reports
 * one. That difference is the correction, not a regression.
 */
export async function meterCompletion(
  sessionKey: string,
  model: string,
  res: OpenAI.Chat.ChatCompletion,
): Promise<number> {
  return meterLlm(res, { sessionKey, model, channelName: 'web' });
}
