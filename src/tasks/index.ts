import { config } from '../config.js';
import { createLocalTaskStore } from './local.js';
import type { TaskStore } from './types.js';

export type {
  NewResult,
  NewTask,
  Owner,
  Task,
  TaskFilter,
  TaskPatch,
  TaskResult,
  TaskStatus,
  TaskStore,
} from './types.js';
export { applyAction, awaitsHuman, ACTOR, GATE_LABEL, MAX_REJECTS } from './flow.js';
export type { ActionPayload, FlowOutcome, TaskAction, TaskGate } from './flow.js';

/**
 * The task-store registry — the fourth of this shape in the repo, after the sandbox
 * `Executor`, `CodingAgent` and `ThreadsSource`. Add a backend by adding a factory
 * here; it becomes selectable per-role (GET /api/task-stores reads this).
 *
 * Only `local` exists on purpose. An `erp` backend needs three things yerp does not
 * have yet — the two gate states (it has only OPEN/DOING/DONE) and a feedback field —
 * and whether those become ERP schema changes or a yagent-side mirror is a decision
 * worth making against a real requirement rather than guessed at now. This repo
 * already carries one backend written blind against an interface nobody had run
 * (`coding-agent/codex.ts`, flagged as such in CLAUDE.md); one is enough.
 */
const factories: Record<string, () => TaskStore> = {
  local: createLocalTaskStore,
};

const cache = new Map<string, TaskStore>();

/** Names of available backends (for the settings UI / GET /api/task-stores). */
export function listTaskStores(): string[] {
  return Object.keys(factories);
}

export function getTaskStore(name: string = config.taskStore): TaskStore {
  const cached = cache.get(name);
  if (cached) return cached;

  const factory = factories[name];
  if (!factory) {
    throw new Error(`Unknown TASK_STORE="${name}" (expected: ${listTaskStores().join(' | ')})`);
  }
  const store = factory();
  cache.set(name, store);
  return store;
}
