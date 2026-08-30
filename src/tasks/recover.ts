/**
 * What to do about tasks the last process left mid-flight.
 *
 * `running` means "a turn was started", not "a turn is running": the promise driving it
 * lives in memory, so a restart orphans it. Nothing then resolves, `failIfStuck` never
 * fires, and the task says `running` forever — while `running` has no gate, so the UI
 * offers no button at all. It is the `draft` dead end again, one state over.
 *
 * This matters more than it sounds because `tsx watch` restarts on every file save. A
 * task approved during a working session is very likely to be orphaned.
 *
 * Only `running` is swept, and that is deliberate. It is the one state that can only be
 * reached by someone pressing approve, so an orphan is unambiguous. `draft` cannot be
 * swept the same way — a task can legitimately sit in `draft` between a routing decision
 * and its drafting turn — and `backlog` / `manual` are not process-backed at all.
 */

import { getTaskStore } from './index.js';
import { act } from './service.js';
import type { Owner } from '../owner.js';

export async function recoverOrphanedTasks(owners: Owner[]): Promise<number> {
  let recovered = 0;
  for (const owner of owners) {
    let running;
    try {
      running = await getTaskStore().list({ status: ['running'] }, owner);
    } catch {
      continue; // an unreadable store must not stop the server from booting
    }
    for (const task of running) {
      await act(
        task.id,
        'fail',
        { error: '伺服器在這個任務執行到一半時重啟了，那個回合已經不在了。按「重新擬一次」可以重跑。' },
        owner,
        'startup',
      );
      recovered++;
    }
  }
  if (recovered > 0) console.log(`[tasks] ${recovered} 個任務在上次執行中被中斷，已標記為失敗`);
  return recovered;
}

/** Every owner with tasks on disk. The sweep has to cover people who are not signed in. */
export async function listTaskOwners(): Promise<Owner[]> {
  const fs = await import('fs/promises');
  const path = await import('path');
  const { config } = await import('../config.js');
  try {
    const dirs = await fs.readdir(path.join(config.workspaceDir, '.tasks'), { withFileTypes: true });
    return dirs.filter((d) => d.isDirectory()).map((d) => ({ sub: d.name }));
  } catch {
    return [];
  }
}
