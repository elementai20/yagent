/**
 * The agent's half of the task flow.
 *
 * ⚠️ These act on **yagent's own task store**, which has nothing to do with eai-erp.
 * Worth stating because a model that could not move a task tried delegating to another
 * role to "change the task status", and that role went off to the ERP — a different
 * system, over HTTP, which was down — and reported back that the user should log into
 * the ERP admin. Nothing in that sentence was true.
 *
 * There is deliberately **no approve / accept / reject tool here**. The agent submits
 * *into* a gate; only a human passes one, over REST. That asymmetry is the whole
 * point of the design — it is what makes an approval card meaningful rather than
 * decorative, and it cannot be enforced by a prompt, only by the absence of a tool.
 */

import { getTaskStore } from '../tasks/index.js';
import { act, emitTaskUpdate } from '../tasks/service.js';
import { awaitsHuman, describeRefusal, GATE_LABEL, MAX_REJECTS } from '../tasks/flow.js';
import { SOLO_OWNER } from '../owner.js';
import type { Owner } from '../owner.js';
import type { Task } from '../tasks/types.js';
import type { Tool, ToolContext } from './types.js';

function ownerOf(ctx: ToolContext): Owner {
  return ctx.owner ?? SOLO_OWNER;
}

function line(t: Task): string {
  const gate = awaitsHuman(t);
  return `  - [${t.id}] ${t.title} | ${t.status}${gate ? ` | ${GATE_LABEL[gate]}` : ''}`;
}


/**
 * Fold a model-supplied `kind` back onto the enum.
 *
 * Measured on the first real run: the model answered `"REPORT"` despite the schema
 * saying `report`, almost certainly carried over from the ERP tools, whose enums are
 * uppercase. Nothing rejected it, so a value outside the declared union reached disk
 * and every consumer that switches on `kind` would silently miss it. Cheaper to fold
 * than to fail — the intent was unambiguous.
 */
const KINDS = new Set(['report', 'link', 'file', 'note']);
function normalizeKind(kind?: string): 'report' | 'link' | 'file' | 'note' {
  const k = (kind ?? '').toLowerCase();
  return (KINDS.has(k) ? k : 'note') as 'report' | 'link' | 'file' | 'note';
}

export const createTaskTool: Tool = {
  name: 'create_task',
  description:
    'Open a NEW task from something the user asked for. `content` is their request IN THEIR OWN WORDS — record it as given, do not tidy it up or expand it into a plan here; it is never overwritten afterwards and it is what every later step is checked against. The task starts in the backlog and a human decides who does it. ' +
    'NEVER call this to get around a task you are already working on being in a state you dislike — opening a duplicate does not move the original, it just leaves two. If an action was refused, stop and tell the user.',
  parameters: {
    type: 'object',
    properties: {
      title: { type: 'string', description: 'Short name for the task.' },
      content: { type: 'string', description: "The user's request, verbatim." },
      tag: {
        type: 'string',
        description:
          'Kind of task (e.g. "research", "report", "coding"). Used to retrieve the feedback from previous runs of the same kind — set it whenever the kind is obvious.',
      },
    },
    required: ['title', 'content'],
  },
  async run(args, ctx) {
    const { title, content, tag } = args as { title: string; content: string; tag?: string };
    const task = await getTaskStore().create(
      { title, content, tag, roleId: ctx.roleId, sessionKey: ctx.sessionKey },
      ownerOf(ctx),
    );
    emitTaskUpdate(task, { channel: ctx.channel });
    return `已開任務 [${task.id}] ${task.title}（draft）。下一步：擬好可執行的架構後用 submit_task_spec 送審。`;
  },
};

export const submitTaskSpecTool: Tool = {
  name: 'submit_task_spec',
  description:
    'Submit the drafted task architecture for HUMAN APPROVAL. Nothing runs until a person approves it, so write the spec to be judged: what will be done, in what order, what it touches, and what you are assuming. If the task was sent back before, read `rejectReason` with get_task first and answer it — a redraft that ignores the reason gets sent back again, and after ' +
    MAX_REJECTS +
    ' rejections the task is closed as failed.',
  parameters: {
    type: 'object',
    properties: {
      taskId: { type: 'string' },
      spec: { type: 'string', description: 'The executable architecture (markdown).' },
      title: { type: 'string', description: 'Rename the task, if the draft clarified what it really is.' },
      tag: { type: 'string' },
    },
    required: ['taskId', 'spec'],
  },
  async run(args, ctx) {
    const { taskId, spec, title, tag } = args as { taskId: string; spec: string; title?: string; tag?: string };
    const r = await act(taskId, 'submit_spec', { spec, title, tag }, ownerOf(ctx), ctx.channel);
    if (!r.ok) return describeRefusal(r.error!);
    return `[${taskId}] 已送審，等人核准後才會執行。停在這裡，不要自己往下做。`;
  },
};

export const addTaskResultTool: Tool = {
  name: 'add_task_result',
  description:
    'Record ONE deliverable produced while executing a task. Call it once per deliverable (a report, a link, a file, a note). This does not finish the task — call submit_for_review once every deliverable is recorded.',
  parameters: {
    type: 'object',
    properties: {
      taskId: { type: 'string' },
      title: { type: 'string', description: 'What this deliverable is.' },
      kind: { type: 'string', enum: ['report', 'link', 'file', 'note'] },
      body: { type: 'string', description: 'Content (markdown). Reports go here.' },
      url: { type: 'string', description: 'External link (link / file).' },
    },
    required: ['taskId', 'title'],
  },
  async run(args, ctx) {
    const { taskId, title, kind, body, url } = args as {
      taskId: string;
      title: string;
      kind?: 'report' | 'link' | 'file' | 'note';
      body?: string;
      url?: string;
    };
    const owner = ownerOf(ctx);
    const store = getTaskStore();
    if (!(await store.get(taskId, owner))) return `Error: unknown task "${taskId}"`;
    const r = await store.addResult(taskId, { title, kind: normalizeKind(kind), body, url }, owner);
    return `已記錄成果 [${r.id}] ${r.title}（${r.kind}）。`;
  },
};

