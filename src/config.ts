import 'dotenv/config';
import path from 'path';

/** One `only` list per model, plus the fallback list for models without their own. */
export interface ProviderPins {
  byModel: Record<string, string[]>;
  any: string[];
}

/** Parse `OPENROUTER_PROVIDER_ONLY`: `Provider` (any model) or `model:Provider` (scoped). */
function parseProviderPins(raw: string): ProviderPins {
  const pins: ProviderPins = { byModel: {}, any: [] };
  for (const entry of raw.split(',').map((s) => s.trim()).filter(Boolean)) {
    // Model ids contain a slash (`minimax/minimax-m3`) but never a colon, so the last
    // colon is an unambiguous separator.
    const at = entry.lastIndexOf(':');
    if (at === -1) {
      pins.any.push(entry);
      continue;
    }
    const model = entry.slice(0, at).trim();
    const provider = entry.slice(at + 1).trim();
    if (!model || !provider) continue;
    (pins.byModel[model] ??= []).push(provider);
  }
  return pins;
}

export const config = {
  /**
   * Where billing.json lives (keys, budgets, the price table).
   *
   * Was `path.resolve('./billing.json')` inside `usage/billing.ts`, i.e. bound to the
   * process cwd with no way to point it elsewhere — which made every test read the
   * developer's real budgets and prices, and would make a per-tenant billing file
   * impossible later. Config belongs here, not in the module that consumes it.
   */
  billingFile: process.env.BILLING_FILE ?? './billing.json',
  openaiApiKey: process.env.OPENAI_API_KEY ?? '',
  openaiBaseUrl: process.env.OPENAI_BASE_URL ?? '',
  model: process.env.OPENAI_MODEL ?? 'gpt-4o-mini',
  discordToken: process.env.DISCORD_TOKEN ?? '',
  allowShell: process.env.ALLOW_SHELL === 'true',
  /**
   * Whether `dispatch_coding_task` is registered. Defaults **on**, because that tool is
   * the point of the agent-os layer and turning it off by default would silently break
   * every existing single-operator setup. It exists as a flag at all so the multi-user
   * startup guard has something to ask for: a coding harness spawns `claude`/`codex`/`pi`
   * on this machine with these credentials, which is not something an ownership check
   * can contain.
   */
  allowCodingAgent: process.env.ALLOW_CODING_AGENT !== 'false',
  workspaceDir: path.resolve(process.env.WORKSPACE_DIR ?? './workspace'),
  // A second, READ-ONLY guarded root covering the other repos on this machine, so a role can
  // inspect a project's docs/config without paying a coding-harness dispatch just to read a
  // file. Mirrors `resolveInKnowledge`'s pattern rather than widening WORKSPACE_DIR — which
  // would also widen write_file/shell, and would relocate .sessions/.memory along with it.
  // Empty (default) = the project-read tools are not registered.
  projectsRoot: process.env.PROJECTS_ROOT ? path.resolve(process.env.PROJECTS_ROOT) : '',
  enableWeb: process.env.ENABLE_WEB === 'true',
  // PORT is injected by most PaaS (Zeabur/Railway/etc); fall back to WEB_PORT then 3001.
  webPort: Number(process.env.PORT ?? process.env.WEB_PORT ?? 3001),
  // When a PaaS injects PORT, bind that exact port (the platform routes to it).
  // Locally (no PORT) we may auto-scan upward if the port is busy.
  portFromPaaS: process.env.PORT != null,
  // Allowed CORS origin for the REST API when the frontend is deployed separately.
  // Set to the web UI's URL in prod; '*' is fine for local/demo.
  /**
   * Which browser origins may talk to this server, comma-separated. `'*'` (the
   * default) allows any, without credentials.
   *
   * A list rather than one value because one machine legitimately serves several at
   * once — the Vite dev server, a tunnel a phone reaches, and the monolith itself —
   * and a single value silently breaks the two it is not. Note this is still an
   * allowlist: a listed origin is echoed back, an unlisted one never is, which is what
   * keeps `Allow-Credentials` safe to send.
   */
  webOrigin: process.env.WEB_ORIGIN ?? '*',

  // --- Auth (Google sign-in) ---
  // The gate in front of /ws and /api/*. Self-disabling like every other optional
  // subsystem here: unset the client id and the server behaves exactly as it did
  // before auth existed — which is why start() logs a loud warning in that case
  // rather than letting a public deployment be quietly open.
  authGoogleClientId: process.env.AUTH_GOOGLE_CLIENT_ID ?? '',
  authGoogleClientSecret: process.env.AUTH_GOOGLE_CLIENT_SECRET ?? '',
  // Must match a redirect URI registered on the OAuth client, byte for byte.
  // Empty = derived per-request from the incoming Host, which works but breaks the
  // moment there is a proxy in front, so set it explicitly in prod.
  authRedirectUri: process.env.AUTH_REDIRECT_URI ?? '',
  // WHO MAY SIGN IN. Comma-separated emails, case-insensitive. This is the only thing
  // standing between a public URL and anyone with a Google account, so an EMPTY list
  // means nobody gets in — never "everybody". Env rather than a file so the roster
  // changes without a commit or a rebuild.
  authAllowedEmails: (process.env.AUTH_ALLOWED_EMAILS ?? '')
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean),
  // WHO KEEPS THE HOST-REACHING TOOLS (shell, dispatch_coding_task, the PROJECTS_ROOT
  // readers). A subset of AUTH_ALLOWED_EMAILS: signing in and being trusted with
  // arbitrary code execution on this machine are two different statements, and until
  // now there was only one place to make both. Unset is resolved in
  // `src/capabilities.ts` — deliberately *not* here, because the default depends on
  // how many people the allowlist has.
  authOperatorEmails: (process.env.AUTH_OPERATOR_EMAILS ?? '')
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean),
  // HMAC key for the access JWT and the transient OAuth state cookie. Required when
  // auth is on; the server refuses to start without it rather than inventing one,
  // because a per-boot random key silently logs everyone out on every restart.
  authJwtSecret: process.env.AUTH_JWT_SECRET ?? '',
  // Access tokens are short by design — they are the thing held in browser memory and
  // replayed on every call, and there is no way to revoke one before it expires.
  authAccessTtlSec: Number(process.env.AUTH_ACCESS_TTL_SEC ?? 900),
  // Refresh tokens are long, single-use and rotating; the store can revoke them.
  authRefreshTtlDays: Number(process.env.AUTH_REFRESH_TTL_DAYS ?? 30),
  // The refresh cookie's Secure flag. Default on; only turn it off for plain-http
  // local testing, where a browser would otherwise drop the cookie silently.
  authCookieSecure: process.env.AUTH_COOKIE_SECURE !== 'false',
  // Where the browser lands after a successful sign-in. Empty = '/' on the same host,
  // which is right for the monolith deploy; set it when the UI is deployed separately.
  authSuccessRedirect: process.env.AUTH_SUCCESS_REDIRECT ?? '',

  // How many times the OpenAI SDK retries a 429/5xx/connection failure before giving
  // up. The SDK's own default is 2 and it already honours retry-after — this only
  // makes it tunable. It does NOT cover a gateway that reports upstream failures as
  // HTTP 200 with an error body; see ensureUsable() in llm.ts for that one.
  llmMaxRetries: Number(process.env.LLM_MAX_RETRIES ?? 2),

  // --- OpenRouter upstream routing ---
  // OpenRouter picks which upstream serves each request, and they are NOT equivalent.
  // Measured on minimax/minimax-m3 with one 1440x900 image (2026-08):
  //   DeepInfra  719 prompt tokens, $0.000104, image re-sends hit the cache (cached 128 → 640)
  //   CoreWeave  719 prompt tokens, $0.000181
  //   Novita   1,882 prompt tokens, $0.000546
  //   Together 1,895 prompt tokens, $0.000557, image NEVER cached — 4 identical sends cost 5.3x DeepInfra
  // Same image, same model: a 2.6x token spread and a coin-flip on whether images
  // are cached across the loop's history replay.
  //
  // The pin is **per model**, because which upstreams exist is per model. Entries are
  // comma-separated and either `model:Provider` (scoped) or a bare `Provider` (the
  // default for any model without its own entry). Repeat a model to allow several:
  //   OPENROUTER_PROVIDER_ONLY=minimax/minimax-m3:DeepInfra,minimax/minimax-m3:CoreWeave
  // A global bare pin is what the first version of this setting was, and it 404s every
  // model the provider doesn't serve: DeepInfra serves minimax-m3 but not minimax-m2.5,
  // so pinning it for the vision model killed every agent turn with `404 No allowed
  // providers are available for the selected model`.
  //
  // It stays a hard `only`, not `provider.order` + `allow_fallbacks` — measured on m3,
  // `order: [DeepInfra]` served CoreWeave in 4 of 5 calls, so a preference is not a pin.
  // The model is matched against the string this repo *sends*, not the resolved variant
  // OpenRouter reports back (we send `minimax/minimax-m2.5`, its 404 named
  // `minimax/minimax-m2.5-20260211`). Empty = let OpenRouter choose, and accept the
  // variance. Ignored for non-OpenRouter endpoints.
  openrouterProviderOnly: parseProviderPins(process.env.OPENROUTER_PROVIDER_ONLY ?? ''),

  // Stream the orchestrator's replies so the UI renders text as it is produced.
  // Only the agent loop streams; triage / compaction / the room moderator are small
  // JSON calls where streaming buys nothing. false = the old blocking behaviour.
  enableStreaming: process.env.ENABLE_STREAMING !== 'false',

  // --- Vision ---
  // Model used to turn a pasted image into text before it enters the loop (src/vision.ts).
  // Must accept image input — OPENAI_MODEL usually does not: minimax-m2.5 and m2.7 are
  // text-only, m3 takes image+video. Empty = the paste-an-image feature self-disables.
  visionModel: process.env.VISION_MODEL ?? '',

  // --- Agent loop limits ---
  // Default ceiling on tool-calling iterations per turn. This is only the *default*:
  // triage (below) and any caller of runTurn may override it per turn, which is the
  // whole point — a lookup and a multi-file refactor should not share one limit.
  maxIterations: Number(process.env.MAX_ITERATIONS ?? 20),

  // --- Task triage ---
  // One cheap LLM call at intake classifies the request easy | medium | hard, and the
  // matching profile picks the model + loop limits for the turn (src/triage.ts).
  // Costs one extra call per top-level turn; ENABLE_TRIAGE=false skips it entirely.
  enableTriage: process.env.ENABLE_TRIAGE !== 'false',
  // Model that does the classifying. '' = OPENAI_MODEL. Point this at something cheap.
  triageModel: process.env.TRIAGE_MODEL ?? '',
  // Per-tier orchestrator model. '' = leave whatever the role/config already chose, so
  // triage still tunes the loop limits without silently overriding a pinned role.model.
  triageModelEasy: process.env.TRIAGE_MODEL_EASY ?? '',
  triageModelMedium: process.env.TRIAGE_MODEL_MEDIUM ?? '',
  triageModelHard: process.env.TRIAGE_MODEL_HARD ?? '',

  // --- Room channels ---
  // How many speaking rounds ONE user message may trigger. 1 = the original
  // behaviour (moderator picks, each picked member speaks once, done). Above 1 the
  // moderator is asked again after every round — "does anyone still need to speak?"
  // — so members who were named by a colleague get to answer without the user having
  // to prod them. This is the room's cost ceiling: worst case is
  // 3 + (rounds-1) x 2 full turns plus one moderator call per round.
  roomMaxRounds: Number(process.env.ROOM_MAX_ROUNDS ?? 3),
  // Let the moderator pull a role that is NOT in the room into it when the discussion
  // needs them (it is then added to participants for good, like a manual drag-in).
  // false = it may only ever pick from who is already in the room.
  roomAutoInvite: process.env.ROOM_AUTO_INVITE !== 'false',

  // --- History compaction ---
  // Fraction of the context window at which the loop replaces its oldest messages
  // with a summary. 0 disables compaction entirely (the pre-compaction behaviour:
  // the meter warns, nothing acts). Only fires when the window size is known.
  compactAtPct: Number(process.env.COMPACT_AT_PCT ?? 0.7),
  // Model that writes the summary. '' = OPENAI_MODEL. Cheap is fine here.
  compactModel: process.env.COMPACT_MODEL ?? '',

  // --- Context meter ---
  // Total context window of OPENAI_MODEL, in tokens. 0 = resolve it automatically
  // (OpenRouter's public model catalog, else a built-in table). Set this when the
  // endpoint is neither (a self-hosted or proxied OpenAI-compatible server).
  modelContextTokens: Number(process.env.MODEL_CONTEXT_TOKENS ?? 0),

  // Coding-agent dispatch (the swappable sub-harness for heavy coding tasks).
  // claude = Claude Code; opencode = opencode (point at OpenRouter via OPENCODE_MODEL).
  codingAgent: (process.env.CODING_AGENT ?? 'claude') as 'claude' | 'opencode' | 'codex' | 'pi',
  codingAgentTimeoutMs: Number(process.env.CODING_AGENT_TIMEOUT_MS ?? 600000),
  claudeBin: process.env.CLAUDE_BIN ?? 'claude',
  claudeModel: process.env.CLAUDE_MODEL ?? '', // '' = harness default
  // Headless harness has no TTY to answer permission prompts; allow it to act.
  // Self-use only. Set CLAUDE_YOLO=false to require a permissioned setup instead.
  claudeYolo: process.env.CLAUDE_YOLO !== 'false',
  opencodeBin: process.env.OPENCODE_BIN ?? 'opencode',
  opencodeModel: process.env.OPENCODE_MODEL ?? 'openrouter/anthropic/claude-3.5-sonnet',
  // OpenRouter's key, for the harnesses that spawn a CLI of their own (`opencode`, `pi`).
  // Falls back to `OPENAI_API_KEY` when `OPENAI_BASE_URL` already points at OpenRouter,
  // because on this stack that *is* the OpenRouter key — and requiring it to be spelled
  // out under a second name is exactly how a `sk-or-…` key ended up being offered to
  // api.openai.com. Measured against pi 0.84.4: with no OpenRouter credential in the
  // environment, `--provider openrouter` is **silently ignored** — pi falls through to
  // its default provider (`openai`, `gpt-5.5`), picks up `OPENAI_API_KEY`, and reports
  // `401 Incorrect API key provided: sk-or-v1…` while still exiting 0.
  openrouterApiKey:
    process.env.OPENROUTER_API_KEY ||
    (/openrouter\.ai/i.test(process.env.OPENAI_BASE_URL ?? '') ? (process.env.OPENAI_API_KEY ?? '') : ''),
  // Codex CLI (the QA role's harness — separate account from engineering's Claude).
  // Defaults stay on the plain-stdout path so any CLI version works; CODEX_JSON=true opts
  // into the JSONL stream, which is the only way token counts reach the usage ledger.
  codexBin: process.env.CODEX_BIN ?? 'codex',
  codexModel: process.env.CODEX_MODEL ?? '', // '' = harness default
  // codex's sandbox policy: read-only | workspace-write | danger-full-access.
  // 'workspace-write' lets it edit the repo it was pointed at without the blanket
  // --dangerously-bypass-approvals-and-sandbox escape hatch.
  codexSandbox: process.env.CODEX_SANDBOX ?? 'workspace-write',
  // codex refuses to run outside a git repo unless told otherwise. Left off by default so
  // a dispatch that landed in the wrong directory fails loudly instead of editing it.
  codexSkipGitCheck: process.env.CODEX_SKIP_GIT_CHECK === 'true',
  codexJson: process.env.CODEX_JSON === 'true',
  // pi CLI (`@earendil-works/pi-coding-agent`) — the same engine `src/llm.ts` runs on,
  // wearing its own harness. Its NDJSON is the richest of the four: per-turn token counts
  // *and* the provider's own cost, so a pi dispatch is the only one whose ledger entry is
  // as complete as an orchestrator call's.
  piBin: process.env.PI_BIN ?? 'pi',
  // pi wants provider and model separately, unlike opencode's single `provider/model`.
  piProvider: process.env.PI_PROVIDER ?? 'openrouter',
  piModel: process.env.PI_MODEL ?? '', // '' = pi's own default
  // Its key. Empty falls through to whatever env var the provider already reads
  // (OPENROUTER_API_KEY for the default provider), which is how the other harnesses work.
  piApiKey: process.env.PI_API_KEY ?? '',

  // Shell sandbox: host (dev only) | docker | e2b
  shellBackend: (process.env.SHELL_BACKEND ?? 'host') as 'host' | 'docker' | 'e2b',
  shellTimeoutMs: Number(process.env.SHELL_TIMEOUT_MS ?? 15000),
  sandboxImage: process.env.SANDBOX_IMAGE ?? 'node:22-alpine',
  sandboxNetwork: process.env.SANDBOX_NETWORK ?? 'none', // 'none' blocks curl; 'bridge' allows outbound
  sandboxMemory: process.env.SANDBOX_MEMORY ?? '512m',
  sandboxCpus: Number(process.env.SANDBOX_CPUS ?? 1),
  e2bApiKey: process.env.E2B_API_KEY ?? '',

  // E2E acceptance probe (`smoke_check`). A strict ALLOWLIST of origins the tool may call —
  // the opposite posture to browse's blocklist, and deliberately so: acceptance targets are
  // your own localhost/staging deploys, which is exactly what browse's SSRF guard blocks.
  // Naming the reachable origins keeps that narrow instead of reopening the private network.
  // Empty (default) = the tool self-disables.
  e2eAllowedOrigins: (process.env.E2E_ALLOWED_ORIGINS ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean),
  e2eTimeoutMs: Number(process.env.E2E_TIMEOUT_MS ?? 15000),

  // Browser tool (local headless Playwright)
  allowBrowser: process.env.ALLOW_BROWSER === 'true',
  browserHeadless: process.env.BROWSER_HEADLESS !== 'false',
  browserTimeoutMs: Number(process.env.BROWSER_TIMEOUT_MS ?? 30000),

  // Threads trend scraping via EnsembleData's unofficial API (free tier: 50 units/day).
  // Get a token at https://ensembledata.com (top-left of the dashboard). Tool self-disables when unset.
  ensembledataToken: process.env.ENSEMBLEDATA_TOKEN ?? '',
  ensembledataBaseUrl: process.env.ENSEMBLEDATA_BASE_URL ?? 'https://ensembledata.com/apis',
  // Default Threads data backend: 'ensembledata' (metered API) | 'browser' (free headless scrape).
  // A role can override this; on quota exhaustion we auto-fall back to browser when THREADS_FALLBACK
  // is on and ALLOW_BROWSER=true.
  threadsSource: process.env.THREADS_SOURCE ?? 'ensembledata',
  threadsFallback: process.env.THREADS_FALLBACK !== 'false',

  // Task flow backend: 'local' (files-as-truth under the workspace) | 'erp' (yerp's
  // todo + outcome). Deliberately has **no** fallback, unlike THREADS_FALLBACK: a
  // failed read there just costs you fresher data, whereas silently writing a task to
  // local files when the configured ERP is unreachable splits your tasks across two
  // stores and hides them from the UI you expected to find them in.
  taskStore: process.env.TASK_STORE ?? 'local',
  // How many past-task feedback notes to inject. Small on purpose: this is a recency
  // heuristic standing in for relevance, and a long list of accumulated corrections
  // contradicts itself and makes the assistant worse, not better. 0 disables it.
  taskFeedbackLimit: Number(process.env.TASK_FEEDBACK_LIMIT ?? 5),

  // Web Push. Self-disabling like the auth gate: no keys → no notifications and no
  // error, because a machine without a public HTTPS origin cannot register a service
  // worker anyway and would only produce noise. Generate a pair with:
  //   node -e "console.log(require('web-push').generateVAPIDKeys())"
  vapidPublicKey: process.env.VAPID_PUBLIC_KEY ?? '',
  vapidPrivateKey: process.env.VAPID_PRIVATE_KEY ?? '',
  // Must be a mailto: or https: URL — push services reject anything else, and some
  // of them use it to reach you when your sends start failing.
  vapidSubject: process.env.VAPID_SUBJECT ?? 'mailto:noreply@example.com',

  // Voice transcription (separate from the chat LLM — OPENAI_BASE_URL/OpenRouter
  // does not serve /audio/transcriptions). Powers the web UI mic fallback.
  voiceApiUrl: process.env.VOICE_API_URL ?? 'https://api.openai.com/v1',
  voiceApiKey: process.env.VOICE_API_KEY ?? '',
  voiceModel: process.env.VOICE_MODEL ?? 'whisper-1',

  // eai-erp backend (報價/專案 ERP). Quote tools self-disable when EAIERP_BASE_URL is unset.
  // Machine auth uses a shared secret sent as the X-Service-Token header (SERVICE_TOKEN on the backend).
  eaiErpBaseUrl: process.env.EAIERP_BASE_URL ?? '',
  eaiErpServiceToken: process.env.EAIERP_SERVICE_TOKEN ?? '',
  // Software-project (swpm) tools authenticate with their OWN service token, mapped
  // server-side to the AGENT_SWPM role (swpm.read/write only). Keeping it separate from
  // the quote token means neither agent's token can reach the other's module.
  // Unset = the swpm tools self-disable.
  eaiErpSwpmToken: process.env.EAIERP_SWPM_TOKEN ?? '',
  // Todo/outcome tools authenticate with a THIRD service token → the AGENT_TODO role
  // (todo.read/write only). Same reasoning as swpm: one module, one machine identity, so a
  // leaked token cannot reach quotes or software projects. Unset = the todo tools self-disable.
  eaiErpTodoToken: process.env.EAIERP_TODO_TOKEN ?? '',

  // GEO diagnosis (Generative Engine Optimization). A deliverable job: probes AI
  // engines with a fixed vertical question set and reports how they portray a
  // company. Data files are files-as-truth under knowledge/geo/ (cwd-relative).
  geoEnginesFile: process.env.GEO_ENGINES_FILE ?? './knowledge/geo/engines.json',
  geoQuestionsFile: process.env.GEO_QUESTIONS_FILE ?? './knowledge/geo/questions.zh-tw.json',
  geoProfileFile: process.env.GEO_PROFILE_FILE ?? './knowledge/geo/eai-profile.md',
  // Judge/synthesis model (cheap, JSON output). '' = fall back to OPENAI_MODEL.
  geoJudgeModel: process.env.GEO_JUDGE_MODEL ?? '',
};
