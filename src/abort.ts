import { killSession } from './coding-agent/runtime.js';
import { normalizeSessionKey } from './session.js';
import type { Owner } from './owner.js';
/**
 * Cooperative cancellation for a running turn.
 *
 * A turn is a loop of LLM calls and blocking tool runs, not a single awaited request, so
 * there is nothing to `AbortController.abort()` at the top. Instead the loop asks this
 * registry between iterations and gives up at the next safe point — after the in-flight tool
 * finishes, so nothing is left half-written.
 *
 * Sub-sessions (`<caller>::<role>` from delegate_to_role, `room:<id>::<role>`) are cancelled
 * with their parent: aborting the caller has to stop the delegate too, otherwise the visible
 * turn ends while a harness keeps burning budget underneath it.
 */

/**
 * One set per owner, not one global set keyed by session key.
 *
 * Session keys are only unique *within* an owner now — the storage layout made them
 * filenames inside `<store>/<ownerSub>/`, so two people both have a `cli` and both have
 * a `room:main`. A single shared set would mean pressing 停止 stops the other person's
 * turn of the same name, and `listAborting()` would report their keys back to you.
 *
 * The prefix matching below is delicate (see `clearAbort`) and is left exactly as it
 * was; scoping the container rather than mangling the keys is what keeps it that way.
 */
const abortingByOwner = new Map<string, Set<string>>();

function setFor(owner: Owner): Set<string> {
  let set = abortingByOwner.get(owner.sub);
  if (!set) abortingByOwner.set(owner.sub, (set = new Set<string>()));
  return set;
}

/**
 * Mark a session (and its sub-sessions) for cancellation, and kill any coding-harness
 * process it has in flight.
 *
 * The flag alone only stops the loop between iterations — a dispatch that is mid-run would
 * keep going for minutes and keep spending. Killing the child makes the harness call return
 * immediately, so the loop reaches its next check within seconds instead of at timeout.
 */
export function requestAbort(sessionKey: string, owner: Owner): { killedProcesses: number } {
  setFor(owner).add(sessionKey);
  const killedProcesses = killSession(sessionKey, owner);
  if (killedProcesses > 0) {
    console.log(`[abort] session=${sessionKey} killed ${killedProcesses} harness process(es)`);
  }
  return { killedProcesses };
}

/**
 * True if this session, or a session it descends from, was aborted.
 *
 * Keys are compared in their filename-safe form because the UI gets its session list from
 * disk, where `parent::role` is stored as `parent__role`. A raw `===` would make "stop" a
 * no-op on exactly the delegate sub-sessions most worth stopping.
 */
export function isAborting(sessionKey: string, owner: Owner): boolean {
  const me = normalizeSessionKey(sessionKey);
  for (const key of setFor(owner)) {
    const other = normalizeSessionKey(key);
    if (me === other || me.startsWith(`${other}__`)) return true;
  }
  return false;
}

/**
 * Clear the flag once a turn has actually stopped. Called by the loop that observed the
 * abort, so a stale flag can't silently kill the user's *next* message.
 *
 * Clears `sessionKey` and its DESCENDANTS only — never an ancestor. A sub-session
 * clearing the key its parent is watching is how "stop" used to leak: the user aborts
 * `room:main`, the member mid-sentence sees it (the flag matches by prefix), stops, and
 * on its way out deletes `room:main` — so the room orchestrator's next check comes back
 * false and it calmly starts the *next* speaker. Same shape for delegate_to_role. Leaving
 * the ancestor's flag set lets the abort keep travelling up: each level observes it, stops,
 * and clears its own, until the level the user actually aborted clears the original.
 */
export function clearAbort(sessionKey: string, owner: Owner): void {
  const me = normalizeSessionKey(sessionKey);
  const set = setFor(owner);
  for (const key of [...set]) {
    const other = normalizeSessionKey(key);
    if (other === me || other.startsWith(`${me}__`)) set.delete(key);
  }
}

/** This owner's sessions currently marked for cancellation (diagnostics / the UI). */
export function listAborting(owner: Owner): string[] {
  return [...setFor(owner)];
}
