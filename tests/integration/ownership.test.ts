import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { fakeLlm } from '../fakes/index.js';
import { clearWorkspace, loadStack, readLedger } from '../helpers/stack.js';
import type { AgentEvent } from '../../src/events.js';

/**
 * Ownership attribution — the half of multi-user that **cannot be added later**.
 *
 * Everything else in the isolation work is a filter that can be written whenever
 * someone gets round to it. This is not: a ledger entry written without an owner is
 * unattributable forever, because after the fact there is no way to tell whose 9,480
 * tokens those were. The same goes for the event stream — an event with no owner is
 * one the web channel cannot decide whether to send you, which is exactly why the
 * fan-out was unconditional and a second person's `llm:delta` streamed into your tab.
 *
 * So these tests pin *attribution*, not access control. They are the regression guard
 * on the one property that a later commit cannot repair.
 */
describe('ownership attribution', () => {
  beforeEach(async () => {
    fakeLlm().reset();
    await clearWorkspace();
  });
  afterEach(async () => {
    await clearWorkspace();
  });

  it('stamps the turn owner on every event the fan-out has to filter by', async () => {
    const { bus, runTurn, ToolRegistry } = await loadStack();
    fakeLlm().enqueue({ text: 'done' });

    const seen: AgentEvent[] = [];
    bus.onEvent((e) => seen.push(e));

    await runTurn(new ToolRegistry(), {
      sessionKey: 'own-1',
      text: 'hello',
      channelName: 'web',
      owner: { sub: 'user-a' },
    });

    expect(seen.length).toBeGreaterThan(0);
    // Not "most of them" — the WebSocket sends whatever the bus emits, so a single
    // unstamped event type is a single leak, and it would be the one nobody tested.
    expect(seen.filter((e) => e.ownerSub !== 'user-a')).toEqual([]);
    expect(seen.map((e) => e.type)).toContain('turn:end');
  });

  it('falls back to the solo owner rather than leaving an event unowned', async () => {
    // Auth is self-disabling, so a turn with no signed-in user is the normal case for
    // the CLI and Discord channels. `undefined` there would reintroduce exactly the
    // "nothing to filter by" hole that the required field exists to close.
    const { bus, runTurn, ToolRegistry } = await loadStack();
    fakeLlm().enqueue({ text: 'done' });

    const seen: AgentEvent[] = [];
    bus.onEvent((e) => seen.push(e));
    await runTurn(new ToolRegistry(), { sessionKey: 'own-2', text: 'hello', channelName: 'cli' });

    expect(seen.length).toBeGreaterThan(0);
    expect(seen.filter((e) => e.ownerSub !== 'solo')).toEqual([]);
  });

  it('attributes spend in the ledger, including the triage call', async () => {
    // Triage is a second, separate billed call on the same turn. It was already the
    // call most likely to be forgotten when a field is added to `UsageEntry` — it is
    // metered from `triage.ts`, not from the loop — so it is named explicitly here.
    const { runTurn, ToolRegistry } = await loadStack({ ENABLE_TRIAGE: 'true' });
    fakeLlm().enqueue({ text: JSON.stringify({ difficulty: 'easy', reason: 'x' }) });
    fakeLlm().enqueue({ text: 'done' });

    await runTurn(new ToolRegistry(), {
      sessionKey: 'own-3',
      text: 'hello',
      channelName: 'web',
      owner: { sub: 'user-b' },
    });

    const entries = await readLedger();
    expect(entries.length).toBe(2);
    expect(entries.every((e) => e.ownerSub === 'user-b')).toBe(true);
  });

  it('keeps two owners apart in the ledger', async () => {
    const { runTurn, ToolRegistry } = await loadStack();
    const registry = new ToolRegistry();
    fakeLlm().enqueue({ text: 'a' });
    fakeLlm().enqueue({ text: 'b' });

    await runTurn(registry, { sessionKey: 's-a', text: 'x', channelName: 'web', owner: { sub: 'user-a' } });
    await runTurn(registry, { sessionKey: 's-b', text: 'x', channelName: 'web', owner: { sub: 'user-b' } });

    const bySub = (await readLedger()).map((e) => e.ownerSub);
    expect(bySub).toEqual(['user-a', 'user-b']);
  });
});
