import type OpenAI from 'openai';
import { complete } from '../llm.js';
import { config } from '../config.js';
import { recordUsage, loadBilling, resolveLlmCost } from '../usage/index.js';

type Message = OpenAI.Chat.ChatCompletionMessageParam;

/**
 * History compaction — the half of the context meter that *acts*.
 *
 * The meter tells you the window is filling; without this, nothing does anything
 * about it and a long turn simply dies when the provider refuses the next call.
 * Compaction replaces the oldest stretch of the transcript with one summary
 * message, keeping the recent exchanges verbatim.
 *
 * The whole design constraint is the pairing invariant: every `tool` message
 * needs the `assistant` message that issued its `tool_call`, and every
 * `tool_call` needs its `tool` reply. So the cut point is never arbitrary — see
 * `safeSplitIndex`.
 */

/** How much of the recent transcript is always kept verbatim. */
const MIN_KEPT_MESSAGES = 12;
/** Below this there is nothing worth summarising; compacting would cost more than it saves. */
const MIN_SUMMARISED_MESSAGES = 6;
/** Per-message clip when rendering the transcript for the summariser. */
const RENDER_CLIP = 1500;

export interface CompactionOutcome {
  /** New message array (system prompt + summary + kept tail), or null if nothing was done. */
  messages: Message[] | null;
  /** How many messages the summary replaced. */
  removed: number;
  reason: string;
}

/**
 * Find an index we can cut at without breaking tool_call ↔ tool pairing.
 *
 * A cut is safe exactly when the message that becomes first is a `user` or
 * `assistant` message: a `tool` message in that position would have lost the
 * assistant that issued its call, which poisons the session for good. Walking
 * backwards from the keep-window means we cut as much as possible while still
 * keeping at least MIN_KEPT_MESSAGES recent entries.
 *
 * Note this deliberately also matches an assistant message *with* tool_calls —
 * cutting immediately before one keeps that whole group (assistant + its tool
 * replies) together on the kept side.
 */
function safeSplitIndex(body: Message[], keepRecent: number): number {
  for (let i = Math.max(0, body.length - keepRecent); i > 0; i--) {
    const role = body[i].role;
    if (role === 'user' || role === 'assistant') return i;
  }
  return 0;
}

/** Flatten messages into a readable transcript for the summariser. */
function render(messages: Message[]): string {
  return messages
    .map((m) => {
      const content = typeof m.content === 'string' ? m.content : JSON.stringify(m.content ?? '');
      const clipped = content.length > RENDER_CLIP ? `${content.slice(0, RENDER_CLIP)}…（略）` : content;
      if (m.role === 'assistant') {
        const calls = m.tool_calls?.map((tc) => tc.function.name).join(', ');
        return `[助理]${calls ? `（呼叫工具：${calls}）` : ''} ${clipped}`;
      }
      if (m.role === 'tool') return `[工具結果] ${clipped}`;
      if (m.role === 'user') return `[使用者] ${clipped}`;
      return `[${m.role}] ${clipped}`;
    })
    .join('\n\n');
}

const SUMMARY_PROMPT = `你要把一段 agent 對話紀錄壓縮成摘要，讓接手的人只讀摘要就能繼續工作。

一定要保留：
- 使用者原本要什麼（原話的關鍵字不要換掉）
- 已經做完什麼、產出放在哪裡（檔案路徑、id、指令一字不差地抄下來）
- 查到的關鍵事實與數字
- 試過但失敗的做法，以及失敗原因（避免接手的人再踩一次）
- 還沒做完的部分

可以丟掉：工具的完整輸出、重複的內容、過程中的閒聊。
用繁體中文，條列，不要客套話，不要加你自己的建議。`;

/**
 * Compact `messages` if it is worth doing. Returns `messages: null` when nothing
 * changed, so the caller can leave its array alone.
 *
 * Never throws: a failed summariser call means we keep the full history and let
 * the turn take its chances, which is strictly better than losing the transcript.
 */
export async function compactHistory(opts: {
  messages: Message[];
  sessionKey: string;
  roleId?: string;
  channelName: string;
}): Promise<CompactionOutcome> {
  const [system, ...body] = opts.messages;

  const split = safeSplitIndex(body, MIN_KEPT_MESSAGES);
  if (split < MIN_SUMMARISED_MESSAGES) {
    return { messages: null, removed: 0, reason: 'too little history to compact safely' };
  }

  const toSummarise = body.slice(0, split);
  const kept = body.slice(split);
  const model = config.compactModel || config.model;

  try {
    const res = await complete(
      [
        { role: 'system', content: SUMMARY_PROMPT },
        { role: 'user', content: render(toSummarise) },
      ],
      [],
      model,
    );

    if (res.usage) {
      const provider = config.openaiBaseUrl.includes('openrouter') ? 'openrouter' : 'openai';
      const { pricing } = await loadBilling();
      await recordUsage(
        {
          ts: Date.now(),
          sessionKey: opts.sessionKey,
          roleId: opts.roleId,
          source: 'llm',
          provider,
          keyId: provider,
          model,
          inputTokens: res.usage.prompt_tokens,
          outputTokens: res.usage.completion_tokens,
          cachedInputTokens: res.usage.prompt_tokens_details?.cached_tokens,
          upstream: (res as unknown as { provider?: string }).provider,
          costUSD: resolveLlmCost(pricing, model, res.usage),
        },
        { channel: opts.channelName },
      );
    }

    const summary = res.choices[0]?.message?.content?.trim();
    if (!summary) return { messages: null, removed: 0, reason: 'summariser returned nothing' };

    // Carried as a `user` message rather than a second `system` one: not every
    // OpenAI-compatible provider accepts a system message that isn't first, and a
    // wrongly-placed one is rejected at the API rather than degrading quietly.
    const marker: Message = {
      role: 'user',
      content:
        `[先前對話摘要 — 這是本 session 較早的內容，已壓縮以節省 context。` +
        `這不是新的要求，只是背景，不需要回應它。]\n\n${summary}`,
    };

    return {
      messages: [system, marker, ...kept],
      removed: toSummarise.length,
      reason: 'compacted',
    };
  } catch (err) {
    console.warn(`[compact] failed, keeping full history: ${err instanceof Error ? err.message : String(err)}`);
    return { messages: null, removed: 0, reason: 'summariser call failed' };
  }
}
