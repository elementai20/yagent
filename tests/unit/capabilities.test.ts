import { describe, expect, it } from 'vitest';
import { freshEnv } from '../helpers/stack.js';

/**
 * Who gets the tools that reach the machine itself.
 *
 * This is the one boundary in the isolation work that is a **check** rather than a
 * path — `shell` cannot be pointed at a per-owner directory and made safe — so it is
 * also the one that a later commit can quietly break without the compiler or the
 * directory layout noticing. Hence the drift guard at the bottom.
 */
const AUTH_ON = {
  AUTH_GOOGLE_CLIENT_ID: 'cid',
  AUTH_GOOGLE_CLIENT_SECRET: 'csecret',
  AUTH_JWT_SECRET: 'jsecret',
};

async function caps(env: Record<string, string | undefined> = {}) {
  await freshEnv(env);
  return import('../../src/capabilities.js');
}

const OP = { sub: 'sub-a', email: 'a@example.com' };
const GUEST = { sub: 'sub-b', email: 'b@example.com' };

describe('operator resolution', () => {
  it('treats everyone as operator when auth is off', async () => {
    // The self-disabling gate is the deployment this repo has always been. Denying
    // the host here would break every existing single-user setup to defend against a
    // second user who cannot exist.
    const { isOperator } = await caps({ AUTH_ALLOWED_EMAILS: undefined });
    expect(isOperator(GUEST)).toBe(true);
  });

  it('defaults the lone allowed email to operator', async () => {
    const { isOperator, operatorEmails } = await caps({
      ...AUTH_ON,
      AUTH_ALLOWED_EMAILS: 'a@example.com',
    });
    expect(operatorEmails()).toEqual(['a@example.com']);
    expect(isOperator(OP)).toBe(true);
  });

  it('defaults to NOBODY once the allowlist has two, rather than to everybody', async () => {
    // The fail-open reading — "one email means that person, so two emails must mean
    // both" — turns a forgotten env var into arbitrary code execution for every
    // account that can sign in. Same shape as reading an empty AUTH_ALLOWED_EMAILS as
    // "admit everyone", which this codebase already refuses to do.
    const { isOperator, operatorEmails } = await caps({
      ...AUTH_ON,
      AUTH_ALLOWED_EMAILS: 'a@example.com,b@example.com',
    });
    expect(operatorEmails()).toEqual([]);
    expect(isOperator(OP)).toBe(false);
    expect(isOperator(GUEST)).toBe(false);
  });

  it('honours an explicit roster, case- and space-insensitively', async () => {
    const { isOperator } = await caps({
      ...AUTH_ON,
      AUTH_ALLOWED_EMAILS: 'a@example.com,b@example.com',
      AUTH_OPERATOR_EMAILS: '  A@Example.COM ',
    });
    expect(isOperator(OP)).toBe(true);
    expect(isOperator(GUEST)).toBe(false);
  });

  it('never promotes an owner that has no email', async () => {
    // `sub` is the identity, but the roster is written in emails. An owner with no
    // email must fall to guest — matching "missing" against the roster is precisely
    // how a guest becomes an operator by accident.
    const { isOperator } = await caps({
      ...AUTH_ON,
      AUTH_ALLOWED_EMAILS: 'a@example.com,b@example.com',
      AUTH_OPERATOR_EMAILS: 'a@example.com',
    });
    expect(isOperator({ sub: 'sub-c' })).toBe(false);
  });

  it('keeps the CLI/Discord solo owner an operator', async () => {
    // Those channels have no sign-in and are always SOLO_OWNER. Whoever is typing at
    // the CLI already has a terminal on this box, so taking `shell` away from them
    // buys nothing. Safe because `resolveOwner` only yields SOLO_OWNER with no user
    // when auth is off — with auth on, an unauthenticated request never reaches an
    // owner (isPublicApiPath is an allowlist of the sign-in routes).
    const { isOperator } = await caps({
      ...AUTH_ON,
      AUTH_ALLOWED_EMAILS: 'a@example.com,b@example.com',
      AUTH_OPERATOR_EMAILS: 'a@example.com',
    });
    const { SOLO_OWNER } = await import('../../src/owner.js');
    expect(isOperator(SOLO_OWNER)).toBe(true);
  });
});

