import fs from 'fs/promises';
import OpenAI from 'openai';
import { complete, completeStreaming } from './llm.js';
import { loadSession, saveSession, withSessionLock } from './session.js';
import { getMemoryContext } from './memory/memory.js';
import { loadSkillSummaries, loadSkillBody } from './skills/loader.js';
import { readIndex } from './knowledge/loader.js';
import { getRole, loadRoles, resolvePersona } from './roles/loader.js';
import type { Role } from './roles/types.js';
import { budgetGate, describeBudget } from './usage/index.js';
import { llmProvider, meterLlm } from './usage/meter.js';
import { config } from './config.js';
import { toolWorkspace } from './owner.js';
import { isOperator, restrictedTools } from './capabilities.js';
import { feedbackSection } from './tasks/feedback.js';
import { getTaskStore } from './tasks/index.js';
import type { Owner } from './owner.js';
import { isAborting, clearAbort } from './abort.js';
import { bus } from './events.js';
import { triageTask, defaultTriage } from './triage.js';
import { readContextState, saveContextState } from './context/window.js';
import { compactHistory } from './context/compact.js';
import type { ToolRegistry, ToolContext } from './tools/types.js';
import type { Channel } from './channels/types.js';

/**
 * Drop a trailing assistant message whose tool_calls were never answered.
 *
 * OpenAI rejects any request whose history contains a tool_call with no matching
 * `role: 'tool'` message — permanently, for every later turn on that session. A
 * turn that dies mid-batch (context overflow, network drop) leaves exactly that,
 * so persisting the transcript verbatim would trade "this turn failed" for "this
 * session is dead". Cutting at the first unanswered call keeps the salvageable
 * prefix and throws away only the orphan.
 */
function dropUnpairedToolCalls(messages: Message[]): Message[] {
  const answered = new Set<string>();
  for (const m of messages) {
    if (m.role === 'tool' && m.tool_call_id) answered.add(m.tool_call_id);
  }
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i];
    if (m.role === 'assistant' && m.tool_calls?.length) {
      if (m.tool_calls.some((tc) => !answered.has(tc.id))) return messages.slice(0, i);
    }
  }
  return messages;
}

// Ceiling on how much bound-skill text gets inlined into the system prompt verbatim.
// Past this, fall back to summaries + `load_skill` rather than crowding out history.
const MAX_INLINE_SKILL_CHARS = 24_000;

// In 'advise' (advisory-only) mode a role may use only these non-mutating tools.
// Everything else (write_file/shell/browse/dispatch_coding_task/save_memory/…)
// is withheld so the role can read + recommend but not act.
// threads_trend / threads_hot are read-only research (fetch public data, mutate nothing),
// so they stay available in advise mode — though they do spend a metered daily quota.
const READONLY_TOOLS = new Set([
  'read_file',
  'list_files',
  'search_knowledge',
  'read_doc',
  'load_skill',
  'threads_trend',
  'threads_hot',
  // swpm: inspecting projects/tasks/comments is advisory; the writers live in swpmWrite.ts.
  'list_sw_projects',
  'get_sw_project',
  'query_sw_tasks',
  'list_sw_comments',
  // todo: reading the list / one item's three layers / past outcomes is advisory.
  // The writers (refine_todo, create_todo, set_todo_status, create_outcome) are not here —
  // in advise mode you can inspect and recommend, but not move a task forward.
  'list_todos',
  'get_todo',
  'list_outcomes',
  // Other repos are readable but never writable through a tool — safe in advise mode.
  'list_project_files',
  'read_project_file',
  // tasks: reading what is in flight is advisory. The writers (create_task,
  // submit_task_spec, add_task_result, submit_for_review) are not here — in advise
  // mode you can report on a task but not open one or push it through a gate.
  'list_tasks',
  'get_task',
]);

/**
 * eai-erp's todo tools. Not disabled globally — they are how the `yale-agent` role
 * works its *real* todo list — but hidden from a turn that is executing a yagent task,
 * where they are only a trap.
 */
