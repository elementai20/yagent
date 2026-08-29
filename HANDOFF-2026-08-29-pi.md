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
| 狀態 | Phase -1 / 0 / **1 / 2 / 3 已完成**（Phase 1 順手吃掉了 Phase 2 的大半與 Phase 3 的全部，見 §5；D6 隨後補完，見 §5.6） |
| 工作區 | 乾淨 |
| 檢查 | `npm run test:all` → vitest **84** + tsc + pytest 14，全綠；`npm run build` 綠；`npm --prefix ../yagent-web run build` 綠 |
| 實跑 | **對真的 OpenRouter 跑過**：純文字 / 串流 / tool call / vision 四條路徑，上游釘選有效，帳本欄位齊全（§4.1） |

**Phase 4 延後**（沒有 Azure 租戶／GPU 可測，見 §5.5），縫留在 `registerEndpoint()`。
**下一步是 Phase 5**：`src/coding-agent/pi.ts`，跟 claude/codex/opencode 並排。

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

| | 決定 | 現況 |
|---|---|---|
| **D1** | 只留一條 LLM 程式碼路徑。`completeStreaming` 那段用 `index` 認 tool call 槽位的 chunk 重組（約 60 行）直接刪掉，`config.enableStreaming` 從此只控制「要不要發 `llm:delta`」 | ✅ |
| **D2** | `ensureUsable()` 退休，改檢查 `result.stopReason === 'error'`。**已實測不損失診斷力**（見 §4 F4） | ✅ |
| **D3** | 走 **(c)**：記 `responseId`，非同步打 OpenRouter `/api/v1/generation?id=` 回填帳本，同時拿回 `upstream` 與權威成本。不接受 (a) 的損失 | ✅ 但**做法不同**：欄位還在 response body 裡，`llm/sniff.ts` 直接撿回來，沒有退化可補（§5.3） |
| **D4** | 計量先收斂成一支 `meterLlm()`（不含 pi）—— **已完成**，見 §3 | ✅ |
| **D5** | 逐模型 provider pin 的解析留在 `config.ts`，套用點搬到 `compat.openRouterRouting` | ✅ 提前到 Phase 1 |
| **D6** | `window.ts` 的三層 fallback 退休，`contextWindow` 由 pi 的模型目錄供應，`MODEL_CONTEXT_TOKENS` 保留為最終覆寫 | ✅ 見 §5.6（有一項照實記的退化） |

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

**63 → 71 → 現在 84 個 vitest + 14 個 pytest。** 細節在 [`tests/README.md`](tests/README.md)，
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

Phase 1 守住了這條規則。**但兩個假端點（fixture，不是測試）改過** —— 每次呼叫都串流之後，
「不管有沒有要求串流都回 JSON 文件」的假端點會讓 `kind: 'raw'` 那批測試靜默失去意義。
理由與做法見 §5.4。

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

## 4.2 §8.2 手動驗收的結果（2026-08-29 稍晚）

| §8.2 | 結果 |
|---|---|
| 1 `dev:cli` 跑一個會用工具的請求 | ⚠️ 用 `dist/` 直接跑 `runTurn` 驗過（工具真的執行、檔案真的落地），但 `channels/cli.ts` 的 readline 那層沒跑 |
| 2 web timeline 的 tool call／result 卡片 | ✅ `LOOP 1 write_file → done` / `LOOP 2 read_file → done` 正常渲染 |
| 3 context 儀表的百分比 | ✅ 有百分比條 |
| 4 壓縮 | ❌ **完全沒發生** → 查出跨回合永遠不觸發，已修（見 §5.7） |
| 5 貼圖走 vision | ✅ §4.1 |
| 6 會議室 | ✅ moderator 點三人、各講一次、transcript `user → engineer → ceo → qa` |
| 7 比對 ledger | ✅ §4.1，沒有欄位退化 |
| 8 兩邊 build | ✅ |

第 4 項是這輪驗收唯一撈到的真 bug，而且**只有實際跑才會發現** ——
71 條自動測試沒有一條測「跨回合」，因為它們都在一個回合裡呼叫 `compactHistory`。

