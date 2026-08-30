import fs from 'fs/promises';
import path from 'path';
import { config } from '../config.js';
import { toolWorkspace, type Owner } from '../owner.js';
import { isOperator } from '../capabilities.js';
import { SKIP_DIRS } from '../tools/projectFiles.js';

/**
 * File picker backing the web UI's `@` mention.
 *
 * Deliberately a *reference* picker, not an upload: picking a file inserts its path
 * into the message and the agent reads it with the tools it already has. Nothing
 * about the message protocol changes, the content never lands in the transcript
 * verbatim, and the read still goes through `ToolRegistry.run`'s size cap and can
 * be summarised away by compaction later.
 *
 * The two roots mirror the two the tools already guard: `WORKSPACE_DIR` (read_file)
 * and `PROJECTS_ROOT` (read_project_file). Hits are returned as **absolute** paths
 * because both resolvers accept those, which removes any ambiguity about which root
 * a bare relative path belonged to.
 */
export type FileRoot = 'workspace' | 'projects';

export interface FileHit {
  /** Absolute path — this is what gets inserted into the message. */
  path: string;
  /** Path relative to its root, for display in the picker. */
  rel: string;
  root: FileRoot;
  isDir: boolean;
}

/** How deep to descend, and how many entries we're willing to look at, per call. */
const MAX_DEPTH = 6;
const VISIT_BUDGET = 4000;

/**
 * `workspace` is the *caller's* tool workspace, not the shared root — the composer's
 * `@` picker would otherwise offer one person a list of another's files, and the picked
 * path is absolute, so it would then be read successfully by `read_file`.
 */
function rootDir(root: FileRoot, owner: Owner): string {
  return root === 'workspace' ? toolWorkspace(owner) : config.projectsRoot;
}

/**
 * Walk a root collecting entries whose relative path contains `needle`.
 *
 * Symlinked directories are never descended into: `Dirent.isDirectory()` is false for
 * a symlink, so the walk can't be steered outside the root the way a naive
 * `stat`-based one could.
 */
async function walk(base: string, needle: string, limit: number, root: FileRoot): Promise<FileHit[]> {
  const hits: FileHit[] = [];
  let visited = 0;

  async function visit(dir: string, depth: number): Promise<void> {
    if (hits.length >= limit || visited >= VISIT_BUDGET) return;
    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (hits.length >= limit || visited >= VISIT_BUDGET) return;
      visited++;
      if (e.name.startsWith('.')) continue; // .sessions/.memory/.git are noise in a picker
      if (e.isDirectory() && SKIP_DIRS.has(e.name)) continue;

      const full = path.join(dir, e.name);
      const rel = path.relative(base, full);
      if (!needle || rel.toLowerCase().includes(needle)) {
        hits.push({ path: full, rel, root, isDir: e.isDirectory() });
      }
      if (e.isDirectory() && depth < MAX_DEPTH) await visit(full, depth + 1);
    }
  }

  await visit(base, 1);
  return hits;
}

/**
 * Search one or both roots. An unconfigured `PROJECTS_ROOT` yields no hits rather
 * than an error — the picker should still work for the workspace alone.
 */
export async function browseFiles(opts: { root?: FileRoot; q?: string; limit?: number; owner: Owner }): Promise<FileHit[]> {
  const limit = Math.min(Math.max(opts.limit ?? 40, 1), 200);
  const needle = (opts.q ?? '').trim().toLowerCase();
  // `PROJECTS_ROOT` is the machine's disk, so it is the operator's, exactly as it is
  // for `read_project_file`. Enforced here rather than only at the route because with
  // no `root` param this searches *both* roots — a guest asking for `?q=foo` would
  // otherwise be handed absolute paths into every repo on the box, without ever
  // naming the root that was denied to them.
  const candidates: FileRoot[] = opts.root ? [opts.root] : ['workspace', 'projects'];
  const roots: FileRoot[] = candidates.filter(
    (r) => r !== 'projects' || isOperator(opts.owner),
  );

  const all: FileHit[] = [];
  for (const r of roots) {
    const base = rootDir(r, opts.owner);
    if (!base) continue;
    all.push(...(await walk(base, needle, limit - all.length, r)));
    if (all.length >= limit) break;
  }

  // Shallower paths first, then alphabetical: the file you meant is usually near the
  // top of a tree, and a deep node_modules-ish match is rarely the intent.
  return all
    .sort((a, b) => a.rel.split(path.sep).length - b.rel.split(path.sep).length || a.rel.localeCompare(b.rel))
    .slice(0, limit);
}
