import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { fakeLlm } from '../fakes/index.js';
import { clearWorkspace, loadStack, readLedger } from '../helpers/stack.js';
import type { AgentEvent } from '../../src/events.js';
import { SOLO_OWNER } from '../../src/owner.js';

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

  it('stamps the solo owner rather than leaving an event unowned', async () => {
    // Auth is self-disabling, so a turn with no signed-in user is the normal case for
    // the CLI and Discord channels. Those channels now pass SOLO_OWNER themselves —
    // `owner` is required, precisely so that "nobody is signed in" has to be *said*
    // somewhere rather than arrived at by a default nobody notices.
    const { bus, runTurn, ToolRegistry } = await loadStack();
    fakeLlm().enqueue({ text: 'done' });

    const seen: AgentEvent[] = [];
    bus.onEvent((e) => seen.push(e));
    await runTurn(new ToolRegistry(), { owner: SOLO_OWNER, sessionKey: 'own-2', text: 'hello', channelName: 'cli' });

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

describe('isolation between two owners', () => {
  beforeEach(async () => {
    fakeLlm().reset();
    await clearWorkspace();
  });
  afterEach(async () => {
    await clearWorkspace();
  });

  it('keeps one owner out of another owner’s history under the same session key', async () => {
    // Both people have a session called `cli` — the keys collide by design, because a
    // key is only a filename inside an owner's directory now. If that were not true the
    // second write would overwrite the first.
    const { runTurn, ToolRegistry, loadSession } = await loadStack();
    const registry = new ToolRegistry();
    fakeLlm().enqueue({ text: 'answer for A' });
    fakeLlm().enqueue({ text: 'answer for B' });

    await runTurn(registry, { sessionKey: 'cli', text: 'A asks', channelName: 'web', owner: { sub: 'user-a' } });
    await runTurn(registry, { sessionKey: 'cli', text: 'B asks', channelName: 'web', owner: { sub: 'user-b' } });

    const a = JSON.stringify(await loadSession('cli', { sub: 'user-a' }));
    const b = JSON.stringify(await loadSession('cli', { sub: 'user-b' }));
    expect(a).toContain('A asks');
    expect(a).not.toContain('B asks');
    expect(b).toContain('B asks');
    expect(b).not.toContain('A asks');
  });

  it('does not let one owner’s abort stop the other’s identically-named session', async () => {
    // The registry used to be one global Set keyed by session key, so pressing 停止 on
    // your `cli` marked everyone's `cli`.
    const { abort } = await loadStack();
    abort.requestAbort('cli', { sub: 'user-a' });

    expect(abort.isAborting('cli', { sub: 'user-a' })).toBe(true);
    expect(abort.isAborting('cli', { sub: 'user-b' })).toBe(false);
    // …and the diagnostics endpoint must not report the other person's keys back.
    expect(abort.listAborting({ sub: 'user-b' })).toEqual([]);
  });

  it('gives each owner their own rooms, including one that slugs to the same id', async () => {
    // 「會議室」 slugs to nothing, so both fall back to the id `room`. Flat, that was one
    // file and one shared transcript.
    const { rooms } = await loadStack();
    const a = await rooms.createRoom('會議室', { sub: 'user-a' });
    const b = await rooms.createRoom('會議室', { sub: 'user-b' });
    expect(a.id).toBe(b.id);

    expect((await rooms.listRooms({ sub: 'user-a' })).length).toBe(1);
    expect(await rooms.loadRoom(a.id, { sub: 'user-b' })).not.toBeNull();
    // Deleting A's room leaves B's alone despite the shared id.
    await rooms.deleteRoom(a.id, { sub: 'user-a' });
    expect(await rooms.loadRoom(a.id, { sub: 'user-a' })).toBeNull();
    expect(await rooms.loadRoom(b.id, { sub: 'user-b' })).not.toBeNull();
  });
});

describe('tool workspace (期 2)', () => {
  beforeEach(async () => {
    fakeLlm().reset();
    await clearWorkspace();
  });
  afterEach(async () => {
    await clearWorkspace();
  });

  /** A turn that writes one file through the real `write_file` tool. */
  async function writeAs(stack: any, owner: { sub: string }, name: string, body: string) {
    const { runTurn, ToolRegistry } = stack;
    const { writeFileTool } = await import('../../src/tools/writeFile.js');
    const registry = new ToolRegistry();
    registry.register(writeFileTool);
    fakeLlm().enqueue({ kind: 'toolCalls', toolCalls: [{ id: 'w1', name: 'write_file', args: { filename: name, content: body } }] });
    fakeLlm().enqueue({ text: 'written' });
    await runTurn(registry, { sessionKey: `w-${owner.sub}`, text: 'write it', channelName: 'web', owner });
  }

  it('gives each owner their own files, under the same filename', async () => {
    // `notes.md` is the canonical case: the agent's habitual scratch file, so two
    // people's agents were writing to one path and reading each other's last thought.
    const stack = await loadStack();
    await writeAs(stack, { sub: 'user-a' }, 'notes.md', 'A 的筆記');
    await writeAs(stack, { sub: 'user-b' }, 'notes.md', 'B 的筆記');

    const { toolWorkspace } = await import('../../src/owner.js');
    const fs = await import('fs/promises');
    expect(await fs.readFile(`${toolWorkspace({ sub: 'user-a' })}/notes.md`, 'utf8')).toBe('A 的筆記');
    expect(await fs.readFile(`${toolWorkspace({ sub: 'user-b' })}/notes.md`, 'utf8')).toBe('B 的筆記');
  });

  it('cannot read the other owner’s file, even naming it exactly', async () => {
    const stack = await loadStack();
    await writeAs(stack, { sub: 'user-a' }, 'secret.md', 'A 的秘密');

    const { readFileTool } = await import('../../src/tools/readFile.js');
    const { toolWorkspace } = await import('../../src/owner.js');
    // Through the registry, because that is the path the loop takes: it turns a throw
    // into an `Error: …` string, so "file not found" and "refused" both come back as
    // text the model reads rather than as an exception.
    const registry = new stack.ToolRegistry();
    registry.register(readFileTool);
    const asB = {
      sessionKey: 's',
      workspaceDir: toolWorkspace({ sub: 'user-b' }),
      channel: 'web',
      owner: { sub: 'user-b' },
    };

    // Both spellings: the relative name (resolves inside B's own workspace, so it simply
    // is not there) and A's absolute path (refused by the containment guard, not merely
    // missed — the guard is what makes knowing the path useless).
    const relative = await registry.run('read_file', { filename: 'secret.md' }, asB);
    const absolute = await registry.run(
      'read_file',
      { filename: `${toolWorkspace({ sub: 'user-a' })}/secret.md` },
      asB,
    );
    expect(relative).not.toContain('A 的秘密');
    expect(absolute).not.toContain('A 的秘密');
    expect(absolute).toContain('outside workspace');
  });

  it('scopes the composer’s @ file picker to the caller', async () => {
    const stack = await loadStack();
    await writeAs(stack, { sub: 'user-a' }, 'a-only.md', 'x');

    const { browseFiles } = await import('../../src/files/browse.js');
    const mine = await browseFiles({ root: 'workspace', q: 'a-only', owner: { sub: 'user-a' } });
    const theirs = await browseFiles({ root: 'workspace', q: 'a-only', owner: { sub: 'user-b' } });
    expect(mine.map((h: any) => h.rel)).toContain('a-only.md');
    // The picker returns *absolute* paths, so offering B this entry would also make it
    // readable — the listing is the whole leak, not just a cosmetic one.
    expect(theirs).toEqual([]);
  });

  it('keys the shell sandbox by owner as well as session', async () => {
    const { sandboxKey } = await import('../../src/sandbox/types.js');
    const a = sandboxKey({ ownerSub: 'a', sessionKey: 'cli', workspaceDir: '/x' });
    const b = sandboxKey({ ownerSub: 'b', sessionKey: 'cli', workspaceDir: '/y' });
    expect(a).not.toBe(b);
    // The separator must be one a validated `sub` can never contain, or
    // owner "a_" + key "b" and owner "a" + key "_b" become one container.
    expect(sandboxKey({ ownerSub: 'a_', sessionKey: 'b', workspaceDir: '/x' })).not.toBe(
      sandboxKey({ ownerSub: 'a', sessionKey: '_b', workspaceDir: '/x' }),
    );
  });
});

describe('per-user budget (期 3b)', () => {
  beforeEach(async () => {
    fakeLlm().reset();
    await clearWorkspace();
  });
  afterEach(async () => {
    await clearWorkspace();
  });

  it('stops the spender without stopping the other person', async () => {
    // The point of the `user` scope: every other scope is one pool two people draw
    // from, so one can spend the whole month's cap on day two and the other never gets
    // a turn. Same key, same model — only the owner differs.
    const { runTurn, ToolRegistry } = await loadStack({
      BILLING_FILE: new URL('../fixtures/billing-per-user.json', import.meta.url).pathname,
    });
    const registry = new ToolRegistry();
    for (let i = 0; i < 4; i++) fakeLlm().enqueue({ text: 'ok' });

    // user-a burns through their own cap.
    await runTurn(registry, { sessionKey: 'b-a1', text: 'x', channelName: 'web', owner: { sub: 'user-a' } });
    const blocked = await runTurn(registry, {
      sessionKey: 'b-a2',
      text: 'x',
      channelName: 'web',
      owner: { sub: 'user-a' },
    });
    expect(blocked).toMatch(/預算|budget/i);

    // user-b is untouched — their pool is their own.
    const stillFine = await runTurn(registry, {
      sessionKey: 'b-b1',
      text: 'x',
      channelName: 'web',
      owner: { sub: 'user-b' },
    });
    expect(stillFine).toBe('ok');
  });
});

describe('delegation carries the owner', () => {
  beforeEach(async () => {
    fakeLlm().reset();
    await clearWorkspace();
  });
  afterEach(async () => {
    await clearWorkspace();
  });

  /**
   * The regression this file existed for and still missed.
   *
   * `delegate_to_role` runs a whole second turn through `runTurn`, and it was the one
   * call site of three that did not pass `owner`. Because the parameter was optional
   * with an `?? SOLO_OWNER` default, that compiled: tsc was green, 168 vitest and 47
   * pytest were green, and every delegated turn a signed-in user started persisted its
   * session, memory, context and tool workspace under `solo` instead of under them.
   *
   * Two consequences, in ascending order of how much they matter:
   *   - the delegate's history was written where its own caller cannot read it back,
   *     so re-delegating to the same member never resumed the sub-session it claims to;
   *   - two different signed-in users delegating at once shared one directory, which is
   *     the exact cross-owner leak the whole per-owner layout exists to make impossible.
   *
   * So this asserts the *path*, not the event: the events already carried `ownerSub`
   * (they read `ctx.owner`), which is what made the bug invisible — the UI attributed
   * the delegation correctly while the bytes landed somewhere else.
   */
  it('runs the delegate’s turn under the caller’s owner, not solo', async () => {
    const { runTurn, ToolRegistry, loadSession } = await loadStack();
    const { createDelegateRoleTool } = await import('../../src/tools/delegateRole.js');

    const registry = new ToolRegistry();
    registry.register(createDelegateRoleTool(registry));

    // 1: the caller (pm) delegates. 2: the delegate (engineer) answers. 3: the caller
    // wraps up with the delegate's result in hand.
    fakeLlm().enqueue({
      kind: 'toolCalls',
      toolCalls: [{ id: 'd1', name: 'delegate_to_role', args: { role: 'engineer', task: '做這件事' } }],
    });
    fakeLlm().enqueue({ text: '做完了' });
    fakeLlm().enqueue({ text: '收到' });

    const owner = { sub: 'user-a' };
    await runTurn(registry, { sessionKey: 'deleg-1', text: '派工', channelName: 'web', roleId: 'pm', owner });

    // The sub-session key the tool derives. It must exist under user-a…
    const sub = await loadSession('deleg-1::engineer', owner);
    expect(sub.length).toBeGreaterThan(0);
    expect(JSON.stringify(sub)).toContain('做這件事');

    // …and must not exist under solo, which is where it used to go.
    expect(await loadSession('deleg-1::engineer', SOLO_OWNER)).toEqual([]);
  });

  it('keeps two owners’ delegated sub-sessions apart under the same key', async () => {
    // Same session key, same delegate, two people. Before the fix both turns wrote
    // `solo/deleg-shared::engineer.json`, so the second one resumed the first one's
    // history — one user's delegated work visible inside another's.
    const { runTurn, ToolRegistry, loadSession } = await loadStack();
    const { createDelegateRoleTool } = await import('../../src/tools/delegateRole.js');

    const registry = new ToolRegistry();
    registry.register(createDelegateRoleTool(registry));

    for (const [who, secret] of [
      ['user-a', 'A 的機密'],
      ['user-b', 'B 的機密'],
    ]) {
      fakeLlm().enqueue({
        kind: 'toolCalls',
        toolCalls: [{ id: `d-${who}`, name: 'delegate_to_role', args: { role: 'engineer', task: secret } }],
      });
      fakeLlm().enqueue({ text: 'ok' });
      fakeLlm().enqueue({ text: 'ok' });
      await runTurn(registry, {
        sessionKey: 'deleg-shared',
        text: '派工',
        channelName: 'web',
        roleId: 'pm',
        owner: { sub: who },
      });
    }

    const a = JSON.stringify(await loadSession('deleg-shared::engineer', { sub: 'user-a' }));
    const b = JSON.stringify(await loadSession('deleg-shared::engineer', { sub: 'user-b' }));
    expect(a).toContain('A 的機密');
    expect(a).not.toContain('B 的機密');
    expect(b).toContain('B 的機密');
    expect(b).not.toContain('A 的機密');
  });
});

describe('host capabilities are the operator’s (期 4)', () => {
  beforeEach(async () => {
    fakeLlm().reset();
    await clearWorkspace();
  });
  afterEach(async () => {
    await clearWorkspace();
  });

  /**
   * The reason the startup guard used to be all-or-nothing.
   *
   * `shell`, `dispatch_coding_task` and the two `PROJECTS_ROOT` readers go through
   * neither an ownership check nor a per-owner directory, so before this filter the
   * only way to admit a second person was to turn them off for *everyone* — which is
   * why the second account has never been exercised against a realistic setup. These
   * pin the replacement: same registry, same turn, different owner, different tools.
   */
  const AUTH_ON = {
    AUTH_GOOGLE_CLIENT_ID: 'cid',
    AUTH_GOOGLE_CLIENT_SECRET: 'csecret',
    AUTH_JWT_SECRET: 'jsecret',
    AUTH_ALLOWED_EMAILS: 'op@example.com,guest@example.com',
    AUTH_OPERATOR_EMAILS: 'op@example.com',
  };

  function hostToolRegistry(ToolRegistry: any) {
    const registry = new ToolRegistry();
    for (const name of ['shell', 'dispatch_coding_task', 'list_project_files', 'read_project_file', 'read_file']) {
      registry.register({
        name,
        description: `stub ${name}`,
        parameters: { type: 'object', properties: {} },
        async run() {
          return 'ok';
        },
      });
    }
    return registry;
  }

  async function toolsOfferedTo(owner: { sub: string; email?: string }) {
    const { runTurn, ToolRegistry } = await loadStack(AUTH_ON);
    fakeLlm().reset();
    fakeLlm().enqueue({ text: 'ok' });
    await runTurn(hostToolRegistry(ToolRegistry), {
      sessionKey: `caps-${owner.sub}`,
      text: 'go',
      channelName: 'web',
      owner,
    });
    return fakeLlm()
      .lastRequest()!
      .body.tools.map((t: any) => t.function.name);
  }

  it('offers the operator everything, and the guest none of the host tools', async () => {
    const forOperator = await toolsOfferedTo({ sub: 'sub-op', email: 'op@example.com' });
    expect(forOperator).toEqual(
      expect.arrayContaining(['shell', 'dispatch_coding_task', 'list_project_files', 'read_project_file']),
    );

    const forGuest = await toolsOfferedTo({ sub: 'sub-guest', email: 'guest@example.com' });
    // The guest keeps ordinary work — this is a capability boundary, not a demotion
    // to read-only. `advise` mode is the separate axis for that.
    expect(forGuest).toContain('read_file');
    for (const denied of ['shell', 'dispatch_coding_task', 'list_project_files', 'read_project_file']) {
      expect(forGuest).not.toContain(denied);
    }
  });

  it('gives the guest shell back when the sandbox makes it safe', async () => {
    // Not a loosening for its own sake: under SHELL_BACKEND=docker the container is
    // keyed by owner, mounts only that owner's workspace and receives no environment,
    // which is the same reasoning the startup guard already used to let docker pass.
    // This is what makes "the second person can use tools" a config change rather
    // than the per-user-credentials work the handoff files it under.
    const { runTurn, ToolRegistry } = await loadStack({ ...AUTH_ON, SHELL_BACKEND: 'docker' });
    fakeLlm().reset();
    fakeLlm().enqueue({ text: 'ok' });
    await runTurn(hostToolRegistry(ToolRegistry), {
      sessionKey: 'caps-docker',
      text: 'go',
      channelName: 'web',
      owner: { sub: 'sub-guest', email: 'guest@example.com' },
    });
    const names = fakeLlm()
      .lastRequest()!
      .body.tools.map((t: any) => t.function.name);
    expect(names).toContain('shell');
    // The other two are unchanged — no backend setting makes them per-person.
    expect(names).not.toContain('dispatch_coding_task');
    expect(names).not.toContain('read_project_file');
  });

  it('does not let a guest get host tools back by delegating', async () => {
    // The escalation the delegation-owner fix is load-bearing for. A sub-turn that
    // ran as `solo` would be an operator (the CLI exemption), so a guest could have
    // reached `shell` through any role — the filter would have been decoration.
    const { runTurn, ToolRegistry } = await loadStack(AUTH_ON);
    const { createDelegateRoleTool } = await import('../../src/tools/delegateRole.js');

    const registry = hostToolRegistry(ToolRegistry);
    registry.register(createDelegateRoleTool(registry));

    fakeLlm().reset();
    fakeLlm().enqueue({
      kind: 'toolCalls',
      toolCalls: [{ id: 'd1', name: 'delegate_to_role', args: { role: 'engineer', task: '幫我跑 shell' } }],
    });
    fakeLlm().enqueue({ text: 'delegate done' });
    fakeLlm().enqueue({ text: 'ok' });

    await runTurn(registry, {
      sessionKey: 'caps-deleg',
      text: '派工',
      channelName: 'web',
      roleId: 'pm',
      owner: { sub: 'sub-guest', email: 'guest@example.com' },
    });

    // Every request this turn produced — the caller's and the delegate's — must be
    // free of host tools. Checking only the last one would miss the sub-turn entirely.
    const offered = fakeLlm().requests.flatMap((r: any) =>
      (r.body.tools ?? []).map((t: any) => t.function.name),
    );
    expect(offered).toContain('delegate_to_role');
    for (const denied of ['shell', 'dispatch_coding_task', 'list_project_files', 'read_project_file']) {
      expect(offered).not.toContain(denied);
    }
  });
});