驗收過程還撈到兩件跟這條線無關、但更貴的事：
`minimax/minimax-m3` 不做 tool calling（§7 地雷第一條），
以及 m2.7 未釘上游時同一回合帳單擺盪 8 倍（`.env.example`）。

---

## 4.1 對真的 OpenRouter 跑過（2026-08-29，Phase 1 收工）

§6 原本列的第一條「pi 對真實 OpenRouter 端點沒跑過」已經關掉。用 build 出來的
`dist/llm.js` 直接打 `.env` 裡真正的端點與 key（`minimax/minimax-m3`，
`OPENROUTER_PROVIDER_ONLY=minimax/minimax-m3:DeepInfra`），四條路徑都通：

| 路徑 | 結果 |
|---|---|
| `complete()` 純文字 | 正常，`contextWindow: 524288`（catalog 供應，不是 env） |
| `completeStreaming()` + tool call | 正常，`stopReason: toolUse`，`arguments` 是合法 JSON 字串 |
| vision（`describeImage`，4×4 PNG） | 正常轉成中文描述 —— §8.2 最擔心的那條 |
| 帳本 | `upstream: DeepInfra`、`cachedInputTokens: 128`、`costUSD` 是 **gateway 回報值** |

一筆真實的 ledger entry（vision 那次）：

```json
{"sessionKey":"pi-smoke","provider":"openrouter","model":"minimax/minimax-m3",
 "inputTokens":355,"outputTokens":82,"cachedInputTokens":128,
 "upstream":"DeepInfra","costUSD":0.000160928}
```

**沒有一個欄位退化。** 上游釘選也真的釘住了（`upstream` 三次都是 DeepInfra）。
沒有遇到 auth header / `HTTP-Referer` / `X-Title` 之類的 OpenRouter 慣例問題。

---

## 5. Phase 1 做了什麼（已完成）

目標是「`src/llm.ts` 換內臟、行為完全等價」。結果比計畫多做了一些，因為**回傳型別一改，
七個呼叫點就非改不可** —— 所以 Phase 2 的大半跟 Phase 3 的全部順手一起做掉了。

### 5.1 新增的四個檔案

| 檔案 | 做什麼 |
|---|---|
| `src/llm/providers.ts` | 自己註冊一個 pi provider（`id: 'yagent'`），`modelFor(id)` 手工組出 `Model`。**不用 pi 內建的 `openrouterProvider()`** —— 它讀 `OPENROUTER_API_KEY` 又寫死 openrouter.ai，而 yagent 的契約是 `OPENAI_API_KEY` + `OPENAI_BASE_URL` 打任何相容端點。Phase 4 接 Azure / llama.cpp 就是在這裡再加一個 `createProvider`。 |
| `src/llm/adapters.ts` | OpenAI 形狀 ↔ pi 形狀，四個純函式，13 條單元測試（`tests/unit/llm-adapters.test.ts`）。 |
| `src/llm/sniff.ts` | **pi 丟掉的兩個 OpenRouter 欄位撿回來**（見 5.3）。 |
| `tests/unit/llm-adapters.test.ts` | 上面那 13 條。 |

`modelFor` 有兩個欄位**刻意不吃 catalog 的值**，雖然 catalog 有：

- **`reasoning` 一律 `false`。** catalog 說 m3 是 `true`，那會讓 pi 在 request body 加一個
  `reasoning: {effort: ...}` 區塊。現在的請求沒有這東西，Phase 1 的契約就是 wire 不變。
- **`cost` 一律 0。** 成本由 `usage/meter.ts` 決定（gateway 回報值優先，退回 `billing.json`）。
  讓 pi 的價目表在這裡回答，等於憑空多出第二套計價規則。

另外 `compat.supportsStore: false` —— pi 預設會塞一個 OpenAI 專屬的 `store: false`，
這個 stack 從來沒送過，關掉才叫等價。

