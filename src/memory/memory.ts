import fs from 'fs/promises';
import path from 'path';
import { ownedDir, SOLO_OWNER, type Owner } from '../owner.js';
import type { Tool } from '../tools/types.js';

/** `.memory/<ownerSub>/<key>.md` — same reasoning as `sessionPath`. */
function memoryPath(sessionKey: string, owner: Owner) {
  const safe = sessionKey.replace(/[^a-zA-Z0-9_-]/g, '_');
  return ownedDir('.memory', owner, `${safe}.md`);
}

export async function readMemory(sessionKey: string, owner: Owner): Promise<string> {
  try {
    return await fs.readFile(memoryPath(sessionKey, owner), 'utf8');
  } catch {
    return '';
  }
}

async function writeMemory(sessionKey: string, content: string, owner: Owner) {
  const p = memoryPath(sessionKey, owner);
  await fs.mkdir(path.dirname(p), { recursive: true });
  await fs.writeFile(p, content);
}

export async function getMemoryContext(sessionKey: string, owner: Owner): Promise<string> {
  const mem = await readMemory(sessionKey, owner);
  return mem.trim() || 'No memory yet.';
}

export const saveMemoryTool: Tool = {
  name: 'save_memory',
  description: 'Persist important information to memory (survives session restarts). Overwrites the full memory doc.',
  parameters: {
    type: 'object',
    properties: {
      content: {
        type: 'string',
        description: 'Full markdown content to save as memory (include all existing facts you want to keep)',
      },
    },
    required: ['content'],
  },
  async run(args, ctx) {
    const { content } = args as { content: string };
    await writeMemory(ctx.sessionKey, content, ctx.owner ?? SOLO_OWNER);
    return 'Memory saved.';
  },
};
