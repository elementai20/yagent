/**
 * Telling "the harness cannot run" apart from "the task failed".
 *
 * These are not the same kind of event and they must not travel the same path. A
 * failed build is information the model can act on — it reads the error, fixes the
 * code, tries again. A harness that is not logged in is an *operator* problem: no
 * rewording of the prompt fixes it, and neither does reaching for a different
 * harness. Left undistinguished, the model does exactly that — burns a second
 * dispatch on another backend, then improvises a "here, run this yourself" answer
 * and the turn ends looking successful. In the task flow that improvisation becomes
 * a recorded deliverable and lands at a review gate, which is precisely the
 * "truncation is indistinguishable from completion" failure the gates exist to remove.
 *
 * Measured on this machine, 2026-08-30: `claude` reported
 * `Failed to authenticate: OAuth session expired and could not be refreshed` when
 * spawned from one environment and `Not logged in · Please run /login` from another —
 * same underlying state (the CLI's keychain entry holds empty tokens), two different
 * strings. Hence matching on a family of patterns rather than on one message, and
 * hence `remedy` being written here rather than passed through from the CLI: the
 * harness reports what it observed, we say what to do about it.
 */

import type { CodingResult } from './types.js';

export type UnusableKind = 'auth' | 'missing' | 'model' | 'quota';

export interface HarnessUnusable {
  kind: UnusableKind;
  /** What the harness said, trimmed. */
  detail: string;
  /** What a person must do. An imperative sentence, not a diagnosis. */
  remedy: string;
}

const PATTERNS: { kind: UnusableKind; re: RegExp }[] = [
  {
    kind: 'auth',
    re: /not logged in|please run \/login|oauth session expired|could not be refreshed|authentication_failed|failed to authenticate|invalid api key|unauthorized|\b401\b/i,
  },
  { kind: 'missing', re: /\bENOENT\b|command not found|no such file or directory|is not recognized/i },
  { kind: 'model', re: /unknown model|model not found|does not exist|invalid model/i },
  { kind: 'quota', re: /quota|rate limit exceeded|insufficient credit|billing/i },
];

/** How to fix each class, per harness. The generic line is the fallback. */
function remedyFor(harness: string, kind: UnusableKind): string {
  if (kind === 'auth') {
    switch (harness) {
      case 'claude':
        // Specifically NOT "run claude" — a session opened from inside Claude Code
        // carries its host's auth and will look fine while the CLI's own credentials
        // stay empty, which is how this was misdiagnosed the first time.
        return '在一個「不是從 Claude Code 開出來的」終端機執行 `claude`，然後 `/login`。驗證要用同樣的 spawn 方式：`env -i HOME="$HOME" PATH="$PATH" claude -p "hi"`';
      case 'codex':
        return '執行 `codex login`（或設定 OPENAI_API_KEY）';
      case 'opencode':
        return '檢查 OPENROUTER_API_KEY 是否設定且有效';
      case 'pi':
        return '檢查 OPENAI_API_KEY / OPENAI_BASE_URL 是否設定且有效';
      default:
        return `重新登入 ${harness}，或檢查它的 API key`;
    }
  }
  // Hedged on purpose: ENOENT is also what a non-existent working directory produces,
  // so naming only the binary would send someone to reinstall a tool that is fine.
  if (kind === 'missing')
    return `找不到 \`${harness}\`，或它的工作目錄不存在 —— 確認指令在這個 server 的 PATH 上，且 cwd 真的存在`;
  if (kind === 'model') return `${harness} 拿到的 model id 不存在 —— 檢查它的模型設定`;
  return `${harness} 的額度或計費出問題 —— 到該服務的後台看一下`;
}

/**
 * Classify a finished dispatch. Returns null for an ordinary task failure, which is
 * the common case and must keep flowing back to the model untouched.
 */
export function classifyFailure(harness: string, result: CodingResult): HarnessUnusable | null {
  if (!result.isError) return null;
  const text = `${result.summary}`.slice(0, 2000);
  for (const { kind, re } of PATTERNS) {
    if (re.test(text)) {
      return { kind, detail: result.summary.trim().slice(0, 300), remedy: remedyFor(harness, kind) };
    }
  }
  // A harness that never launched is unusable even when it said nothing useful.
  if (result.exitCode === -1) {
    return { kind: 'missing', detail: result.summary.trim().slice(0, 300), remedy: remedyFor(harness, 'missing') };
  }
  return null;
}

/** The line the model sees. Written to shut down the "try another one" reflex. */
export function describeUnusable(harness: string, u: HarnessUnusable): string {
  return (
    `Error: coding harness "${harness}" 不可用（${u.kind}）—— 這是**環境問題，不是任務失敗**。\n` +
    `原訊息：${u.detail}\n` +
    `需要人處理：${u.remedy}\n\n` +
    `不要改寫指令重試，也不要換另一個 harness 試 —— 那不會讓它變得可用，只會再花一次錢。` +
    `停下來，在回覆裡把上面「需要人處理」那句原樣告訴使用者。`
  );
}
