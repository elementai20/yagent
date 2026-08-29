# HANDOFF — `new-core/pi`（2026-08-29）

> 這份是**接手繼續做這條線**用的：脈絡、已經做完什麼、為什麼這樣選、下一步怎麼下手、
> 會踩到什麼。它記的是**事件與決策**，系統的靜態描述看 `CLAUDE.md` 與 `../.kg/`。
>
> 完整設計在 [`DESIGN-new-core-pi.md`](DESIGN-new-core-pi.md)（同一個分支）。
> 這份不重複它，只補「為什麼會有它」與「接下來怎麼動手」。

---

## 0. 你在哪裡

| | |
|---|---|
| 分支 | `new-core/pi`（從 `refactor/core` @ `d2fc943` 開出） |
| 狀態 | Phase -1（測試）與 Phase 0（計量收斂）**已完成**；pi-ai **已安裝並 spike 驗過**；`src/llm.ts` **還沒動** |
| 工作區 | 乾淨，七個 commit |
| 檢查 | `npm run test:all` → vitest 71 + tsc + pytest 14，全綠；`npm run build` 綠 |

```bash
git log --oneline d2fc943..HEAD
9de7302 chore(pi): 裝上 @earendil-works/pi-ai 並用 spike 驗證設計假設
4a64cfc refactor(usage): 六份重複的計量收斂成 meterLlm()
1800036 chore: pnpm-workspace 的 allowBuilds 填上 esbuild: false
8ea3fd1 docs: new-core/pi 的設計，以及 CLAUDE.md 補上測試指令
37e1944 test: 建立測試框架 —— vitest 整合測試 + pytest API 契約層
8465600 feat(config): billing.json 路徑可由 BILLING_FILE 覆寫
e55d615 feat(llm): OpenRouter 上游釘選改成逐模型
```

**下一步是 Phase 1**：寫 `src/llm/providers.ts` + `src/llm/adapters.ts`，把 `src/llm.ts`
的內臟換成 pi-ai，只接 OpenRouter，行為要完全等價。做法見 §5。

---

## 1. 為什麼有這條線