const ERP_TODO_TOOLS = new Set([
  'list_todos',
  'get_todo',
  'refine_todo',
  'create_todo',
  'set_todo_status',
  'create_outcome',
  'list_outcomes',
]);

type Message = OpenAI.Chat.ChatCompletionMessageParam;

async function buildSystemPrompt(
  sessionKey: string,
  role: Role,
  mode: 'act' | 'advise',
  owner: Owner,
  workspaceDir: string,
): Promise<string> {
  const memory = await getMemoryContext(sessionKey, owner);

  // Past-task feedback, scoped to this role and — when this turn is executing a task
  // (`task:<id>`) — to that task's kind. Narrowing by kind is what keeps a note about
  // report style out of a coding run.
  const taskId = /^task:(.+)$/.exec(sessionKey)?.[1];
  const currentTask = taskId ? await getTaskStore().get(taskId, owner).catch(() => null) : null;
  const feedback = await feedbackSection(owner, { roleId: role.id, tag: currentTask?.tag });

  // The model has no clock. Without this it dates things from its training data — which for a
  // role that writes due dates into an ERP means every date it sets is quietly wrong.
  const now = new Date();
  const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const today = now.toLocaleDateString('en-CA'); // yyyy-MM-dd, the format the tools expect
  const weekday = now.toLocaleDateString('en-US', { weekday: 'long' });

  // Skills: scope to the role's own skills if set, else list all installed.
  const allSkills = await loadSkillSummaries();
  const skills =
    role.skills && role.skills.length ? allSkills.filter((s) => role.skills!.includes(s.dir)) : allSkills;

  // A role's *bound* skills are its standing operating procedure, not optional reading — so
  // inline them in full rather than trusting the model to call `load_skill` first. It doesn't:
  // across every session on disk, `load_skill` was called zero times, so swpm-ops' "沒驗收完不准標
  // DONE" rule never once reached the model and tasks went straight from engineer to DONE with no
  // qa/sa. Summaries + `load_skill` remain the fallback for the unbound (list-everything) case and
  // for role skill sets too large to inline.
  const bodies =
    role.skills && role.skills.length
      ? await Promise.all(skills.map(async (s) => ({ ...s, body: await loadSkillBody(s.dir) })))
      : [];
  const inlineBudget = bodies.reduce((n, s) => n + s.body.length, 0);
  const inlineSkills = bodies.length > 0 && inlineBudget <= MAX_INLINE_SKILL_CHARS;

  const skillList = inlineSkills
    ? bodies
        .map((s) => `### Skill: ${s.name} (dir: \`${s.dir}\`)\n\n${s.body.trim()}`)
        .join('\n\n---\n\n') +
      '\n\nThe above are your standing procedures. Follow them; do not wait to be reminded.'
    : (skills.length > 0
        ? skills.map((s) => `- **${s.name}** (dir: \`${s.dir}\`): ${s.description}`).join('\n')
        : 'No skills installed.') +
      "\nCall the `load_skill` tool to read a skill's full guidance before using it.";

  // Knowledge: always-on INDEX map + this role's bound reference docs.
  const index = await readIndex();
  const roleDocs =
    role.knowledge && role.knowledge.length
      ? role.knowledge.map((d) => `- \`${d}\``).join('\n')
      : '';

  // Company roster: every member except this role (self-delegation is barred).
  // Without this the model has no way to know its colleagues' role ids, so it
  // can never use delegate_to_role (the ids aren't guessable).
  const colleagues = (await loadRoles()).filter((r) => r.id !== role.id);
  const rosterList = colleagues
    .map((r) => `- \`${r.id}\` — ${r.emoji ?? '🤖'} ${r.name}${r.title ? `（${r.title}）` : ''}: ${r.description}`)
    .join('\n');

  const persona = await resolvePersona(role);
  const harness = role.codingAgent ?? config.codingAgent;

  return `${persona}

You are "${role.name}"${role.title ? ` — ${role.title}` : ''}, a member of an agent-os virtual company (an OpenClaw-style demo).

## Today
${today} (${weekday}), timezone ${timeZone}.
Anything relative — "next week", a due date, "overdue", "how long since" — is measured from
this date, NOT from what your training data suggests the current date is. When you write a
date into a system, compute it from here.

## Your Memory
${memory}
${feedback}
## Available Skills
${skillList}

## Knowledge base
The company knowledge base lives under \`knowledge/\`. Use \`search_knowledge\` to find relevant docs and \`read_doc\` to read one in full. Ground answers in these docs rather than guessing about ElementAI.
${roleDocs ? `\nYour reference docs (read them when relevant):\n${roleDocs}\n` : ''}${index ? `\nKnowledge map (INDEX):\n${index}` : ''}

## Virtual company roster（你的同事）
${rosterList || '(no other members)'}

要把子任務交給別的成員、或使用者要你「找某人討論/請某人處理」時，呼叫 \`delegate_to_role\`（\`role\` 參數用上面的 id）。對方**看不到這段對話**，\`task\`/\`context\` 必須自包含（把必要的背景、限制、要交付什麼寫清楚）。對方會以自己的 persona/工具/權限跑完並回覆你；把結果整合進你的回答。

## Delegating heavy coding
For multi-file edits or building/running code, call \`dispatch_coding_task\` to delegate to an external coding agent (currently: ${harness}). Provide a precise, self-contained spec; you'll get back the diff/summary to review.

## Workspace
${workspaceDir}
All file operations must stay within the workspace directory.
${
  mode === 'advise'
    ? '\n## Mode: ADVISORY (read-only)\nYou are in advisory mode. You can read files, search the knowledge base, and load skills, but you must NOT take actions — no writing files, running shell, browsing, or delegating coding. Analyse and recommend concrete next steps instead; if an action is needed, say exactly what to run and who should do it.\n'
    : ''
}
Think step by step. Use tools to act, observe results, then continue or respond.`;
}

