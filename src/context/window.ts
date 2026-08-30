import fs from 'fs/promises';
import path from 'path';
import { ownedDir, type Owner } from '../owner.js';
import { config } from '../config.js';
import { normalizeSessionKey } from '../session.js';

/**
 * "How full is this session's context window?" — the number Claude Code shows,
 * for yagent.
 *
 * There is no tokenizer here and nothing is estimated. Every response already
 * reports its input-token count, and that *is* the size of the context that call was
 * sent, counted by the provider that billed for it. So the meter records what actually
 * happened on the last LLM call of a turn and compares it to the model's window.
 *
 * **This file no longer resolves the window.** It used to, through three layers —
 * `MODEL_CONTEXT_TOKENS`, a live 6-hourly fetch of openrouter.ai's `/api/v1/models`,
 * and a hand-maintained regex table of OpenAI ids — roughly 50 lines whose only job was
 * to answer a question the model object can now answer itself: pi's `Model` carries
 * `contextWindow`, so `llm.ts` returns it on every `LlmResult` and the loop reads it
 * off the response. `MODEL_CONTEXT_TOKENS` survives as the override, in
 * `llm/providers.ts` (DESIGN §6 D6).
 *
 * What is left here is the half that was always this module's own: persisting the
 * reading, so a page reload isn't blank until the next turn. Unknown still stays
 * `undefined` — the UI shows a token count with no percentage rather than inventing a
 * denominator.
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

/** `.context/<ownerSub>/<key>.json` — same reasoning as `sessionPath`. */
function contextPath(sessionKey: string, owner: Owner) {
  return ownedDir('.context', owner, `${normalizeSessionKey(sessionKey)}.json`);
}

/** Persist the latest reading (files-as-truth, so it survives a restart / page reload). */
export async function saveContextState(state: ContextState, owner: Owner): Promise<void> {
  const p = contextPath(state.sessionKey, owner);
  await fs.mkdir(path.dirname(p), { recursive: true });
  await fs.writeFile(p, JSON.stringify(state, null, 2));
}

export async function readContextState(sessionKey: string, owner: Owner): Promise<ContextState | null> {
  try {
    return JSON.parse(await fs.readFile(contextPath(sessionKey, owner), 'utf8')) as ContextState;
  } catch {
    return null;
  }
}
