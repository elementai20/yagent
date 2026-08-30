import { EventEmitter } from 'events';
import type { UsageEntry } from './usage/types.js';
import type { TaskStatus } from './tasks/types.js';
import type { TaskAction, TaskGate } from './tasks/flow.js';

/**
 * Structured events emitted by the agent loop so observers (e.g. the web UI)
 * can watch the workflow live — every loop iteration, tool call, and reply.
 * This is separate from the console.logs in agent.ts, which stay for the
 * terminal demo. All events carry the originating session + channel + timestamp.
 */
export interface BaseEvent {
  sessionKey: string;
  channel: string;
  /** Active virtual-company role id for this turn, if any. */
  roleId?: string;
  /**
   * Whose turn this is (`Owner.sub`). **Required on purpose.**
   *
   * The web channel fans every event out over one WebSocket per browser, and without
   * this there is nothing on an event to filter it by — which is why the fan-out was
   * unconditional and a second person's `llm:delta` streamed token-by-token into your
   * tab. A required field means the compiler, not a reviewer, catches the next emitter
   * that forgets; events are never persisted, so there is no old data to make optional
   * for (unlike `UsageEntry.ownerSub`).
   */
  ownerSub: string;
  ts: number;
}

export type AgentEvent =
  | (BaseEvent & { type: 'turn:start'; text: string })
  | (BaseEvent & {
      type: 'llm:response';
      iteration: number;
      content?: string;
      toolCalls?: { name: string; args: Record<string, unknown> }[];
    })
  // Streamed text as the model produces it. Purely additive: the completed text
  // still arrives in llm:response, so a client that ignores deltas loses nothing.
  | (BaseEvent & { type: 'llm:delta'; iteration: number; delta: string })
  | (BaseEvent & { type: 'tool:call'; iteration: number; name: string; args: Record<string, unknown> })
  | (BaseEvent & { type: 'tool:result'; iteration: number; name: string; result: string })
  | (BaseEvent & { type: 'turn:end'; finalText: string; iterations: number })
  // Sub-harness (coding agent) dispatch — streamed so the UI can render a
  // delegated coding task's progress live, separate from the orchestrator loop.
  | (BaseEvent & { type: 'dispatch:start'; taskId: string; agent: string; task: string; cwd: string })
  | (BaseEvent & { type: 'dispatch:event'; taskId: string; kind: string; text: string })
  | (BaseEvent & {
      type: 'dispatch:end';
      taskId: string;
      summary: string;
      costUSD?: number;
      isError: boolean;
      exitCode: number;
    })
  // Inter-role delegation — one role hands a subtask to another member; the
  // delegate runs its own turn (separate sessionKey) and the result returns to
  // the caller. Bracketed by these so the caller's UI can render a sub-panel.
  // `roleId` (BaseEvent) is the *delegating* role; `toRoleId` is the delegate.
  | (BaseEvent & { type: 'delegate:start'; taskId: string; toRoleId: string; toRoleName: string; task: string })
  | (BaseEvent & { type: 'delegate:event'; taskId: string; kind: string; text: string })
  | (BaseEvent & { type: 'delegate:end'; taskId: string; toRoleId: string; result: string; isError: boolean })
  // Room channels — a shared meeting room where several roles discuss a topic.
  // Every utterance (user or role) is fanned out as room:message; a "round"
  // (moderator picks speakers → each speaks once) is bracketed by round events.
  // One user message can trigger several rounds (ROOM_MAX_ROUNDS), so `round` is
  // 1-based and the UI can tell "the discussion is continuing" from "a new one began".
  // sessionKey is `room:<roomId>`; per-speaker turns run on `room:<id>::<roleId>`
  // sub-sessions and emit the usual turn:*/tool:* events there.
  | (BaseEvent & { type: 'room:message'; roomId: string; speaker: string; speakerName?: string; text: string })
  | (BaseEvent & { type: 'room:round:start'; roomId: string; speakers: string[]; round: number })
  | (BaseEvent & { type: 'room:round:end'; roomId: string; speakers: string[]; round: number })
  // The moderator pulled a non-member into the room mid-discussion (ROOM_AUTO_INVITE).
  // Participants otherwise only ever change through POST /api/rooms/:id/participants,
  // so without this event the roster the browser is holding silently goes stale.
  | (BaseEvent & { type: 'room:participants'; roomId: string; participants: string[]; added?: string })
  // Task triage — the intake classification that decided this turn's model and
  // loop limits, emitted before the first iteration so the UI can show *why*
  // a turn was given 40 iterations instead of 5.
  | (BaseEvent & {
      type: 'triage:result';
      difficulty: 'easy' | 'medium' | 'hard';
      reason: string;
      model: string;
      maxIterations: number;
    })
  // Context meter — how full the model's context window was on the last LLM
  // call. Emitted every iteration, so a long turn visibly fills the bar and the
  // user can decide to hand off before the provider rejects the next call.
  | (BaseEvent & {
      type: 'context:update';
      model: string;
      contextWindow?: number;
      promptTokens: number;
      completionTokens: number;
      totalTokens: number;
      iteration: number;
    })
  // History compaction — the oldest stretch of the transcript was replaced by a
  // summary so the turn could keep going. Surfaced because it is lossy: the user
  // should be able to see that it happened, and how much went.
  | (BaseEvent & { type: 'context:compact'; removed: number; before: number; after: number })
  // Task flow — one event for creation and every transition, rather than a family of
  // task:approved / task:rejected / … . The consumers (badge, list, notification) all
  // want the same two derived things, so they are carried here: the new `status` and
  // the open `gate`. `gate` is what the badge counts and what a push notification
  // quotes; deriving it in each consumer would be three copies of one rule.
  | (BaseEvent & {
      type: 'task:update';
      taskId: string;
      title: string;
      status: TaskStatus;
      /** Null when nothing is waiting on a person. */
      gate: TaskGate | null;
      /** Absent on creation. */
      action?: TaskAction;
    })
  // Cost/budget metering — so the dashboard updates spend live and warns on caps.
  | (BaseEvent & { type: 'cost:update'; entry: UsageEntry })
  | (BaseEvent & {
      type: 'budget:alert';
      budgetId: string;
      scope: string;
      match?: string;
      usedUSD: number;
      limitUSD: number;
    });

const EVENT = 'event';

class AgentBus extends EventEmitter {
  emitEvent(event: AgentEvent) {
    this.emit(EVENT, event);
  }

  onEvent(listener: (event: AgentEvent) => void) {
    this.on(EVENT, listener);
    return () => this.off(EVENT, listener);
  }
}

/** Global singleton — channel-agnostic, so the UI sees every channel's activity. */
export const bus = new AgentBus();
// The bus can have many WebSocket subscribers; lift the default cap.
bus.setMaxListeners(0);
