import { describe, expect, it } from 'vitest';
import { freshEnv } from '../helpers/stack.js';
import { SOLO_OWNER } from '../../src/owner.js';

/**
 * The abort registry's one non-obvious rule: clearing cascades DOWN, never UP.
 *
 * A sub-session that observes the abort and clears the key its *parent* is watching is
 * how "stop" leaks — the parent's next check comes back false and it starts the next
 * unit of work. That is invisible in a single turn and expensive in a room, where the
 * parent's next unit of work is another member speaking for a minute.
 */
describe('abort registry', () => {
  const load = async () => {
    await freshEnv();
    return import('../../src/abort.js');
  };

  it('marks sub-sessions as aborted along with their parent', async () => {
    const { requestAbort, isAborting, clearAbort } = await load();
    requestAbort('room:main', SOLO_OWNER);
    expect(isAborting('room:main', SOLO_OWNER)).toBe(true);
    expect(isAborting('room:main::pm', SOLO_OWNER)).toBe(true);
    expect(isAborting('room:other', SOLO_OWNER)).toBe(false);
    clearAbort('room:main', SOLO_OWNER);
  });

  it('lets a sub-session clear itself without disarming its parent', async () => {
    const { requestAbort, isAborting, clearAbort, listAborting } = await load();
    requestAbort('room:main', SOLO_OWNER);

    // The member's own turn observed the abort and cleared its key on the way out.
    clearAbort('room:main::pm', SOLO_OWNER);

    // The room is still stopped — this is what ends the discussion instead of just
    // skipping one speaker.
    expect(isAborting('room:main', SOLO_OWNER)).toBe(true);
    clearAbort('room:main', SOLO_OWNER);
    expect(listAborting(SOLO_OWNER)).toHaveLength(0);
  });

  it('clears descendants when the aborted session itself stops', async () => {
    const { requestAbort, isAborting, clearAbort } = await load();
    requestAbort('web-1', SOLO_OWNER);
    requestAbort('web-1::engineer', SOLO_OWNER);
    clearAbort('web-1', SOLO_OWNER);
    expect(isAborting('web-1', SOLO_OWNER)).toBe(false);
    expect(isAborting('web-1::engineer', SOLO_OWNER)).toBe(false);
  });
});
