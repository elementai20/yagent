# tests

兩層，各自回答不同的問題。

```
tests/
  unit/          vitest — 單一模組的合約（llm-wire：線上契約；llm-adapters：形狀轉換）
  integration/   vitest — 迴圈的可觀察行為：回傳值、bus 事件、磁碟狀態、下一次送出去的 request
  api/           pytest — 真的把後端跑起來，用 HTTP + WebSocket 打，就像 yagent-web 那樣
  fakes/         假的 OpenAI 端點（TS 版）
  helpers/       模組重載、事件錄影、帳本讀取
  fixtures/      billing.json（固定價目，讓成本斷言變成算術）
```

```bash
npm test              # vitest（約 4 秒，84 個）
npm run test:watch    # vitest watch
npm run test:types    # tsc --noEmit，連 tests/ 一起檢查
npm run test:api:setup  # 只要做一次：建 venv 裝 pytest
npm run test:api      # pytest（會 spawn 一個真的後端）
npm run test:all      # 三個都跑
```

## 為什麼是「假的 HTTP 端點」而不是 mock

`tests/fakes/openai-server.ts` 是一個真的 `http.Server`，回真的 OpenAI 格式（含 SSE）。

不用 `vi.mock('openai')` 是因為這整套測試存在的理由，就是要**在 `src/llm.ts` 換掉客戶端函式庫之後
繼續成立**（見 [`../DESIGN-new-core-pi.md`](../DESIGN-new-core-pi.md)）。mock 釘的是**實作**，
換掉就全爛；假端點釘的是**線上契約**，那才是不能變的東西。同一批測試在換 pi 前後都跑。

它同時錄下每一個 request body，所以測試可以斷言「送出去的是什麼」——
`stream_options.include_usage`、工具的 JSON Schema、OpenRouter 的 `provider` 釘選區塊，全都在那裡。

假端點的 base URL 路徑裡含有 `openrouter` 字樣，這不是裝飾：`agent.ts` / `vision.ts` /
`compact.ts` / `geo/meter.ts` 都用 `config.openaiBaseUrl.includes('openrouter')` 決定
provider 與 keyId，`llm.ts` 的釘選也是同一個判斷。放在路徑裡就能讓那些分支保持活著，
又不會真的打到 gateway。

## 環境隔離

`src/config.ts` 在 import 當下就把 `process.env` 凍成常數，所以：

- `tests/setup.ts` **在測試檔被 import 之前**跑完，準備好 workspace、假端點、以及全套 env。
- `DOTENV_CONFIG_PATH` 指到 `tests/.env.test`（幾乎是空的）。少了這一步，`import 'dotenv/config'`
  會把開發機真正的 `.env` 灌進來——真的 API key、`ALLOW_SHELL=true`、ERP token——
  於是「註冊了哪些工具」「呼叫送去哪裡」會隨著誰在跑測試而改變。
- 每個測試檔有自己的 `WORKSPACE_DIR`（vitest 每檔一個 module registry），
  不會共用 `.sessions/`、`.usage/ledger.jsonl` 或 session lock。
- 要換 config 的測試呼叫 `loadStack({ ... })`：它把 env 還原成基線、套上覆寫、
  `vi.resetModules()`，然後**一起**回傳重新載入的 `bus` / `runTurn` / …。
  在檔案頂端靜態 import `bus` 會訂到舊的那顆，這是最容易踩的坑。

`BILLING_FILE` 也指到 fixture，所以預算與價目是固定的，不是讀你機器上真正的 `billing.json`
（為此在 `config.ts` 加了 `billingFile`，順帶讓之後的多租戶可以每租戶一份）。

## 哪些測試可以改、哪些不行

| 位置 | 規則 |
|---|---|
| `integration/` | 換 pi 前後**必須原封不動地綠**。要改才過，就是重構改到了行為 |
| `api/` | 同上。這層失敗代表瀏覽器也會壞 |
| `unit/llm-wire.test.ts` | 唯一的例外。`complete()` 改回傳正規化的 `LlmResult`（DESIGN §5），所以裡面的**回應面**斷言在 Phase 1 跟著改了。**請求面**的斷言沒動，也不准動 |
| `fakes/` | 不是測試，是假端點。可以改，但只能往「更像真的 gateway」的方向改，而且要在註解裡寫清楚為什麼 |

pi 換完之後，`integration/` 與 `api/` **確實一個字都沒改就綠了**。

但兩個假端點改了：`fakes/openai-server.ts` 與 `api/fake_llm.py` 現在會**看 `stream` 旗標**，
要求串流就回 SSE。因為 pi 是 stream-first，**每一次呼叫都帶 `stream: true`**，而原本的假端點
不管三七二十一都回 JSON 文件 —— SSE 解析器讀 JSON 文件只會看到「空的串流」，於是每個
`kind: 'raw'` 的案例都不再測到它想測的東西。真的 gateway 在 200 之後遇到上游失敗，
就是用 `data: {"error": ...}` 報的，所以這是把假端點修得更像真的，不是把測試改鬆。

## 覆蓋到哪

已覆蓋：agent 迴圈（工具呼叫、錯誤回饋、上限、advise 過濾）、session 持久化與
tool_call 配對、usage 帳本（tokens／cache／upstream／成本來源）、預算閘（回合前與回合中）、
context 儀表與窗口解析、壓縮（含切點安全）、串流、vision、triage、REST 與 WS 契約、
以及 OpenAI ↔ pi 的形狀轉換（`unit/llm-adapters`：cache token 的加法、工具參數原文的保留、
「provider 沒回報 usage」與「回報了 0」的差別）。

尚未覆蓋：`delegate_to_role`、rooms 的 moderator 輪次、GEO、coding-agent 派工、
sandbox 與 browser 工具。這些不在這次重構的動線上，但同一套 fixture 可以直接拿來寫。
