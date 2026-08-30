import fs from 'fs/promises';
import path from 'path';
import { config } from './config.js';
import { SOLO_OWNER, ownerSegment, type Owner } from './owner.js';

/**
 * One-time move of the conversation stores from flat to per-owner layout:
 * `.sessions/<key>.json` → `.sessions/<ownerSub>/<key>.json`, and the same for
 * `.memory`, `.context`, `.rooms`.
 *
 * Idempotent by construction: it only ever moves *files* sitting directly in a store
 * directory, and the new layout puts everything one level down. A second run finds
 * nothing to move.
 *
 * ## Who the old data belongs to
 *
 * This is the awkward part, and it is the whole reason `ownerSub` had to be recorded
 * before a second person arrives: **the flat files have no owner written on them.**
 * There is nothing in a `.sessions/*.json` that says whose conversation it was. So the
 * target has to be inferred, and the inference has to be one that cannot silently pick
 * the wrong person:
 *
 * 1. `MIGRATE_OWNER_SUB` if set — an explicit answer always wins.
 * 2. Otherwise, if `.tasks/` holds exactly one owner directory other than `solo`, that
 *    is the only human who has ever been signed in on this instance, so the untagged
 *    data is theirs. (Tasks were born per-owner, which is what makes them usable as
 *    the witness here.)
 * 3. Otherwise `solo` — the owner every turn runs as while auth is off.
 *
 * Step 2 exists because step 3 alone is quietly wrong on exactly this machine: the
 * tasks are under a real Google `sub`, so migrating the sessions to `solo` would mean
 * signing in and finding an empty session list next to a full task list, with the
 * history still on disk under a name nothing looks at.
 *
 * **Ambiguity is never resolved by guessing.** Two candidate subs means two people have
 * used this instance and the flat pile is a mixture that cannot be split — it stays put
 * and the operator is told, because moving it would attribute one person's conversations
 * to the other.
 */

const STORES = ['.sessions', '.memory', '.context', '.rooms'] as const;

/**
 * Workspace-root entries that are the *system's*, not a user's, and must not be swept
 * into anyone's tool workspace.
 *
 * An allowlist of what to keep rather than a pattern for what to move: a new dot-store
 * added later would be silently relocated into one person's file area by a
 * "move everything that isn't a dot-directory" rule, and the symptom would be that
 * store reading as empty on the next boot.
 */
const SYSTEM_DIRS = new Set([
  '.sessions', '.memory', '.context', '.rooms', '.tasks', '.usage',
  '.push', '.auth', '.monitor', '.geo', '.health', 'files',
]);

/** Owner directories under `.tasks/`, which has been per-owner since it was written. */
async function witnessedOwners(): Promise<string[]> {
  try {
    const entries = await fs.readdir(path.join(config.workspaceDir, '.tasks'), { withFileTypes: true });
    return entries.filter((e) => e.isDirectory() && e.name !== SOLO_OWNER.sub).map((e) => e.name);
  } catch {
    return [];
  }
}

export async function resolveMigrationOwner(): Promise<{ owner: Owner | null; why: string }> {
  const explicit = process.env.MIGRATE_OWNER_SUB?.trim();
  if (explicit) return { owner: { sub: explicit }, why: `MIGRATE_OWNER_SUB=${explicit}` };

  const witnesses = await witnessedOwners();
  if (witnesses.length === 1) {
    return { owner: { sub: witnesses[0] }, why: `.tasks/ 只有一個登入過的擁有者 ${witnesses[0]}` };
  }
  if (witnesses.length > 1) {
    return {
      owner: null,
      why: `.tasks/ 有 ${witnesses.length} 個擁有者（${witnesses.join(', ')}）—— 舊資料是混在一起的，猜任何一個都是把某個人的對話歸給另一個人`,
    };
  }
  return { owner: SOLO_OWNER, why: '沒有任何登入過的擁有者，維持 solo' };
}

