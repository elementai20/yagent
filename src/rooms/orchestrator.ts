import { complete } from '../llm.js';
import { loadRoles } from '../roles/loader.js';
import { runTurn } from '../agent.js';
import { withSessionLock } from '../session.js';
import { isAborting, clearAbort } from '../abort.js';
import { bus } from '../events.js';
import { meterLlm } from '../usage/meter.js';
import { SOLO_OWNER, type Owner } from '../owner.js';
import { config } from '../config.js';
import type { ToolRegistry } from '../tools/types.js';
import type { Role } from '../roles/types.js';
import { loadRoom, saveRoom } from './store.js';
import type { Room, RoomMsg } from './types.js';

/** Max roles the moderator may pick in the opening round (cost ceiling). */
const MAX_SPEAKERS = 3;
/**
 * Max roles per follow-up round. Deliberately smaller than the opening round: a
 * follow-up is normally "the person who was just asked a question answers it", not
 * three more opinions. It is also what keeps the worst case bounded — with the
 * default 3 rounds, 3 + 2 + 2 turns rather than 9.
 */
const MAX_FOLLOWUP_SPEAKERS = 2;
/** Max transcript entries fed to the moderator / a speaker (prompt-size cap). */
const CONTEXT_WINDOW = 30;

/** Render transcript entries as speaker-labelled lines. */
function renderTranscript(msgs: RoomMsg[], roles: Role[]): string {
  return msgs
    .map((m) => {
      if (m.speaker === 'user') return `[使用者]: ${m.text}`;
      if (m.speaker === 'system') return `[系統]: ${m.text}`;
      const role = roles.find((r) => r.id === m.speaker);
      return `[${role?.name ?? m.speaker}]: ${m.text}`;
    })
    .join('\n\n');
}

/** One line describing a role, for the moderator's candidate lists. */
function describeRole(r: Role): string {
  return `- ${r.id}: ${r.name}${r.title ? `（${r.title}）` : ''} — ${r.description}`;
}

interface RoundContext {
  /** 1-based. Round 1 answers the user; later rounds continue the discussion. */
  round: number;
  userText: string;
  /** Role ids that have already spoken in response to this user message. */
  spoken: string[];
}

/**
 * Moderator: one cheap LLM call that picks who should speak next.
 *
 * Round 1 answers "who should respond to the user". Later rounds answer the harder
 * question — "who still needs to speak?" — and an empty pick is the stop signal.
 *
 * That bias is tuned, not guessed. Written with silence as the default ("only if someone
 * was named and hasn't answered, or a disagreement is open"), it measured 3 real
 * discussions out of 3 ending after round 1 even where members were addressing each other
 * by name — the feature was inert. The rule that actually continues a meeting is
 * "a key perspective hasn't been heard yet", so that is condition (b). ROOM_MAX_ROUNDS
 * and MAX_FOLLOWUP_SPEAKERS are what bound the cost, not the moderator's timidity.
 *
 * When ROOM_AUTO_INVITE is on the candidate pool is the whole company, not just the
 * room, so a discussion that turns out to need the CFO can have him without the user
 * dragging him in. Whoever is picked is added to the room for good (see runRoomMessage).
 */