/** Max delegation nesting (a delegate may re-delegate, but not forever). */
export const MAX_DELEGATION_DEPTH = 2;

export interface RunTurnOptions {
  sessionKey: string;
  text: string;
  roleId?: string;
  actionMode?: 'act' | 'advise';
  /** Delegation nesting depth (0 = top-level user turn). */
  depth?: number;
  /** Channel name for event/usage attribution. Defaults to 'agent'. */
  channelName?: string;
  /**
   * Per-turn overrides. These win over triage, which wins over the role's own
   * settings — so a caller that already knows the shape of the work can say so
   * and skip paying for a classification.
   */
  model?: string;
  maxIterations?: number;
  shellTimeoutMs?: number;
  /** false = skip intake triage for this turn (the caller has already scoped it). */
  triage?: boolean;
  /**
   * Whose data this turn acts on. Threaded to `ToolContext` so every tool writes
   * under the right owner.
   *
   * **Required, not defaulted.** `owner?: Owner` with an `?? SOLO_OWNER` fallback
   * here is what hid the `delegate_to_role` bug: that call site simply never passed
   * one, so a signed-in user's delegated sub-turn persisted its session, memory,
   * context and tool workspace as `solo` — and two users delegating at once shared
   * that one directory. Making it required turns the next such omission into a
   * compile error instead of a silent cross-owner write. Callers with no signed-in
   * user (CLI, Discord) pass `SOLO_OWNER` explicitly, which is a statement rather
   * than an accident.
   */
  owner: Owner;
}

/**
 * Runs one full role-aware turn — build system prompt → ≤20-iteration
 * tool-calling loop → persist history — and returns the final text. No channel
 * side-effects (the caller decides what to do with the reply). Shared by:
 *  - `handle` (the user-facing turn, which then calls channel.sendReply), and
 *  - the `delegate_to_role` tool (a role handing a subtask to another role,
 *    which just needs the returned text — see src/tools/delegateRole.ts).
 */
