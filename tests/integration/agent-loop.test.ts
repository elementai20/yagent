import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { fakeLlm } from '../fakes/index.js';
import { captureEvents, clearWorkspace, loadStack } from '../helpers/stack.js';
import type { Tool, ToolContext } from '../../src/tools/types.js';
import { SOLO_OWNER } from '../../src/owner.js';

/**
 * The agent loop's observable behaviour: what it returns, what it emits on the bus,
 * what it leaves on disk, and what it sends to the model on the next iteration.
 *
 * This file is the regression net for the pi swap. Everything asserted here is a
 * contract the web UI, the ledger and the session store depend on, so it must pass
 * **unchanged** before and after `src/llm.ts` is reimplemented. If a test here needs
 * editing to make the refactor pass, that is the refactor changing behaviour.
 */

/** A recording stub tool. `name` matters: READONLY_TOOLS is keyed on real tool names. */
function stubTool(name: string, result: string | ((args: any) => string)): Tool & { calls: any[] } {
  const calls: any[] = [];
  return {
    name,
    description: `stub ${name}`,
    parameters: { type: 'object', properties: { q: { type: 'string' } } },
    calls,
    async run(args: Record<string, unknown>, ctx: ToolContext) {
      calls.push({ args, ctx: { ...ctx } });
      return typeof result === 'function' ? result(args) : result;
    },
  } as Tool & { calls: any[] };
}

