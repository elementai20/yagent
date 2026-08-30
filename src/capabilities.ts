import { config } from './config.js';
import { isAuthEnabled } from './auth/guard.js';
import { SOLO_OWNER, type Owner } from './owner.js';

/**
 * Who may use the tools that reach *past* a workspace, onto this machine itself.
 *
 * ## Why this exists as a separate axis from the allowlist
 *
 * The isolation round made everything that belongs to a person live under
 * `WORKSPACE_DIR/<store>/<sub>/`, so the boundary is the **path**: a handler that
 * forgets an ownership check still cannot read someone else's data, because the path
 * does not lead there. Three capabilities have no path to be isolated by, and no
 * amount of per-owner directories fixes them:
 *
 * - `shell` on the `host` backend runs unsandboxed. Its cwd is the caller's own
 *   directory, which is not the point — `cd /` still works.
 * - `list_project_files` / `read_project_file` read `PROJECTS_ROOT`, which is the
 *   machine's disk. It is not per-person data, so it cannot be made per-person.
 * - `dispatch_coding_task` spawns `claude` / `codex` / `pi` on this machine, on the
 *   operator's subscription, in a directory the model picks.
 *
 * Until now the only answer was `src/startupGuard.ts` refusing to boot with a second
 * person on the allowlist while any of the three was on — all-or-nothing, so letting
 * a second person in meant turning those tools off **for the operator too**. That is
 * the cost this module removes: the capabilities stay on, and only the operator has
 * them.
 *
 * ## This is a check, not a path — and that is a real weakening
 *
 * Everything else in the isolation work is deliberately structural, and the repo's own
 * lesson is that checks are what get forgotten. There is no path to use here: `shell`
 * is `shell`, and it cannot be pointed somewhere harmless. So the mitigation is the
 * one this codebase already uses where a check is unavoidable — `isPublicApiPath()`'s
 * allowlist: enumerate what is *restricted* in one place, deny it to everyone who is
 * not an operator, and gate the tools at the single point every turn passes through
 * (`runTurn`'s tool filter) rather than at each tool.
 *
 * ⚠️ A new host-reaching tool must be added to {@link HOST_TOOLS}. It is the one thing
 * here that a future commit can silently get wrong, and the reason `hostToolNames()`
 * is exported: `tests/unit/capabilities.test.ts` pins the list against the registry.
 */

/**
 * Every tool that *can* reach the host — the catalogue, not the verdict.
 *
 * Named rather than derived, because "reaches the host" is not a property of the
 * `Tool` interface and inventing a flag for it would put the decision back in each
 * tool file — which is where "someone remembered" failures live. This is what the
 * drift guard in `tests/unit/capabilities.test.ts` pins against the registry.
 *
 * What a guest is actually denied is {@link restrictedTools}, which is this set minus
 * anything the current configuration has already made safe.
 */
export const HOST_TOOLS: ReadonlySet<string> = new Set([
  'shell',
  'dispatch_coding_task',
  'list_project_files',
  'read_project_file',
]);

export function hostToolNames(): string[] {
  return [...HOST_TOOLS];
}

/**
 * The tools a non-operator does not get **under the current configuration**.
 *
 * `shell` is conditional, and getting that wrong was a real over-restriction: the
 * first version of this module denied it unconditionally while `startupGuard.ts` —
 * two files away — already said `docker` and `e2b` are fine. Two places in one
 * codebase disagreeing about whether a sandboxed shell reaches the host is exactly
 * the kind of drift that makes a security boundary untrustworthy, and here the strict
 * side was also the wrong side: it withheld the one host-reaching capability that
 * *is* safely shareable.
 *
 * The guard's reasoning checks out, which is why this defers to it. Under `docker`
 * the sandbox is keyed `${ownerSub}.${sessionKey}` (`sandbox/types.ts`), the only
 * mount is that owner's own tool workspace, the container runs `--cap-drop ALL
 * --security-opt no-new-privileges --read-only`, and **no environment is passed in**
 * — so it holds none of the operator's credentials. That is not "the host with extra
 * steps"; it is compute with the caller's own directory attached.
 *
 * The consequence is worth stating plainly, because the handoff files it under a much
 * larger heading: giving a second person `shell` does **not** need the undesigned
 * per-user-credentials work. It needs `SHELL_BACKEND=docker`. Only
 * `dispatch_coding_task` (spends the operator's subscription) and `PROJECTS_ROOT`
 * (the machine's disk) genuinely have no per-person form.
 */
