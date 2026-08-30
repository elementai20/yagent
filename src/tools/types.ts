import type { Owner } from '../owner.js';

export interface ToolContext {
  sessionKey: string;
  workspaceDir: string;
  /** Originating channel name — so tools (e.g. dispatch) can emit bus events. */
  channel: string;
  /** Active virtual-company role id, when the turn is bound to a role. */
  roleId?: string;
  /** Default coding harness for this turn's role (dispatch_coding_task). */
  codingAgent?: string;
  /** Threads data backend for this turn's role (threads_trend): 'ensembledata' | 'browser'. */
  threadsSource?: string;
  /**
   * Whose data this turn may touch. Carried explicitly rather than read from ambient
   * config so a tool cannot accidentally act on someone else's data.
   *
   * **Required, and deliberately so.** It was optional (`owner?`) with every reader
   * spelling `ctx.owner ?? SOLO_OWNER`, which is the shape that let
   * `delegate_to_role` drop it entirely: the nested turn ran as `solo`, so a
   * signed-in user's delegated sub-session, tool workspace and ledger entries all
   * landed in someone else's directory — and two different users' delegated turns
   * shared one. tsc was green throughout, because a default is exactly what stops
   * the compiler asking. Same lesson as `Owner` on the stores and `ownerSub` on
   * `BaseEvent`: on the isolation boundary, optional-with-a-default means the
   * isolation quietly does not exist.
   */
  owner: Owner;
  /** Delegation nesting depth (0 = top-level user turn). Guards delegate_to_role recursion. */
  delegationDepth?: number;
  /**
   * Shell timeout for this turn, in ms. Set from the turn's triage profile — a `hard`
   * task gets minutes because builds and installs need them, an `easy` one keeps the
   * short default. Falls back to config.shellTimeoutMs when unset.
   */
  shellTimeoutMs?: number;
}

export interface Tool {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  run(args: Record<string, unknown>, ctx: ToolContext): Promise<string>;
}

/**
 * Hard ceiling on what any single tool may push into the history.
 *
 * Individual tools already cap themselves where it was obvious (shell 8k, browse,
 * projectFiles 20k, smoke_check) — but `read_file` returns whatever `fs.readFile`
 * gives it, and every eai-erp tool returns whatever the ERP returns. One oversized
 * result doesn't just cost once: it lives in the transcript and is re-sent, and
 * re-billed, on every remaining iteration of the turn.
 *
 * Enforcing it here covers every tool at once, including ones added later. A tool
 * that wants a tighter limit still applies its own first; this is only the backstop.
 */
const MAX_TOOL_RESULT_CHARS = 20_000;

function clipResult(name: string, out: string): string {
  if (out.length <= MAX_TOOL_RESULT_CHARS) return out;
  const dropped = out.length - MAX_TOOL_RESULT_CHARS;
  return (
    out.slice(0, MAX_TOOL_RESULT_CHARS) +
    `\n\n…[${name} output truncated: ${dropped} more chars. Narrow the request — read a smaller range, filter, or search first.]`
  );
}

export class ToolRegistry {
  private tools = new Map<string, Tool>();

  register(tool: Tool) {
    this.tools.set(tool.name, tool);
  }

  getAll(): Tool[] {
    return [...this.tools.values()];
  }

  async run(name: string, args: Record<string, unknown>, ctx: ToolContext): Promise<string> {
    const tool = this.tools.get(name);
    if (!tool) return `Error: unknown tool "${name}"`;
    try {
      return clipResult(name, await tool.run(args, ctx));
    } catch (err) {
      // Errors are clipped too — a stack trace or a dumped response body from a
      // failing tool can be just as large as a successful result.
      return clipResult(name, `Error: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  toOpenAIFormat() {
    return this.getAll().map((t) => ({
      type: 'function' as const,
      function: {
        name: t.name,
        description: t.description,
        parameters: t.parameters,
      },
    }));
  }
}
