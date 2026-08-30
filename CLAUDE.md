# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

> **本專案有 knowledge graph**：回答問題前先讀 `../.kg/index.md` 的路由表，再決定要不要掃檔案。
> 它以**程式碼**為準重寫過一次，與本檔矛盾時先懷疑本檔（已知落差見 `.kg` 的「文件單一事實來源優先序」）。

## Repo layout (star-map-y)

This is the **backend** of `star-map-y`, three sibling repos under one parent directory (the parent is *not* a git repo; each child is its own):

```
star-map-y/
  yagent-backend/   ← you are here (agent gateway, loop, tools, roles, knowledge)
  yagent-web/       ← the Vite + React UI, formerly yagent's web/ subdirectory
  workadventure/    ← upstream WorkAdventure clone (the game world shell)
```

Consequence of the split: anything that used to cross into `web/` now crosses into `../yagent-web/` — `package.json`'s `web:dev`/`web:build` scripts and `WEB_DIST` in `src/channels/web.ts`. Keep those in sync if the folders are ever renamed.

Derived from `yagent` (an OpenClaw-in-miniature demo built for a COSCUP 2026 talk) by copy, not fork — no shared git history. The goal here is different: turn the agent roster into a **network** and gamify it, with WorkAdventure as the world. The original design principle still holds and is worth keeping: every module maps 1:1 to one concept (Gateway, Agent Loop, Tools, Memory, Skills, Plugins, Channels), so keep modules small, single-purpose, readable — clarity over cleverness.

## Commands

```bash
npm install
npm run dev:cli   # CLI REPL — no Discord/token plumbing, the fastest dev loop
npm run dev       # tsx watch on src/index.ts; starts Discord if DISCORD_TOKEN is set
npm run dev:web   # tsx watch + --web flag: starts the REST/WS API on WEB_PORT (no web dev server)
npm run dev:all   # backend (dev:web) + Vite dev server for ../yagent-web, concurrently
npm run build     # tsc → dist/
npm start         # node dist/index.js --web (run build first)

# Web UI (in ../yagent-web)
npm --prefix ../yagent-web run dev    # Vite dev server on :3000 (talks to backend via VITE_API_BASE)
npm run web:build                     # tsc --noEmit && vite build → ../yagent-web/dist, served by the backend in prod
```

```bash
npm test              # vitest — 84 tests, ~4s, no network and no tokens spent
npm run test:watch    # vitest in watch mode
npm run test:types    # tsc --noEmit over src/ *and* tests/
npm run test:api:setup  # once: create tests/api/.venv and install pytest
npm run test:api      # pytest — boots a real backend, drives it over HTTP + WS
npm run test:all      # all three
```

**Two test layers** (see `tests/README.md`):

- **vitest** (`tests/unit`, `tests/integration`) drives the loop in-process against a fake
  OpenAI-compatible HTTP endpoint (`tests/fakes/openai-server.ts`), not a module mock — the
  fake pins the *wire contract*, which is what must survive `src/llm.ts` being reimplemented.
  It records every request body, so a test can assert on what was sent. That bet paid off:
  the whole of `tests/integration/` passed unchanged through the pi swap.
- **pytest** (`tests/api`) boots `tsx src/index.ts --web` on a throwaway workspace and asserts
  the REST + WebSocket surface `../yagent-web` consumes. A failure here means a browser breaks.

Isolation matters because `src/config.ts` freezes `process.env` at import: `tests/setup.ts`
runs first, points `DOTENV_CONFIG_PATH` at a near-empty `tests/.env.test` (so the developer's
real `.env` — keys, `ALLOW_SHELL`, ERP tokens — never leaks into a run), and gives each test
file its own `WORKSPACE_DIR`. A test that needs different config calls `loadStack({...})`,
which resets the module registry and hands back the *matching* `bus`/`runTurn` instances.

There is still **no linter or formatter** configured (here or in `../yagent-web`).
`npm run build` (tsc with `strict: true`) remains the type check;
`npm --prefix ../yagent-web run build` is the frontend equivalent. Neither replaces actually
running the thing — see the acceptance list in `DESIGN-new-core-pi.md` §8.

Channel selection (`src/index.ts`): CLI starts if `--cli` is passed, or there's no `DISCORD_TOKEN` and stdin is a real TTY (so headless deploys don't block on a `you:` prompt). Discord starts whenever `DISCORD_TOKEN` is set. The web channel starts if `ENABLE_WEB=true` or `--web` is passed. All can run at once — each is just another `Channel` pushed onto the same `channels[]` array and wired to the same agent.

## Module conventions

