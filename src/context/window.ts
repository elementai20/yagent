import fs from 'fs/promises';
import path from 'path';
import { config } from '../config.js';
import { normalizeSessionKey } from '../session.js';

/**
 * "How full is this session's context window?" — the number Claude Code shows,
 * for yagent.
 *
 * There is no tokenizer here and nothing is estimated. Every
 * `chat.completions` response already reports `usage.prompt_tokens`, and that
 * *is* the size of the context that call was sent, counted by the provider
 * that billed for it. So the meter records what actually happened on the last
 * LLM call of a turn and compares it to the model's advertised window.
 *
 * The window comes from the first of these that answers:
 *   1. `MODEL_CONTEXT_TOKENS` — explicit override, for endpoints we can't ask.
 *   2. OpenRouter's public `/api/v1/models`, when `OPENAI_BASE_URL` points there.
 *   3. A small built-in table of common OpenAI ids.
 * Unknown stays `undefined` — the UI then shows a token count with no
 * percentage, rather than inventing a denominator.
 */
export interface ContextState {
  sessionKey: string;
  model: string;
  /** Total window in tokens, if we could resolve it. */
  contextWindow?: number;
  /** Input tokens on the last LLM call = how full the window was. */
  promptTokens: number;
  /** Output tokens on that same call. */
  completionTokens: number;
  /** promptTokens + completionTokens — what the *next* call starts from. */
  totalTokens: number;
  /** Which loop iteration produced this reading (1-based). */
  iteration: number;
  updatedAt: number;
}

/** Last-resort window sizes, by model-id prefix. Only reached when the provider can't be asked. */
const FALLBACK_WINDOWS: [RegExp, number][] = [
  [/^gpt-4\.1/, 1_047_576],
  [/^gpt-5/, 400_000],
  [/^o[34]\b/, 200_000],
  [/^gpt-4o/, 128_000],
  [/^gpt-4-turbo/, 128_000],
  [/^gpt-3\.5/, 16_385],
];

const CATALOG_TTL_MS = 6 * 60 * 60 * 1000;
let catalog: { at: number; byId: Map<string, number> } | null = null;

/**
 * OpenRouter publishes every model's `context_length` unauthenticated, so when the
 * base URL points there we can look up any id — including ones that postdate this
 * code. Cached for six hours; a failed fetch falls through to the table rather
 * than throwing, because a missing meter must never break a turn.
 */
async function openRouterWindows(): Promise<Map<string, number>> {
  if (catalog && Date.now() - catalog.at < CATALOG_TTL_MS) return catalog.byId;
  const byId = new Map<string, number>();
  try {
    const res = await fetch('https://openrouter.ai/api/v1/models', {
      signal: AbortSignal.timeout(10_000),
    });
    if (res.ok) {
      const body = (await res.json()) as { data?: { id?: string; context_length?: number }[] };
      for (const m of body.data ?? []) {
        if (m.id && typeof m.context_length === 'number') byId.set(m.id, m.context_length);
      }
    }
  } catch {
    /* offline / rate-limited — fall through to the built-in table */
  }
  catalog = { at: Date.now(), byId };
  return byId;
}

export async function getContextWindow(model: string): Promise<number | undefined> {
  if (config.modelContextTokens > 0) return config.modelContextTokens;

  if (config.openaiBaseUrl.includes('openrouter')) {
    const byId = await openRouterWindows();
    const hit = byId.get(model);
    if (hit) return hit;
  }

  for (const [re, tokens] of FALLBACK_WINDOWS) {
    if (re.test(model)) return tokens;
  }
  return undefined;
}

function contextPath(sessionKey: string) {
  return path.join(config.workspaceDir, '.context', `${normalizeSessionKey(sessionKey)}.json`);
}

/** Persist the latest reading (files-as-truth, so it survives a restart / page reload). */
export async function saveContextState(state: ContextState): Promise<void> {
  const p = contextPath(state.sessionKey);
  await fs.mkdir(path.dirname(p), { recursive: true });
  await fs.writeFile(p, JSON.stringify(state, null, 2));
}

export async function readContextState(sessionKey: string): Promise<ContextState | null> {
  try {
    return JSON.parse(await fs.readFile(contextPath(sessionKey), 'utf8')) as ContextState;
  } catch {
    return null;
  }
}
