import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { fakeLlm } from '../fakes/index.js';
import { captureEvents, clearWorkspace, loadStack } from '../helpers/stack.js';
import { SOLO_OWNER } from '../../src/owner.js';

/**
 * Room channels: one user message drives a moderated, multi-round discussion.
 *
 * The property worth pinning is that the loop *terminates on the moderator's word* —
 * an empty pick stops it, an unreadable reply stops it, and the round cap stops it
 * regardless. Every round that runs is up to two more full agent turns of real money,
 * so "when does it stop" is the whole design, and the failure mode of getting it wrong
 * is silent: a room that quietly bills three rounds when it needed one.
 *
 * Role ids come from the real `roles/roles.json` (there is no ROLES_FILE override), so
 * these use ids structural to the seed company: pm, cfo, coo.
 */
describe('room channels', () => {
  beforeEach(async () => {
    fakeLlm().reset();
    await clearWorkspace();
  });
  afterEach(async () => {
    await clearWorkspace();
  });

  /** A moderator reply picking these role ids. */
  const picks = (...ids: string[]) => ({ text: JSON.stringify({ speakers: ids }) });

  it('keeps the discussion going until the moderator says it is over', async () => {
    const { runRoomMessage, rooms, bus, ToolRegistry } = await loadStack();
    const room = await rooms.createRoom('會議室', SOLO_OWNER);
    await rooms.addParticipant(room.id, 'pm', SOLO_OWNER);
    await rooms.addParticipant(room.id, 'cfo', SOLO_OWNER);
    const cap = captureEvents(bus);

    fakeLlm().enqueue(
      picks('pm'),
      { text: '這題可以做，但要 @CFO 給 break-even。' },
      picks('cfo'), // round 2: the CFO was named, so he answers
      { text: '單場 25 人可以打平。' },
      picks(), // round 3: nobody left to speak → stop
    );

    await runRoomMessage(new ToolRegistry(), room.id, '想做 AI 工具的線下課', SOLO_OWNER);

    const after = await rooms.loadRoom(room.id, SOLO_OWNER);
    expect(after!.transcript.map((m) => m.speaker)).toEqual(['user', 'pm', 'cfo']);
    // Two rounds ran, numbered — the third moderator call ended it before any turn.
    expect(cap.ofType('room:round:start').map((e) => e.round)).toEqual([1, 2]);
    expect(cap.ofType('room:round:end').map((e) => e.round)).toEqual([1, 2]);
    cap.stop();
  });

  it('pulls a role that is not in the room into it, and says so', async () => {
    const { runRoomMessage, rooms, bus, ToolRegistry } = await loadStack();
    const room = await rooms.createRoom('會議室', SOLO_OWNER);
    await rooms.addParticipant(room.id, 'pm', SOLO_OWNER);
    const cap = captureEvents(bus);

    fakeLlm().enqueue(
      picks('pm', 'coo'), // coo is NOT a member
      { text: 'PM 的看法。' },
      { text: 'COO 的看法。' },
      picks(),
    );

    await runRoomMessage(new ToolRegistry(), room.id, '這個要怎麼落地', SOLO_OWNER);

    const after = await rooms.loadRoom(room.id, SOLO_OWNER);
    // Joined for real and persisted — not just allowed to speak once. deleteRoom walks
    // participants to clean up sub-sessions, so a guest who never joined leaks one.
    expect(after!.participants).toEqual(['pm', 'coo']);
    const joined = cap.ofType('room:participants');
    expect(joined).toHaveLength(1);
    expect(joined[0]).toMatchObject({ participants: ['pm', 'coo'], added: 'coo' });
    // The roster change is visible in the transcript too, not only as a live event.
    expect(after!.transcript.filter((m) => m.speaker === 'system')).toHaveLength(1);
    cap.stop();
  });

  it('never invites anyone when ROOM_AUTO_INVITE is off', async () => {
    const { runRoomMessage, rooms, bus, ToolRegistry } = await loadStack({ ROOM_AUTO_INVITE: 'false' });
    const room = await rooms.createRoom('會議室', SOLO_OWNER);
    await rooms.addParticipant(room.id, 'pm', SOLO_OWNER);
    const cap = captureEvents(bus);

    // The moderator asks for an outsider anyway; the pick is filtered, not obeyed.
    fakeLlm().enqueue(picks('pm', 'coo'), { text: 'PM 的看法。' }, picks());

    await runRoomMessage(new ToolRegistry(), room.id, '這個要怎麼落地', SOLO_OWNER);

    const after = await rooms.loadRoom(room.id, SOLO_OWNER);
    expect(after!.participants).toEqual(['pm']);
    expect(after!.transcript.map((m) => m.speaker)).toEqual(['user', 'pm']);
    expect(cap.ofType('room:participants')).toHaveLength(0);
    cap.stop();
  });

  it('stops at the round cap even when the moderator keeps naming people', async () => {
    const { runRoomMessage, rooms, ToolRegistry } = await loadStack({ ROOM_MAX_ROUNDS: '1' });
    const room = await rooms.createRoom('會議室', SOLO_OWNER);
    await rooms.addParticipant(room.id, 'pm', SOLO_OWNER);

    // Exactly two responses are enqueued. The fake errors on an unscripted call, so a
    // second round would fail this test loudly rather than by an assertion.
    fakeLlm().enqueue(picks('pm'), { text: '講完了，@CFO 你接。' });

    await runRoomMessage(new ToolRegistry(), room.id, '開始', SOLO_OWNER);

    const after = await rooms.loadRoom(room.id, SOLO_OWNER);
    // …and says so. A truncated discussion otherwise looks exactly like a finished one:
    // the last member ends on a question to a colleague and nothing ever answers it,
    // which is the original complaint this whole feature exists to fix.
    expect(after!.transcript.map((m) => m.speaker)).toEqual(['user', 'pm', 'system']);
    expect(after!.transcript.at(-1)!.text).toContain('1 輪的上限');
    expect(fakeLlm().requests).toHaveLength(2);
  });

  it('treats an unreadable moderator reply as "stop", not as "keep going"', async () => {
    const { runRoomMessage, rooms, ToolRegistry } = await loadStack();
    const room = await rooms.createRoom('會議室', SOLO_OWNER);
    await rooms.addParticipant(room.id, 'pm', SOLO_OWNER);

    fakeLlm().enqueue(picks('pm'), { text: '我的看法。' }, { text: '這不是 JSON' });

    await runRoomMessage(new ToolRegistry(), room.id, '開始', SOLO_OWNER);

    const after = await rooms.loadRoom(room.id, SOLO_OWNER);
    expect(after!.transcript.map((m) => m.speaker)).toEqual(['user', 'pm']);
    expect(fakeLlm().requests).toHaveLength(3);
  });

  it('still answers in round 1 when the moderator reply is unreadable', async () => {
    const { runRoomMessage, rooms, ToolRegistry } = await loadStack();
    const room = await rooms.createRoom('會議室', SOLO_OWNER);
    await rooms.addParticipant(room.id, 'pm', SOLO_OWNER);

    // Round 1 has the opposite safe failure from a follow-up round: the room must not
    // go silent on the user, so the first member speaks.
    fakeLlm().enqueue({ text: '完全不是 JSON' }, { text: 'PM 的看法。' }, picks());

    await runRoomMessage(new ToolRegistry(), room.id, '開始', SOLO_OWNER);

    expect((await rooms.loadRoom(room.id, SOLO_OWNER))!.transcript.map((m) => m.speaker)).toEqual(['user', 'pm']);
  });

  it('stops between speakers when the user aborts the room', async () => {
    const { runRoomMessage, rooms, bus, abort, ToolRegistry } = await loadStack();
    const room = await rooms.createRoom('會議室', SOLO_OWNER);
    await rooms.addParticipant(room.id, 'pm', SOLO_OWNER);
    await rooms.addParticipant(room.id, 'cfo', SOLO_OWNER);
    const cap = captureEvents(bus);

    // Hit stop the moment the first member finishes speaking.
    const off = bus.onEvent((e) => {
      if (e.type === 'room:message' && e.speaker === 'pm') abort.requestAbort(`room:${room.id}`, SOLO_OWNER);
    });

    fakeLlm().enqueue(picks('pm', 'cfo'), { text: 'PM 的看法。' });

    await runRoomMessage(new ToolRegistry(), room.id, '開始', SOLO_OWNER);
    off();

    const after = await rooms.loadRoom(room.id, SOLO_OWNER);
    expect(after!.transcript.map((m) => m.speaker)).toEqual(['user', 'pm', 'system']);
    expect(after!.transcript.at(-1)!.text).toContain('中止');
    // And the flag is cleared, so the user's *next* message isn't killed by it.
    expect(abort.listAborting(SOLO_OWNER)).toHaveLength(0);
    cap.stop();
  });
});