async function pickSpeakers(room: Room, roles: Role[], ctx: RoundContext, owner: Owner): Promise<string[]> {
  const inRoom = room.participants.map((id) => roles.find((x) => x.id === id)).filter((r): r is Role => !!r);
  const outside = config.roomAutoInvite ? roles.filter((r) => !room.participants.includes(r.id)) : [];
  const cap = ctx.round === 1 ? MAX_SPEAKERS : MAX_FOLLOWUP_SPEAKERS;

  const recent = renderTranscript(room.transcript.slice(-CONTEXT_WINDOW), roles);
  const outsideBlock = outside.length
    ? `\n\n## 不在房內的成員（一樣可以挑，挑了就會被請進會議室）\n${outside.map(describeRole).join('\n')}`
    : '';

  const rules =
    ctx.round === 1
      ? '挑出「應該回應使用者最新發言的人」（依相關性排序，1 到 ' +
        `${cap} 位）。若使用者點名某成員，就只選被點名的；否則按這個議題真正需要的專業挑人 —— ` +
        '**房內／房外一視同仁**，該題需要財務判斷就挑 CFO，需要落地排程就挑 COO，不要因為他還不在房裡就略過。'
      : '這一輪的問題是「還有誰該接著講」（最多 ' +
        `${cap} 位）。符合任一項就挑人：(a) 有成員被點名或被直接提問，還沒回應；` +
        '(b) 這個議題還有**關鍵專業沒表態**，而那個人會給出跟已發言者不同的判斷（房外的也可以挑，挑了就請進來）；' +
        '(c) 已發言者之間有實質分歧還沒收斂 —— 挑分歧的雙方。' +
        '回空陣列的時機只有三個：該表態的專業都表態了、接下來只會重複別人講過的、或球已經回到使用者身上等他拍板。' +
        '已經發言過的人，除非是被點名回答或要處理分歧，否則不要再挑。';

  const res = await complete(
    [
      {
        role: 'system',
        content:
          '你是會議主持人，負責決定下一個發言的人。' +
          rules +
          ' 只輸出 JSON，格式：{"speakers": ["roleId", ...]}（沒有人要發言就是 {"speakers": []}）。',
      },
      {
        role: 'user',
        content:
          `## 房內成員\n${inRoom.map(describeRole).join('\n') || '（空）'}${outsideBlock}\n\n` +
          `## 會議記錄\n${recent || '（尚無記錄）'}\n\n` +
          `## 使用者最新發言\n${ctx.userText}\n\n` +
          `## 本次已發言\n${ctx.spoken.length ? ctx.spoken.join('、') : '（還沒有人發言）'}\n\n` +
          `（這是第 ${ctx.round} 輪）`,
      },
    ],
    [],
  );

  // Meter the moderator call (attributed to the room session, no role).
  await meterLlm(res, { sessionKey: `room:${room.id}`, model: config.model, channelName: 'web', ownerSub: owner.sub });

  const allowed = new Set([...room.participants, ...outside.map((r) => r.id)]);
  const raw = res.message.content ?? '';
  try {
    const json = JSON.parse(raw.match(/\{[\s\S]*\}/)?.[0] ?? '') as { speakers?: string[] };
    const picked = [...new Set(json.speakers ?? [])].filter((id) => allowed.has(id)).slice(0, cap);
    // An empty pick is a real answer in a follow-up round ("we're done"), so return it
    // as-is rather than falling through to the round-1 fallback below.
    if (picked.length > 0 || ctx.round > 1) return picked;
  } catch {
    /* fall through */
  }
  // Unparseable moderator. In round 1 the room must not go silent, so the first member
  // speaks. In a follow-up round the safe failure is the opposite one: stop, rather than
  // keep an unbounded discussion running on a reply we couldn't read.
  return ctx.round === 1 ? room.participants.slice(0, 1) : [];
}

/**
 * Handle one user message to a room.
 *
 * Appends the message, then runs up to `ROOM_MAX_ROUNDS` rounds: the moderator picks who
 * speaks, each picked member speaks once (a full runTurn with its own persona/tools/budget
 * on the `room:<id>::<roleId>` sub-session, seeing the transcript delta since it last
 * spoke), and the moderator is asked again. The loop ends when nobody else needs to speak,
 * the round cap is hit, or the user stops it. Serialized per room.
 *
 * Multi-round is what makes the room a discussion rather than a survey: before it, a member
 * could end with "@CFO 給我 break-even 數字" and nothing would happen — roles addressing each
 * other was decoration, because only a new user message could start a round.
 */