- **ESM + NodeNext.** All relative imports must use the `.js` extension even though the source is `.ts` (e.g. `import { config } from './config.js'`). This is required by `module: node16` — omitting it breaks the build.
- **Config is centralized** in `src/config.ts` (env via `dotenv`). Read config from there; don't touch `process.env` elsewhere.
- **`src/llm.ts` is the single swap point**, and as of `new-core/pi` the engine underneath it is [`@earendil-works/pi-ai`](https://github.com/earendil-works/pi) (version **pinned**, not `^` — it is pre-1.0). `OPENAI_API_KEY` + `OPENAI_BASE_URL` still point at any OpenAI-compatible endpoint; the provider is registered by hand in `src/llm/providers.ts` rather than taken from pi's catalog, which is what keeps that contract and what makes adding Azure / Bedrock / llama.cpp another `registerEndpoint()` call (deferred — see the note at the end of this file). **Messages and tools stay OpenAI-shaped everywhere above `llm.ts`** — `.sessions/*.json`, `agent.ts`'s `messages[]`, all 32 tools' JSON Schema — so the swap needed no data migration and no tool changes; the translation is `src/llm/adapters.ts`. `complete()` and `completeStreaming()` return a normalized `LlmResult` (`res.message`, `res.usage.inputTokens`), **not** a raw `ChatCompletion`. See `DESIGN-new-core-pi.md` and `HANDOFF-2026-08-29-pi.md`. Voice transcription (`src/voice.ts`) is a *separate* OpenAI client/config (`VOICE_API_*`), because `OPENAI_BASE_URL` may point at a chat-only provider that doesn't serve `/audio/transcriptions`.
  - **Every call streams now**, whether or not `ENABLE_STREAMING` is on — pi is stream-first, so a non-streaming completion is just a stream consumed to the end. `ENABLE_STREAMING` controls only whether `llm:delta` events are emitted. A fake endpoint that ignores the `stream` flag will therefore break every test that uses it.
  - **`src/llm/sniff.ts`** recovers the two non-standard OpenRouter fields pi's parser discards — the serving `provider` (upstream) and `usage.cost` — by tee-ing the response body. Without it the ledger loses both its only explanation for a bill that moves and its only cache-aware cost figure.

## Architecture: the agent loop

`createAgent(registry, channel)` in `src/agent.ts` is the heart of the system. Per incoming message it:

1. Acquires a per-session lock (`withSessionLock`), so concurrent turns for the same session serialize.
2. Builds a fresh system prompt each turn (`buildSystemPrompt`) = persona + current memory + skill name/description list + workspace path.
3. **Triages the task** (`src/triage.ts`) — see below — which sets this turn's model, iteration cap and shell timeout.
4. Assembles `[system, ...history, user]` and runs a tool-calling loop (cap from triage): call LLM → if `tool_calls`, run each via `ToolRegistry.run` and append `role: 'tool'` results → repeat; otherwise the text reply ends the loop.
5. Persists history (minus the system prompt) **in a `finally`**, so a turn that dies mid-flight still leaves an inspectable transcript.
6. Throughout, emits structured `AgentEvent`s (`turn:start`, `triage:result`, `llm:delta`, `llm:response`, `tool:call`, `tool:result`, `context:update`, `context:compact`, `turn:end`) on the global `bus` (`src/events.ts`). The web channel fans these out over WebSocket so the UI can render the workflow live; the CLI/Discord channels ignore the bus and rely on `sendReply`.

Key implication: the system prompt is regenerated every turn, so updated memory/skills take effect immediately. A failed turn (bad API key, network, tool crash) is caught in `agent.ts` and surfaced as `[agent error] ...` text rather than crashing the gateway/channel.

### Task triage (`src/triage.ts`)

One cheap `complete()` call before the loop classifies the request `easy | medium | hard` (JSON out, metered, falls back to `medium` on any failure — same shape as the room moderator). The tier then sets **model, `maxIterations`, and `shellTimeoutMs`** for the turn. Two deliberate properties:

- **`medium` resolves to the configured defaults**, so a medium turn — and every turn when `ENABLE_TRIAGE=false` — behaves exactly as it did before triage existed. Only `easy` (5 iterations) and `hard` (2× `MAX_ITERATIONS`, 300s shell) change anything.
- **Tier models default to `''`**, meaning "don't override". Turning triage on tunes the loop's limits without silently moving a role's spend to a different endpoint; set `TRIAGE_MODEL_HARD` to opt into escalation.

Skipped when `depth > 0` (the caller already scoped the subtask) and when a caller passes `triage: false` — rooms do, because the moderator already routed that utterance. Precedence for every setting: explicit `RunTurnOptions` override → triage tier → `role.model` → global config.

### Context meter + compaction (`src/context/`)

The meter answers "how full is the window?" with **no tokenizer and no estimate**: the response's input-token count *is* how much context the last call consumed, counted by the provider that billed it. The denominator is `MODEL_CONTEXT_TOKENS` → pi's model catalogs (`llm/providers.ts`, which is also what `LlmResult.contextWindow` carries); unknown stays undefined and the UI shows tokens without a bar. ⚠️ The catalogs are frozen at the pinned pi version, so a model newer than it reads as unknown until pi is bumped — `MODEL_CONTEXT_TOKENS` is the fix. `window.ts` now only *persists* the reading, to `WORKSPACE_DIR/.context/<key>.json`, alongside the `context:update` event.

`compact.ts` is the half that *acts*. At the top of an iteration — the only point where the history is guaranteed consistent, i.e. every `tool_call` already answered — if the last call's input tokens over `contextWindow` exceed `COMPACT_AT_PCT` (default 0.7) the oldest stretch is replaced by one summary message. **The reading is seeded from `.context/<key>.json` at the start of every turn**, and that is load-bearing rather than an optimisation: it used to be a per-turn local starting `undefined`, so iteration 1 could never trigger — and a turn that answers without calling a tool has no iteration 2. A session that grew the way chats actually grow, one short turn at a time, therefore never compacted at all and simply died when the provider refused. The window is only carried across a turn when the model is unchanged, since the denominator is model-specific. The cut point is never arbitrary: `safeSplitIndex` only cuts immediately before a `user` or `assistant` message, because a `tool` message in first position would have lost the assistant that issued its call. Measured: 43 messages → 15, keeping paths, failed approaches and what's unfinished.

### Pasted images (`src/vision.ts`)

The same move `voice.ts` makes for audio: convert at the door. `POST /api/describe` turns an image into text *before* it enters the loop, so `IncomingMessage.text`, `RunTurnOptions`, session storage, compaction's renderer and the web store all stay string-shaped. Gated on `VISION_MODEL` (must be image-capable — `minimax-m2.5`/`m2.7` are text-only, `m3` takes image+video), metered like any other call.

The cost of *not* doing it this way is the reason: threading multimodal content parts through those five layers buys exactly one thing — follow-up questions about the same image — and drags in base64 in `.sessions/` (re-read and re-written every turn) plus a landmine in `compact.ts`, whose non-string fallback would `JSON.stringify` a data URL straight into the summariser prompt. Do that work when someone actually needs to ask a second question about a screenshot.

### Loop hardening

- **`llm.ts` guards the response *shape*.** The SDK already retries 429/5xx and honours `retry-after` (`LLM_MAX_RETRIES` tunes the count) — what it can't see is OpenRouter reporting an upstream failure as **HTTP 200 with an `error` body and no `choices`**. `ensureUsable()` turns that into a real error instead of a bare `TypeError`.
- **Malformed tool arguments are recoverable.** Argument JSON is parsed once per call; a parse failure becomes that call's tool result so the model can retry, matching `ToolRegistry.run`'s existing errors-as-strings contract.
- **`ToolRegistry.run` caps every result** at 20k chars. Per-tool caps existed only where someone remembered (`shell`, `browse`, `projectFiles`); `read_file` and every ERP tool had none, and an oversized result is re-sent and re-billed on every remaining iteration.
- **`budgetGate` runs every iteration**, not just once per turn — a `hard` task now gets twice the iterations, which is exactly the shape that burns through a cap mid-turn.
- **Read-only tool batches run in parallel** (`Promise.all`); anything else stays sequential. The shell sandbox is keyed by `sessionKey` and reused, `write_file` can collide on a path, and `dispatch_coding_task` / `delegate_to_role` each run a whole metered turn on a *derived* sub-session key — none of that is safe concurrently.
- **Streaming** (`completeStreaming`, `ENABLE_STREAMING`) reassembles chunks into the same `ChatCompletion` shape, so history/metering/the meter are unchanged. Tool calls are accumulated by `index` (the only field on every fragment), and `stream_options.include_usage` is mandatory — without it the ledger and the meter both go blind.
- **Pin the OpenRouter upstream** (`OPENROUTER_PROVIDER_ONLY`). OpenRouter picks an upstream per request and they are **not** equivalent. Measured 2026-08, `minimax/minimax-m3`, one 1440×900 image: DeepInfra 719 prompt tokens / $0.000104 and image re-sends hit the cache (`cached` 128 → 640); Together 1,895 tokens / $0.000557 and the image is **never** cached, so a turn that replays it across iterations re-bills it in full — four identical sends cost 5.3× DeepInfra. Unpinned, the bill moves 2.6× for reasons nothing in this repo can explain. The serving upstream is now recorded per ledger entry (`UsageEntry.upstream`) so this stays diagnosable.
  Related measurement: image tokens are a function of *resolution, clamped* — 400×250 ≈ 141 tokens, 800×500 ≈ 537, and 1440×900 and 2880×1800 are **identical** (≈555) because the upstream downscales. A retina screenshot costs the same as a 1440×900 one and only wastes upload and disk, which is why the web client downscales to 1024px on the long edge before sending.
- **Cost comes from the provider when it reports one** (`resolveLlmCost`). Measured on this stack: a turn reported 9,480 input tokens of which **9,280 were cached**, so the price table overstated that call ~8×. `cachedInputTokens` is recorded per entry.

## State & persistence (files-as-truth)

All runtime state lives under `WORKSPACE_DIR` (default `./workspace`, gitignored), and — for
everything that belongs to a person — **under an owner directory inside it**:

- **Sessions**: `.sessions/{ownerSub}/{sessionKey}.json` — full message history (`src/session.ts`).
- **Memory**: `.memory/{ownerSub}/{sessionKey}.md` — markdown the agent overwrites via the `save_memory` tool; injected into the system prompt each turn (`src/memory/memory.ts`).
- Same shape for `.context/`, `.rooms/`, `.tasks/`, `.push/`.

**Two boundaries, not one.** `Owner` (`src/owner.ts`) is *who*; `sessionKey` is *which
conversation of theirs*. Keys are only unique within an owner — everybody has a `cli` and a
`room:main` — so anything that compares keys across people (the abort registry, the
coding-harness process table) has to carry the owner too, or one person's 停止 stops another's.

`ownedDir(store, owner, …)` builds every one of these paths, and the isolation is the **path,
not a check**: a handler that forgets to compare owners still cannot read someone else's file,
because the path does not lead there. It also keeps the lossy `normalizeSessionKey`
(`[^a-zA-Z0-9_-]` → `_`) off the security boundary — the owner is a directory, the key is just a
filename inside it, so a client may send any key it likes. The owner segment is **validated, not
sanitized**, because sanitizing is lossy and two subs that collapse to the same directory would
silently share state.

`Owner.sub` is `AuthUser.sub` (Google's stable id, not the email — emails get reassigned), or
`solo` when auth is off. CLI and Discord have no signed-in user and are therefore **always**
`solo`; a signed-in web user is a different owner with different files.

`src/migrate.ts` moves a pre-existing flat workspace into this layout once, at startup.

> **Multi-user status**: data isolation is done (per-owner stores, a per-owner tool
> workspace, an owner-filtered WebSocket fan-out, per-owner abort, `ownerSub` on every
> `UsageEntry` and `AgentEvent`). **`owner` is required, not optional**, on
> `RunTurnOptions`, `ToolContext` and `IncomingMessage` — it was optional-with-a-default,
> and `delegate_to_role` simply never passed it, so every delegated sub-turn persisted as
> `solo` and two users' delegated turns shared one directory while tsc and 168 tests stayed
> green. Channels with no sign-in (CLI, Discord) now state `SOLO_OWNER` themselves.
>
> **Execution isolation is per-capability, not per-credential.** The three things that reach
> past a workspace — `shell` on the `host` backend, `PROJECTS_ROOT`, `dispatch_coding_task` —
> cannot be isolated by a path, so `src/capabilities.ts` restricts them to **operators**
> (`AUTH_OPERATOR_EMAILS`; unset resolves to the lone allowed email, or to *nobody* once the
> allowlist has two — never to everybody). Non-operators sign in normally and never see those
> tools, and `/api/files` drops the projects root for them too. `src/startupGuard.ts` now
> refuses to boot on **two or more operators** with any of them on, not on two allowed
> emails — so a second person no longer costs the operator their own tools.
>
> **`shell` is conditional, and that is the useful part**: `restrictedTools()` hands it back
> when `SHELL_BACKEND` is not `host`, because the docker sandbox is keyed `<ownerSub>.<sessionKey>`,
> mounts only that owner's workspace, drops all caps and receives **no environment** — verified
> two-up against a real daemon (HANDOFF-2026-08-30-multiuser.md §5.1). So giving a second person
> a shell needs a config change, not the undesigned per-user-credentials work. What a guest still
> cannot have is `dispatch_coding_task` (spends the operator's subscription) and `PROJECTS_ROOT`
> (the machine's disk) — those two have no per-person form. See `stored_design_multi_user.md` 期 2–4.

## Extension points

- **Tools** (`src/tools/`): implement the `Tool` interface (`name`, `description`, JSON-schema `parameters`, `run(args, ctx)` returning a string). `ToolRegistry.run` catches throws and returns them as `Error: ...` strings — tools surface failures via return value, they don't crash the loop. Register built-ins in `src/index.ts`. File-writing tools must keep paths inside `ctx.workspaceDir` (see the `fullPath.startsWith` guard in `writeFile.ts`).
  - `shell` is gated behind `ALLOW_SHELL=true` and dispatches to a pluggable `Executor` (`src/sandbox/`, selected by `SHELL_BACKEND=host|docker|e2b`). Sandboxes are keyed by `sessionKey` and reused across commands so `cd`/installed packages/files persist within a chat. `host` runs unsandboxed (dev only); `docker` and `e2b` provide real isolation. `getExecutor()` is a singleton with shutdown cleanup (`disposeAll`) on `SIGINT`/`SIGTERM`/`beforeExit`.
  - `list_project_files` / `read_project_file` (`src/tools/projectFiles.ts`) expose a **second guarded root**, `PROJECTS_ROOT`, covering the other repos on this machine — **read-only, no write counterpart**. This mirrors `resolveInKnowledge` rather than pointing `WORKSPACE_DIR` higher, which would widen `write_file`/`shell` too and would relocate `.sessions`/`.memory` along with it. `resolveInProjects` checks containment twice: lexically, then again after `realpath`, so a symlink inside a repo can't read outside the root. Registered only when `PROJECTS_ROOT` is set. Changing another repo still goes exclusively through `dispatch_coding_task`.
  - `browse` is gated behind `ALLOW_BROWSER=true` and uses a shared headless Playwright Chromium (`src/browser/manager.ts`, lazy singleton, same shutdown-cleanup pattern as the sandbox). It has a built-in SSRF guard (`checkUrl` in `browse.ts`) blocking localhost/private-IP/cloud-metadata hosts.
  - `threads_trend` searches public Threads (Meta) posts for a keyword to research trends. The tool is thin; the actual fetching is a **swappable `ThreadsSource`** (`src/threads/`, see the agent-os subsystem below). Registered when *either* source is available (`ENSEMBLEDATA_TOKEN` set **or** `ALLOW_BROWSER=true`). Every call is written to the Monitor log (`src/monitor/threadsLog.ts`).
  - `threads_hot` is topic *discovery* (vs `threads_trend`'s single-keyword drill-down): Threads has no trending API, so it fans out searches over a seed keyword pool (`roles/seeds.json`, `seeds` arg overrides, read fresh per call) and mines rising terms in code (`src/threads/mine.ts`: hashtags + CJK 2–6-char n-grams + latin tokens; copypasta near-dup collapse, stopword/boundary-char/numeral-measure filters, seed-spread + 14-day freshness gates, df×log-engagement×recency×length/hashtag scoring, post-set-diversity selection so one template family takes one slot). Same registration condition + Monitor logging as `threads_trend` (one line per seed, keyword `hot:<seed>`). On the metered backend a fan-out costs 1 unit per seed, so when browser fallback is allowed the whole scan routes to `browser`. Used by `trend-analyst` with the `trend-hunting` skill (discover → drill down → ranked keyword report with app-opportunity angles).- **Skills** (prompt-based, `skills/<dir>/SKILL.md`): the loader parses **line 1 as the name and line 2 as the description** (after stripping leading `#`). Each role sees its own skills (`role.skills`) — or all if unset — listed in the system prompt; the full body is loaded on demand via the `load_skill` tool. Adding a skill is pure file creation — no code change.
- **Knowledge** (L2 doc library, `knowledge/<area>/*.md`): files-as-truth, on-demand retrieval (no vector store, no fine-tuning). `knowledge/INDEX.md` is injected into every system prompt as an always-on map (progressive disclosure); `search_knowledge` (grep-style) and `read_doc` pull full docs on demand, both path-guarded to `knowledge/` via `resolveInKnowledge` (`src/knowledge/loader.ts`, mirrors `resolveInWorkspace`). A role binds reference docs via `role.knowledge` (paths relative to `knowledge/`), surfaced as "your reference docs". Adding/editing knowledge is pure file creation.
- **Plugins** (code-based, `plugins/<dir>/index.ts`): `export default { name, init(ctx) }`. `init` receives a `PluginContext` to `registerTool`/`registerChannel`. Loaded at startup by `src/plugins/loader.ts`; failures are swallowed so one bad plugin can't take down the gateway.

## Auth (`src/auth/`) — the gate in front of `/ws` and `/api/*`

Google sign-in, JWT access token, rotating refresh token. **A gate, not a tenancy model**:
everyone who gets in still shares one workspace (same sessions, rooms, ledger). What it
adds is "who may reach it at all", which is what was missing while a public URL answered
`/ws` and `/api/dispatch` to anyone.

- **Self-disabling.** No `AUTH_GOOGLE_CLIENT_ID` → the server behaves exactly as before,
  and the whole pre-auth pytest suite still passes against it. That default fails *open*,
  so `start()` prints `[auth] DISABLED — …open to anyone who can reach this port`, and a
  **half**-configured gate (two of the three secrets) is a startup error — someone who set
  two variables believes the door is locked.
- **`AUTH_ALLOWED_EMAILS` (env, comma-separated) is the entire access-control model**, and
  an **empty list admits nobody**. The tempting reading — nothing configured, so let
  everyone in — turns a missing env var into an open public URL. It is re-checked on every
  refresh, not just at sign-in, so removing an email takes effect within one access-token
  lifetime instead of waiting a month for the refresh token to lapse.
- **Two tokens, held differently, on purpose.** Access = short HS256 JWT, browser memory
  only, replayed on every call; stateless, so revoking it early is impossible and its TTL
  *is* the revocation delay. Refresh = long, single-use, rotating, HttpOnly cookie scoped
  to `/api/auth`, stored server-side as files-as-truth (`WORKSPACE_DIR/.auth/refresh/`,
  hash only). Both in localStorage would make one XSS a permanent takeover.
- **Rotation buys reuse detection**: a spent token coming back means two parties hold it,
  and there is no way to tell which is the thief — so `rotateRefreshToken` revokes the
  whole **family**, including the live copy. A silent theft becomes a visible logout.
- **The socket is half the gate.** Browsers cannot set headers on a WS handshake, so the
  access token rides in `?token=` and is checked in `verifyClient`, before the upgrade
  completes. Locking only REST would be theatre — a `send` frame starts a real billable
  turn with exactly `/api/dispatch`'s privileges.
- **Guarded by default**: `isPublicApiPath()` is an allowlist of the handful of routes
  sign-in itself needs, so a new endpoint is protected by whoever *doesn't* remember.
- **Frontend** (`../yagent-web/lib/auth.ts`): a `window.fetch` interceptor adds the Bearer
  header and does one refresh + one retry on a 401 — one interception point instead of 21
  call sites across six files, none of which can be forgotten. `credentials: 'include'` on
  the refresh call is load-bearing for a split deploy; so is `WEB_ORIGIN`, because the
  cookie is only offered to a named origin, never to the `'*'` default (reflecting an
  arbitrary origin *with* credentials would let any page call `/api/auth/refresh` with the
  visitor's cookie and read back a working token).

## Channels

A `Channel` (`src/channels/types.ts`) has `name`, `start(onMessage)`, and `sendReply(sessionKey, text)`. `start` wires the channel's events to the agent handler.

- `discord.ts`: tracks the originating `Message` per session to thread replies, chunks output to Discord's ~2000-char limit, and shows a typing indicator while the loop runs.
- `cli.ts`: terminal REPL adapter.
- `web.ts`: serves a small REST API (`/api/sessions`, `/api/sessions/:key`, `/api/sessions/:key/memory`, `/api/transcribe`) plus a `/ws` WebSocket that broadcasts every `AgentEvent` from `bus` to connected browsers. `sendReply` is a no-op here — the UI renders replies from the `turn:end` event instead. In prod it also serves the built `../yagent-web/dist` (with SPA fallback to `index.html`); `WEB_ORIGIN` controls CORS for a separately-deployed frontend.

## Web UI (`../yagent-web`)

A separate **Vite + React 19** + shadcn/ui + Zustand app (own `package.json` and own git repo — a sibling directory, not part of this TS project/build). Paths below are relative to that repo; the old `web/` prefix is gone. The whole app is **client-only** (WebSocket, Web Speech, store view state) — there is no server and no API route. `lib/store.ts` is the Zustand store (`immer` middleware) holding the `apply()` reducer that turns the `AgentEvent` stream into a per-session view model (turns → iterations → tool calls/results); `lib/useAgentSocket.ts` owns the WebSocket connection + auto-reconnect, `lib/useSpeech.ts` wraps the Web Speech API with a server-transcription (`/api/transcribe`) fallback; `lib/types.ts` mirrors the backend event/REST shapes. `App.tsx` is the entry (mounted by `main.tsx` into `index.html`): a **persistent left sidebar** (`components/Sidebar.tsx`) + a main pane that switches on `store.view` (`welcome` ↔ `session` ↔ `settings`, no client router); components live in `components/*.tsx` with shadcn primitives under `components/ui/`. The backend origin comes from `VITE_API_BASE` (inlined at build; `.env.development` → `http://localhost:3001`, `.env.production` → empty = same-origin).

> **It was Next.js 15 with `output: 'export'` until 2026-08-30** — which is Next with essentially everything turned off: the entire codebase used exactly one Next API, the `Metadata` type, to set a `<title>`. The swap bought three things. Build time went from seconds to ~0.5s. The `out/` → `dist/` rename step disappeared, because Vite writes `dist/` directly — which is already where `WEB_DIST` and the Zeabur static deploy look. And `base: './'` makes asset paths **relative**, which is the precondition for ever packaging this as an app shell: absolute `/assets/…` 404s the moment the same bundle is opened from a subpath or a `file://` URL. The directory layout was deliberately left alone (`components/`, `lib/` still at the root, `@` still the project root), so the migration was a build swap rather than a file move. Tailwind stayed on **v3** on purpose — v4 is a breaking, CSS-first config rewrite, and bundling it with this change would have made any visual regression impossible to attribute.

## Game world (`../workadventure`)

An upstream WorkAdventure clone, kept as its own repo with its own history. Nothing is wired to it yet — it is the intended world shell for turning the role roster into a navigable, gamified network. Treat upstream files as upstream: prefer additive integration (maps, a thin bridge to this backend's WS/REST) over edits scattered through its source, so it can still be rebased on upstream.

> Note: yagent's Flutter Android client (`mobile/`) was **not** carried over. If a mobile client is ever needed here, port it fresh from the current protocol — the old one predates the `dispatch:*` / `delegate:*` / `room:*` / `cost:*` / `budget:*` events, `roleId`, and the role/usage/rooms endpoints.

## agent-os layer (built on top of yagent)

This repo doubles as **agent-os**: a trigger/orchestration layer that wraps a *swappable coding harness* and runs a *virtual company* of role-personas, with cost/budget metering. Built in-place on yagent (not a separate copy). Four additive subsystems:

1. **Swappable coding agent** (`src/coding-agent/`) — mirrors the `sandbox/Executor` pattern: one `CodingAgent` interface, backends selected by `CODING_AGENT` env via `getCodingAgent()`.
   - `claude.ts` spawns `claude -p --output-format stream-json` and parses the NDJSON (`assistant` content → events; final `result` → summary/`total_cost_usd`/`usage`). `opencode.ts` spawns `opencode run -m <provider/model>` (point at OpenRouter via `OPENCODE_MODEL` + `OPENROUTER_API_KEY`). `codex.ts` spawns `codex exec` — used by the `qa` role so testing spend sits on a different account from engineering's; it defaults to plain stdout (works on any CLI version) and only reports token usage when `CODEX_JSON=true`. ⚠️ `codex.ts` has **not** been run against a real `codex` binary yet. `pi.ts` spawns `pi -p --mode json` (`@earendil-works/pi-coding-agent`, install it with `npm i -g`) — the same engine `src/llm.ts` runs on, wearing its own harness, and the only one of the four whose stream carries both per-turn token counts *and* the provider's own cost, so its ledger entry is as complete as an orchestrator call's. It **has** been run against the real binary (0.84.4, via OpenRouter): read→edit→read on a real file, plus both failure modes. ⚠️ **pi exits 0 even when the run failed** — an unknown model (400) and a rejected key (401) both exit 0 and report the failure only inside the stream as `stopReason: 'error'`; `pi.ts` keys off that, not the exit code. Its usage is also per *turn*, not per run, so the adapter sums it.
   - The orchestrator delegates via the `dispatch_coding_task` tool (`src/tools/dispatchCoding.ts`): blocks, returns the final diff/summary string to the loop (Tool interface unchanged), and streams progress to the bus as `dispatch:*` events.
   - ⚠️ Claude billing: rides your `claude` OAuth login (subscription) **only if `ANTHROPIC_API_KEY` is unset** — otherwise it silently bills metered API. `CLAUDE_YOLO=true` adds `--dangerously-skip-permissions` for headless autonomy (self-use).

2. **Roles = virtual-company members** (`src/roles/`, data in `roles/roles.json`) — manual switchboard: the user picks a member to talk to. A role = persona (inline `systemPrompt` or referenced `skill`) + optional `model` + `codingAgent` + tool allowlist (`tools`) + owned skills (`skills`) + bound knowledge docs (`knowledge`) + default `actionMode` (`act`/`advise`). All editable from the web settings page (persona stays file-authored). The agent loop is now role-aware: the core is `runTurn(registry, opts)` (`src/agent.ts`) — resolves the role, builds its persona into the system prompt (with its skills, bound knowledge, and the knowledge INDEX), picks its model, filters tools, sets `ctx.roleId`/`ctx.codingAgent`, runs the loop, and **returns the final text**; `handle(sessionKey, text, roleId?, actionMode?)` is just `runTurn` + `channel.sendReply`. Adding a member = editing JSON (no code change). The 13 seed roles are a Traditional-Chinese (繁中) "virtual company" grounded in `knowledge/company/company-plan.md`.
   - **Inter-role delegation** (`delegate_to_role`, `src/tools/delegateRole.ts`): a role can hand a self-contained subtask to *another* member, which runs a full `runTurn` of its own (its persona/model/tools/action-mode all apply) on a derived sub-session `<caller>::<role>`; the delegate's final reply returns to the caller's loop as the tool result (Tool interface unchanged). Bracketed by `delegate:start`/`delegate:end` bus events (UI: `DelegateCard`). Guards: depth-limited (`MAX_DELEGATION_DEPTH`), no self-delegation, unknown-role rejected; budget/usage enforced+metered inside `runTurn` under the *delegate's* role. The **company roster is injected into every system prompt** (`buildSystemPrompt` lists all other members with their role ids) — without it the model can't know valid delegation targets. This is **single-shot task delegation**, distinct from the still-deferred multi-step workflow node-graph designer.

3. **Cost/budget metering** (`src/usage/`, config in `billing.json`) — every orchestrator LLM call and every dispatch appends a `UsageEntry` to `.usage/ledger.jsonl` (files-as-truth). `billing.json` holds keys/subscriptions, budgets (scope: global/provider/key/role), and a token price table. Enforcement: `budgetGate()` runs before each turn and before each dispatch and blocks if a governing budget is exceeded; `recordUsage()` appends + emits `cost:update`/`budget:alert`.

4. **Swappable Threads source + Monitor** (`src/threads/`, `src/monitor/`) — mirrors the coding-agent registry pattern: one `ThreadsSource` interface, backends selected by `THREADS_SOURCE` env (or per-role `role.threadsSource`, threaded via `ctx.threadsSource`) through `getThreadsSource()`. Backends: `ensembledata.ts` (metered unofficial API — free tier counts *units* not requests; HTTP 495 = daily quota gone) and `browser.ts` (free headless scrape — loads the public Threads search page via `withPage` and pulls Threads' own hydration JSON out of `<script type="application/json">` tags). Both feed the **shared parser** `src/threads/parse.ts` (`extractPosts`/`findUnits`). The `threads_trend` tool resolves the source, and on quota exhaustion **auto-falls back** to `browser` when `THREADS_FALLBACK !== false` and `ALLOW_BROWSER=true`. Every backend attempt is appended to `.monitor/threads.jsonl` (files-as-truth, `src/monitor/threadsLog.ts`) — this is what powers the sidebar **Monitor** panel and the *real* per-day call count (so the model doesn't guess it). Add a source by adding a factory to `src/threads/index.ts` `factories` (`listThreadsSources()` → `/api/threads-sources`).

5. **Room channels** (`src/rooms/`) — multi-role meeting rooms. A room = `{ id, name, participants[], transcript[] }` persisted to `WORKSPACE_DIR/.rooms/<id>.json` (files-as-truth, same shape of storage as `.sessions/`; `ensureDefaultRoom` seeds `main`「會議室」at startup **only when no rooms exist**, so a deleted room stays deleted). Rooms are created/deleted from the UI: ids are `[a-z0-9-]` (they double as filenames and as a sessionKey segment), slugged from the name with a `room`/`-2` fallback since Chinese names slug to nothing. Deleting a room also drops its members' `room:<id>::<roleId>` sub-sessions. An unknown room id is a 404 / dropped message — never a silent fallback to `main`. Messages whose sessionKey matches `room:<id>` are routed (in `src/index.ts`) to `runRoomMessage` (`orchestrator.ts`) instead of the agent loop: it appends the user msg, then runs up to `ROOM_MAX_ROUNDS` (default 3) **rounds**. Each round is a **moderator** call (one cheap `complete()`, JSON output, metered) picking who speaks — ≤3 in round 1, ≤2 after — followed by each picked role speaking once via a full **`runTurn`** on its private sub-session `room:<id>::<roleId>` (own persona/tools/budget; sees the speaker-labelled transcript **delta** since it last spoke, capped at 30 entries). Serialized per room via `withSessionLock`.
   - **Why multi-round**: with one round per user message, a member ending on 「@CFO 給我 break-even」 was decoration — roles addressing each other did nothing, because only a new user message could start a round. The follow-up moderator prompt is written so that **silence is the default** (it picks someone only when a member was named and hasn't answered, or a real disagreement is open), because every name it returns is another metered turn. An empty pick ends the discussion; so does an *unparseable* follow-up reply — the safe failure differs by round, and round 1 has the opposite one (fall back to the first participant, so the room never goes silent on the user).
   - **Auto-invite** (`ROOM_AUTO_INVITE`, default on): the moderator's candidate pool is the whole company, not just the room, so a discussion that turns out to need the COO gets them; whoever it picks is **added to `participants` for good** (a guest who never joins leaks a `room:<id>::<roleId>` session, since `deleteRoom` cleans up by walking participants) and announced via a `room:participants` event plus a system line in the transcript.
   - **Saying when it was cut off**: hitting `ROOM_MAX_ROUNDS` emits a system line. Measured, a truncated discussion is indistinguishable from a finished one — the last member ends on 「CEO、COO，沒有反對這個時程？」 and nothing answers, which is precisely the symptom multi-round was built to remove.
   - **Stopping**: abort is checked before every speaker, not just every round — a round of three is minutes of work. That relies on `clearAbort` clearing only the key and its *descendants*: a member clearing the `room:<id>` key its own parent loop is watching used to make 停止 skip one speaker and then carry on (same shape for `delegate_to_role`).

**New AgentEvents** (`src/events.ts`, also carry optional `roleId`): `dispatch:start|event|end`, `delegate:start|event|end`, `room:message`/`room:round:start|end`, `triage:result`, `llm:delta`, `context:update`, `context:compact`, `cost:update`, `budget:alert`. **REST**: read — `/api/roles`, `/api/usage`, `/api/tools`, `/api/agents`, `/api/threads-sources`, `/api/monitor/threads`, `/api/rooms`, `/api/rooms/:id`, `/api/sessions/:key/context` (the persisted context-meter reading, so a reload isn't blank until the next turn), `/api/describe` (POST an image → text, before the loop; see below), `/api/files?root=&q=` (backs the composer's `@` mention — walks only the two roots the read tools already guard and returns **absolute** paths, since both resolvers accept those and a bare relative path would be ambiguous between the roots); write — `POST /api/roles/:id` (persists a role's editable fields via `saveRole`, whose allowlist now includes `threadsSource`), `POST /api/rooms` `{name}` → 201, `DELETE /api/rooms/:id`, `POST /api/rooms/:id/participants` `{add?|remove?: roleId}`, `POST /api/dispatch` `{roleId, text, sessionKey?, actionMode?}` → 202 (start a turn from outside the browser). These must stay mirrored in `../yagent-web/lib/types.ts` + `../yagent-web/lib/store.ts`.

**Action mode** (per role + per turn): `role.actionMode` (`'act'` default | `'advise'`) and a per-turn override threaded through `handle(...,actionMode?)` and the WS `send` message (like plan/edit mode). In `advise`, the agent loop filters tools to `READONLY_TOOLS` (`agent.ts`) — read-only/advisory, no write/shell/browse/dispatch. **Swappable harness registry**: `src/coding-agent/index.ts` `factories` map — add a backend there to make it selectable per-role (`listCodingAgents()` → `/api/agents`).

**Web shell** (`../yagent-web`): a persistent left sidebar (`components/Sidebar.tsx`, desktop static column / mobile `Sheet` drawer; **all sections default collapsed except Virtual company**) with six collapsible sections — the five below plus **Room channels** (→ `components/RoomChannelsView.tsx`: a roles bench you drag members from into the channel drop-zone (click = mobile fallback, ✕ on chips removes), the room transcript rendered as speaker-attributed bubbles from `room:message` events, and a `ChatInput` sending to sessionKey `room:<activeRoomId>` over the same WS `send`; the section lists every room like the session list, with ＋新會議室 and a delete button in the pane header). Sections — **Sessions** (reuses `SessionList`), **Virtual company** (member rows: click → role-bound chat via `openRole()` which creates a `web-<roleId>-<rand>` session; ⚙ gear → role settings; plus workflow + projects `soon` placeholders — node-graph designer is a **deferred placeholder**), **Budget & spend** (`components/BudgetPanel.tsx`: total + budget bars, expandable keys breakdown), **Monitor** (`components/MonitorView.tsx`: the `threads_trend` call log from `/api/monitor/threads` — per-call source/status/units/preview + today's count), and **Settings**. The main pane switches on `store.view` (`welcome` ↔ `session` ↔ `settings` ↔ `role` ↔ `monitor` ↔ `rooms`); `components/DispatchCard.tsx` renders delegated-coding progress inside the timeline. `components/Settings.tsx` edits each role's model / coding harness / **Threads source** (shown only when the role has `threads_trend`) / action mode / tool allowlist and POSTs to `/api/roles/:id`; `SessionView` has a per-session action-mode toggle.

6. **eai-erp integration — quote + software projects** (`src/tools/eaiErp.ts` and friends) — the agent side of the ERP, which now lives alongside this repo at `../yerp` (moved out of the old `ElementAI/eai-erp` tree on 2026-08-30 and renamed; its GitHub remote and k8s identifiers are still `eai-erp*`). These tools reach it over HTTP via `EAIERP_BASE_URL`, so the path only matters if you go read its source. Every tool is thin: it POSTs to one coarse-grained, agent-oriented endpoint and formats the reply as compact text. Orchestration and all business authority (pricing rules, validation, the activity trail) stay in the ERP — the model translates intent into a structured call, it does not compute outcomes.
   - **Three machine identities, one per module.** `eaiErpPost(path, body, {token})` picks which. The quote tools use `EAIERP_SERVICE_TOKEN` (→ backend role `AGENT`: `quote.read/write`); the software-project tools use `EAIERP_SWPM_TOKEN` (→ `AGENT_SWPM`: `swpm.read/write`); the todo/outcome tools use `EAIERP_TODO_TOKEN` (→ `AGENT_TODO`: `todo.read/write`). No token can reach another module — verified: a cross-module call returns `code: 403 無使用權限`, which surfaces here as a normal tool error. Each tool group self-disables when its own token is unset.
   - **Quote** (`quoteCatalog.ts` + `createQuote.ts`): `list_quote_catalog` grounds the model in real skuCodes/attribute keys, then `create_quote_from_spec` builds a fully-priced quotation in one call.
   - **Software projects / swpm** (`swpmRead.ts` + `swpmWrite.ts`): read — `list_sw_projects`, `get_sw_project`, `query_sw_tasks` (cross-project, urgency-sorted), `list_sw_comments`; write — `create_sw_task`, `update_sw_task`, `add_sw_comment`. The read/write file split **is** the `advise` boundary: only the four readers are in `READONLY_TOOLS`. Derived signals (progress/health/overdue, with subtask inheritance already applied) are computed by the backend — read them, never recompute.
   - **Identity bridge**: `swpm_task.assignee_email` points at a real `app_user` row, not a yagent role id. `role.erpEmail` is the only mapping (`engineer@agent.local` / `sa@agent.local` / `qa@agent.local`, seeded disabled in the ERP schema so they can be assigned but never log in).
   - **The `swpm` role** orchestrates 實作(engineer) → 測試(qa) → 驗收(sa) itself, at delegation depth 1; roles do not hand off to each other. Each step is **both** written to the ERP (`create_sw_task`/`update_sw_task`) **and** actually run (`delegate_to_role`) — one without the other is either paperwork or an untracked change. Hand-offs travel as ERP comments, not chat: QA posts an acceptance checklist with `add_sw_comment`, SA reads it with `list_sw_comments`. The SOP lives in `skills/swpm-ops/SKILL.md`, shared by all three roles.
   - **Todo + outcome** (`src/tools/todoErp.ts`): read — `list_todos` (**titles only, never bodies** — one item's notes can run hundreds of words), `get_todo` (all three body layers), `list_outcomes`; write — `refine_todo`, `create_todo`, `set_todo_status`, `create_outcome`. The three readers are in `READONLY_TOOLS`, so `advise` mode can inspect a todo but not move it forward.
     - **Three body layers, `raw` → `mid` → `good`** (原始重點 → 補了一半 → 可派工的完整架構), all three kept side by side. `refine_todo` writes only `mid`/`good` and **structurally cannot touch `raw`** — that is the whole point: the backend's `/save` is a full overwrite, so a model that forgets one field wipes the user's original words, which is the single most valuable thing in the row.
     - **Dispatch entry point** `POST /api/dispatch` (`channels/web.ts`) `{roleId, text, sessionKey?, actionMode?}` → 202, turn runs in the background. Same capability the UI's WS `send` frame already had, exposed for callers that aren't holding a socket (a coding session handing a todo to Yale). **Behind the auth gate** as of `src/auth/` — `isPublicApiPath()` is an allowlist of the sign-in routes only, so this needs a Bearer token like everything else, and `/ws` was locked in the same change (locking one would have been theatre). ⚠️ Consequence for the WorkAdventure line: a map script runs in the *player's* browser, so `../HANDOFF.md` §6.1's `fetch('/api/dispatch')` now needs a token it has no way to obtain.
     - **The workflow**: Yale + Claude Code turn a `raw` todo into a `good` one by Q&A → dispatch to the `yale-agent` role → it delegates downward → deliverables land in the outcome list. Flow doc: `workflow/workflow-todolist.md`; yagent-side SOP: `skills/todo-workflow/SKILL.md` (not bound to `yale-agent` via `role.skills` on purpose — setting that field would *narrow* the avatar's skill list to just this one, so it's loaded on demand with `load_skill`).
   - **`smoke_check`** (`src/tools/smokeCheck.ts`) is how SA accepts a feature without reading code: it runs a whole checklist in one call (HTTP, or `mode:"page"` for rendered text) and reports status/body, with optional `expectStatus`/`expectContains` assertions. Its guard is an **allowlist** (`E2E_ALLOWED_ORIGINS`), the opposite of `browse`'s blocklist — acceptance targets are your own localhost/staging origins, exactly what browse blocks, so naming them keeps the opening narrow instead of reopening the private network.

7. **Task flow** (`src/tasks/`, tools in `src/tools/tasks.ts`, SOP in `skills/task-flow/`) — a
   request enters as 內容, passes through **gates**, and converges on an outcome. Selected by
   `TASK_STORE` through the same factory pattern as the sandbox/harness registries (`local`
   today; `erp` is deliberately absent — see `HANDOFF-2026-08-30-tasks.md` §2). The load-bearing
   rule is structural, not prompted: **the agent can move a task *into* a gate but never
   *through* one** — the passing tools simply do not exist in its registry, and pytest asserts
   it. Two more decisions worth knowing before touching this: a turn that asks the user a
   question is **not a failure** (it is a legitimate waiting state, and the first version
   recording it as failure caused wrong retries), and `awaitsHuman` deliberately returns null
   for backlog/manual so the badge **counts decisions, not work**. `src/tasks/turnlog.ts`
   records stage history because a task that ran for minutes and shows only a result gives a
   human no way to judge whether it did the right thing; `src/tasks/live.ts` holds the
   in-memory half (`running` on disk only means somebody approved it — whether the process is
   actually alive is a separate fact, and the disagreement between them is itself what the
   monitor shows as `stale`).

8. **Web Push** (`src/push/`) — VAPID subscriptions stored files-as-truth per owner, pruned on
   FCM 410. Fires when a gate opens, so the person is told when it is their move. ⚠️ The send
   path is verified (410 prunes, an invalid key is refused locally *without* pruning) but
   **delivery to a real device has never been tested**; iOS is untouched and needs 16.4+ plus
   "add to home screen".

9. **Harness health & failure classification** (`src/coding-agent/health.ts`, `failures.ts`,
   `unusable.ts`) — the reason a dispatch that "succeeded" can be a failure: `pi` exits 0 on a
   400 or 401 and reports the failure only inside its stream as `stopReason: 'error'`, so
   **dispatch failure cannot be read off the exit code**. `probeAll()` backs the UI's harness
   panel; `unusable.ts` turns "this backend is not going to work" into a sentence a human can
   act on rather than a stack trace.

**Deferred (recorded, not built):** the workflow node-graph designer (the workflow cards). See `~/Documents/coding/ElementAI/agent-os/HANDOFF.md` (old tree) for the original design note.

**Deferred — a second LLM provider (Azure OpenAI / Bedrock / local llama.cpp).** This is
the *point* of putting pi under `src/llm.ts` (see `DESIGN-new-core-pi.md` §7 Phase 4) and
it is still not built, for a plain reason: **there is no Azure tenant and no GPU box to
test against**, and the whole value of these backends is compatibility with a specific
endpoint's quirks — tool-calling shape, `finish_reason`, thinking format. Writing them
blind would produce code that looks finished and has never spoken to the thing it exists
for. `src/coding-agent/codex.ts` is already one of those (never run against a real
`codex` binary) and one is enough.

What *is* done is the seam: `registerEndpoint()` in `src/llm/providers.ts` takes the
baseUrl, the credential resolver and the **pi API module** as arguments, so a second
endpoint is another call plus a branch in `modelFor` — Azure needs
`azureOpenAIResponsesApi()` and `Model.api: 'azure-openai-responses'`, Bedrock needs
`@earendil-works/pi-ai/bedrock-provider` and SigV4 through `auth`, llama.cpp needs the
same API module with different `compat` switches. The file names all three concretely.
Pick this up when a tenant or a GPU actually exists — and **verify tool calling on the
new endpoint first and separately**; it is what silently differs, and this repo has
already lost ten days to a model that couldn't do it (`.env.example`, `OPENAI_MODEL`).
