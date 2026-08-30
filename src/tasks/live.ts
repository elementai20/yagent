/**
 * Which tasks this process is actually working on right now.
 *
 * The monitor's whole value is being trustworthy, and the stored status alone cannot be:
 * `running` on disk means "someone pressed approve", which stays true after the process
 * that was doing the work is gone. A monitor that says "3 executing" when two are
 * orphans is worse than no monitor — it is a dashboard that lies in the direction of
 * everything being fine.
 *
 * So liveness is tracked separately, in memory, by the only thing that can know it: the
 * process holding the promise. The startup sweep (`recover.ts`) reconciles what the last
 * process left behind; this reports on the current one. Where the two disagree — stored
 * `running`, not live here — that disagreement is itself the thing worth showing.
 */

export type LivePhase = 'drafting' | 'executing';

interface LiveTurn {
  taskId: string;
  phase: LivePhase;
  since: number;
}

const live = new Map<string, LiveTurn>();

export function markLive(taskId: string, phase: LivePhase): void {
  live.set(taskId, { taskId, phase, since: Date.now() });
}

export function markDone(taskId: string): void {
  live.delete(taskId);
}

export function isLive(taskId: string): LiveTurn | undefined {
  return live.get(taskId);
}

export function listLive(): LiveTurn[] {
  return [...live.values()].sort((a, b) => a.since - b.since);
}
