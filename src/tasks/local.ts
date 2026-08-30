/**
 * The `local` task backend — files-as-truth, one JSON file per task under the
 * workspace, mirroring `.rooms/` and `.sessions/`.
 *
 * Laid out **per owner from the first commit**: `.tasks/<ownerSub>/<id>.json`.
 * That costs nothing today, when there is exactly one owner, and it is what makes the
 * multi-user version of this subsystem a filter rather than a migration — the path
 * guard below is already a per-user guard. New code born correct; the older stores
 * (`.sessions`, `.rooms`, `.usage`) get the same treatment separately.
 *
 * A task and its results share one file. They are separate collections in the
 * `TaskStore` interface — because yerp models outcomes as their own entity and the
 * `erp` backend has to map onto that — but on local disk a single atomic write beats
 * two files that can disagree with each other after a crash.
 */

import fs from 'fs/promises';
import path from 'path';
import { config } from '../config.js';
import type {
  NewResult,
  NewTask,
  Owner,
  Task,
  TaskFilter,
  TaskPatch,
  TaskResult,
  TaskStore,
} from './types.js';
import { awaitsHuman } from './flow.js';

interface TaskRecord {
  task: Task;
  results: TaskResult[];
}

/** Task ids are ours and always safe; an id off a URL is sanitized so a miss is a 404. */
function safeSegment(s: string): string {
  return s.replace(/[^a-zA-Z0-9_-]/g, '_');
}

/**
 * The owner directory is **validated, not sanitized** — the one place in this module
 * that refuses input instead of cleaning it.
 *
 * Cleaning would be safe against traversal (`../..` becomes `_____`) but introduces a
 * worse failure: sanitizing is lossy, so two different subs that differ only in a
 * stripped character collapse into the same directory and silently share tasks. That
 * is the same hazard `normalizeSessionKey` is documented to carry, and here it lands
 * on the isolation boundary itself. Google's `sub` is an opaque machine-generated id
 * that is already in this alphabet, so rejecting anything else costs nothing real and
 * makes the collision class impossible rather than improbable.
 */
const SAFE_SUB = /^[a-zA-Z0-9_-]+$/;

function ownerDir(owner: Owner): string {
  if (!SAFE_SUB.test(owner.sub)) {
    throw new Error(
      `[tasks] refusing owner.sub ${JSON.stringify(owner.sub)} — must match ${SAFE_SUB}. ` +
        `Sanitizing it instead would let two different owners share one directory.`,
    );
  }
  return path.join(config.workspaceDir, '.tasks', owner.sub);
}

function taskPath(id: string, owner: Owner): string {
  return path.join(ownerDir(owner), `${safeSegment(id)}.json`);
}

async function readRecord(id: string, owner: Owner): Promise<TaskRecord | null> {
  try {
    return JSON.parse(await fs.readFile(taskPath(id, owner), 'utf8')) as TaskRecord;
  } catch {
    return null;
  }
}

async function writeRecord(rec: TaskRecord, owner: Owner): Promise<void> {
  const p = taskPath(rec.task.id, owner);
  await fs.mkdir(path.dirname(p), { recursive: true });
  await fs.writeFile(p, JSON.stringify(rec, null, 2));
}

/** Sortable id, so a directory listing is roughly chronological without reading files. */
function newId(prefix: string): string {
  return `${prefix}${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
}

export function createLocalTaskStore(): TaskStore {
  return {
    name: 'local',

    async create(input: NewTask, owner: Owner): Promise<Task> {
      const now = Date.now();
      const task: Task = {
        id: newId('t'),
        title: input.title.trim() || '未命名任務',
        status: 'backlog',
        content: input.content,
        spec: input.spec ?? '',
        roleId: input.roleId,
        sessionKey: input.sessionKey,
        todoId: input.todoId,
        tag: input.tag,
        rejectCount: 0,
        ownerSub: owner.sub,
        createdAt: now,
        updatedAt: now,
      };
      await writeRecord({ task, results: [] }, owner);
      return task;
    },

    async get(id: string, owner: Owner): Promise<Task | null> {
      return (await readRecord(id, owner))?.task ?? null;
    },

    async list(filter: TaskFilter, owner: Owner): Promise<Task[]> {
      let files: string[];
      try {
        files = (await fs.readdir(ownerDir(owner))).filter((f) => f.endsWith('.json'));
      } catch {
        return [];
      }
      const tasks: Task[] = [];
      for (const f of files) {
        const rec = await readRecord(f.replace(/\.json$/, ''), owner);
        if (rec) tasks.push(rec.task);
      }
      const matched = tasks.filter((t) => {
        if (filter.status && !filter.status.includes(t.status)) return false;
        if (filter.tag && t.tag !== filter.tag) return false;
        if (filter.awaitingHuman && !awaitsHuman(t)) return false;
        return true;
      });
      matched.sort((a, b) => b.updatedAt - a.updatedAt);
      return filter.limit ? matched.slice(0, filter.limit) : matched;
    },

    async update(id: string, patch: TaskPatch, owner: Owner): Promise<Task | null> {
      const rec = await readRecord(id, owner);
      if (!rec) return null;
      // `undefined` in a patch means "clear this" (flow.ts uses it to drop a stale
      // rejectReason / error), so assign rather than spread-filter.
      for (const [k, v] of Object.entries(patch)) {
        (rec.task as unknown as Record<string, unknown>)[k] = v;
      }
      rec.task.updatedAt = Date.now();
      await writeRecord(rec, owner);
      return rec.task;
    },

    async addResult(taskId: string, result: NewResult, owner: Owner): Promise<TaskResult> {
      const rec = await readRecord(taskId, owner);
      if (!rec) throw new Error(`unknown task "${taskId}"`);
      const now = Date.now();
      const saved: TaskResult = {
        id: newId('r'),
        taskId,
        kind: result.kind ?? 'note',
        title: result.title,
        body: result.body,
        url: result.url,
        ownerSub: owner.sub,
        createdAt: now,
        updatedAt: now,
      };
      rec.results.push(saved);
      await writeRecord(rec, owner);
      return saved;
    },

    async updateResult(
      taskId: string,
      resultId: string,
      patch: Partial<Pick<TaskResult, 'title' | 'body' | 'url' | 'editedByHuman'>>,
      owner: Owner,
    ): Promise<TaskResult | null> {
      const rec = await readRecord(taskId, owner);
      if (!rec) return null;
      const r = rec.results.find((x) => x.id === resultId);
      if (!r) return null;
      Object.assign(r, patch, { updatedAt: Date.now() });
      await writeRecord(rec, owner);
      return r;
    },

    async listResults(taskId: string, owner: Owner): Promise<TaskResult[]> {
      const rec = await readRecord(taskId, owner);
      return rec ? rec.results : [];
    },
  };
}
