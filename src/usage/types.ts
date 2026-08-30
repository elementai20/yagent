/**
 * Cost/usage metering types. Every LLM call (orchestrator) and every coding
 * harness dispatch appends a UsageEntry to the ledger; budgets are evaluated
 * against the rolling sum so spend is observable and cappable.
 */
export interface UsageEntry {
  ts: number;
  sessionKey: string;
  roleId?: string;
  /**
   * Who this spend belongs to (`Owner.sub`).
   *
   * Optional **on this type only because this type also describes what is already on
   * disk**: the ledger is append-only jsonl, and lines written before ownership was
   * recorded genuinely have no owner. Absent means "unattributable", which is the
   * truth about those lines, not a default.
   *
   * New entries are a different contract — see {@link NewUsageEntry}, which
   * `recordUsage`/`appendUsage` take. Leaving *writes* optional is what let
   * `geo/meter.ts` omit it: every GEO probe, judge and synth call landed in the
   * ledger as `solo`, and because `budgetGate` checks the caller's own total while
   * the entry accrued to somebody else, a user's GEO spend never counted against
   * their own cap. tsc was green — the field was optional, so there was nothing to
   * complain about.
   */
  ownerSub?: string;
  /** Where the spend came from. */
  source: 'llm' | 'coding-agent';
  /** 'openrouter' | 'openai' | 'claude-subscription' | … */
  provider: string;
  /** Which configured key/subscription was used (matches billing.json). */
  keyId: string;
  /** Model id (orchestrator) or harness id (coding agent). */
  model: string;
  inputTokens?: number;
  outputTokens?: number;
  /**
   * Of `inputTokens`, how many the provider served from its prompt cache.
   *
   * Measured, not assumed: on `minimax/minimax-m2.5` via OpenRouter this is always 0
   * — that route has no prompt caching, so history compaction is the cost lever, not
   * caching. The field is recorded anyway because OpenRouter *does* report it for
   * providers that support it, so switching model makes the saving visible in the
   * ledger immediately instead of being guessed at.
   */
  cachedInputTokens?: number;
  /**
   * Which upstream actually served the call, when the gateway says so (OpenRouter
   * returns it as `provider` on the response).
   *
   * Recorded because it is not cosmetic: the same model on different upstreams is
   * measurably different money. minimax/minimax-m3 with one 1440x900 image — DeepInfra
   * 719 prompt tokens, Together 1,895, and Together never caches the image so replaying
   * it across a turn re-bills it in full. Without this field, a bill that moved 2.6x
   * overnight has no explanation anywhere in the ledger.
   */
  upstream?: string;
  costUSD: number;
}

/** A subscription or API key the user is paying for — shown on the dashboard. */
export interface KeyAccount {
  id: string;
  provider: string;
  label: string;
  /** Env var holding the credential (so the UI can show "configured?"). */
  env?: string;
}

/**
 * What a **new** ledger entry must carry.
 *
 * The read shape and the write shape are genuinely different here: reading has to
 * tolerate historical lines with no owner, writing must never produce another one.
 * Splitting them is what turns "somebody forgot" into a compile error, and it is the
 * same move as making `RunTurnOptions.owner` required rather than defaulted — the
 * ledger is the one place where the mistake cannot be repaired afterwards, because
 * after the fact there is no way to tell whose 9,480 tokens those were.
 */
export type NewUsageEntry = UsageEntry & { ownerSub: string };

export interface Budget {
  id: string;
  /** What the limit applies to. */
  scope: 'global' | 'provider' | 'key' | 'role' | 'user';
  /**
   * The value to match (provider name / keyId / roleId / `Owner.sub`). Ignored for global.
   *
   * `user` is what makes a shared key survive a second person: every other scope is a
   * single pool they both draw from, so one of them can spend the whole month's cap on
   * day two and the other never gets a turn. It matches `ownerSub`, so a budget written
   * before attribution existed governs nothing rather than everything — entries with no
   * owner match no `user` budget.
   */
  match?: string;
  /** Money cap. Omit when the account isn't billed per token (see `limitTokens`). */
  limitUSD?: number;
  /**
   * Token cap (input + output) for the same window. Use this instead of `limitUSD` for a
   * flat-rate subscription — Claude/Codex plans bill an allowance, not per token, so their
   * per-call USD is either 0 or a made-up number and a money cap would never fire.
   * Both may be set; whichever is hit first trips the budget.
   */
  limitTokens?: number;
  /** Rolling window in days. */
  periodDays: number;
}

export interface PriceRate {
  inUSDPerM: number;
  outUSDPerM: number;
}

export interface BillingConfig {
  keys: KeyAccount[];
  budgets: Budget[];
  /** Token pricing by model id (exact or substring match), with 'default'. */
  pricing: Record<string, PriceRate>;
}

/** A budget's current standing — used for both the dashboard and enforcement. */
export interface BudgetStatus {
  budget: Budget;
  usedUSD: number;
  /** 0 when the budget is token-only (no money cap configured). */
  limitUSD: number;
  usedTokens: number;
  /** 0 when the budget has no token cap. */
  limitTokens: number;
  /** Either configured cap reached. */
  exceeded: boolean;
  /** Which cap tripped — for a message that names the real reason. */
  exceededBy?: 'usd' | 'tokens';
}