export async function runTurn(registry: ToolRegistry, opts: RunTurnOptions): Promise<string> {
  const { sessionKey, text, roleId, actionMode, depth = 0 } = opts;
  const channelName = opts.channelName ?? 'agent';
  // Who this turn belongs to. It decides which directory the session/memory/context
  // are read from, which owner the ledger entry lands on, and which browsers the
  // events are fanned out to — three answers that must not be able to disagree
  // within one turn. Supplied by the caller; see RunTurnOptions.owner for why there
  // is no default here.
  const owner = opts.owner;
  // The owner's tool workspace. Created eagerly because a turn that never writes still
  // has a shell whose cwd must exist, and `list_files` on a missing directory reads as
  // "no files" rather than "not set up yet".
  const workspaceDir = toolWorkspace(owner);
  await fs.mkdir(workspaceDir, { recursive: true });
  let finalText = '';

  await withSessionLock(sessionKey, async () => {
    const role = await getRole(roleId);
    // Effective mode: per-turn override (like plan/edit mode) wins over the
    // role's default; default is 'act'.
    const mode: 'act' | 'advise' = actionMode ?? role.actionMode ?? 'act';
    const history = (await loadSession(sessionKey, owner)) as Message[];
    const systemPrompt = await buildSystemPrompt(sessionKey, role, mode, owner, workspaceDir);

    const messages: Message[] = [
      { role: 'system', content: systemPrompt },
      ...history,
      { role: 'user', content: text },
    ];

    // A role may restrict which tools it can use (undefined/empty = all);
    // advisory mode further restricts to read-only tools.
    const allTools = registry.toOpenAIFormat();
    let tools =
      role.tools && role.tools.length
        ? allTools.filter((t) => role.tools!.includes(t.function.name))
        : allTools;
    if (mode === 'advise') tools = tools.filter((t) => READONLY_TOOLS.has(t.function.name));
    // Host-reaching tools are the operator's, not the signed-in user's. Filtered here
    // rather than at registration because registration is global and this is per
    // person — and here because *every* path that runs a turn comes through it: a
    // user turn, a room speaker, a `/api/dispatch` call, and a delegated sub-turn
    // (which is why `delegate_to_role` passing the caller's owner is load-bearing for
    // this filter and not only for storage — a sub-turn running as someone else would
    // be handed someone else's capabilities).
    if (!isOperator(owner)) {
      const denied = restrictedTools();
      tools = tools.filter((t) => !denied.has(t.function.name));
    }
    // A turn running one of *this* system's tasks must not see eai-erp's todo tools.
    // They are a different backlog in a different service, and they look enough like
    // the task tools that a model reaches for them: measured, an execution turn called
    // `set_todo_status` with the yagent task id, got `fetch failed` twice, and carried
    // on having decided the ERP was down. Nothing in that sentence was true.
    if (/^task:/.test(sessionKey)) tools = tools.filter((t) => !ERP_TODO_TOOLS.has(t.function.name));
    // --- Intake triage: decide how much room this task gets, before spending on it. ---
    // Only for top-level turns, and only when the caller wants one: a delegated
    // subtask was already scoped by whoever delegated it, and a room speaker was
    // already routed by the moderator, so re-classifying those is a wasted call.
    const wantTriage = config.enableTriage && depth === 0 && opts.triage !== false;
    const triage = wantTriage
      ? await triageTask({
          sessionKey,
          text,
          roleName: role.name,
          toolNames: tools.map((t) => t.function.name),
          channelName,
          roleId: role.id,
          ownerSub: owner.sub,
        })
      : defaultTriage('未啟用分流');

    // Precedence: explicit per-call override → the triage tier's model (only when that
    // tier actually configures one) → the role's pinned model → the global default.
    // A tier with no model set leaves role.model alone, so turning triage on tunes the
    // loop limits without silently moving anyone's spend to a different endpoint.
    const model = opts.model ?? (triage.model || role.model || config.model);
    const maxIterations = opts.maxIterations ?? triage.maxIterations;
    const shellTimeoutMs = opts.shellTimeoutMs ?? triage.shellTimeoutMs;
    // The context meter's two numbers: the model's window, and how full it was on the
    // last call. The window comes off the model object rather than a lookup (D6), and
    // the reading comes off the response — but the first response of *this* turn is not
    // the first chance to know either, so both are seeded from the previous turn.
    //
    // Seeded from `.context/<key>.json`, and that is not an optimisation. Both of these
    // used to start `undefined` every turn, which made the compaction check at the top
    // of iteration 1 unconditionally false — and a turn that answers without calling a
    // tool never reaches an iteration 2. So a session that grows the way chats actually
    // grow, one short turn at a time, never compacted at all: it just got bigger until
    // the provider refused. The meter already persists this reading for the UI; reading
    // it back is the whole fix.
    // Only when the previous turn ran the same model: the reading is a token count and
    // travels fine, but the *denominator* does not — a session whose last turn went
    // through the vision model (524288) would otherwise judge this turn against that
    // window instead of its own (204800), and decide not to compact when it should.
    const previous = await readContextState(sessionKey, owner);
    const carried = previous?.model === model ? previous : undefined;
    let contextWindow: number | undefined = carried?.contextWindow;
    let lastPromptTokens: number | undefined = carried?.promptTokens;

    // Attribute orchestrator spend to a provider/key for budgeting.
    const provider = llmProvider();
    const keyId = provider;
    const ctx: ToolContext = {
      sessionKey,
      workspaceDir,
      channel: channelName,
      roleId: role.id,
      codingAgent: role.codingAgent,
      threadsSource: role.threadsSource,
      owner,
      delegationDepth: depth,
      shellTimeoutMs,
    };
    let iteration = 0;

    const meta = { sessionKey, channel: channelName, roleId: role.id, ownerSub: owner.sub };
    console.log(`\n[loop] session=${sessionKey} role=${role.id}${depth ? ` depth=${depth}` : ''}`);
    bus.emitEvent({ type: 'turn:start', text, ts: Date.now(), ...meta });
    if (wantTriage) {
      console.log(`[triage] ${triage.difficulty} — ${triage.reason} → model=${model} iters=${maxIterations}`);
      bus.emitEvent({
        type: 'triage:result',
        difficulty: triage.difficulty,
        reason: triage.reason,
        model,
        maxIterations,
        ts: Date.now(),
        ...meta,
      });
    }

    // Whether this turn produced a transcript worth keeping. Stays false when the
    // budget gate blocked us before the first call — there is nothing new to save.
    let persist = false;

    try {
      // Budget enforcement: if a governing cap is already exceeded, pause
      // this role's turn before spending anything.
      const blocked = await budgetGate({ provider, keyId, roleId: role.id, ownerSub: owner.sub });
      if (blocked.length > 0) {
        const b = blocked[0];
        finalText = `[budget] Over the ${describeBudget(b)}. Pausing — raise the limit in billing.json to continue.`;
        bus.emitEvent({
          type: 'budget:alert',
          budgetId: b.budget.id,
          scope: b.budget.scope,
          match: b.budget.match,
          usedUSD: b.usedUSD,
          limitUSD: b.limitUSD,
          ts: Date.now(),
          ...meta,
        });
      } else {
        persist = true;
        let aborted = false;
        // What the turn actually did, so the message at the bottom can say which of the
        // three ways it ended happened — see there for why that matters.
        let toolCallsMade = 0;
        let emptyReply: { iteration: number; thinking?: string } | undefined;
        while (iteration < maxIterations) {
          // Check before spending anything on this iteration. A turn that was already
          // several tool calls deep still has its transcript saved below, so the user can
          // see how far it got.
          if (isAborting(sessionKey, owner)) {
            aborted = true;
            break;
          }

          // Re-check the budget before every call, not just once per turn. The pre-turn
          // gate alone let a single turn burn straight through a cap and only get stopped
          // on the *next* message — and a `hard` task now gets twice the iterations, which
          // is exactly the shape that does it. Breaking here is safe: every tool_call
          // issued so far already has its matching tool message.
          const nowOver = await budgetGate({ provider, keyId, roleId: role.id, ownerSub: owner.sub });
          if (nowOver.length > 0) {
            const b = nowOver[0];
            finalText =
              `[budget] 這一輪跑到第 ${iteration + 1} 圈時超出 ${describeBudget(b)}，已停在安全點。` +
              `過程保留在對話紀錄裡；要繼續請調高 billing.json 的上限。`;
            bus.emitEvent({
              type: 'budget:alert',
              budgetId: b.budget.id,
              scope: b.budget.scope,
              match: b.budget.match,
              usedUSD: b.usedUSD,
              limitUSD: b.limitUSD,
              ts: Date.now(),
              ...meta,
            });
            console.log(`[loop] session=${sessionKey} stopped by budget at iteration ${iteration + 1}`);
            break;
          }

          // Compact before spending, not after failing. This point is the only place in
          // the loop where the history is guaranteed consistent — every tool_call issued
          // so far has its reply — which is what makes a safe cut possible at all.
          if (
            config.compactAtPct > 0 &&
            contextWindow &&
            lastPromptTokens &&
            lastPromptTokens / contextWindow > config.compactAtPct
          ) {
            const before = messages.length;
            const outcome = await compactHistory({ messages, sessionKey, roleId: role.id, channelName, ownerSub: owner.sub });
            if (outcome.messages) {
              messages.length = 0;
              messages.push(...outcome.messages);
              // The next response's prompt_tokens re-measures for real; clearing this
              // stops us compacting again on a stale reading before that happens.
              lastPromptTokens = undefined;
              console.log(`[compact] ${before} → ${messages.length} messages (${outcome.removed} summarised)`);
              bus.emitEvent({
                type: 'context:compact',
                removed: outcome.removed,
                before,
                after: messages.length,
                ts: Date.now(),
                ...meta,
              });
            }
          }

          const iterationNo = iteration + 1;
          const response = config.enableStreaming
            ? await completeStreaming(messages, tools, model, (delta) =>
                bus.emitEvent({ type: 'llm:delta', iteration: iterationNo, delta, ts: Date.now(), ...meta }),
              )
            : await complete(messages, tools, model);
          const msg = response.message;
          messages.push(msg as Message);

          contextWindow = response.contextWindow;

          // Meter the orchestrator LLM call.
          if (response.usage) {
            await meterLlm(response, { sessionKey, model, channelName, roleId: role.id, ownerSub: owner.sub });

            // Context meter. `inputTokens` IS how full the window was for this call —
            // no tokenizer, no estimate. Emitted every iteration so a long turn visibly
            // fills the bar and the user can hand off before the provider refuses.
            const contextState = {
              sessionKey,
              model,
              contextWindow,
              promptTokens: response.usage.inputTokens,
              completionTokens: response.usage.outputTokens,
              totalTokens: response.usage.inputTokens + response.usage.outputTokens,
              iteration: iteration + 1,
              updatedAt: Date.now(),
            };
            await saveContextState(contextState, owner);
            bus.emitEvent({ type: 'context:update', ...contextState, ts: Date.now(), ...meta });
            lastPromptTokens = response.usage.inputTokens;
          }

          // Parse each call's arguments ONCE, and treat malformed JSON as a recoverable
          // tool failure rather than a dead turn. Models emit broken argument JSON
          // routinely; feeding the parse error back as that call's result lets the model
          // see its own mistake and retry, which is the same contract ToolRegistry.run
          // already uses for a tool that throws.
          const calls = (msg.tool_calls ?? []).map((tc) => {
            try {
              return { tc, args: JSON.parse(tc.function.arguments) as Record<string, unknown>, parseError: null as string | null };
            } catch (err) {
              return {
                tc,
                args: {} as Record<string, unknown>,
                parseError:
                  `Error: could not parse your arguments as JSON (${err instanceof Error ? err.message : String(err)}). ` +
                  `Received: ${tc.function.arguments.slice(0, 500)}. Re-issue the call with valid JSON.`,
              };
            }
          });
          const toolCalls = calls.map(({ tc, args }) => ({ name: tc.function.name, args }));

          bus.emitEvent({
            type: 'llm:response',
            iteration: iteration + 1,
            content: msg.content ?? undefined,
            toolCalls: toolCalls.length > 0 ? toolCalls : undefined,
            ts: Date.now(),
            ...meta,
          });

          if (!msg.tool_calls || msg.tool_calls.length === 0) {
            finalText = msg.content ?? '';
            if (!finalText) {
              // The model ended its turn having produced nothing usable. Keep the reason
              // rather than falling through to a generic "ran out of iterations", which
              // is what this used to look like and points at the wrong thing entirely.
              emptyReply = { iteration: iteration + 1, thinking: response.thinking };
              console.warn(
                `[loop:${iteration + 1}] llm → EMPTY reply (no text, no tool calls, stopReason=${response.stopReason})` +
                  `${response.thinking ? `; thinking=${response.thinking.length} chars` : ''}`,
              );
            } else {
              console.log(`[loop:${iteration + 1}] llm → final text`);
            }
            break;
          }

          toolCallsMade += msg.tool_calls.length;
          const names = msg.tool_calls.map((tc) => tc.function.name).join(', ');
          console.log(`[loop:${iteration + 1}] llm → tool_calls: [${names}]`);

          // Run one tool call and return its result string. Shared by both the parallel
          // and the sequential path below so they can't drift apart.
          const runCall = async ({ tc, args, parseError }: (typeof calls)[number]) => {
            bus.emitEvent({ type: 'tool:call', iteration: iterationNo, name: tc.function.name, args, ts: Date.now(), ...meta });
            const result = parseError ?? (await registry.run(tc.function.name, args, ctx));
            console.log(`[loop:${iterationNo}] tool: ${tc.function.name} → ${result.slice(0, 100)}`);
            bus.emitEvent({ type: 'tool:result', iteration: iterationNo, name: tc.function.name, result, ts: Date.now(), ...meta });
            return result;
          };

          // Parallelism is opt-in per call, and only for read-only tools.
          //
          // Everything else in this registry is stateful in a way that makes concurrency
          // wrong, not just risky: the shell sandbox is keyed by sessionKey and reused, so
          // two commands share one cwd and filesystem; two write_file calls can target the
          // same path; and dispatch_coding_task / delegate_to_role each run a whole turn of
          // their own, with their own billing and a *derived* sub-session key that would
          // collide. So the fast path is taken only when every call in the batch is in
          // READONLY_TOOLS — otherwise the batch runs in order, exactly as before.
          const allReadOnly = calls.length > 1 && calls.every((c) => READONLY_TOOLS.has(c.tc.function.name));
          const results = allReadOnly
            ? await Promise.all(calls.map(runCall))
            : await (async () => {
                const out: string[] = [];
                for (const call of calls) out.push(await runCall(call));
                return out;
              })();

          // Push every result before considering a stop. OpenAI rejects a history where a
          // tool_call has no matching tool message, which would poison every later turn on
          // this session — so the batch always completes, then we break.
          calls.forEach(({ tc }, i) => messages.push({ role: 'tool', tool_call_id: tc.id, content: results[i] }));
          if (isAborting(sessionKey, owner)) aborted = true;

          if (aborted) break;
          iteration++;
        }

        // A turn that offered tools and never had one called is worth a line in the log
        // even when it produced a perfectly readable answer. That combination is what
        // "the agent talks but never does anything" looks like from the inside, and the
        // one time it mattered it went unnoticed for ten days because nothing said it out
        // loud: `minimax/minimax-m3` does not tool-call at all through OpenRouter
        // (measured 0/18 vs m2.5 and m2.7 at 3/3), so every turn narrated and stopped.
        // Not surfaced to the user — a text answer can be exactly what was asked for, and
        // this cannot know — but it is the line you grep when the agent won't act.
        if (tools.length > 0 && toolCallsMade === 0 && !aborted) {
          console.warn(
            `[loop] session=${sessionKey} offered ${tools.length} tools, model called none (model=${model}).`,
          );
        }

        if (aborted) {
          clearAbort(sessionKey, owner);
          finalText = `[agent: 已於第 ${iteration + 1} 圈由使用者中止。目前為止的過程已保留在對話紀錄裡。]`;
          console.log(`[loop] session=${sessionKey} aborted by user at iteration ${iteration + 1}`);
        } else if (emptyReply) {
          // The model stopped with nothing to say and nothing to do. This is NOT the same
          // failure as running out of iterations, and telling the user "the task was too
          // big" when the loop ran once sends them to rewrite a prompt that was fine.
          const offered =
            tools.length > 0 && toolCallsMade === 0
              ? `本回合給了 ${tools.length} 個工具，一個都沒被呼叫 —— 如果任務需要動手，先確認 ${model} 這個模型支援 tool calling。`
              : '';
          // The thinking is the whole point of surfacing this: the model usually *did*
          // decide what to do, it just never emitted it.
          const thought = emptyReply.thinking
            ? `\n\n模型當下的思考（前 300 字）：\n${emptyReply.thinking.slice(0, 300)}`
            : '';
          finalText = `[agent: 模型在第 ${emptyReply.iteration} 圈回了空的訊息 —— 沒有文字，也沒有呼叫工具。${offered}]${thought}`;
        } else if (!finalText) {
          finalText =
            `[agent: 連續 ${maxIterations} 圈都在呼叫工具，沒有給出結論就停了（本回合分流為 ${triage.difficulty}）。` +
            `通常是工作切太大，或是在用工具反覆摸索。把任務拆小一點再試。]`;
        }
      }
    } catch (err) {
      // Never let a failed turn (bad API key, network, tool crash) take down the
      // gateway. Surface the error as the reply so the UI unsticks and shows why.
      finalText = `[agent error] ${err instanceof Error ? err.message : String(err)}`;
      console.error('[loop] error:', err);
    } finally {
      // Persist on the way out, however we got here. Previously this was the last
      // statement of the happy path, so the two ways a hard task dies behaved in
      // opposite ways: hitting the iteration cap saved the whole flail (poisoning
      // the next turn), while a context overflow threw past the save and lost every
      // iteration of work. Both now leave the same inspectable transcript.
      if (persist) {
        try {
          await saveSession(sessionKey, dropUnpairedToolCalls(messages.slice(1)), owner);
        } catch (saveErr) {
          // A failed save must not mask the error that caused it.
          console.error('[loop] failed to persist session:', saveErr);
        }
      }
    }

    bus.emitEvent({ type: 'turn:end', finalText, iterations: iteration + 1, ts: Date.now(), ...meta });
  });

  return finalText;
}

export function createAgent(registry: ToolRegistry, channel: Channel) {
  // `owner` sits ahead of the two optional parameters on purpose: it is required for
  // the same reason as RunTurnOptions.owner — a default is a silent cross-owner write
  // waiting for the one caller that forgets — and a required parameter cannot follow
  // an optional one. Channels with no signed-in user state SOLO_OWNER themselves
  // (see IncomingMessage).
  async function handle(
    sessionKey: string,
    text: string,
    owner: Owner,
    roleId?: string,
    actionMode?: 'act' | 'advise',
  ) {
    const finalText = await runTurn(registry, { sessionKey, text, roleId, actionMode, owner, channelName: channel.name });
    await channel.sendReply(sessionKey, finalText);
  }

  return { handle };
}