Yale 有潛在買家（口頭有興趣，**還沒有正式驗收條件**）。他想把 harness 換成
[`earendil-works/pi`](https://github.com/earendil-works/pi)，動機是「沒時間把 yagent
迭代到商用，換成別人維護的核心比較安心」。

評估結論（2026-08-29 這次對話）：

**換 harness 不會讓 yagent 變得能商用。** 買家口頭提的三件事裡：

| 需求 | pi 幫得上嗎 |
|---|---|
| 要地端 / 資料不出境 | ✅ **這是 pi 唯一的實質價值** |
| 要多使用者 / 權限管控 | ❌ 完全不補（pi README 明說它沒有 permission system） |
| 要串他家既有系統 | ➖ 不相關，那是 yagent 的強項 |

「地端」被拆成三層，這個拆法是後續架構決定的前提：

- **L1** 程式地端跑、LLM 打雲端 API —— 多數台灣中小企業接受，金融/醫療/公部門不接受
- **L2** 程式地端跑、LLM 打**客戶自己的**雲端租戶（Azure OpenAI 專屬部署 / Bedrock）
  —— **企業採購最常落地的答案**，對我們幾乎零成本
- **L3** 真・地端模型（vLLM / llama.cpp）—— 要客戶有 GPU，而且這套系統重度依賴
  tool calling + 長 context + 三層委派，小模型會直接崩

**決定：架構上把 L2 當預設，L3 是可選、不保證品質的開關。不為了 L3 重構。**

pi 在這題的具體價值不是抽象的「比較安心」，是本地與私有端點的 tool calling 相容性
是地雷區（有些不回 `finish_reason`、有些 tool result 要 `name`、thinking 格式十一種），
pi 的 `OpenAICompletionsCompat` 把這些全做成開關，還原生帶 Azure Responses、Bedrock、
llama.cpp router。**這是會持續流血、又跟產品價值無關的血，值得外包出去。**

### 時間分配（Yale 可全職衝 1–2 個月）

- **主線 4–5 週：單租戶多使用者 + 權限。** 這才是離商用最遠的一段，pi 一點都不補。
  目前 `/ws` 和 `/api/dispatch` **完全沒有驗證**，`sessionKey` 是 client 自己帶的字串
  → 任何人可以讀任何人的 session（`src/channels/web.ts:198` 的註解自己寫了）。
  **另開分支，跟這條線不衝突。**
- **副線 1–2 週：這條線（`new-core/pi`）。**
- 順手 1 天：`src/coding-agent/pi.ts`（spawn `pi --mode json`）—— Phase 5。

---

## 2. 決策紀錄

### 換 `pi-ai`（LLM 層），**不換** `pi-agent-core`（迴圈層）

技術上換得動 —— pi 的 `Agent` API 是 `agent.ts` 的超集合，連 `beforeToolCall`
（對應 `budgetGate`）、`transformContext`（對應 compaction）、per-tool `executionMode`
（對應唯讀工具並行）都對得上，還多了 `steer()` / `followUp()`（turn 進行中插話）。

不做的理由是三個隱藏成本：

1. 32 個工具的 `run(args, ctx)` → `execute()`，而 **pi 的工具沒有 `ctx` 參數**，
   `sessionKey/roleId/codingAgent/delegationDepth/shellTimeoutMs` 全要改成 closure。
2. pi 事件 → `AgentEvent` 的 adapter，不寫 `../yagent-web/lib/store.ts` 的 reducer 全爛。
3. `.sessions/*.json` → pi 的 AgentMessage JSONL 遷移。

換來的是「迴圈邊角案例不用自己養」，但 `fa29907` 那一輪（triage / compaction /
並行唯讀工具 / 每圈 budgetGate）才剛硬化過，**那裡現在不流血**。

**而且關鍵是：換迴圈不會讓多角色少寫一行。** roles / rooms / delegate 本來就住在
`runTurn` **外面**，pi 完全不知道有這些概念（它的 extensions 與 skills 是單一 agent
的擴充點，不是虛擬公司）。換 C 只會多寫一層 adapter。

### 已拍板的六個設計決策

Yale 2026-08-29：「一次做到位，都照你的建議」。

| | 決定 |
|---|---|
| **D1** | 只留一條 LLM 程式碼路徑。`completeStreaming` 那段用 `index` 認 tool call 槽位的 chunk 重組（約 60 行）直接刪掉，`config.enableStreaming` 從此只控制「要不要發 `llm:delta`」 |
| **D2** | `ensureUsable()` 退休，改檢查 `result.stopReason === 'error'`。**已實測不損失診斷力**（見 §4 F4） |
| **D3** | 走 **(c)**：記 `responseId`，非同步打 OpenRouter `/api/v1/generation?id=` 回填帳本，同時拿回 `upstream` 與權威成本。不接受 (a) 的損失 |
| **D4** | 計量先收斂成一支 `meterLlm()`（不含 pi）—— **已完成**，見 §3 |
| **D5** | 逐模型 provider pin 的解析留在 `config.ts`，套用點搬到 `compat.openRouterRouting` |
| **D6** | `window.ts` 的三層 fallback 退休，`contextWindow` 由 pi 的模型目錄供應，`MODEL_CONTEXT_TOKENS` 保留為最終覆寫 |

### 測試先行

Yale 要求「改出來怎麼知道功能有沒有壞掉」，並指定 pytest。
實際結論：**vitest 為主 + pytest 補 API 契約**（他選的）。
理由：這次重構最容易壞的三處（訊息形狀雙向轉換、usage 欄位對映、streaming 事件重組）
**全部在 process 內部**，pytest 只能黑箱測，摸不到。

---

## 3. 已完成的事

### `e55d615` OpenRouter 上游釘選改成逐模型

Yale 手上未提交的工作，這次一併整理進來。原本是一份全域 `only` 清單，會把
「幫 vision 釘的那家」也套到 `OPENAI_MODEL` 上 —— DeepInfra 有服務 minimax-m3
但沒有服務 minimax-m2.5，於是每個 agent turn 都死在
`404 No allowed providers are available for the selected model`。

現在每一項可以是 `model:Provider` 或單獨的 `Provider`（沒有自己那項的模型的預設）。
仍然是硬 `only` 不是 `provider.order` —— 實測 m3 用 `order:[DeepInfra]`，
五次有四次還是被送到 CoreWeave。

### `8465600` `billing.json` 路徑可由 `BILLING_FILE` 覆寫

原本 `path.resolve('./billing.json')` 綁死 cwd，測試會讀到開發機真正的預算與價目。
順帶：之後多租戶要每租戶一份 billing 也是走這裡。

### `37e1944` 測試框架

**63 → 現在 71 個 vitest + 14 個 pytest。** 細節在 [`tests/README.md`](tests/README.md)，
這裡只講三個接手時一定會踩到的點：

1. **假端點不是 mock。** `tests/fakes/openai-server.ts` 是真的 `http.Server`，回真的
   OpenAI 格式（含 SSE）。不用 `vi.mock('openai')`，因為這批測試存在的理由就是要在
   **客戶端函式庫被換掉之後**繼續成立。它同時錄下每一個 request body。
2. **base URL 路徑裡的 `openrouter` 字樣是必要的**，不是裝飾：`agent.ts` / `vision.ts` /
   `compact.ts` / `usage/meter.ts` 都用 `config.openaiBaseUrl.includes('openrouter')`
   決定 provider 與 keyId。
3. **`config.ts` 在 import 當下就把 env 凍成常數。** 所以 `tests/setup.ts` 在測試檔被
   import 之前跑完；要換 config 的測試呼叫 `loadStack({...})`，它會還原基線 → 套覆寫 →
   `vi.resetModules()` → **一起**回傳重新載入的 `bus` / `runTurn`。
   **在檔案頂端靜態 import `bus` 會訂到舊的那顆**，這是最容易踩的坑。

**規則：`tests/integration/` 與 `tests/api/` 在換 pi 前後必須原封不動地綠。**
唯一允許改的是 `tests/unit/llm-wire.test.ts` 的**回應面**斷言（`complete()` 本來就要
改回傳 `LlmResult`）；同檔案的**請求面**斷言不准改。

### `4a64cfc` 六份計量收斂成 `meterLlm()`

「一次 LLM 呼叫怎麼變成一筆帳」原本在六個模組各寫一遍。五份漂到一致，第六份（GEO）
沒有 —— 不記 `cachedInputTokens`、不記 `upstream`、有 gateway 回報成本也還是用價目表推算。

現在全部走 `src/usage/meter.ts` 的 `meterLlm(res, ctx)` 與 `llmProvider()`。
**GEO 的帳面數字會跟以前不同，那是校正不是退化。**

這一步是 pi 重構的前置：換掉 `llm.ts` 之後 usage 欄位名整批換
（`prompt_tokens` → `inputTokens`），有這層就是改一個檔案，沒有就是改六個。
**它自己也是最乾淨的回退點。**

### `9de7302` 裝 pi-ai + spike

版本**釘死 `0.84.4`**（不用 `^`）。pi 是 pre-1.0、每 1–2 週一個 minor，README 明說
新貢獻者的 issue/PR 預設自動關閉 —— 不能指望上游修我們的問題，也不能指望 API 穩定。
**只依賴 `pi-ai`**，不碰 `pi-coding-agent` 的目錄慣例。

---

## 4. Spike 量到的東西（§5 的實作直接依賴這些）

用 `npx tsx` 讓 pi-ai 直接打自家假端點跑過，不是讀原始碼推的。

**確認：**

- 手工建的 `Model`（**不在任何 catalog 裡**）+ 自訂 provider 直接可用，auth 走我們自己的 key
- 純 JSON Schema 的工具**原封不動送出去**（多帶一個無害的 `strict: false`）→ **32 個工具零改動**
- `compat.openRouterRouting` → wire 上的 `provider: {"only":["DeepInfra"]}` → **D5 成立**
- `completeSimple()` 內部就是 `stream: true` + `stream_options.include_usage` → **D1 成立**
- 串流事件：`start / text_start / text_delta / text_end / done`，`text_delta.delta` 就是增量
- 圖片：`{type:'image', data, mimeType}` → wire 上的 `image_url` data URL（vision 路徑很短）
- 錯誤：**不 throw**，回 `stopReason: 'error'` + `errorMessage`。SSE 裡的上游錯誤原文
  **有被保留**（實測 `Provider returned error: upstream is down` 原文帶出來），
  HTTP 500 也帶原文 → **D2 成立且不損失診斷力**
- `responseId` 有保留（`chatcmpl-fake`）→ **D3 的回填方案可行**；`responseModel` 與上游名稱如預期不見
- pi 的 `OPENROUTER_MODELS` catalog 有 **333 個模型**，包含我們在用的：
  `minimax/minimax-m3`（`contextWindow: 524288`、`cost: {input:0.3, output:1.2, cacheRead:0.06}`）、
  `minimax-m2.5`、`m2.7`、`m1`、`m2`、`m2.1` 全都在 → **D6 的「contextWindow 由 catalog 供應」
  對現用模型直接成立**，不用退回 `MODEL_CONTEXT_TOKENS`

**⚠️ 陷阱 1 —— usage 的算術：**

```
假端點回報   prompt_tokens = 1000  (其中 cached_tokens = 640)
pi 解出來    input = 360   cacheRead = 640   totalTokens = 1050
```

`usage.input` **不含**快取命中，OpenAI 的 `prompt_tokens` **含**。
我們的 `UsageEntry.inputTokens` 與 context 儀表的 `promptTokens`（「視窗有多滿」）
語意都是後者。**adapter 必須算 `input + cacheRead`。**
直接用 `usage.input` 會讓帳本與儀表同時少算，**而且不會有任何東西壞掉，只是數字錯了**。
`tests/integration/usage-ledger.test.ts` 的 `inputTokens: 1000 / cachedInputTokens: 640`
就是擋這個的。

**⚠️ 陷阱 2 —— 工具參數回來是物件不是字串：**

```
content: [{ type: 'toolCall', id: 'c1', name: 'read_file', arguments: { path: '中文/a.md' } }]
```

`agent.ts` 拿 `tc.function.arguments` 當**字串**去 `JSON.parse`，所以 adapter 要
`JSON.stringify` 回去。

**⚠️ 陷阱 3 —— import 路徑：**

```ts
import { createModels, createProvider } from '@earendil-works/pi-ai';
import { openAICompletionsApi } from '@earendil-works/pi-ai/api/openai-completions.lazy';
//                                                                              ^^^^^ 一定要 .lazy
```

`@earendil-works/pi-ai/api/openai-completions`（不帶 `.lazy`）**沒有** `openAICompletionsApi`
這個 export，它只有 `stream` / `streamSimple` / `convertMessages`。

---

## 5. Phase 1 怎麼下手

目標：`src/llm.ts` 換內臟，**只接 OpenRouter，行為完全等價**，71 個 vitest 除了
`llm-wire` 的回應面斷言以外一個字都不准改。

### 5.1 `src/llm/providers.ts`（新增，~90 行）

spike 驗過可用的最小形狀。重點是**自己註冊 provider**（不要用 pi 內建的
`openrouterProvider()`），因為 pi 內建的會去讀 `OPENROUTER_API_KEY`，
而 yagent 的慣例是 `OPENAI_API_KEY` 裝任何 key：

```ts
import { createModels, createProvider, type Model } from '@earendil-works/pi-ai';
import { openAICompletionsApi } from '@earendil-works/pi-ai/api/openai-completions.lazy';
import { config } from '../config.js';

const models = createModels();
models.setProvider(
  createProvider({
    id: 'yagent',
    name: 'yagent endpoint',
    baseUrl: config.openaiBaseUrl || 'https://api.openai.com/v1',
    auth: {
      apiKey: {
        name: 'yagent LLM key',
        async resolve() {
          return { auth: { apiKey: config.openaiApiKey }, source: 'config' };
        },
      },
    },
    models: [],                       // 手工建，不靠 catalog
    api: openAICompletionsApi(),
  }),
);

/** 一個 model id → 一個 pi Model。快取起來，每回合會問很多次。 */
export function modelFor(id: string): Model<'openai-completions'> { /* ... */ }
```

`modelFor(id)` 要填的欄位（全是純資料）：
`id / name / api:'openai-completions' / provider:'yagent' / baseUrl / reasoning /
input:['text','image'] / cost / contextWindow / maxTokens / compat`。

- `compat.openRouterRouting` ← `config.openrouterProviderOnly` 用 `pinsFor(id)` 算出來
  的 `{ only: [...] }`（**D5 就是在這裡落地**，`llm.ts` 的 `routing()` 可以刪掉）
- `contextWindow` ← 先查 pi 的 `OPENROUTER_MODELS` catalog，查不到再用 `config.modelContextTokens`
  或一個保守預設（**D6 在這裡落地**）
- `cost` 現在可以先填 0，因為成本仍然走 `resolveLlmCost`（billing.json + gateway 回報值）。
  不要讓 pi 的 `calculateCost` 變成帳本的來源 —— 那會繞過 D3。

### 5.2 `src/llm/adapters.ts`（新增，~140 行）

四個函式，全部是純函式，**要有自己的單元測試**：

| | 方向 | 注意 |
|---|---|---|
| `toPiMessages(messages)` | OpenAI → pi | `system` 抽出來當 `Context.systemPrompt`；`tool` → `{role:'toolResult', toolCallId, toolName, content, isError:false}`；assistant 的 `tool_calls` → `{type:'toolCall', id, name, arguments: JSON.parse(...)}`；vision 的 `image_url` data URL → `{type:'image', data, mimeType}` |
| `toPiTools(tools)` | OpenAI → pi | 幾乎是 identity：`{name, description, parameters}`，`parameters` 加 `as unknown as TSchema` |
| `toOpenAiMessage(assistant)` | pi → OpenAI | `content` 陣列攤平成 `content: string \| null` + `tool_calls[]`，**`arguments` 要 `JSON.stringify`**（陷阱 2） |
| `toLlmUsage(usage, res)` | pi → 我們 | **`inputTokens = input + cacheRead`**（陷阱 1）、`cachedInputTokens = cacheRead`、`outputTokens = output` |

### 5.3 `src/llm.ts`（換內臟）

對外形狀見 `DESIGN §5`（`LlmResult`）。兩支函式收斂成一條路徑：

```ts
async function run(messages, tools, model, onTextDelta?): Promise<LlmResult> {
  const m = modelFor(model);
  const ctx = toPiContext(messages, tools);
  const stream = models.streamSimple(m, ctx);
  let final;
  for await (const ev of stream) {
    if (ev.type === 'text_delta') onTextDelta?.(ev.delta);
    if (ev.type === 'done' || ev.type === 'error') final = ev.message;
  }
  if (final.stopReason === 'error') throw new Error(`LLM upstream error: ${final.errorMessage}`);
  return { message: toOpenAiMessage(final), usage: toLlmUsage(final.usage), contextWindow: m.contextWindow, stopReason: final.stopReason };
}
```

`complete()` = `run(..., undefined)`，`completeStreaming()` = `run(..., onTextDelta)`。

**驗收方式：`npm test` 必須綠，而且只有 `tests/unit/llm-wire.test.ts` 的回應面斷言
被改過。** 任何 `tests/integration/` 的失敗都是重構改到了行為，先停下來想清楚。

### 5.4 Phase 2 之後

| Phase | 內容 |
|---|---|
| **2** | 七個 `complete()` 呼叫點改讀 `res.message` / `res.usage.inputTokens`；`ensureUsable` 退休；`window.ts` 瘦身（D6） |
| **3** | D3 的 `responseId` 回填（背景打 `/api/v1/generation?id=`，patch 帳本那一筆） |
| **4** | 接第二個 provider 證明價值：Azure OpenAI **或**本機 llama.cpp。這是整條線的**商業目的**，別跳過 |
| **5** | `src/coding-agent/pi.ts`（spawn `pi --mode json`），跟 claude/codex/opencode 並排 |

七個呼叫點：`agent.ts`（×2）、`triage.ts`、`vision.ts`、`context/compact.ts`、
`rooms/orchestrator.ts`、`geo/{judge,synth,engines}.ts`（都走 `geo/meter.ts`）。

---

## 6. 沒驗證的事（照實記，別當成已知可用）

- **pi 對真實 OpenRouter 端點沒跑過。** spike 全程打的是自家假端點。第一次接真的
  可能會遇到 auth header、`HTTP-Referer`/`X-Title` 之類的 OpenRouter 慣例問題。
- **`/api/v1/generation?id=` 的回填（D3）完全沒試過。** 連那個端點回什麼欄位、
  多久之後才有資料、要不要 auth，都還沒查。Phase 3 第一件事是先 curl 一次。
- **`npm run dev:cli` / web UI 從頭到尾沒跑過**（這一輪只跑自動測試）。
  Phase 2 結束後一定要照 `DESIGN §8.2` 手動走一遍，特別是**貼圖片**那條路徑。
- **pytest 那層只在 macOS + Python 3.14 跑過**，用 `npx tsx` 起後端。CI 沒設。
- GEO 的實際帳面差異沒量過（只知道方向：改採 gateway 回報值）。

---

## 7. 地雷

- **`getRole()` 未知 id 會靜默 fallback 到 `DEFAULT_ROLE`**（id `assistant`，
  而 `roles/roles.json` 裡**沒有** `assistant`）。所以 `/api/dispatch` 傳 `assistant`
  會 404，但 `runTurn({roleId:'assistant'})` 會安靜地用預設角色跑完。
  寫 pytest 時被咬過一次，測試已改用 `pm`。
- **`config.ts` import 當下凍結 env**（見 §3）。
- **`tests/api/.venv` 要自己建**：`npm run test:api:setup`（已加進 `.gitignore`）。
- **npm / pnpm 混用**：`node_modules` 底下 npm 與 pnpm 的標記都在。這一輪用的是 **npm**
  （`package-lock.json` 較新，文件也全是 npm）。別中途換。
- **`star-map-y/` 那層不是 git repo**，所以 `star-map-y/CLAUDE.md` 的修改沒有版控。
  這一輪動過它（收工檢查指令加上 `npm test`）。

---

## 8. 一句話提醒

這條線的價值是**地端 provider 相容性**，不是「換一個比較安心的核心」。
如果一個半月只夠做一件大事，那件事應該是 **auth + 多使用者**，不是這條。
兩條分開走，這條隨時可以停在任何一個 phase —— 每個 phase 都是可獨立 commit、
可回退、不動任何持久化格式的（`.sessions/`、`.usage/`、`.context/` 全都不碰）。

回退：`git checkout refactor/core`。沒有資料遷移。
