import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { fakeLlm } from '../fakes/index.js';
import { clearWorkspace, loadStack, readLedger } from '../helpers/stack.js';

/**
 * `meterLlm` — the single place an LLM response becomes a ledger entry.
 *
 * Before this existed the same block was hand-written in six modules, and the sixth
 * (GEO) had drifted: no `cachedInputTokens`, no `upstream`, and priced from the local
 * table even when the gateway reported a cost. These tests pin the contract so a
 * seventh caller can't quietly re-diverge.
 */

/** Run one call through the real `complete()` so the response is a genuine one. */
async function oneResponse(llm: { complete: Function }, model = 'test/model-a') {
  return llm.complete([{ role: 'user', content: 'x' }], [], model) as Promise<any>;
}

describe('meterLlm', () => {
  beforeEach(async () => {
    fakeLlm().reset();
    await clearWorkspace();
  });
  afterEach(async () => {
    await clearWorkspace();
  });

  it('records every field the dashboard and the budget gate read', async () => {
    const { llm } = await loadStack();
    const { meterLlm } = await import('../../src/usage/meter.js');
    fakeLlm().enqueue({
      text: 'x',
      usage: { prompt_tokens: 900, completion_tokens: 100, prompt_tokens_details: { cached_tokens: 640 } },
      upstream: 'DeepInfra',
    });

    const res = await oneResponse(llm);
    const cost = await meterLlm(res, {
      sessionKey: 'm-1',
      model: 'test/model-a',
      channelName: 'web',
      roleId: 'pm', ownerSub: 'solo' });

    const [entry] = await readLedger();
    expect(entry).toMatchObject({
      sessionKey: 'm-1',
      roleId: 'pm',
      source: 'llm',
      provider: 'openrouter',
      keyId: 'openrouter',
      model: 'test/model-a',
      inputTokens: 900,
      outputTokens: 100,
      cachedInputTokens: 640,
      upstream: 'DeepInfra',
    });
    expect(cost).toBe(entry.costUSD);
  });

  it('writes nothing and costs nothing when the provider reported no usage', async () => {
    const { llm } = await loadStack();
    const { meterLlm } = await import('../../src/usage/meter.js');
    fakeLlm().enqueue({ kind: 'raw', body: { choices: [{ index: 0, message: { role: 'assistant', content: 'x' }, finish_reason: 'stop' }] } });

    const res = await oneResponse(llm);
    const cost = await meterLlm(res, { sessionKey: 'm-2', model: 'test/model-a', channelName: 'web', ownerSub: 'solo' });

    expect(cost).toBe(0);
    expect(await readLedger()).toHaveLength(0);
  });

  it('leaves roleId unset for spend that belongs to no role', async () => {
    const { llm } = await loadStack();
    const { meterLlm } = await import('../../src/usage/meter.js');
    fakeLlm().enqueue({ text: 'x' });

    await meterLlm(await oneResponse(llm), { sessionKey: 'm-3', model: 'test/model-a', channelName: 'web', ownerSub: 'solo' });

    expect((await readLedger())[0].roleId).toBeUndefined();
  });

  it('derives the account from the base URL', async () => {
    const { llmProvider } = await import('../../src/usage/meter.js');
    expect(llmProvider()).toBe('openrouter'); // the fake endpoint's path says so

    await loadStack({ OPENAI_BASE_URL: 'https://api.openai.com/v1' });
    const openai = await import('../../src/usage/meter.js');
    expect(openai.llmProvider()).toBe('openai');
  });
});

describe('GEO metering, now on the shared helper', () => {
  beforeEach(async () => {
    fakeLlm().reset();
    await clearWorkspace();
  });

  it('records cache and upstream, which the hand-rolled version dropped', async () => {
    const { llm } = await loadStack();
    const { meterCompletion } = await import('../../src/geo/meter.js');
    fakeLlm().enqueue({
      text: 'probe answer',
      usage: { prompt_tokens: 400, completion_tokens: 60, prompt_tokens_details: { cached_tokens: 128 } },
      upstream: 'CoreWeave',
    });

    const cost = await meterCompletion({ sessionKey: 'geo:run-1', ownerSub: 'solo' }, 'test/model-a', await oneResponse(llm));

    const [entry] = await readLedger();
    expect(entry).toMatchObject({
      sessionKey: 'geo:run-1',
      inputTokens: 400,
      cachedInputTokens: 128,
      upstream: 'CoreWeave',
    });
    expect(entry.roleId).toBeUndefined(); // GEO is a job, not a role
    expect(cost).toBe(entry.costUSD);
  });

  it('attributes the run to whoever asked for it, not to solo', async () => {
    // The bug this pins: `runGeoDiagnosis` took an `Owner`, used it for budgetGate and
    // saveReport, then handed the three helpers a bare `sessionKey` — so every probe,
    // judge and synth entry said `solo`. Worse than mis-attribution: the gate checked
    // the caller's own total while the spend accrued elsewhere, so a user's GEO runs
    // never counted against their own cap. `GeoMeter` bundles the two values so a
    // caller cannot supply one and forget the other.
    const { llm } = await loadStack();
    const { meterCompletion } = await import('../../src/geo/meter.js');
    fakeLlm().enqueue({ text: 'x', usage: { prompt_tokens: 10, completion_tokens: 2 } });

    await meterCompletion({ sessionKey: 'geo:run-3', ownerSub: 'user-a' }, 'test/model-a', await oneResponse(llm));

    expect((await readLedger())[0].ownerSub).toBe('user-a');
  });

  it('prefers the gateway-reported cost, which the hand-rolled version ignored', async () => {
    const { llm } = await loadStack();
    const { meterCompletion } = await import('../../src/geo/meter.js');
    fakeLlm().enqueue({
      text: 'x',
      usage: { prompt_tokens: 1_000_000, completion_tokens: 1_000_000, cost: 0.000042 },
    });

    const cost = await meterCompletion({ sessionKey: 'geo:run-2', ownerSub: 'solo' }, 'test/model-a', await oneResponse(llm));

    // The table would have said $3.00 (fixtures/billing.json: $1/M in, $2/M out).
    expect(cost).toBeCloseTo(0.000042, 9);
  });
});
