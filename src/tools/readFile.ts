import fs from 'fs/promises';
import path from 'path';
import { config } from '../config.js';
import type { Tool } from './types.js';

/** Resolve a user-supplied path and reject anything that escapes the workspace. */
export function resolveInWorkspace(workspaceDir: string, filename: string): string | null {
  const fullPath = path.resolve(workspaceDir, filename);
  const rel = path.relative(workspaceDir, fullPath);
  if (rel === '' || rel.startsWith('..') || path.isAbsolute(rel)) return null;
  return fullPath;
}

export const readFileTool: Tool = {
  name: 'read_file',
  description: 'Read the contents of a file in the workspace',
  parameters: {
    type: 'object',
    properties: {
      filename: { type: 'string', description: 'Path relative to workspace root' },
    },
    required: ['filename'],
  },
  async run(args, ctx) {
    const { filename } = args as { filename: string };
    const fullPath = resolveInWorkspace(ctx.workspaceDir, filename);
    if (!fullPath) {
      // Name the tool that *can* read it instead of just refusing. A bare "outside
      // workspace" reads as "forbidden", so the model retries variations of the same
      // path; the composer's `@` picker hands out absolute paths under PROJECTS_ROOT,
      // which lands here every time and burned an iteration on each one.
      const inProjects =
        config.projectsRoot && !path.relative(config.projectsRoot, path.resolve(filename)).startsWith('..');
      return inProjects
        ? `Error: "${filename}" is outside the workspace, but it IS inside the projects root — ` +
            'read it with `read_project_file` (it accepts this absolute path as-is).'
        : 'Error: path outside workspace';
    }
    return fs.readFile(fullPath, 'utf8');
  },
};