### 5.2 `src/llm.ts`：一條路徑，60 行重組邏輯刪掉

`complete()` 與 `completeStreaming()` 現在都走同一個 `run()`，差別只有有沒有給
`onTextDelta`。**D1 落地**：那段用 `index` 認 tool call 槽位的 chunk 重組沒了，
`ENABLE_STREAMING` 從此只控制「要不要發 `llm:delta`」。

**D2 落地**：`ensureUsable()` 退休，改成檢查 `final.stopReason === 'error'`。

⚠️ 但是有一件**設計文件沒預料到的事**，而且它會靜默地讓工具跑錯：

> **pi 在串流過程中會「寬鬆解析」工具參數的 JSON**（`parseStreamingJson`），所以模型吐出
> 壞掉的 `{"q": ` 到我們手上時，已經變成一個**看起來很合理的物件**。照 §4 陷阱 2 直接
> `JSON.stringify` 回去，`agent.ts` 就會解析成功、然後**帶著憑空生出來的參數去執行工具**。

修法：從 `toolcall_delta` 事件把**模型真正吐出來的原文**依 `contentIndex` 累起來
（5 行，不是 60 行 —— pi 已經幫我們認好槽位了），`toOpenAiMessage` 優先用原文。
壞掉的 JSON 就還是壞的，`agent.ts` 既有的「把 parse error 當成該次呼叫的結果餵回去讓模型重試」
那條路才活著 —— 也就是 `tests/integration/agent-loop.test.ts` 釘的那條。
順帶：`.sessions/` 存的 `arguments` 字串跟換之前 byte-identical。

### 5.3 `src/llm/sniff.ts`：D3 的損失沒有發生

DESIGN §6 D3 說「`upstream` 與 gateway 回報成本會退化，走 (c) 事後回填」。
實際上不用等 —— **pi 只是在解析時丟掉了這兩個欄位，它們還在 response body 裡。**

pi 每次請求都可以帶自己的 `fetch`，所以 `createSniffer()` 把 response body `tee()` 開，
一份給 pi、一份自己讀，掃 SSE frame 找 `provider` 與 `usage.cost`。**不重新實作任何協定** ——
SSE 分幀、tool call 組裝、錯誤處理全部還是 pi 的事。約 60 行。

於是 `UsageEntry.upstream` 與「gateway 回報成本優先於價目表」兩件事**完全沒退化**，
`tests/integration/usage-ledger.test.ts` 與 `meter.test.ts` 一個字沒改就綠。

`/api/v1/generation?id=` 的回填仍然有價值（那是**結算後**的權威成本，跟串流當下回報的
可能不同），但它現在是「錦上添花」而不是「修補退化」。`LlmResult.responseId` 已經留著了。

**D5 也在這一輪落地**（本來排 Phase 3）：`modelFor` 反正要組 `Model`，pin 就直接填進
`compat.openRouterRouting`，`llm.ts` 的 `routing()` 刪掉。解析仍在 `config.ts`。

### 5.4 兩個假端點改了（測試檔一個字沒改）

**規則守住了**：`tests/integration/` 與 `tests/api/` 的**測試**全部原封不動地綠，
`tests/unit/llm-wire.test.ts` 只動回應面斷言，請求面一個字沒動。

但兩個 **fixture** 改了，理由是同一個：

> pi 是 stream-first，所以**每一次呼叫都帶 `stream: true`**。兩個假端點原本不管有沒有
> 要求串流，都回 JSON 文件。SSE 解析器讀 JSON 文件會看到「空的串流」，於是每個
> `kind: 'raw'` 的測試都不再測到它想測的東西（而是測到「串流沒有 finish_reason」）。

所以 `tests/fakes/openai-server.ts` 與 `tests/api/fake_llm.py` 現在都會**看 `stream` 旗標**：
要串流就回 SSE。這是把假端點修得更像真的 gateway，不是把測試改鬆
—— 真的 OpenRouter 在 200 之後遇到上游失敗，就是用 `data: {"error": ...}` 報的。

### 5.5 剩下什麼

