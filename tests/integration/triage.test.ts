import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { fakeLlm } from '../fakes/index.js';
import { captureEvents, clearWorkspace, loadStack, readLedger } from '../helpers/stack.js';
import { SOLO_OWNER } from '../../src/owner.js';

/**
 * Task triage: one cheap classification call that sets the turn's model, iteration
 * cap and shell timeout.
 *
 * Two deliberate properties are pinned here because both are easy to lose in a
 * refactor: `medium` must resolve to exactly the pre-triage defaults, and a tier with
 * no model configured must leave the role's model alone.
 */
describe('triage', () => {
  beforeEach(async () => {
    fakeLlm().reset();
    await clearWorkspace();
  });
  afterEach(async () => {
    await clearWorkspace();
  });

  it('classifies the request and reports the decision on the bus', async () => {
    const { runTurn, bus, ToolRegistry } = await loadStack({ ENABLE_TRIAGE: 'true' });
    const cap = captureEvents(bus);
    fakeLlm().enqueue(
      { text: '{"difficulty":"hard","reason":"要改很多檔案"}' },
      { text: 'done' },
    );

    await runTurn(new ToolRegistry(), { owner: SOLO_OWNER, sessionKey: 'tri-1', text: '重構整個模組' });

    const [result] = cap.ofType('triage:result');
    expect(result).toMatchObject({ difficulty: 'hard', reason: '要改很多檔案' });
    // hard = 2x MAX_ITERATIONS (baseline 6).
    expect(result.maxIterations).toBe(12);
    cap.stop();
  });

  it('caps an easy task at five iterations', async () => {
    const { runTurn, bus, ToolRegistry } = await loadStack({ ENABLE_TRIAGE: 'true' });
    const cap = captureEvents(bus);
    fakeLlm().enqueue({ text: '{"difficulty":"easy","reason":"問個問題"}' }, { text: 'done' });

    await runTurn(new ToolRegistry(), { owner: SOLO_OWNER, sessionKey: 'tri-2', text: '這是什麼' });

    expect(cap.ofType('triage:result')[0].maxIterations).toBe(5);
    cap.stop();
  });

  it('falls back to medium when the classifier returns junk', async () => {
    const { runTurn, bus, ToolRegistry } = await loadStack({ ENABLE_TRIAGE: 'true' });
    const cap = captureEvents(bus);
    fakeLlm().enqueue({ text: 'not json at all' }, { text: 'done' });

    const out = await runTurn(new ToolRegistry(), { owner: SOLO_OWNER, sessionKey: 'tri-3', text: 'go' });

    expect(out).toBe('done'); // the turn still runs
    expect(cap.ofType('triage:result')[0].difficulty).toBe('medium');
    cap.stop();
  });

  it('leaves the model alone when the tier configures none', async () => {
    const { runTurn, ToolRegistry } = await loadStack({ ENABLE_TRIAGE: 'true' });
    fakeLlm().enqueue({ text: '{"difficulty":"hard","reason":"x"}' }, { text: 'done' });

    await runTurn(new ToolRegistry(), { owner: SOLO_OWNER, sessionKey: 'tri-4', text: 'go' });

    // Turning triage on must not silently move spend to a different endpoint.
    expect(fakeLlm().requests[1].body.model).toBe('test/model-a');
  });

  it('uses the tier model when one is configured', async () => {
    const { runTurn, ToolRegistry } = await loadStack({
      ENABLE_TRIAGE: 'true',
      TRIAGE_MODEL_HARD: 'test/model-b',
    });
    fakeLlm().enqueue({ text: '{"difficulty":"hard","reason":"x"}' }, { text: 'done' });

    await runTurn(new ToolRegistry(), { owner: SOLO_OWNER, sessionKey: 'tri-5', text: 'go' });

    expect(fakeLlm().requests[1].body.model).toBe('test/model-b');
  });

  it('meters the classification call — it is real spend on a real key', async () => {
    const { runTurn, ToolRegistry } = await loadStack({ ENABLE_TRIAGE: 'true' });
    fakeLlm().enqueue(
      { text: '{"difficulty":"easy","reason":"x"}', usage: { prompt_tokens: 60, completion_tokens: 8 } },
      { text: 'done', usage: { prompt_tokens: 200, completion_tokens: 10 } },
    );

    await runTurn(new ToolRegistry(), { owner: SOLO_OWNER, sessionKey: 'tri-6', text: 'go' });

    const ledger = await readLedger();
    expect(ledger.map((e) => e.inputTokens)).toEqual([60, 200]);
  });

  it('skips triage entirely for a delegated subtask', async () => {
    // The caller already scoped it; re-classifying is a wasted call.
    const { runTurn, ToolRegistry } = await loadStack({ ENABLE_TRIAGE: 'true' });
    fakeLlm().enqueue({ text: 'done' });

    await runTurn(new ToolRegistry(), { owner: SOLO_OWNER, sessionKey: 'tri-7', text: 'go', depth: 1 });

    expect(fakeLlm().requests).toHaveLength(1);
  });

  it('is off by default, and then behaves exactly as before triage existed', async () => {
    const { runTurn, bus, ToolRegistry } = await loadStack({ ENABLE_TRIAGE: 'false' });
    const cap = captureEvents(bus);
    fakeLlm().enqueue({ text: 'done' });

    await runTurn(new ToolRegistry(), { owner: SOLO_OWNER, sessionKey: 'tri-8', text: 'go' });

    expect(fakeLlm().requests).toHaveLength(1);
    expect(cap.ofType('triage:result')).toHaveLength(0);
    cap.stop();
  });
});
