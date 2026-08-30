import { describe, expect, it } from 'vitest';
import { freshEnv } from '../helpers/stack.js';

/**
 * The gate that decides whether a second person may exist at all yet.
 *
 * Data isolation is finished; execution isolation is not. The dangerous configuration
 * is therefore not "someone forgot an ownership check" — it is "the second person's
 * agent runs `shell` on this machine". That never passes through a store with an owner
 * on it, so no amount of filtering catches it, and the only place to stop it is before
 * the process serves anything.
 */
async function check(env: Record<string, string | undefined>): Promise<Error | null> {
  await freshEnv(env);
  const { assertSafeForMultipleUsers } = await import('../../src/startupGuard.js');
  try {
    assertSafeForMultipleUsers();
    return null;
  } catch (err) {
    return err as Error;
  }
}

const TWO = 'a@example.com,b@example.com';
const ONE = 'a@example.com';

describe('multi-user startup guard', () => {
  it('leaves the single-operator setup completely alone', async () => {
    // This is the configuration this repo has always run as, and the one on Yale's
    // machine right now. The guard must be invisible to it — a gate that breaks the
    // existing user to protect a hypothetical one gets deleted, not fixed.
    for (const emails of [ONE, '', undefined]) {
      expect(
        await check({
          AUTH_ALLOWED_EMAILS: emails,
          ALLOW_SHELL: 'true',
          SHELL_BACKEND: 'host',
          PROJECTS_ROOT: '/Users/yale/Documents/coding',
        }),
      ).toBeNull();
    }
  });

  it('refuses host shell once a second person is on the allowlist', async () => {
    const err = await check({ AUTH_ALLOWED_EMAILS: TWO, ALLOW_SHELL: 'true', SHELL_BACKEND: 'host' });
    expect(err?.message).toContain('SHELL_BACKEND=host');
    // The message has to carry the fix: a refusal that only says "no" gets worked
    // around by deleting the check.
    expect(err?.message).toContain('SHELL_BACKEND=docker');
  });

  it('accepts a sandboxed shell — the point is the host, not the tool', async () => {
    expect(
      await check({
        AUTH_ALLOWED_EMAILS: TWO,
        ALLOW_SHELL: 'true',
        SHELL_BACKEND: 'docker',
        ALLOW_CODING_AGENT: 'false',
      }),
    ).toBeNull();
  });

  it('refuses PROJECTS_ROOT and the coding harness too', async () => {
    const err = await check({
      AUTH_ALLOWED_EMAILS: TWO,
      ALLOW_SHELL: 'false',
      PROJECTS_ROOT: '/Users/yale/Documents/coding',
    });
    expect(err?.message).toContain('PROJECTS_ROOT');
    expect(err?.message).toContain('ALLOW_CODING_AGENT');
  });

  it('reports every violation at once rather than one per restart', async () => {
    // Found the hard way in other tools: a gate that fails on the first problem turns
    // a five-minute fix into five deploys.
    const err = await check({
      AUTH_ALLOWED_EMAILS: TWO,
      ALLOW_SHELL: 'true',
      SHELL_BACKEND: 'host',
      PROJECTS_ROOT: '/Users/yale/Documents/coding',
    });
    for (const expected of ['SHELL_BACKEND=host', 'PROJECTS_ROOT', 'ALLOW_CODING_AGENT']) {
      expect(err?.message).toContain(expected);
    }
  });

  it('lets two people in once nothing reaches the host', async () => {
    expect(
      await check({
        AUTH_ALLOWED_EMAILS: TWO,
        ALLOW_SHELL: 'false',
        PROJECTS_ROOT: undefined,
        ALLOW_CODING_AGENT: 'false',
      }),
    ).toBeNull();
  });
});