| Phase | 內容 | 狀態 |
|---|---|---|
| **2** | 七個呼叫點改讀 `res.message` / `res.usage.inputTokens` | ✅ 型別一改就非做不可 |
| **2** | D2 `ensureUsable` 退休 | ✅ |
| **2** | D6 `window.ts` 瘦身 | ✅ §5.6 |
| **3** | D5 pin 搬到 `compat.openRouterRouting` | ✅ §5.3 |
| **3** | D3 `upstream` / 成本回填 | ✅ 損失沒發生（§5.3）；`/api/v1/generation` 回填變成可選 |
| **4** | 接第二個 provider（Azure **或** llama.cpp） | ⏸ **延後**（2026-08-29 Yale 拍板）：手上沒有 Azure 租戶也沒有 GPU 機器。這三個 backend 的價值全部是「對上某個端點的怪癖」，沒機器就只能盲寫。**留好的是縫不是實作** —— `src/llm/providers.ts` 的 `registerEndpoint()`，該用哪個 pi API 模組都寫在註解裡 |
| **5** | `src/coding-agent/pi.ts`（spawn `pi --mode json`） | ⬜ 順手 0.5 天 |

### 5.7 壓縮跨回合不會觸發（驗收時撈到，已修）

`compact.ts` 的觸發點在迴圈每一圈的開頭 —— 那是唯一保證歷史一致的位置，選得對。
錯的是判斷用的兩個數字（`contextWindow` / `lastPromptTokens`）都是**每回合重置**的
區域變數，開頭是 `undefined`，所以第 1 圈條件恆為 false。而「不呼叫工具、直接回答」
的回合根本沒有第 2 圈。

→ **照聊天真正的形狀成長的 session（一次一個短回合）從來不會壓縮**，只會長到 provider 拒絕。

修法是把讀數從 `.context/<key>.json` 讀回來 —— 儀表本來就在寫那個檔，存的正是
「上一次呼叫時視窗有多滿」。分母（視窗）多一個條件：只有上一回合同一個模型才沿用，
否則走過 vision 模型（524288）的 session 會拿那個視窗去量 204800 的模型。

⚠️ 沒改的限制：`MIN_KEPT_MESSAGES=12` + `MIN_SUMMARISED_MESSAGES=6` 表示**少於 18 則
一律不壓縮**。真實視窗（204800）下通常不是瓶頸，但「少數幾則超大工具結果」會撞到。

### 5.6 D6：`window.ts` 從 110 行剩 60 行

`getContextWindow()`、那個打 openrouter.ai `/api/v1/models` 的 6 小時快取、
還有 `FALLBACK_WINDOWS` 那張手維護的 regex 表，全刪。`window.ts` 現在只剩它本來就該做的
那一半：**把讀數存下來**，讓重新整理頁面不會空白。

分母改由 `llm/providers.ts` 的 `contextWindowFor()` 回答，同時查 **OpenRouter 與 OpenAI
兩份 catalog** —— 前者的 id 都有 `/`（`openai/gpt-4o-mini`），後者都是裸 id（`gpt-4o-mini`），
key 不會撞，所以兩份都查是安全的，而且代理 OpenAI 裸 id 的 gateway 也解得出來。
`agent.ts` 從「開回合前查一次」改成「從 `response.contextWindow` 讀」——
它只跟 `lastPromptTokens` 一起被用，而那個本來就要等第一個回應，所以沒有時間差。

實機比對：`.env` 沒設 `MODEL_CONTEXT_TOKENS`，m3 換前（現撈）換後（catalog）都是 **524288**。
分母沒變，UI 的 ctx 條不會動。

⚠️ **兩件事變差了，照實記：**

1. **catalog 凍結在釘死的 pi 版本。** 舊的第二層是現撈 openrouter.ai，比這份 code 新的模型
   也解得出來。現在比 pi `0.84.4` 新的模型會讀成 unknown（UI 顯示 token 數、沒有百分比條）。
   `MODEL_CONTEXT_TOKENS` 是當下的一行解法；長期解法是 bump pi。