export function restrictedTools(): ReadonlySet<string> {
  const out = new Set(HOST_TOOLS);
  if (config.shellBackend !== 'host') out.delete('shell');
  return out;
}

/**
 * The resolved operator roster, lower-cased emails.
 *
 * `AUTH_OPERATOR_EMAILS` when set. When unset the default is chosen so that it can
 * **never widen** access relative to the behaviour before this module existed:
 *
 * - one allowed email → that person is the operator. This is the single-operator
 *   setup the repo was built as, and nothing changes for it.
 * - two or more → **nobody**. Today that configuration does not boot at all with these
 *   capabilities on (the startup guard refuses), so "no operator" is strictly more
 *   permissive than the status quo and strictly less permissive than guessing.
 *
 * The tempting default for the second case is "everyone on the allowlist", by analogy
 * with the one-email case. That is the same fail-open shape as reading an empty
 * `AUTH_ALLOWED_EMAILS` as "let everybody in": it turns a forgotten env var into
 * arbitrary code execution for every account that can sign in.
 */
export function operatorEmails(): string[] {
  if (config.authOperatorEmails.length) return config.authOperatorEmails;
  return config.authAllowedEmails.length === 1 ? [...config.authAllowedEmails] : [];
}

/**
 * Is this owner trusted with the host?
 *
 * Two cases answer yes without consulting the roster:
 *
 * - **Auth off.** The gate is self-disabling, and with it off there is one shared
 *   workspace and one person — the deployment this repo has been all along. Anything
 *   else would break every existing single-user setup to guard against a second user
 *   who cannot exist.
 * - **The solo owner.** CLI and Discord have no signed-in user and are therefore
 *   always `SOLO_OWNER`. Whoever is typing into the CLI already has a terminal on this
 *   machine, so denying them `shell` is friction with no security gained. This is not
 *   a web hole: `resolveOwner` only yields `SOLO_OWNER` with no user when auth is off
 *   entirely — with auth on, a request without a valid token is rejected before it
 *   reaches an owner at all (`isPublicApiPath` is an allowlist of the sign-in routes).
 *
 * Otherwise it is the email, which is why `Owner.email` is carried alongside `sub`.
 * An owner with no email is not an operator: `sub` is the identity, but the roster is
 * written in emails, and matching "no email" against anything is how a guest becomes
 * an operator by accident.
 */
export function isOperator(owner: Owner): boolean {
  if (!isAuthEnabled()) return true;
  if (owner.sub === SOLO_OWNER.sub) return true;
  const email = owner.email?.trim().toLowerCase();
  if (!email) return false;
  return operatorEmails().includes(email);
}

/** One line at startup, so who-has-the-host is never something you have to infer. */
export function describeOperators(): string {
  if (!isAuthEnabled()) {
    return '[caps] auth off — one shared workspace, host tools available to it.';
  }
  const ops = operatorEmails();
  const restricted = restrictedTools();
  const on = hostToolNames().filter(
    (n) =>
      restricted.has(n) &&
      ((n === 'shell' && config.allowShell) ||
        (n === 'dispatch_coding_task' && config.allowCodingAgent) ||
        ((n === 'list_project_files' || n === 'read_project_file') && !!config.projectsRoot)),
  );
  if (!on.length) return '[caps] no host-reaching tools are on.';
  if (!ops.length) {
    return (
      `[caps] host tools (${on.join(', ')}) are on but NO operator is set — nobody can use them. ` +
      `Set AUTH_OPERATOR_EMAILS to the person who should keep them.`
    );
  }
  return `[caps] host tools (${on.join(', ')}) restricted to operator(s): ${ops.join(', ')}.`;
}