describe('what a guest is actually denied', () => {
  it('withholds a host-backed shell', async () => {
    const { restrictedTools } = await caps({ SHELL_BACKEND: 'host' });
    expect(restrictedTools().has('shell')).toBe(true);
  });

  for (const backend of ['docker', 'e2b']) {
    it(`hands back shell under SHELL_BACKEND=${backend}`, async () => {
      // The over-restriction this replaced: `shell` was denied unconditionally while
      // startupGuard.ts, two files away, already treated docker/e2b as safe. The
      // guard is right — the sandbox is keyed `${ownerSub}.${sessionKey}`, mounts
      // only that owner's workspace, drops all caps, and gets no environment, so it
      // carries none of the operator's credentials. Denying it withheld the one
      // host-reaching capability that is safely shareable, and made a second person's
      // shell look like it needed the undesigned per-user-credentials work.
      const { restrictedTools } = await caps({ SHELL_BACKEND: backend });
      expect(restrictedTools().has('shell')).toBe(false);
    });
  }

  it('never hands back the two that have no per-person form', async () => {
    // dispatch_coding_task spends the operator's subscription; PROJECTS_ROOT is the
    // machine's disk. No backend setting makes either of them per-person.
    for (const backend of ['host', 'docker', 'e2b']) {
      const { restrictedTools } = await caps({ SHELL_BACKEND: backend });
      for (const t of ['dispatch_coding_task', 'list_project_files', 'read_project_file']) {
        expect(restrictedTools().has(t)).toBe(true);
      }
    }
  });

  it('stays consistent with the startup guard about what reaches the host', async () => {
    // The actual invariant: the guard refuses to boot on exactly the capabilities a
    // guest is denied. If these two ever disagree again, one of them is lying.
    for (const backend of ['host', 'docker']) {
      await freshEnv({
        AUTH_ALLOWED_EMAILS: 'a@example.com,b@example.com',
        AUTH_OPERATOR_EMAILS: 'a@example.com,b@example.com',
        ALLOW_SHELL: 'true',
        SHELL_BACKEND: backend,
        PROJECTS_ROOT: undefined,
        ALLOW_CODING_AGENT: 'false',
      });
      const { restrictedTools } = await import('../../src/capabilities.js');
      const { hostReachingCapabilities } = await import('../../src/startupGuard.js');
      const guardFlagsShell = hostReachingCapabilities().some((c) => c.what.includes('ALLOW_SHELL'));
      expect(guardFlagsShell).toBe(restrictedTools().has('shell'));
    }
  });
});

describe('HOST_TOOLS drift guard', () => {
  it('names every registered tool that can reach outside the workspace', async () => {
    // The failure this catches is a *future* one: someone adds a tool that shells out
    // or reads PROJECTS_ROOT, and forgets this set — which fails open, silently, for
    // every guest. The list is asserted by name so adding a host-reaching tool breaks
    // here and has to be thought about.
    const { HOST_TOOLS } = await caps();
    expect([...HOST_TOOLS].sort()).toEqual(
      ['dispatch_coding_task', 'list_project_files', 'read_project_file', 'shell'].sort(),
    );
  });

  it('matches the real tool names, not names that no longer exist', async () => {
    // The other half of the drift: a renamed tool leaves a stale entry here that
    // filters nothing, and the set still *looks* right.
    const { HOST_TOOLS } = await caps({ PROJECTS_ROOT: '/tmp' });
    const [{ shellTool }, projectFiles, { dispatchCodingTool }] = await Promise.all([
      import('../../src/tools/shell.js'),
      import('../../src/tools/projectFiles.js'),
      import('../../src/tools/dispatchCoding.js'),
    ]);
    const real = new Set([
      shellTool.name,
      projectFiles.listProjectFilesTool.name,
      projectFiles.readProjectFileTool.name,
      dispatchCodingTool.name,
    ]);
    for (const name of HOST_TOOLS) expect(real.has(name)).toBe(true);
    expect(real.size).toBe(HOST_TOOLS.size);
  });
});