2. **查表從 prefix regex 改成精確 id。** `gpt-5-something` 不再繼承 `gpt-5` 的窗口。
   這個是刻意的 —— 猜錯的分母是一個安靜的錯誤百分比，比「沒有百分比」糟。

`tests/integration/context-meter.test.ts` 的三條改了（**只有那三條**，而且它們測的是
被刪掉的那個函式，不是行為）。同檔案測 `context:update` 事件與 `.context/` 落地的沒動。
第三條順便改成端對端測：未知模型仍然發出讀數，只是沒有 `contextWindow` ——
「token 數沒有進度條」而不是「儀表整個不見」。

---

## 6. 沒驗證的事（照實記，別當成已知可用）

- **`npm run dev:cli` 的 REPL adapter 本身沒跑過。** `runTurn` 打真端點跑過很多次了，
  但 `channels/cli.ts` 那層 readline 沒有。它很薄，風險低，但沒驗就是沒驗。
  （web UI 那側已經驗完：timeline 的 tool call 卡片、ctx 百分比、會議室，見下。）
- **`/api/v1/generation?id=` 完全沒試過**（現在是可選項，不是必要修補）。
- **pytest 那層只在 macOS + Python 3.14 跑過**，用 `npx tsx` 起後端。CI 沒設。
- GEO 的實際帳面差異沒量過（只知道方向：改採 gateway 回報值）。
- **只驗過 OpenRouter 一個 provider。** Azure / Bedrock / llama.cpp 是 Phase 4 的事，
  而那才是這條線存在的理由。

---

## 7. 地雷

- **`getRole()` 未知 id 會靜默 fallback 到 `DEFAULT_ROLE`**（id `assistant`，
  而 `roles/roles.json` 裡**沒有** `assistant`）。所以 `/api/dispatch` 傳 `assistant`
  會 404，但 `runTurn({roleId:'assistant'})` 會安靜地用預設角色跑完。
  寫 pytest 時被咬過一次，測試已改用 `pm`。
- **`config.ts` import 當下凍結 env**（見 §3）。
- **`OPENAI_MODEL` 必須是「會 tool calling」的模型，而且沒人會告訴你它不會。**
  2026-08-19 換成 `minimax/minimax-m3` 之後，迴圈**十天一個工具都叫不到**，
  而且完全沒有錯誤 —— 每次都回一句「我來幫你建檔案」就結束。實測 2026-08-29：
  m2.5 3/3、m2.7 3/3、**m3 0/18**（釘不釘上游、開不開 reasoning 都一樣；
  舊版 openai SDK 的 wire 也一樣叫不到，所以跟換 pi 無關）。
  m3 的**影像**能力是好的，壞的只有 tool calling，所以 `VISION_MODEL=m3` 可以留著。
  現在換模型之後 log 會講：`[loop] … offered N tools, model called none (model=…)`。
  完整脈絡見 `.env.example` 開頭那段。
- **pi 會寬鬆解析串流中的工具參數 JSON。** 壞掉的 `{"q": ` 到 `AssistantMessage` 上已經
  變成一個看起來合理的物件，直接 `JSON.stringify` 回去就會**帶著憑空生出來的參數執行工具**。
  `llm.ts` 從 `toolcall_delta` 累原文來擋這件事（§5.2）—— 動 `toOpenAiMessage` 時別把它拆了。
- **pi 一律回傳 `usage` 物件，沒回報時是全 0**，而舊的 OpenAI SDK 是 `usage` 整個不存在。
  「不存在」在下游是有意義的：`meterLlm` 不寫帳、`agent.ts` 不發 context 讀數。
  `toLlmUsage` 用 `totalTokens <= 0` 還原這個語意。
- **`models.stream()` 不是 `streamSimple()`。** 後者會自動塞
  `max_completion_tokens: model.maxTokens`（還會依 context 夾擠），等於憑空替每個請求
  加一個回應長度上限。要 wire 等價就得用前者。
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
