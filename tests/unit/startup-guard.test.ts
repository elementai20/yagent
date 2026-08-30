import { describe, expect, it } from 'vitest';
import { freshEnv } from '../helpers/stack.js';

/**
 * The gate on how many people may reach the *host*.
 *
 * Data isolation is finished and so is the tool workspace; what these three
 * capabilities have in common is that they go through neither, so no ownership check
 * and no per-owner directory catches them. `src/capabilities.ts` now keeps them away
 * from non-operators, which is why the trigger here is the **operator** roster and no
 * longer the sign-in allowlist: a second person who can sign in is fine, a second
 * person holding `shell` on this machine is not.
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

  it('lets a second person sign in with every host capability still on', async () => {
    // The change this round is *for*. Before `capabilities.ts` this threw, so the only
    // way to admit a second person was to turn shell / PROJECTS_ROOT / the coding
    // harness off for the operator too — which is why the second account was never
    // actually tested against a realistic setup.
    expect(
      await check({
        AUTH_ALLOWED_EMAILS: TWO,
        AUTH_OPERATOR_EMAILS: ONE,
        ALLOW_SHELL: 'true',
        SHELL_BACKEND: 'host',
        PROJECTS_ROOT: '/Users/yale/Documents/coding',
      }),
    ).toBeNull();
  });

  it('refuses host shell once a second *operator* is named', async () => {
    const err = await check({
      AUTH_ALLOWED_EMAILS: TWO,
      AUTH_OPERATOR_EMAILS: TWO,
      ALLOW_SHELL: 'true',
      SHELL_BACKEND: 'host',
    });
    expect(err?.message).toContain('SHELL_BACKEND=host');
    // The message has to carry the fix: a refusal that only says "no" gets worked
    // around by deleting the check.
    expect(err?.message).toContain('SHELL_BACKEND=docker');
    // And it has to say which knob it is actually reading, or the reader edits the
    // allowlist — the variable it used to key on — and nothing changes.
    expect(err?.message).toContain('AUTH_OPERATOR_EMAILS');
  });

  it('accepts a sandboxed shell — the point is the host, not the tool', async () => {
    expect(
      await check({
        AUTH_ALLOWED_EMAILS: TWO,
        AUTH_OPERATOR_EMAILS: TWO,
        ALLOW_SHELL: 'true',
        SHELL_BACKEND: 'docker',
        ALLOW_CODING_AGENT: 'false',
      }),
    ).toBeNull();
  });

  it('refuses PROJECTS_ROOT and the coding harness too', async () => {
    const err = await check({
      AUTH_ALLOWED_EMAILS: TWO,
      AUTH_OPERATOR_EMAILS: TWO,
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
      AUTH_OPERATOR_EMAILS: TWO,
      ALLOW_SHELL: 'true',
      SHELL_BACKEND: 'host',
      PROJECTS_ROOT: '/Users/yale/Documents/coding',
    });
    for (const expected of ['SHELL_BACKEND=host', 'PROJECTS_ROOT', 'ALLOW_CODING_AGENT']) {
      expect(err?.message).toContain(expected);
    }
  });

  it('lets two operators in once nothing reaches the host', async () => {
    expect(
      await check({
        AUTH_ALLOWED_EMAILS: TWO,
        AUTH_OPERATOR_EMAILS: TWO,
        ALLOW_SHELL: 'false',
        PROJECTS_ROOT: undefined,
        ALLOW_CODING_AGENT: 'false',
      }),
    ).toBeNull();
  });

  it('boots with two allowed emails and no operator named, granting nobody the host', async () => {
    // The default when AUTH_OPERATOR_EMAILS is unset and the allowlist has grown.
    // It must boot — the old behaviour was to refuse — but it must not hand the host
    // to anyone, which is the half `capabilities.test.ts` pins. Same amount of access
    // as the old refusal produced, reached by starting rather than by failing.
    expect(
      await check({
        AUTH_ALLOWED_EMAILS: TWO,
        AUTH_OPERATOR_EMAILS: undefined,
        ALLOW_SHELL: 'true',
        SHELL_BACKEND: 'host',
        PROJECTS_ROOT: '/Users/yale/Documents/coding',
      }),
    ).toBeNull();
  });
});