describe('agent loop', () => {
  beforeEach(async () => {
    fakeLlm().reset();
    await clearWorkspace();
  });
  afterEach(async () => {
    await clearWorkspace();
  });

  it('returns the model text and emits the turn lifecycle', async () => {
    const { runTurn, bus, ToolRegistry } = await loadStack();
    const cap = captureEvents(bus);
    fakeLlm().enqueue({ text: '做完了' });

    const out = await runTurn(new ToolRegistry(), { owner: SOLO_OWNER, sessionKey: 'test-1', text: '你好' });

    expect(out).toBe('做完了');
    expect(cap.types()).toEqual(
      expect.arrayContaining(['turn:start', 'llm:response', 'context:update', 'turn:end']),
    );
    expect(cap.types()[0]).toBe('turn:start');
    expect(cap.types().at(-1)).toBe('turn:end');
    const end = cap.ofType('turn:end')[0];
    expect(end.finalText).toBe('做完了');
    cap.stop();
  });

  it('runs a tool call and feeds the result back for the next iteration', async () => {
    const { runTurn, bus, ToolRegistry } = await loadStack();
    const registry = new ToolRegistry();
    const tool = stubTool('read_file', 'file contents here');
    registry.register(tool);
    const cap = captureEvents(bus);

    fakeLlm().enqueue(
      { kind: 'toolCalls', toolCalls: [{ id: 'c1', name: 'read_file', args: { q: 'a.txt' } }] },
      { text: '看完了' },
    );

    const out = await runTurn(registry, { owner: SOLO_OWNER, sessionKey: 'test-2', text: '讀檔' });

    expect(out).toBe('看完了');
    expect(tool.calls).toHaveLength(1);
    expect(tool.calls[0].args).toEqual({ q: 'a.txt' });

    // The tool result must reach the model on the next call, paired to its call id.
    const second = fakeLlm().requests[1].body;
    const toolMsg = second.messages.find((m: any) => m.role === 'tool');
    expect(toolMsg).toMatchObject({ role: 'tool', tool_call_id: 'c1', content: 'file contents here' });

    expect(cap.ofType('tool:call')[0]).toMatchObject({ name: 'read_file', args: { q: 'a.txt' } });
    expect(cap.ofType('tool:result')[0]).toMatchObject({ name: 'read_file', result: 'file contents here' });
    cap.stop();
  });

  it('passes turn context to the tool', async () => {
    const { runTurn, ToolRegistry } = await loadStack();
    const registry = new ToolRegistry();
    const tool = stubTool('read_file', 'ok');
    registry.register(tool);

    fakeLlm().enqueue(
      { kind: 'toolCalls', toolCalls: [{ name: 'read_file', args: {} }] },
      { text: 'done' },
    );

    await runTurn(registry, { owner: SOLO_OWNER, sessionKey: 'test-ctx', text: 'go', channelName: 'web' });

    expect(tool.calls[0].ctx).toMatchObject({
      sessionKey: 'test-ctx',
      channel: 'web',
      roleId: 'assistant',
      delegationDepth: 0,
    });
  });

  it('turns malformed tool arguments into a recoverable tool result instead of a dead turn', async () => {
    const { runTurn, ToolRegistry } = await loadStack();
    const registry = new ToolRegistry();
    const tool = stubTool('read_file', 'should not run');
    registry.register(tool);

    fakeLlm().enqueue(
      // Arguments the model got wrong: not valid JSON.
      { kind: 'toolCalls', toolCalls: [{ id: 'bad', name: 'read_file', args: '{"q": ' }] },
      { text: 'recovered' },
    );

    const out = await runTurn(registry, { owner: SOLO_OWNER, sessionKey: 'test-3', text: 'go' });

    expect(out).toBe('recovered');
    expect(tool.calls).toHaveLength(0); // the tool must never see broken args

    const toolMsg = fakeLlm().requests[1].body.messages.find((m: any) => m.role === 'tool');
    expect(toolMsg.tool_call_id).toBe('bad');
    expect(toolMsg.content).toMatch(/could not parse your arguments as JSON/i);
  });

  it('surfaces a throwing tool as an error string rather than crashing the turn', async () => {
    const { runTurn, ToolRegistry } = await loadStack();
    const registry = new ToolRegistry();
    registry.register({
      name: 'read_file',
      description: 'boom',
      parameters: { type: 'object', properties: {} },
      async run() {
        throw new Error('disk on fire');
      },
    });

    fakeLlm().enqueue(
      { kind: 'toolCalls', toolCalls: [{ id: 'c1', name: 'read_file', args: {} }] },
      { text: 'handled' },
    );

    const out = await runTurn(registry, { owner: SOLO_OWNER, sessionKey: 'test-4', text: 'go' });

    expect(out).toBe('handled');
    const toolMsg = fakeLlm().requests[1].body.messages.find((m: any) => m.role === 'tool');
    expect(toolMsg.content).toMatch(/Error: disk on fire/);
  });

  it('reports an unknown tool back to the model', async () => {
    const { runTurn, ToolRegistry } = await loadStack();
    fakeLlm().enqueue(
      { kind: 'toolCalls', toolCalls: [{ id: 'c1', name: 'no_such_tool', args: {} }] },
      { text: 'ok' },
    );

    await runTurn(new ToolRegistry(), { owner: SOLO_OWNER, sessionKey: 'test-5', text: 'go' });

    const toolMsg = fakeLlm().requests[1].body.messages.find((m: any) => m.role === 'tool');
    expect(toolMsg.content).toMatch(/unknown tool/i);
  });

  it('caps an oversized tool result before it enters the history', async () => {
    const { runTurn, ToolRegistry } = await loadStack();
    const registry = new ToolRegistry();
    registry.register(stubTool('read_file', 'x'.repeat(50_000)));

    fakeLlm().enqueue(
      { kind: 'toolCalls', toolCalls: [{ id: 'c1', name: 'read_file', args: {} }] },
      { text: 'ok' },
    );

    await runTurn(registry, { owner: SOLO_OWNER, sessionKey: 'test-6', text: 'go' });

    const toolMsg = fakeLlm().requests[1].body.messages.find((m: any) => m.role === 'tool');
    expect(toolMsg.content.length).toBeLessThan(25_000);
    expect(toolMsg.content).toMatch(/truncated/i);
  });

  it('stops at the iteration cap with an explanatory reply', async () => {
    const { runTurn, ToolRegistry } = await loadStack({ MAX_ITERATIONS: '2' });
    const registry = new ToolRegistry();
    registry.register(stubTool('read_file', 'again'));

    // Always calls a tool, never concludes.
    fakeLlm().enqueue(
      { kind: 'toolCalls', toolCalls: [{ name: 'read_file', args: {} }] },
      { kind: 'toolCalls', toolCalls: [{ name: 'read_file', args: {} }] },
    );

    const out = await runTurn(registry, { owner: SOLO_OWNER, sessionKey: 'test-7', text: 'go' });

    expect(fakeLlm().requests).toHaveLength(2);
    expect(out).toMatch(/沒有給出結論/);
  });

  /**
   * A turn can end with nothing usable for three different reasons, and for a long time
   * they all produced the same sentence: "ran out of iterations, your task was too big".
   *
   * That sentence cost ten days. `minimax/minimax-m3` does not tool-call at all through
   * OpenRouter (measured 0/18, against 3/3 for m2.5 and m2.7), so every turn either
   * narrated or returned nothing — and the loop, having run exactly once, blamed the
   * task. These pin that each ending is named for what actually happened.
   */
  it('says the model returned nothing, rather than blaming the size of the task', async () => {
    const { runTurn, ToolRegistry } = await loadStack({ MAX_ITERATIONS: '6' });
    const registry = new ToolRegistry();
    registry.register(stubTool('read_file', 'never runs'));

    // No text, no tool calls, finish_reason stop — what a model that can't tool-call does.
    fakeLlm().enqueue({ text: '' });

    const out = await runTurn(registry, { owner: SOLO_OWNER, sessionKey: 'empty-1', text: 'go' });

    expect(fakeLlm().requests).toHaveLength(1); // it stopped after one call...
    expect(out).toMatch(/第 1 圈/); // ...so it must not claim otherwise
    expect(out).toMatch(/空的訊息/);
    expect(out).not.toMatch(/連續 6 圈/);
  });

  it('names the model when tools were offered and none were called', async () => {
    // The actionable half: an empty turn with tools on the table is nearly always the
    // model, not the prompt. Saying which model is what turns a ten-day hunt into a
    // one-line env change.
    const { runTurn, ToolRegistry } = await loadStack();
    const registry = new ToolRegistry();
    registry.register(stubTool('read_file', 'never runs'));
    fakeLlm().enqueue({ text: '' });

    const out = await runTurn(registry, { owner: SOLO_OWNER, sessionKey: 'empty-2', text: 'go' });

    expect(out).toMatch(/tool calling/i);
    expect(out).toMatch(/test\/model-a/); // the model actually used
  });

  it('surfaces the thinking the model produced before giving up', async () => {
    // The model usually *did* decide what to do — it just never emitted it. Before pi
    // this was unreachable: the OpenAI SDK path only ever read `delta.content`.
    const { runTurn, ToolRegistry } = await loadStack();
    fakeLlm().enqueue({ text: '', reasoning: 'I should call read_file on notes/a.md' });

    const out = await runTurn(new ToolRegistry(), { owner: SOLO_OWNER, sessionKey: 'empty-3', text: 'go' });

    expect(out).toMatch(/I should call read_file/);
  });

  it('still blames the iteration cap when the loop really did exhaust it', async () => {
    // The other side of the same coin: the original message must survive for the case
    // it was written for, or this fix just moves the misdiagnosis somewhere else.
    const { runTurn, ToolRegistry } = await loadStack({ MAX_ITERATIONS: '2' });
    const registry = new ToolRegistry();
    registry.register(stubTool('read_file', 'again'));
    fakeLlm().enqueue(
      { kind: 'toolCalls', toolCalls: [{ name: 'read_file', args: {} }] },
      { kind: 'toolCalls', toolCalls: [{ name: 'read_file', args: {} }] },
    );

    const out = await runTurn(registry, { owner: SOLO_OWNER, sessionKey: 'cap-1', text: 'go' });

    expect(out).toMatch(/連續 2 圈/);
    expect(out).not.toMatch(/空的訊息/);
  });

  it('surfaces an LLM failure as reply text instead of throwing out of the loop', async () => {
    const { runTurn, ToolRegistry } = await loadStack();
    fakeLlm().enqueue({ kind: 'raw', status: 200, body: { error: { message: 'upstream exploded' } } });

    const out = await runTurn(new ToolRegistry(), { owner: SOLO_OWNER, sessionKey: 'test-8', text: 'go' });

    expect(out).toMatch(/^\[agent error\]/);
    expect(out).toMatch(/upstream exploded/i);
  });
});

