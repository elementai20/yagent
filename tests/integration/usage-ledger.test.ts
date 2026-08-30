import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { fakeLlm } from '../fakes/index.js';
import { captureEvents, clearWorkspace, loadStack, readLedger } from '../helpers/stack.js';
import { SOLO_OWNER } from '../../src/owner.js';

/**
 * Every LLM call must land in `.usage/ledger.jsonl` with the fields the dashboard and
 * the budget gate read. This is the accounting contract, and it is the surface most
 * at risk in the pi swap: `prompt_tokens` becomes `inputTokens`, `cached_tokens`
 * becomes `cacheRead`, and cost stops coming from the gateway (DESIGN §6 D3).
 *
 * Everything asserted here must survive that. If `upstream` or `cachedInputTokens`
 * goes missing, this file is what says so.
 */

async function writeBilling(budgets: unknown[]): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'yagent-billing-'));
  const file = path.join(dir, 'billing.json');
  await fs.writeFile(
    file,
    JSON.stringify({
      keys: [{ id: 'openrouter', provider: 'openrouter', label: 'test' }],
      budgets,
      pricing: { 'test/model-a': { inUSDPerM: 1, outUSDPerM: 2 }, default: { inUSDPerM: 0, outUSDPerM: 0 } },
    }),
  );
  return file;
}

describe('usage ledger', () => {
  beforeEach(async () => {
    fakeLlm().reset();
    await clearWorkspace();
  });
  afterEach(async () => {
    await clearWorkspace();
  });

  it('writes one entry per LLM call with tokens, cache and upstream', async () => {
    const { runTurn, ToolRegistry } = await loadStack();
    fakeLlm().enqueue({
      text: 'done',
      usage: { prompt_tokens: 1000, completion_tokens: 500, prompt_tokens_details: { cached_tokens: 640 } },
      upstream: 'DeepInfra',
    });

    await runTurn(new ToolRegistry(), { owner: SOLO_OWNER, sessionKey: 'led-1', text: 'go', roleId: 'assistant' });

    const ledger = await readLedger();
    expect(ledger).toHaveLength(1);
    expect(ledger[0]).toMatchObject({
      sessionKey: 'led-1',
      source: 'llm',
      provider: 'openrouter',
      model: 'test/model-a',
      inputTokens: 1000,
      outputTokens: 500,
      cachedInputTokens: 640,
      upstream: 'DeepInfra',
      roleId: 'assistant',
    });
  });

  it('meters every iteration of a multi-call turn, not just the first', async () => {
    const { runTurn, ToolRegistry } = await loadStack();
    const registry = new ToolRegistry();
    registry.register({
      name: 'read_file',
      description: 'stub',
      parameters: { type: 'object', properties: {} },
      async run() {
        return 'contents';
      },
    });

    fakeLlm().enqueue(
      { kind: 'toolCalls', toolCalls: [{ name: 'read_file', args: {} }], usage: { prompt_tokens: 100, completion_tokens: 10 } },
      { text: 'done', usage: { prompt_tokens: 300, completion_tokens: 20 } },
    );

    await runTurn(registry, { owner: SOLO_OWNER, sessionKey: 'led-2', text: 'go' });

    const ledger = await readLedger();
    expect(ledger).toHaveLength(2);
    expect(ledger.map((e) => e.inputTokens)).toEqual([100, 300]);
  });

  it('prices from the token counts when the gateway reports no cost', async () => {
    const { runTurn, ToolRegistry } = await loadStack();
    fakeLlm().enqueue({ text: 'x', usage: { prompt_tokens: 1_000_000, completion_tokens: 1_000_000 } });

    await runTurn(new ToolRegistry(), { owner: SOLO_OWNER, sessionKey: 'led-3', text: 'go' });

    // fixtures/billing.json: test/model-a is $1/M in, $2/M out.
    const [entry] = await readLedger();
    expect(entry.costUSD).toBeCloseTo(3, 6);
  });

  it('prefers the cost the provider reports over the local price table', async () => {
    // Measured on this stack: a turn reported 9,480 input tokens of which 9,280 were
    // cached, so the price table overstated that call ~8x. When the gateway sends a
    // number, it wins.
    const { runTurn, ToolRegistry } = await loadStack();
    fakeLlm().enqueue({
      text: 'x',
      usage: { prompt_tokens: 1_000_000, completion_tokens: 1_000_000, cost: 0.000042 },
    });

    await runTurn(new ToolRegistry(), { owner: SOLO_OWNER, sessionKey: 'led-4', text: 'go' });

    const [entry] = await readLedger();
    expect(entry.costUSD).toBeCloseTo(0.000042, 9);
  });

  it('emits cost:update for every metered call', async () => {
    const { runTurn, bus, ToolRegistry } = await loadStack();
    const cap = captureEvents(bus);
    fakeLlm().enqueue({ text: 'x' });

    await runTurn(new ToolRegistry(), { owner: SOLO_OWNER, sessionKey: 'led-5', text: 'go' });

    expect(cap.ofType('cost:update')).toHaveLength(1);
    expect(cap.ofType('cost:update')[0].entry.sessionKey).toBe('led-5');
    cap.stop();
  });
});

describe('budget enforcement', () => {
  beforeEach(async () => {
    fakeLlm().reset();
    await clearWorkspace();
  });

  it('blocks the turn before spending anything when a budget is already over', async () => {
    const billing = await writeBilling([{ id: 'tiny', scope: 'global', limitUSD: 0.000001, periodDays: 30 }]);
    const { runTurn, bus, ToolRegistry } = await loadStack({ BILLING_FILE: billing });
    const cap = captureEvents(bus);

    // Prime the ledger so the cap is already exceeded.
    fakeLlm().enqueue({ text: 'first', usage: { prompt_tokens: 1_000_000, completion_tokens: 0 } });
    await runTurn(new ToolRegistry(), { owner: SOLO_OWNER, sessionKey: 'bud-1', text: 'one' });

    const before = fakeLlm().requests.length;
    const out = await runTurn(new ToolRegistry(), { owner: SOLO_OWNER, sessionKey: 'bud-1', text: 'two' });

    expect(out).toMatch(/^\[budget\]/);
    expect(fakeLlm().requests.length).toBe(before); // not one more call
    expect(cap.ofType('budget:alert').length).toBeGreaterThan(0);
    cap.stop();
  });

  it('re-checks the budget between iterations, not just once per turn', async () => {
    // A `hard` task gets twice the iterations — exactly the shape that burns through a
    // cap mid-turn. The gate has to run every iteration.
    const billing = await writeBilling([{ id: 'small', scope: 'global', limitUSD: 0.5, periodDays: 30 }]);
    const { runTurn, ToolRegistry } = await loadStack({ BILLING_FILE: billing, MAX_ITERATIONS: '5' });
    const registry = new ToolRegistry();
    registry.register({
      name: 'read_file',
      description: 'stub',
      parameters: { type: 'object', properties: {} },
      async run() {
        return 'more';
      },
    });

    // Each call costs $1 at the fixture rate — so the second iteration must not happen.
    fakeLlm().enqueue(
      { kind: 'toolCalls', toolCalls: [{ name: 'read_file', args: {} }], usage: { prompt_tokens: 1_000_000, completion_tokens: 0 } },
      { kind: 'toolCalls', toolCalls: [{ name: 'read_file', args: {} }], usage: { prompt_tokens: 1_000_000, completion_tokens: 0 } },
      { text: 'never reached' },
    );

    await runTurn(registry, { owner: SOLO_OWNER, sessionKey: 'bud-2', text: 'go' });

    expect(fakeLlm().requests).toHaveLength(1);
  });
});
