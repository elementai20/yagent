import type { TaskLogEntry } from './log.js';

/**
 * The assistant's task flow — 內容 → 任務 →○審核→ 執行 → 成果 →○編輯→ 存檔 →○回饋.
 *
 * The circles are human-in-the-loop gates, and every one of them falls *between*
 * phases rather than inside one. That is what makes this a state machine driven by
 * separate turns rather than a loop that pauses mid-flight: a human gate here is
 * measured in hours (the person is asleep, or in a meeting), and a paused turn would
 * hold that session's lock (`withSessionLock`) for the whole time and evaporate on
 * the next redeploy. Pausing inside the loop is the right shape for "may I run this
 * command?", a ten-second decision — not for this.
 *
 * The split that matters: **the agent has tools to submit into a gate; the human has
 * endpoints to pass one.** The agent can never approve its own work. That boundary is
 * what lets the mobile UI render an approve/reject card at all.
 */

/**
 * Who a task belongs to.
 *
 * Passed explicitly rather than read from ambient config, for two reasons. The `erp`
 * backend genuinely needs to send a different identity downstream (yerp keys off a
 * real `app_user` row, see `role.erpEmail`), and taking it from day one means the
 * multi-user version is a filter change instead of a signature change on every method.
 * Today there is exactly one owner; the parameter is the cheap half of that design.
 */
export interface Owner {
  /** `AuthUser.sub` — Google's stable account id. Not the email; an email can be reassigned. */
  sub: string;
  /** Only the `erp` backend needs this, to map onto an `app_user` row. */
  email?: string;
}

export type TaskStatus =
  /**
   * 內容 recorded, nothing decided yet — the backlog.
   *
   * This is the entry state, not `draft`, because "write it down" and "start working
   * on it" are different acts and conflating them means every note you take spends
   * money on a drafting turn. It also assumes the agent is the one who will do it,
   * which is not knowable at intake: some of this work is a phone call.
   */
  | 'backlog'
  /** A person is doing this one themselves — the human's `running`. */
  | 'manual'
  /**
   * The agent asked something and cannot sensibly continue without an answer.
   *
   * Not a failure, which is what it used to be judged as: a turn that ends with a
   * good question instead of a spec is doing the right thing, and marking it failed
   * put the task in a state the agent then spent six turns fighting.
   */
  | 'awaiting_input'
  | 'draft'
  | 'pending_approval'
  | 'running'
  | 'pending_review'
  | 'archived'
  | 'failed'
  /** Pruned from the backlog. Kept rather than deleted so the list stays honest. */
  | 'dropped';

export interface Task {
  id: string;
  title: string;
  status: TaskStatus;
  /**
   * 內容 — the user's request in their own words. **Never overwritten**, by anything.
   *
   * The same rule as yerp's `raw` layer, and for the same measured reason: a model
   * that rewrites the original ask loses the single most valuable thing in the record,
   * and no amount of later refinement recovers it.
   */
  content: string;
  /** 任務 — the executable architecture the agent drafted from `content`. */
  spec: string;
  /**
   * 回饋 — what to do differently next time. Optional on purpose: see `awaitsHuman`.
   */
  feedback?: string;
  /** Which virtual-company member executes this. */
  roleId?: string;
  /** The conversation this task came out of. Execution runs on `task:<id>`. */
  sessionKey?: string;
  /** How many times a human has sent the spec back. Capped — see MAX_REJECTS. */
  rejectCount: number;
  /** Why it was sent back, so the redraft has something to work from. */
  rejectReason?: string;
  /** What the agent asked. Set in `awaiting_input`. */
  question?: string;
  /** Which phase it asked from, so answering resumes there rather than guessing. */
  questionFrom?: 'draft' | 'running';
  /** Why execution failed. Set only in `failed`. */
  error?: string;
  ownerSub: string;
  /**
   * Optional bridge to a yerp todo. The two systems cooperate; neither depends on the
   * other. Absent when running on the `local` store with no ERP in the picture.
   */
  todoId?: string;
  /**
   * Scope for feedback retrieval — role + kind of task. Feedback is injected by tag
   * so the prompt gets the handful of notes that apply, not every correction ever made.
   */
  tag?: string;
  createdAt: number;
  updatedAt: number;
  /**
   * What happened at each stage. Append-only, bounded — see log.ts for why it is
   * separate from the session transcript rather than a copy of it.
   */
  log?: TaskLogEntry[];
}

/**
 * 成果 — a deliverable.
 *
 * Modelled as its own collection from the start, not as a string field on `Task`.
 * yerp's outcome is an independent entity with its own id and a many-to-one link back
 * to the todo (`list_outcomes` takes a `todoId`), so a single `Task.result: string`
 * would put the two backends in shapes that cannot be mapped onto each other — and
 * that mismatch is only discovered when the second backend is written, i.e. too late.
 */
export interface TaskResult {
  id: string;
  taskId: string;
  kind: 'report' | 'link' | 'file' | 'note';
  title: string;
  body?: string;
  url?: string;
  ownerSub: string;
  /** True once a human edited the body at the review gate. */
  editedByHuman?: boolean;
  createdAt: number;
  updatedAt: number;
}

export type NewTask = Pick<Task, 'title' | 'content'> &
  Partial<Pick<Task, 'spec' | 'roleId' | 'sessionKey' | 'todoId' | 'tag'>>;

export type TaskPatch = Partial<
  Pick<
    Task,
    | 'title'
    | 'status'
    | 'spec'
    | 'feedback'
    | 'roleId'
    | 'sessionKey'
    | 'rejectCount'
    | 'rejectReason'
    | 'question'
    | 'questionFrom'
    | 'error'
    | 'todoId'
    | 'tag'
    | 'log'
  >
>;

export interface TaskFilter {
  status?: TaskStatus[];
  /** Only tasks whose gate is open — what the badge counts and the list sorts to the top. */
  awaitingHuman?: boolean;
  tag?: string;
  limit?: number;
}

export type NewResult = Pick<TaskResult, 'title'> & Partial<Pick<TaskResult, 'kind' | 'body' | 'url'>>;

/**
 * A swappable task backend — the fourth registry of this shape in the repo, after
 * `Executor` (sandbox), `CodingAgent` and `ThreadsSource`.
 *
 * Deliberately dumb CRUD: **the state machine lives above this interface**, in
 * `flow.ts`. If each backend implemented "approve" for itself, `local` and `erp`
 * would drift on the guard rules, and the drift would be invisible until someone
 * switched stores mid-project. Same reasoning as `threads/parse.ts`, where both
 * sources feed one shared parser.
 */
export interface TaskStore {
  readonly name: string;
  create(input: NewTask, owner: Owner): Promise<Task>;
  get(id: string, owner: Owner): Promise<Task | null>;
  list(filter: TaskFilter, owner: Owner): Promise<Task[]>;
  update(id: string, patch: TaskPatch, owner: Owner): Promise<Task | null>;
  addResult(taskId: string, result: NewResult, owner: Owner): Promise<TaskResult>;
  updateResult(
    taskId: string,
    resultId: string,
    patch: Partial<Pick<TaskResult, 'title' | 'body' | 'url' | 'editedByHuman'>>,
    owner: Owner,
  ): Promise<TaskResult | null>;
  listResults(taskId: string, owner: Owner): Promise<TaskResult[]>;
}
