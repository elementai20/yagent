import { config } from '../config.js';
import { getExecutor } from '../sandbox/index.js';
import { SOLO_OWNER } from '../owner.js';
import type { Tool } from './types.js';

const MAX_OUTPUT = 8000; // chars returned to the model

function clip(s: string): { text: string; truncated: boolean } {
  if (s.length <= MAX_OUTPUT) return { text: s, truncated: false };
  return { text: s.slice(0, MAX_OUTPUT) + '\n…[truncated]', truncated: true };
}

export const shellTool: Tool = {
  name: 'shell',
  description:
    'Run a shell command in a sandboxed environment (requires ALLOW_SHELL=true). ' +
    'State persists between commands within a session. Network may be disabled depending on configuration.',
  parameters: {
    type: 'object',
    properties: {
      command: { type: 'string', description: 'Shell command to run' },
    },
    required: ['command'],
  },
  async run(args, ctx) {
    const { command } = args as { command: string };
    // Per-turn timeout (from triage) wins over the global default: a `hard` task is
    // usually hard *because* it builds or installs something, and the 15s default
    // turned every one of those into a fake "command failed" the model then retried.
    const timeoutMs = ctx.shellTimeoutMs ?? config.shellTimeoutMs;
    // The sandbox is scoped to owner + session, and its cwd/mount is the owner's own
    // tool workspace — the same directory `write_file` writes to, so `ls` shows what the
    // model just wrote and nothing anyone else wrote.
    const result = await getExecutor().exec(
      { ownerSub: (ctx.owner ?? SOLO_OWNER).sub, sessionKey: ctx.sessionKey, workspaceDir: ctx.workspaceDir },
      command,
      { timeoutMs },
    );

    const combined = [result.stdout, result.stderr].filter(Boolean).join('\n').trim();
    const { text, truncated } = clip(combined);
    const parts: string[] = [];
    if (result.exitCode !== 0) parts.push(`(exit code ${result.exitCode})`);
    parts.push(text || '(no output)');
    if (truncated) parts.push('[output truncated]');
    return parts.join('\n');
  },
};
