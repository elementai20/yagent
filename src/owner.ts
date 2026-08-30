import path from 'path';
import { config } from './config.js';
import type { AuthUser } from './auth/types.js';

/**
 * Who a piece of state belongs to — the isolation boundary of the whole system.
 *
 * This lived in `tasks/types.ts` while tasks were the only subsystem born with an
 * owner. It is not a task concept: sessions, memory, the context meter, rooms and the
 * usage ledger all answer to it now, and `src/session.ts` reaching into `src/tasks/`
 * for it would be a dependency arrow pointing the wrong way — the kind the next person
 * copies.
 */
export interface Owner {
  /** `AuthUser.sub` — Google's stable account id. Not the email; an email can be reassigned. */
  sub: string;
  /** Only the `erp` task backend needs this, to map onto an `app_user` row. */
  email?: string;
}

/**
 * Who owns state when nobody is signed in.
 *
 * The gate (`src/auth/`) is self-disabling — with no Google client configured the
 * server behaves as it always did — so state must still have an owner in that mode.
 * A single fixed id is the honest representation of "one shared workspace": it keeps
 * the per-owner directory layout real rather than special-casing it away, so the day
 * a second person arrives, nothing about the storage shape has to change. Their state
 * simply lands in a different directory.
 *
 * Note this is *not* a fallback for a failed sign-in — `resolveOwner` is only reached
 * with no user when auth is off entirely. A guarded route without a valid token is
 * rejected before it gets here.
 */
export const SOLO_OWNER: Owner = { sub: 'solo' };

export function resolveOwner(user?: AuthUser | null): Owner {
  if (!user) return SOLO_OWNER;
  return { sub: user.sub, email: user.email };
}

export function sameOwner(a: Owner, b: Owner): boolean {
  return a.sub === b.sub;
}

/**
 * The owner segment of a path is **validated, not sanitized** — the one place these
 * stores refuse input instead of cleaning it.
 *
 * Cleaning would be safe against traversal (`../..` becomes `_____`) but introduces a
 * worse failure: sanitizing is lossy, so two different subs that differ only in a
 * stripped character collapse into the same directory and silently share state. That
 * is the same hazard `normalizeSessionKey` is documented to carry, and here it lands
 * on the isolation boundary itself. Google's `sub` is an opaque machine-generated id
 * that is already in this alphabet, so rejecting anything else costs nothing real and
 * makes the collision class impossible rather than improbable.
 */
const SAFE_SUB = /^[a-zA-Z0-9_-]+$/;

export function ownerSegment(owner: Owner): string {
  if (!SAFE_SUB.test(owner.sub)) {
    throw new Error(
      `[owner] refusing owner.sub ${JSON.stringify(owner.sub)} — must match ${SAFE_SUB}. ` +
        `Sanitizing it instead would let two different owners share one directory.`,
    );
  }
  return owner.sub;
}

/**
 * `WORKSPACE_DIR/<store>/<ownerSub>[/...rest]`.
 *
 * Isolation by *path* rather than by check, which is the entire reason the stores are
 * laid out this way: a missed ownership check in some handler still cannot read another
 * owner's file, because the path never leads there. It also keeps the lossy
 * `normalizeSessionKey` off the security boundary — the key is a filename inside an
 * owner's directory, never the thing that identifies the owner.
 */
export function ownedDir(store: string, owner: Owner, ...rest: string[]): string {
  return path.join(config.workspaceDir, store, ownerSegment(owner), ...rest);
}

/**
 * The owner's **tool** workspace — where `write_file` writes, `read_file` reads,
 * `list_files` lists, and the shell sandbox runs.
 *
 * A sibling of the dot-stores (`.sessions/<sub>/`, `.tasks/<sub>/`, …) rather than a
 * parent of them, so the layout stays store-first throughout. That is what lets
 * `listTaskOwners()` — and anything else that needs "who exists" — be one readdir
 * instead of a walk.
 *
 * The files here used to sit loose in the workspace root, next to those dot-stores.
 * Sharing them is not a leak of the same size as sharing a transcript, but it is the
 * one an agent can *act* through: two people's agents overwriting each other's
 * `notes.md`, and one reading whatever the other's turn just produced.
 */
export function toolWorkspace(owner: Owner): string {
  return ownedDir('files', owner);
}
