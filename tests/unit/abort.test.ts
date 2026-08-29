import { describe, expect, it } from 'vitest';
import { freshEnv } from '../helpers/stack.js';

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
    requestAbort('room:main');
    expect(isAborting('room:main')).toBe(true);
    expect(isAborting('room:main::pm')).toBe(true);
    expect(isAborting('room:other')).toBe(false);
    clearAbort('room:main');
  });

  it('lets a sub-session clear itself without disarming its parent', async () => {
    const { requestAbort, isAborting, clearAbort, listAborting } = await load();
    requestAbort('room:main');

    // The member's own turn observed the abort and cleared its key on the way out.
    clearAbort('room:main::pm');

    // The room is still stopped — this is what ends the discussion instead of just
    // skipping one speaker.
    expect(isAborting('room:main')).toBe(true);
    clearAbort('room:main');
    expect(listAborting()).toHaveLength(0);
  });

  it('clears descendants when the aborted session itself stops', async () => {
    const { requestAbort, isAborting, clearAbort } = await load();
    requestAbort('web-1');
    requestAbort('web-1::engineer');
    clearAbort('web-1');
    expect(isAborting('web-1')).toBe(false);
    expect(isAborting('web-1::engineer')).toBe(false);
  });
});