export const submitForReviewTool: Tool = {
  name: 'submit_for_review',
  description:
    'Hand the finished work back to the human for review — they may edit the deliverables before accepting. Call this only after every deliverable is recorded with add_task_result. If execution failed and you cannot produce a deliverable, say so in your reply instead of calling this; a person decides what happens to a failed task.',
  parameters: {
    type: 'object',
    properties: { taskId: { type: 'string' } },
    required: ['taskId'],
  },
  async run(args, ctx) {
    const { taskId } = args as { taskId: string };
    const owner = ownerOf(ctx);
    if ((await getTaskStore().listResults(taskId, owner)).length === 0) {
      // A review gate with nothing behind it wastes the one interaction this design
      // is spending a human's attention on.
      return `Error: 任務 ${taskId} 還沒有任何成果，先用 add_task_result 記錄再送審。`;
    }
    const r = await act(taskId, 'submit_result', {}, owner, ctx.channel);
    return r.ok ? `[${taskId}] 成果已送出，等人確認。` : describeRefusal(r.error!);
  },
};

export const askUserTool: Tool = {
  name: 'ask_user',
  description:
    'Stop and ask the user something you cannot proceed without. Use it when the request is genuinely ambiguous and guessing would waste a whole execution — NOT to check work you could just do. Asking is a legitimate way to end a turn: the task moves to 「等你回答」 and resumes from the same phase once they reply. Do not ask and then carry on guessing in the same reply; ask one clear question (or a short numbered list) and stop.',
  parameters: {
    type: 'object',
    properties: {
      taskId: { type: 'string' },
      question: { type: 'string', description: 'What you need to know, and why it changes what you would do.' },
    },
    required: ['taskId', 'question'],
  },
  async run(args, ctx) {
    const { taskId, question } = args as { taskId: string; question: string };
    const r = await act(taskId, 'ask_user', { question }, ownerOf(ctx), ctx.channel);
    if (!r.ok) return describeRefusal(r.error!);
    return `[${taskId}] 已經把問題交給使用者，任務停在「等你回答」。這一回合到此為止，不要繼續猜。`;
  },
};

export const listTasksTool: Tool = {
  name: 'list_tasks',
  description:
    'List tasks — id, title, status, and whether a human owes an answer on it. Call this to answer "what is in flight" and to find a real task id before get_task / submit_task_spec.',
  parameters: {
    type: 'object',
    properties: {
      awaitingHuman: { type: 'boolean', description: 'Only tasks stuck on a human gate.' },
      status: {
        type: 'array',
        items: { type: 'string', enum: ['draft', 'pending_approval', 'running', 'pending_review', 'archived', 'failed'] },
      },
      limit: { type: 'number' },
    },
  },
  async run(args, ctx) {
    const { awaitingHuman, status, limit } = (args ?? {}) as {
      awaitingHuman?: boolean;
      status?: Task['status'][];
      limit?: number;
    };
    const tasks = await getTaskStore().list({ awaitingHuman, status, limit: limit ?? 30 }, ownerOf(ctx));
    if (!tasks.length) return 'No tasks.';
    return `TASKS (${tasks.length}):\n${tasks.map(line).join('\n')}`;
  },
};

export const getTaskTool: Tool = {
  name: 'get_task',
  description:
    'Read ONE task in full: the original request, the current spec, why it was last sent back, and every deliverable recorded so far. Read this before redrafting a rejected spec or before executing an approved one.',
  parameters: {
    type: 'object',
    properties: { taskId: { type: 'string' } },
    required: ['taskId'],
  },
  async run(args, ctx) {
    const { taskId } = args as { taskId: string };
    const owner = ownerOf(ctx);
    const store = getTaskStore();
    const t = await store.get(taskId, owner);
    if (!t) return `Error: unknown task "${taskId}"`;
    const results = await store.listResults(taskId, owner);
    const gate = awaitsHuman(t);

    const section = (label: string, body?: string) => (body ? `\n\n## ${label}\n${body}` : '');
    return (
      `[${t.id}] ${t.title}\nstatus=${t.status}${gate ? `（${GATE_LABEL[gate]}）` : ''}` +
      ` | 退回 ${t.rejectCount}/${MAX_REJECTS} 次${t.tag ? ` | tag=${t.tag}` : ''}` +
      section('內容（使用者原話，不可改寫）', t.content) +
      section('任務架構', t.spec) +
      section('上次被退回的理由', t.rejectReason) +
      section('執行失敗原因', t.error) +
      section('回饋', t.feedback) +
      section(
        `成果（${results.length}）`,
        results.length
          ? results.map((r) => `- [${r.id}] ${r.title}（${r.kind}）${r.url ? ` ${r.url}` : ''}${r.editedByHuman ? ' ✎已人工編輯' : ''}`).join('\n')
          : undefined,
      )
    );
  },
};

export const taskTools: Tool[] = [
  createTaskTool,
  askUserTool,
  submitTaskSpecTool,
  addTaskResultTool,
  submitForReviewTool,
  listTasksTool,
  getTaskTool,
];