export async function runRoomMessage(
  registry: ToolRegistry,
  roomId: string,
  text: string,
  owner: Owner = SOLO_OWNER,
): Promise<void> {
  await withSessionLock(`room:${roomId}`, async () => {
    // Now that rooms can be created and deleted, an unknown id means the room is
    // gone (or the client is stale) — routing the message into the default room
    // instead would drop it somewhere the user isn't looking.
    const room = await loadRoom(roomId, owner);
    if (!room) {
      console.warn(`[room] message for unknown room "${roomId}" — dropped`);
      return;
    }
    const roles = await loadRoles();
    const roomKey = `room:${room.id}`;
    const base = { sessionKey: roomKey, channel: 'web', ownerSub: owner.sub };

    /** Append to the transcript, persist, and fan out — the three always go together. */
    const say = async (speaker: string, body: string, speakerName?: string) => {
      const ts = Date.now();
      room.transcript.push({ speaker, text: body, ts });
      await saveRoom(room, owner);
      bus.emitEvent({
        type: 'room:message',
        roomId: room.id,
        speaker,
        speakerName,
        text: body,
        ts,
        ...base,
        ...(speakerName ? { roleId: speaker } : {}),
      });
    };

    await say('user', text);

    if (room.participants.length === 0 && !config.roomAutoInvite) {
      await say('system', '（房間裡還沒有成員 — 把左上方的角色拖進會議室再開始討論）');
      return;
    }

    const spoken: string[] = [];
    let stopped = false;
    // True when the LAST allowed round still had someone to say — i.e. the discussion was
    // cut off by the cap rather than finished by the moderator. The two look identical in
    // the transcript otherwise, and the difference matters: the measured shape of a
    // truncated room is a member ending on a direct question («CEO、COO，沒有反對這個時程？»)
    // that nobody ever answers, which reads exactly like the bug this feature came to fix.
    let hitCap = false;
    const maxRounds = Math.max(1, config.roomMaxRounds);

    for (let round = 1; round <= maxRounds; round++) {
      if (isAborting(roomKey, owner)) {
        stopped = true;
        break;
      }

      const speakers = await pickSpeakers(room, roles, { round, userText: text, spoken }, owner);
      if (speakers.length === 0) break;
      if (round === maxRounds) hitCap = true;

      // Anyone the moderator reached outside the room joins it for real: the transcript
      // would otherwise show a stranger speaking, and their `room:<id>::<roleId>` session
      // would not be cleaned up when the room is deleted (deleteRoom walks participants).
      const invited = speakers.filter((id) => !room.participants.includes(id));
      if (invited.length > 0) {
        room.participants.push(...invited);
        await saveRoom(room, owner);
        bus.emitEvent({
          type: 'room:participants',
          roomId: room.id,
          participants: [...room.participants],
          added: invited.join(','),
          ts: Date.now(),
          ...base,
        });
        const names = invited.map((id) => roles.find((r) => r.id === id)?.name ?? id).join('、');
        await say('system', `（主持人把 ${names} 請進會議室）`);
      }

      bus.emitEvent({ type: 'room:round:start', roomId: room.id, speakers, round, ts: Date.now(), ...base });

      try {
        for (const speakerId of speakers) {
          // Checked per speaker, not per round: a round of three is minutes of work, and
          // "stop" has to land inside it. The speaker's own turn stops itself — this is
          // what stops the *next* one from starting.
          if (isAborting(roomKey, owner)) {
            stopped = true;
            break;
          }
          const role = roles.find((r) => r.id === speakerId);
          if (!role) continue;

          // Delta: everything said since this member last spoke (they keep their
          // own sub-session history, so re-feeding the whole transcript would
          // duplicate what they already know).
          const lastIdx = room.transcript.map((m) => m.speaker).lastIndexOf(speakerId);
          const delta = room.transcript.slice(Math.max(lastIdx + 1, room.transcript.length - CONTEXT_WINDOW), room.transcript.length);

          const prompt =
            `【會議室「${room.name}」】你正在和使用者與其他成員開會。目前在場：` +
            room.participants.map((id) => roles.find((r) => r.id === id)?.name ?? id).join('、') +
            `。以下是你上次發言後的新對話：\n\n${renderTranscript(delta, roles)}\n\n` +
            '請以你的角色立場發表具體意見（必要時先用工具查證知識庫再表態）。直接發言，不用重複別人說過的內容；如果要回應某人，點名對方。';

          const reply = await runTurn(registry, {
            sessionKey: `${roomKey}::${role.id}`,
            text: prompt,
            roleId: role.id,
            channelName: 'web',
            owner,
            // The moderator already decided this member should speak, and a room turn is
            // one conversational contribution rather than an open-ended task — so skip
            // intake triage instead of paying for a classification per speaker per round.
            triage: false,
          });

          spoken.push(role.id);
          await say(role.id, reply, role.name);
        }
      } finally {
        bus.emitEvent({ type: 'room:round:end', roomId: room.id, speakers, round, ts: Date.now(), ...base });
      }

      if (stopped) break;
    }

    if (stopped) {
      // The room owns this flag now: the speakers only ever cleared their own sub-session
      // keys (see clearAbort), which is what let this loop see the abort in the first place.
      clearAbort(roomKey, owner);
      await say('system', '（已由使用者中止討論）');
    } else if (hitCap) {
      await say('system', `（已達單則訊息 ${maxRounds} 輪的上限，討論先停在這裡 — 想讓他們繼續就再說一句話。）`);
    } else if (spoken.length === 0) {
      // Round 1 picked nobody. With an empty room that is the moderator having nobody to
      // pick from; otherwise it is a moderator reply we couldn't read. Either way the room
      // must not just swallow the message — silence looks exactly like a crash.
      await say(
        'system',
        room.participants.length === 0
          ? '（房間裡還沒有成員 — 把左邊的角色拖進會議室再開始討論）'
          : '（主持人這一輪沒有挑出發言人，再說一次或直接點名某位成員）',
      );
    }
  });
}
