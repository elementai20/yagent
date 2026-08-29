/**
 * Google sign-in as a gate, not a tenancy model.
 *
 * Everything behind the gate is still one shared workspace — the same sessions, rooms
 * and ledger every signed-in user sees today. What this module adds is "who is allowed
 * to reach it at all", which is the piece that was missing while `/ws` and
 * `/api/dispatch` were reachable from a public URL with no identity of any kind.
 */

/** The signed-in person, as carried in the access token and returned by /api/auth/me. */
export interface AuthUser {
  /** Google's stable account id (`sub`). Not the email — an email can be reassigned. */
  sub: string;
  email: string;
  name?: string;
  picture?: string;
}