describe('agent loop — tool visibility', () => {
  beforeEach(async () => {
    fakeLlm().reset();
    await clearWorkspace();
  });

  it('advise mode offers only read-only tools to the model', async () => {
    const { runTurn, ToolRegistry } = await loadStack();
    const registry = new ToolRegistry();
    registry.register(stubTool('read_file', 'r'));       // read-only
    registry.register(stubTool('list_files', 'r'));      // read-only
    registry.register(stubTool('write_file', 'w'));      // NOT read-only
    registry.register(stubTool('dispatch_coding_task', 'd')); // NOT read-only

    fakeLlm().enqueue({ text: 'advice only' });

    await runTurn(registry, { owner: SOLO_OWNER, sessionKey: 'test-advise', text: 'go', actionMode: 'advise' });

    const names = fakeLlm().lastRequest()!.body.tools.map((t: any) => t.function.name);
    expect(names).toEqual(expect.arrayContaining(['read_file', 'list_files']));
    expect(names).not.toContain('write_file');
    expect(names).not.toContain('dispatch_coding_task');
  });

  it('act mode offers every registered tool', async () => {
    const { runTurn, ToolRegistry } = await loadStack();
    const registry = new ToolRegistry();
    registry.register(stubTool('read_file', 'r'));
    registry.register(stubTool('write_file', 'w'));

    fakeLlm().enqueue({ text: 'ok' });

    await runTurn(registry, { owner: SOLO_OWNER, sessionKey: 'test-act', text: 'go', actionMode: 'act' });

    const names = fakeLlm().lastRequest()!.body.tools.map((t: any) => t.function.name);
    expect(names).toEqual(expect.arrayContaining(['read_file', 'write_file']));
  });
});
