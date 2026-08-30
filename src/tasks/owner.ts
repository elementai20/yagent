import type { AuthUser } from '../auth/types.js';
import type { Owner } from './types.js';

/**
 * Who owns a task when nobody is signed in.
 *
 * The gate (`src/auth/`) is self-disabling — with no Google client configured the
 * server behaves as it always did — so tasks must still have an owner in that mode.
 * A single fixed id is the honest representation of "one shared workspace": it keeps
 * the per-owner directory layout real rather than special-casing it away, so the day
 * a second person arrives, nothing about the storage shape has to change. Their
 * tasks simply land in a different directory.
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