/** Files sitting directly in a store dir — i.e. the pre-per-owner layout. */
async function flatFiles(store: string): Promise<string[]> {
  try {
    const entries = await fs.readdir(path.join(config.workspaceDir, store), { withFileTypes: true });
    return entries.filter((e) => e.isFile()).map((e) => e.name);
  } catch {
    return [];
  }
}

/** Loose entries in the workspace root — the pre-per-owner *tool* workspace. */
async function looseWorkspaceEntries(): Promise<string[]> {
  try {
    const entries = await fs.readdir(config.workspaceDir, { withFileTypes: true });
    return entries.filter((e) => !SYSTEM_DIRS.has(e.name)).map((e) => e.name);
  } catch {
    return [];
  }
}

export async function migrateToPerOwner(): Promise<void> {
  const pending: { store: string; files: string[] }[] = [];
  for (const store of STORES) {
    const files = await flatFiles(store);
    if (files.length) pending.push({ store, files });
  }
  const loose = await looseWorkspaceEntries();
  if (loose.length) pending.push({ store: '', files: loose });
  if (!pending.length) return;

  const total = pending.reduce((n, p) => n + p.files.length, 0);
  const { owner, why } = await resolveMigrationOwner();
  if (!owner) {
    console.warn(
      `[migrate] ${total} 個舊格式檔案留在原地沒有搬 —— ${why}。\n` +
        `[migrate] 設 MIGRATE_OWNER_SUB=<sub> 明確指定，或自己把檔案搬進 <store>/<sub>/。`,
    );
    return;
  }

  const sub = ownerSegment(owner);
  for (const { store, files } of pending) {
    // `store: ''` is the tool workspace: its old home was the workspace root itself,
    // so the destination is the `files/` store rather than `<root>/<sub>`.
    const dest = store ? path.join(config.workspaceDir, store, sub) : path.join(config.workspaceDir, 'files', sub);
    await fs.mkdir(dest, { recursive: true });
    for (const name of files) {
      const from = path.join(config.workspaceDir, store, name);
      const to = path.join(dest, name);
      // Never clobber: a file already in the per-owner directory is newer than the flat
      // one by definition (the flat layout is not written any more), so the flat copy is
      // the stale one and losing it silently would be the wrong direction.
      try {
        await fs.access(to);
        console.warn(`[migrate] 跳過 ${store}/${name} —— ${sub}/ 底下已經有同名檔案`);
        continue;
      } catch {
        /* not there — go ahead */
      }
      await fs.rename(from, to);
    }
    console.log(`[migrate] ${store || '(工作區根目錄)'}: ${files.length} 個項目 → ${store || 'files'}/${sub}/`);
  }
  // A relocated virtualenv is broken, not moved: `bin/activate` and every console
  // script have the old absolute path compiled in. Cheaper to say so than to let the
  // next `pip install` fail with something that reads like a Python problem.
  const venvs = (pending.find((p) => p.store === '')?.files ?? []).filter((n) => /^\.?venv/i.test(n));
  if (venvs.length) {
    console.warn(
      `[migrate] ⚠️ 搬過去的 ${venvs.join(', ')} 看起來是 virtualenv —— 裡面烙了絕對路徑，` +
        `搬完就壞了。要用的話請 agent 重建一個。`,
    );
  }

  console.log(`[migrate] 舊格式資料歸給 ${sub}（${why}）`);
  if (sub !== SOLO_OWNER.sub) {
    // Worth saying out loud rather than leaving to be discovered: CLI and Discord have
    // no signed-in user, so they run as `solo` for good. Their history is now under a
    // different owner than theirs and they will start empty. That is inherent to
    // per-owner storage, not a migration bug — but it looks exactly like data loss.
    console.log(
      `[migrate] 注意：CLI 與 Discord 沒有登入者，永遠是 solo —— 它們的歷史現在在 ${sub} 底下，\n` +
        `[migrate]       所以那兩個 channel 會從空的開始。要改回來就 MIGRATE_OWNER_SUB=solo 重搬。`,
    );
  }
}
