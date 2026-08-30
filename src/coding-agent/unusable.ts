/**
 * Which harnesses were found unusable during the current turn.
 *
 * Scoped to a turn rather than kept indefinitely: "not logged in" is fixed by someone
 * logging in, and a cache that outlived that would keep reporting a working harness as
 * broken. A turn is the right window because it is the unit within which the model
 * would otherwise retry — which is the waste this exists to stop.
 */

import { bus } from '../events.js';
import type { HarnessUnusable } from './failures.js';

const perSession = new Map<string, Map<string, HarnessUnusable>>();

// A new turn on a session forgets what the last one learned, so a dispatch after the
// operator fixed the problem actually tries again.
bus.onEvent((ev) => {
  if (ev.type === 'turn:start') perSession.delete(ev.sessionKey);
});

export function noteUnusable(sessionKey: string, harness: string, u: HarnessUnusable): void {
  const m = perSession.get(sessionKey) ?? new Map();
  m.set(harness, u);
  perSession.set(sessionKey, m);
}

export function knownUnusable(sessionKey: string, harness: string): HarnessUnusable | undefined {
  return perSession.get(sessionKey)?.get(harness);
}

/** Everything found unusable on a session this turn, for reporting to a person. */
export function listUnusableFor(sessionKey: string): [string, HarnessUnusable][] {
  return [...(perSession.get(sessionKey) ?? new Map()).entries()];
}
