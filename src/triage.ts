import { complete } from './llm.js';
import { config } from './config.js';
import { recordUsage, loadBilling, resolveLlmCost } from './usage/index.js';

/**
 * Task triage — one cheap LLM call, before the loop starts, that answers
 * "how hard is this?" and turns the answer into loop settings.
 *
 * Same shape as the room moderator (`rooms/orchestrator.ts#pickSpeakers`): one
 * `complete()` with no tools, JSON out, metered to the ledger, and a fallback
 * that keeps the turn alive if anything goes wrong. The difference is what it
 * decides — not *who* answers, but *how much room they get to work in*.
 *
 * Before this existed the loop had exactly one response to a hard task: burn
 * all 20 iterations, then tell the user to go split it up themselves.
 */
export type Difficulty = 'easy' | 'medium' | 'hard';

export interface TriageProfile {
  /** Orchestrator model. '' = don't override the role's / config's choice. */
  model: string;
  maxIterations: number;
  shellTimeoutMs: number;
}

export interface TriageResult extends TriageProfile {
  difficulty: Difficulty;
  reason: string;
}

/** Shell timeout granted to a `hard` task. Builds, installs and test runs live here. */
const HARD_SHELL_TIMEOUT_MS = 300_000;

/** Iteration ceiling for an `easy` task — see the comment in profileFor. */
const EASY_MAX_ITERATIONS = 5;

/**
 * The switchboard: difficulty → how much room the turn gets. This function is the
 * one place difficulty turns into behaviour, so it is the one place to edit when
 * you want "hard" to buy something else.
 *
 * `medium` deliberately resolves to the configured defaults, so a turn classified
 * medium — and every turn at all when triage is off — behaves exactly as it did
 * before triage existed. Only the two edges change anything.
 */
function limitsFor(difficulty: Difficulty): Omit<TriageProfile, 'model'> {
  switch (difficulty) {
    // Capped low on purpose: an "easy" task still going at iteration 5 means the
    // classification was wrong, and stopping early is cheaper than wandering.
    case 'easy':
      return { maxIterations: EASY_MAX_ITERATIONS, shellTimeoutMs: config.shellTimeoutMs };
    // Multi-file work, build/test loops, delegation. The iteration budget is what
    // the flat 20-cap kept cutting off; 15s was never survivable for `npm install`.
    case 'hard':
      return { maxIterations: config.maxIterations * 2, shellTimeoutMs: HARD_SHELL_TIMEOUT_MS };
    default:
      return { maxIterations: config.maxIterations, shellTimeoutMs: config.shellTimeoutMs };
  }
}

const DIFFICULTIES: Difficulty[] = ['easy', 'medium', 'hard'];

function tierModel(difficulty: Difficulty): string {
  return {
    easy: config.triageModelEasy,
    medium: config.triageModelMedium,
    hard: config.triageModelHard,
  }[difficulty];
}

function profileFor(difficulty: Difficulty, reason: string): TriageResult {
  return { difficulty, reason, model: tierModel(difficulty), ...limitsFor(difficulty) };
}

/** What we fall back to whenever we can't classify — the previous behaviour, exactly. */
export function defaultTriage(reason = '未分流'): TriageResult {
  return profileFor('medium', reason);
}

const SYSTEM_PROMPT = `你是任務分流員。判斷使用者這次的請求要花多少力氣才做得完，只輸出 JSON：
{"difficulty":"easy|medium|hard","reason":"繁體中文，20 字內"}

先問三個問題，任何一個答「是」就是 hard：
1. 需要改到兩個以上的檔案嗎？
2. 需要跑指令（建置、測試、安裝、啟動服務）並依結果反覆修正嗎？
3. 需要委派給其他成員或外部 coding harness 嗎？

三個都答「否」，再分：
easy   一兩步就講得完：閒聊、回答已知的事、查一筆資料、讀一個檔案。
medium 要用上幾次工具：搜尋知識庫後整理、讀多個檔案、呼叫外部 API、寫一份文件。

判斷的是「要幾步」，不是「重不重要」。使用者語氣急不代表任務難。
不確定時往上選：低估的代價是回合被硬砍在半路，高估只是多給了一點預算。
reason 一律用繁體中文，不要用簡體字。`;

/**
 * Classify one incoming task. Never throws: any failure (bad JSON, network,
 * unknown label) returns the medium profile, which is what the loop did before
 * triage existed — so the worst case of this feature is the old behaviour plus
 * one wasted call.
 */
export async function triageTask(opts: {
  sessionKey: string;
  text: string;
  roleName: string;
  toolNames: string[];
  channelName: string;
  roleId?: string;
}): Promise<TriageResult> {
  const model = config.triageModel || config.model;
  try {
    const res = await complete(
      [
        { role: 'system', content: SYSTEM_PROMPT },
        {
          role: 'user',
          content:
            `## 接這個任務的角色\n${opts.roleName}\n\n` +
            `## 他手上的工具\n${opts.toolNames.join(', ') || '（沒有工具，只能用講的）'}\n\n` +
            `## 使用者的請求\n${opts.text.slice(0, 4000)}`,
        },
      ],
      [],
      model,
    );

    // Triage is a real LLM call on a real key — meter it like any other, or the
    // ledger quietly under-reports every turn by one call.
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

    const raw = res.choices[0]?.message?.content ?? '';
    const json = JSON.parse(raw.match(/\{[\s\S]*\}/)?.[0] ?? '') as {
      difficulty?: string;
      reason?: string;
    };
    const difficulty = json.difficulty as Difficulty | undefined;
    if (difficulty && DIFFICULTIES.includes(difficulty)) {
      return profileFor(difficulty, json.reason?.slice(0, 60) || '');
    }
    return defaultTriage('分流回傳了未知的難度');
  } catch (err) {
    console.warn(`[triage] failed, falling back to medium: ${err instanceof Error ? err.message : String(err)}`);
    return defaultTriage('分流失敗');
  }
}
