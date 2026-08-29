# DESIGN — `new-core/pi`：把 LLM 層換成 pi-ai

> 分支：`new-core/pi`（從 `refactor/core` @ `d2fc943` 開出，帶著逐模型 provider pin 的未提交修改）
> 狀態：**Phase -1 / 0 / 1 / 2 / 3 已完成**；Phase 4 **延後**（沒有租戶／GPU 可測，理由見 §7），
> 縫已經留在 `src/llm/providers.ts` 的 `registerEndpoint()`。
> 進度、實際做法與偏離設計的地方，看 [`HANDOFF-2026-08-29-pi.md`](HANDOFF-2026-08-29-pi.md) §4.1–§5。
> 範圍：**只有 LLM 層**。auth／多使用者是另一條線，另一個分支，見 §9。

---

## 0. 一句話

`npm install @earendil-works/pi-ai`，把 `src/llm.ts` 的**內臟**換成 pi 的多 provider 引擎，
**對外簽名維持**，讓 `agent.ts` 的迴圈、32 個工具、事件匯流排、前端、session 格式**全部不動**。

換來的是：Azure OpenAI／Bedrock／llama.cpp／任意自架端點的相容性由 pi 負責 —— 這是賣地端案時
會一直流血、而且跟 yagent 的產品價值無關的那一段。

---

## 1. 決定了什麼、沒決定什麼

**決定：**
- 換 `pi-ai`（LLM 層），**不換** `pi-agent-core`（迴圈層）。理由見 §9。
- 歷史／session 繼續用 OpenAI 的 `ChatCompletionMessageParam[]` 形狀。**不遷移 `.sessions/`。**
- 工具繼續用現在的 `Tool` 介面與 JSON Schema。**32 個工具零改動**（§3 已驗證）。
- 事件（`AgentEvent`／`bus`）與前端 `store.ts` 完全不動。

**已拍板（2026-08-29，Yale：「一次做到位，都照你的建議」）：**
- **D3 → (c)**：記 `responseId`，非同步打 OpenRouter `/api/v1/generation?id=` 回填帳本，
  同時拿回 `upstream` 與權威成本。不接受 (a) 的損失。
- **D5 → 搬家**：逐模型 pin 的解析留在 `config.ts`，套用點改成 `compat.openRouterRouting`。
- **D6 → 一起做**：`window.ts` 的三層 fallback 退休，`contextWindow` 由 pi 的模型目錄供應，
  `MODEL_CONTEXT_TOKENS` 保留為最終覆寫。
- **測試先行**：Phase 0 之前先建測試框架（見下方 Phase -1），沒有回歸網就不動 `llm.ts`。

---

## 2. 縫合線在哪

```
                    ┌─────────────────────────── 不動 ───────────────────────────┐
  channels/  →  agent.ts (runTurn 迴圈)  →  tools/ (32 個)  →  events bus  →  web UI
                          │                                        session.ts (.sessions/*.json)
                          │  complete() / completeStreaming()
                          ▼
                ┌─────────────────────────────────────────┐
                │  src/llm.ts   ← 只有這裡換內臟           │
                │                                          │
                │  OpenAI 形狀 messages/tools              │
                │        │ toPiContext()                   │
                │        ▼                                 │
                │  pi Context { systemPrompt, messages,    │
                │               tools }                    │
                │        │ models.completeSimple()         │
                │        ▼        models.streamSimple()    │
                │  pi AssistantMessage                     │
                │        │ toOpenAiMessage()               │
                │        ▼                                 │
                │  LlmResult { message, usage, ... }       │
                └─────────────────────────────────────────┘
                          │
                          ▼
                @earendil-works/pi-ai
                （openrouter / azure / bedrock / llama.cpp / 任意 OpenAI 相容端點）
```

**重點：兩個 adapter 都住在 `llm.ts` 裡面。** 這條縫之所以成立，是因為
`CLAUDE.md` 早就寫了 *"`src/llm.ts` is the single swap point"* —— 這個設計現在收成。

---

## 3. 為什麼這條縫成立（三個已驗證的事實）

讀 pi 原始碼確認過的，不是推測：

**F1 — 工具的 JSON Schema 直接吃，不用轉。**
pi 的 `Tool<TParameters extends TSchema>` 看起來要 TypeBox，但實際送出去的路徑是
`packages/ai/src/api/constrained-sampling.ts:129`：

```ts
export function getJsonSchemaToolParameters(tool: Tool, strict: boolean | undefined): Tool["parameters"] {
    return (strict === true ? makeStrictJsonSchema(tool.parameters) : tool.parameters) as Tool["parameters"];
}
```

`tool.parameters` **原封不動送走**。TypeBox schema 在執行期本來就是 JSON Schema 物件，
所以我們現有的 `parameters: Record<string, unknown>` 加一個 `as unknown as TSchema` 就能用。
→ **`tools/` 底下一個檔案都不用改。**

**F2 — pi 有 `completeSimple()`，不是只有 stream。**
`packages/ai/src/models.ts:156` 的 `Models` 介面：

```ts
streamSimple(model, context, options?): AssistantMessageEventStream;
completeSimple(model, context, options?): Promise<AssistantMessage>;
```

→ `complete()` 與 `completeStreaming()` 兩支都有直接對應。

**F3 — 任意端點可以手工註冊，不需要 pi 官方支援那家。**
`createProvider({ id, name, baseUrl, auth, models: [...], api: openAICompletionsApi() })`
＋ `models.setProvider(...)`。`Model` 物件全是純資料（`id / baseUrl / cost / contextWindow /
maxTokens / input / compat`），可以直接手寫。
→ **地端 vLLM／llama.cpp／客戶的 Azure 專屬部署都是同一條路。** 這就是買 pi 的真正理由。

### F4 — spike 實跑確認（2026-08-29，`npx tsx` 打自家假端點）

上面三點是讀原始碼推的，這一輪是**真的跑起來**量的。四項確認、兩項新發現：

確認：
- 手工建的 `Model`（不在任何 catalog 裡）+ 自訂 provider 直接可用，auth 走我們自己的 key。
- 純 JSON Schema 的工具**原封不動送出去**（多帶一個無害的 `strict: false`）。
- `compat.openRouterRouting` → wire 上的 `provider: {"only":["DeepInfra"]}`。**D5 成立。**
- `completeSimple()` 內部就是 `stream: true` + `stream_options.include_usage`。**D1 成立**，
  只會剩一條路徑。
- 串流事件：`start / text_start / text_delta / text_end / done`，`text_delta.delta` 就是增量。
- 圖片：`{type:'image', data, mimeType}` → wire 上的 `image_url` data URL。vision 路徑很短。
- 錯誤：**不 throw**，回 `stopReason:'error'` + `errorMessage`。SSE 裡的上游錯誤訊息
  **有被保留**（實測 `Provider returned error: upstream is down` 原文帶出來），
  HTTP 500 也帶原文。**D2 成立且不損失診斷力。**

⚠️ 新發現 1 —— **`usage.input` 不含 cache，OpenAI 的 `prompt_tokens` 含**：

```
假端點回報 prompt_tokens=1000（其中 cached_tokens=640）
pi 解出來        input=360   cacheRead=640   totalTokens=1050
```

我們的 `UsageEntry.inputTokens` 現在的語意是「`prompt_tokens`，含快取命中」，
context 儀表的 `promptTokens`（「這次呼叫的視窗有多滿」）也是同一個數字。
所以 adapter **必須** `inputTokens = usage.input + usage.cacheRead`。
直接用 `usage.input` 會讓帳本與儀表雙雙少算，而且不會有任何東西壞掉 —— 只是數字錯了。
`tests/integration/usage-ledger` 那條 `inputTokens: 1000 / cachedInputTokens: 640`
就是為了擋這個。

⚠️ 新發現 2 —— **工具參數回來時已經是物件，不是 JSON 字串**：
`content: [{type:'toolCall', id, name, arguments: {path:'中文/a.md'}}]`。
`agent.ts` 目前拿 `tc.function.arguments` 當字串去 `JSON.parse`，所以 adapter 要
`JSON.stringify` 回去。（順帶：那條「壞掉的參數 JSON 要能復原」的路徑在 pi 之後
變成幾乎不可能發生 —— pi 自己會解析。既有測試仍然要綠，因為那是模型層的契約。）

`responseId` 有保留（`chatcmpl-fake`），**D3 的回填方案可行**；
`responseModel` 與上游名稱則如預期不見了。

---

## 4. 檔案級變更清單

| 檔案 | 動作 | 大小 |
|---|---|---|
| `src/llm.ts` | **重寫內臟**，簽名改一次（回傳 `LlmResult` 取代 `ChatCompletion`） | ~200 → ~260 行 |
| `src/llm/adapters.ts` | **新增**：OpenAI 形狀 ↔ pi 形狀的雙向轉換 | ~140 行 |
| `src/llm/providers.ts` | **新增**：從 config 組出 pi 的 `Models`（openrouter / azure / bedrock / custom） | ~90 行 |
| `src/usage/meter.ts` | **新增**：唯一的計量入口（見 Phase 0） | ~60 行 |
| `src/agent.ts` | 計量區塊改讀 `res.usage.inputTokens`（不是 `prompt_tokens`）；`res.message` | ~15 行 |
| `src/triage.ts` `src/vision.ts` `src/context/compact.ts` `src/rooms/orchestrator.ts` `src/geo/{judge,synth,engines,meter}.ts` | 改讀新形狀，計量改呼叫 `meterLlm()` | 各 3–10 行 |
| `src/context/window.ts` | `contextWindow` 改由 `model.contextWindow` 供應，OpenRouter 目錄查詢可退休（D6） | −50 行 |
| `src/config.ts` | 新增 provider 設定；`OPENROUTER_PROVIDER_ONLY` 去留看 D5 | ±40 行 |

**沒有出現在這張表上的東西，就是不會被碰到的東西**：`src/tools/*`（32 個）、
`src/events.ts`、`src/session.ts`、`src/roles/*`、`src/rooms/store.ts`、`src/coding-agent/*`、
`src/sandbox/*`、`../yagent-web/*`。

---

## 5. 新的 `llm.ts` 對外形狀

```ts
/** 正規化後的用量。欄位名刻意跟 pi 的 Usage 對齊，不再是 OpenAI 的 snake_case。 */
export interface LlmUsage {
  inputTokens: number;
  outputTokens: number;
  /** 由 provider 的 prompt cache 服務的 input tokens。 */
  cachedInputTokens: number;
  cacheWriteTokens: number;
  reasoningTokens?: number;
  costUSD: number;
  /** 哪個上游真的服務了這一呼叫。見 D3 —— 目前只有部分路徑拿得到。 */
  upstream?: string;
}

export interface LlmResult {
  /** 歷史仍然是 OpenAI 形狀，直接 push 進 messages[]。 */
  message: OpenAI.Chat.ChatCompletionMessage;
  usage?: LlmUsage;
  /** 這個模型的 context window，pi 的模型目錄直接給。 */
  contextWindow?: number;
  stopReason: 'stop' | 'toolUse' | 'length' | 'error' | 'aborted';
  errorMessage?: string;
}

export async function complete(
  messages: OpenAI.Chat.ChatCompletionMessageParam[],
  tools: OpenAI.Chat.ChatCompletionTool[],
  model?: string,
): Promise<LlmResult>;

export async function completeStreaming(
  messages: OpenAI.Chat.ChatCompletionMessageParam[],
  tools: OpenAI.Chat.ChatCompletionTool[],
  model?: string,
  onTextDelta?: (delta: string) => void,
): Promise<LlmResult>;
```

**輸入形狀完全不變**，所以 7 個呼叫點的「怎麼呼叫」一行都不用改，只有「怎麼讀回傳值」要改：

| 現在 | 之後 |
|---|---|
| `res.choices[0].message` | `res.message` |
| `res.usage.prompt_tokens` | `res.usage.inputTokens` |
| `res.usage.completion_tokens` | `res.usage.outputTokens` |
| `res.usage.prompt_tokens_details?.cached_tokens` | `res.usage.cachedInputTokens` |
| `resolveLlmCost(pricing, model, res.usage)` | `res.usage.costUSD` |

---

## 6. 設計決策（全部已拍板，§1 有摘要；這裡是每一項的理由）

### D1 — 只保留一條 LLM 程式碼路徑

現在 `llm.ts` 有 `complete()`（非串流）跟 `completeStreaming()`（自己把 chunk 重組回
`ChatCompletion`，含那段用 `index` 而非 `id` 認 tool call 槽位的邏輯）**兩份實作**。

pi 是 stream-first：`completeSimple()` 內部就是消費完整個 stream。所以之後：

- `completeStreaming()` = 消費 `streamSimple()` 的事件流，遇到 `text_delta` 就打 `onTextDelta`
- `complete()` = 同一條路徑，不給 `onTextDelta`

**那段最容易出錯的 chunk 重組邏輯（約 60 行）直接刪掉。** 這是這次重構最實在的一項收益。
`config.enableStreaming` 從此只控制「要不要發 `llm:delta` 事件」。

### D2 — `ensureUsable()` 退休

現在擋的是「OpenRouter 用 HTTP 200 + `error` body + 沒有 `choices` 回報上游失敗」，
不擋就變成裸的 `TypeError`。

pi 的 `StreamFn` 契約（`packages/ai/src/types.ts:20`）明文規定：
*"Must not throw for request/model/runtime failures. Failures must be encoded in the returned
stream with a final AssistantMessage with stopReason 'error' and errorMessage."*

→ 這個保證上移到 pi。我們改成檢查 `result.stopReason === 'error'`，錯誤訊息從 `errorMessage` 拿。
**行為不變，責任換人扛。**

### D3 — ⚠️ `upstream` 與「provider 回報的成本」會退化（**已拍板：走 (c)**）

這是**唯一真正的損失**，而且剛好損失在你花錢實測出來的那兩件事上：

1. **`UsageEntry.upstream`**：pi 的 `AssistantMessage` 有 `provider`（= `"openrouter"`）跟
   `responseModel`，但**沒有** OpenRouter 那個非標準的上游欄位（DeepInfra／Together／CoreWeave）。
   pi 的解析器把它丟掉了。
2. **`resolveLlmCost` 優先吃 provider 回報的 `usage.cost`**：pi 一律用自己的價目表算
   （`models.ts:878 calculateCost`）。它有分開算 `cacheRead` 費率，所以不會重蹈「price table
   高估 8 倍」那次的覆轍，但它不是 OpenRouter 說的那個數字。

三個選項：

| | 做法 | 成本 | 我的看法 |
|---|---|---|---|
| **(a)** | 接受損失，`upstream` 欄位留著永遠是 `undefined` | 0 | 帳本失去「帳單為什麼變 2.6 倍」的唯一解釋，不推薦 |
| **(b)** | 用 pi 的 `registerProvider` + custom streaming 包一層，自己抓上游欄位 | 3–4 天 | 等於把想刪掉的東西再寫一次 |
| **(c)** | **記下 `responseId`，非同步打 OpenRouter `/api/v1/generation?id=`，回填帳本** | 1 天 | **推薦** —— 同時拿回上游名稱**和**權威成本，而且是 fire-and-forget，不擋迴圈 |

推薦 **(c)**：`AssistantMessage.responseId` pi 有保留。在 `meterLlm()` 裡先用 pi 的估算值寫一筆，
再背景補一次 patch。這樣 `.usage/ledger.jsonl` 反而比現在更準（現在 streaming 路徑拿到的
`usage.cost` 也不一定是最終結算值）。

**已決定：一次做到 (c)。**

**⚠️ 後記（Phase 1 實作）：這一節的前提是錯的 —— 退化根本沒發生。**
pi 只是在**解析**時丟掉這兩個欄位，它們還好端端地在 response body 裡。pi 允許每次請求帶
自己的 `fetch`，所以 `src/llm/sniff.ts` 把 body `tee()` 開，一份給 pi、一份自己掃 SSE frame
找 `provider` 與 `usage.cost`（約 60 行，不重新實作任何協定）。
`UsageEntry.upstream` 與「gateway 回報成本優先」兩件事都沒退化，
`tests/integration/usage-ledger.test.ts` 一個字沒改就綠，實打真 OpenRouter 也確認了。

`/api/v1/generation?id=` 的回填仍然有價值 —— 那是**結算後**的權威成本，跟串流當下報的
可能不同 —— 但它現在是加分項，不是修補。`LlmResult.responseId` 已經留著了。

### D4 — 計量先收斂成一支（Phase 0）

現在有 **6 份幾乎一樣的計量程式碼**：`agent.ts:390`、`triage.ts`、`vision.ts`、
`context/compact.ts`、`rooms/orchestrator.ts`、`geo/meter.ts`。每一份都自己算
`provider = openaiBaseUrl.includes('openrouter') ? ... : ...`、自己 `loadBilling()`、
自己組 `UsageEntry`。

換 pi 會**逼你六個地方都改**。所以先做一個**不含 pi 的純重構**：

```ts
// src/usage/meter.ts
export async function meterLlm(
  res: LlmResult,
  ctx: { sessionKey: string; roleId?: string; model: string; channel: string; source?: 'llm' },
): Promise<number>
```

六處改成呼叫它。**這一步獨立可 build、可跑、可 commit**，也是整個分支最乾淨的回退點。

### D5 — `OPENROUTER_PROVIDER_ONLY` 怎麼處理（**已拍板：搬到 `compat.openRouterRouting`**）

你手上那份未提交的修改（逐模型 pin、`model:Provider` 語法、實測 `order` 是軟釘所以堅持用 `only`）
**方向跟 pi 完全一致** —— pi 把它放在 `model.compat.openRouterRouting`，也是**逐模型**的。

所以不是丟掉，是搬家：解析邏輯留在 `config.ts`，套用點從「request body 手工 merge」
變成「組 `Model` 物件時填 `compat.openRouterRouting`」。`.env.example` 裡那段實測紀錄
（DeepInfra 719 tokens vs Together 1,895、`order` 五次有四次跑掉）**原封不動搬過去**，
那是這個 repo 最值錢的註解之一。

**已決定：在這個分支上 commit（`e55d615`），並在 Phase 3 搬到 `compat.openRouterRouting`。**
實際上提前到 Phase 1 —— `modelFor()` 反正要組出 `Model` 物件，pin 就順手填進去，
`llm.ts` 的 `routing()` 同時刪掉。解析仍然留在 `config.ts`。

### D6 — `window.ts` 的模型目錄可以退休

現在解析 context window 的順序是：`MODEL_CONTEXT_TOKENS` → 打 OpenRouter `/api/v1/models`
（快取 6 小時）→ 內建對照表 → `undefined`。

pi 的 `Model` 物件**自己就帶 `contextWindow`**，而且涵蓋 20+ provider 而不只是 OpenRouter。
→ 那三層 fallback（約 50 行 + 一個快取）可以刪掉，改成 `model.contextWindow`。
`MODEL_CONTEXT_TOKENS` 保留當最終覆寫（自架端點 pi 也不知道窗口多大）。

**已決定：一起做。** 而且已查證 pi 的 OpenRouter catalog（333 個模型）涵蓋現用的
`minimax/minimax-m3`（`contextWindow: 524288`）與 m2.5／m2.7，所以這條路直接成立。

**後記（Phase 2 實作）：** 做了，`window.ts` 從 ~110 行剩 ~60，只負責存讀數。
解析搬到 `llm/providers.ts` 的 `contextWindowFor()`，同時查 OpenRouter 與 OpenAI 兩份
catalog（前者 id 都有 `/`，後者都是裸 id，key 不會撞），所以裸 `gpt-4o-mini` 也照樣解得出來。
`.env` 沒設 `MODEL_CONTEXT_TOKENS` 的實機環境，換前換後 m3 都是 524288 —— 分母沒變。

⚠️ **有一件事確實變差**，照實記：舊的第二層是**現撈** openrouter.ai，比這份 code 新的模型
也解得出來；catalog 則凍結在釘死的 pi 版本。比 pi 0.84.4 新的模型會讀成 unknown
（UI 顯示 token 數但沒有百分比條），`MODEL_CONTEXT_TOKENS` 是當下的一行解法。
另外查表從 prefix regex 改成精確 id，所以 `gpt-5-something` 不再繼承 `gpt-5` 的窗口 ——
猜錯的分母是個安靜的錯誤百分比，寧可不猜。

---

## 7. 實作階段

每一階段都要 `npm run build` 綠 **＋ 實際跑一遍**（repo 沒有測試框架，這是規矩）。

| Phase | 內容 | 產出 | 狀態 |
|---|---|---|---|
| **-1** | **測試框架 + 重構範圍的整合測試** | `tests/`、`vitest.config.ts`、`tsconfig.tests.json`、npm scripts | ✅ |
| **0** | 計量收斂成 `meterLlm()`（**不含 pi**） | `src/usage/meter.ts`；六處變一處，順帶修好 GEO 的漂移 | ✅ |
| **1** | 裝 pi-ai、寫 `providers.ts` + `adapters.ts`、`llm.ts` 換內臟，**但只接 OpenRouter** | 行為等價；vitest 84 + pytest 14 全綠；對真 OpenRouter 跑過 | ✅ |
| **2** | 七個呼叫點改讀新形狀；D2 `ensureUsable` 退休；D6 `window.ts` 瘦身 | 前兩項隨 Phase 1 一起做掉（回傳型別一改就非做不可），D6 隨後 | ✅ |
| **3** | D5 provider pin 搬到 `compat.openRouterRouting`；D3 的 `upstream` 回填 | D5 提前做了；D3 的**損失根本沒發生**，見下 | ✅ |
| **4** | 接第二個 provider 證明價值：Azure OpenAI **或** 本機 llama.cpp | 地端故事有 demo | ⏸ **延後**：沒有 Azure 租戶也沒有 GPU 機器可測 |
| **5** | 順手：`src/coding-agent/pi.ts`（spawn `pi --mode json`），跟 claude/codex/opencode 並排 | 多一個可選 harness | ⬜ |

原估 6–7 個工作天，Phase -1 到 3 實際落在估的內緣。

**Phase 4 為什麼延後（2026-08-29 決定）**：這三個 backend 的價值**全部**是「對上某個特定
端點的怪癖」—— tool calling 的形狀、回不回 `finish_reason`、thinking 格式。沒有那台機器
就只能盲寫，寫出來會是一份看起來完成、卻從沒跟它存在的理由講過話的程式碼。
`src/coding-agent/codex.ts` 已經是這種東西一份了（從沒對真的 `codex` binary 跑過），一份夠了。
**留好的是縫不是實作**：`registerEndpoint()` 把 baseUrl、憑證解析、以及 **pi 的 API 模組**
都變成參數，所以第二個端點是「再呼叫一次」加上 `modelFor` 裡一個分支。
該用哪個 API 模組（Azure 是 `azureOpenAIResponsesApi()`、Bedrock 走 `bedrock-provider` 的
SigV4、llama.cpp 是同一個模組配不同的 `compat` 開關）都寫在那個函式的註解裡。
接手時第一件事：**單獨驗這個端點的 tool calling**——它是端點之間最會安靜地不一樣的東西。

---

## 8. 驗收：怎麼證明沒壞

### 8.1 自動（Phase -1 已建好）

```bash
npm run test:all     # vitest 84 + tsc + pytest 14
```

規則寫在 `tests/README.md`：`tests/integration/` 與 `tests/api/` 在換 pi 前後**必須原封不動地綠**。
唯一允許改的是 `tests/unit/llm-wire.test.ts` 的**回應面**斷言（因為 `complete()` 的回傳型別
本來就要換成 `LlmResult`）；同一個檔案的**請求面**斷言不准改。

目前釘住的東西，正好覆蓋 §4 那張表上每一個會被動到的檔案：

| 測到什麼 | 在哪 |
|---|---|
| 送出去的 model／messages／tools JSON Schema／`tool_choice` | `unit/llm-wire` |
| `stream_options.include_usage`（少了帳本與儀表就瞎了） | `unit/llm-wire` |
| 逐模型 provider pin，以及「沒有自己那項的模型不准繼承別人的釘子」 | `unit/llm-wire` |
| 串流把跨 chunk 的 tool call 用 `index` 重組回來 | `unit/llm-wire` |
| HTTP 200 + error body + 沒有 choices → 真的錯誤（D2） | `unit/llm-wire` + `integration/agent-loop` |
| 工具呼叫、結果回填、壞掉的 JSON 參數可復原、未知工具、20k 截斷 | `integration/agent-loop` |
| advise 模式只給唯讀工具 | `integration/agent-loop` |
| 帳本每筆的 tokens／`cachedInputTokens`／`upstream`／成本來源優先序 | `integration/usage-ledger` |
| 預算閘：回合前擋、回合中每圈重查 | `integration/usage-ledger` |
| `context:update` 每圈發、`.context/` 落地、窗口解析三層（D6） | `integration/context-meter` |
| 壓縮切點不會讓 `tool` 訊息落單、摘要失敗要保留全歷史、摘要要計費 | `integration/compaction` |
| 串流與非串流的計量必須一致 | `integration/streaming-and-vision` |
| vision：圖片走 data URL、轉成字串、超大圖不花錢就擋掉 | `integration/streaming-and-vision` |
| triage：分級 → 迴圈上限、junk 回 medium、沒設 tier model 不准換模型 | `integration/triage` |
| REST 形狀、WS 事件流、`/api/dispatch` 202 | `api/` (pytest) |

### 8.2 手動（自動測試證明不了「真的能用」）

Phase 1 收工時，第 5 項與第 7 項已經用 `dist/` 直接打真 OpenRouter 驗過
（見 `HANDOFF-2026-08-29-pi.md` §4.1）：vision 正常，ledger 每個欄位齊全、
`upstream` 與 gateway 成本都在。剩下的是 UI 那一側，Phase 2 結束後照著跑一遍：

1. `npm run dev:cli`：一個會呼叫 2–3 個工具的請求，跑完。工具全部正常回值。
2. `npm run dev:web` + 前端：**timeline 的 tool call／result 卡片正常渲染**
   （這是 event 沒被改壞的證明）。
3. **context 儀表的百分比要出現**，數字跟換之前同一模型同一請求接近。
4. 壓縮：塞到 `COMPACT_AT_PCT` 之上，確認 `context:compact` 有發、摘要有生成。
5. 貼一張圖 → `/api/describe` 走 vision 路徑，正常轉文字（**這條路徑會走 pi 的 ImageContent**，
   是最可能出事的一條）。
6. 會議室：`room:main` 丟一句話，moderator 選人、成員各講一次。
7. **比對 `.usage/ledger.jsonl`**：換之前 / 換之後跑同一個請求，`inputTokens`／`outputTokens`
   要一致，`costUSD` 差距記錄下來（這是 D3 的實測值，不是猜的）。
8. `npm run build && npm --prefix ../yagent-web run build` 兩邊都綠。

---

## 9. 不做什麼，為什麼

**不換 `pi-agent-core`（迴圈層）。** 技術上可行 —— pi 的 `Agent` API 是 `agent.ts` 的超集合，
連 `beforeToolCall`（對應 `budgetGate`）、`transformContext`（對應 compaction）、
per-tool `executionMode`（對應唯讀工具並行）都對得上。不做的理由是三個隱藏成本：

1. 32 個工具的 `run(args, ctx)` → `execute()`，而 **pi 的工具沒有 `ctx` 參數**，
   `sessionKey/roleId/codingAgent/delegationDepth/shellTimeoutMs` 全要改成 closure。
2. pi 事件 → `AgentEvent` 的 adapter，不寫 `yagent-web/lib/store.ts` 的 reducer 全爛。
3. `.sessions/*.json` → pi 的 AgentMessage JSONL 遷移。

換來的是「迴圈邊角案例不用自己養」，但 `fa29907` 那一輪（triage／compaction／並行唯讀工具／
每回合 budgetGate）才剛硬化過，**那裡現在不流血**。

**而且關鍵是：換迴圈不會讓多角色少寫一行。** roles／rooms／delegate 本來就住在 `runTurn`
外面，pi 完全不知道有這些概念，它們在任何一案裡都是我們自己的程式碼。

**不做 auth／多租戶 —— 但那才是主線。** 買家口頭提的三件事裡，「多使用者／權限管控」
是目前最大的洞（`/ws` 和 `/api/dispatch` 完全沒有驗證，`sessionKey` 是 client 自己帶的字串，
任何人可以讀任何人的 session —— `channels/web.ts:198` 的註解自己寫了）。
pi 一點都不補這個，它自己 README 也明說沒有 permission system。
**那條線 4–5 週，另開分支，跟這個分支不衝突。**

---

## 10. 風險與回退

| 風險 | 緩解 |
|---|---|
| pi 是 pre-1.0（`0.84.4`，每 1–2 週一個 minor） | `package.json` **pin 死版本**，不用 `^`。只依賴 `pi-ai`，不碰 `pi-coding-agent` 的目錄慣例 |
| 上游修不動（README：新貢獻者的 issue／PR 預設自動關閉） | 縫合線只有 `llm.ts` 一個檔案，最壞情況把它換回 openai SDK，其他全不受影響 |
| pi 的模型目錄沒有你在用的模型 id | `Model` 物件可以手工建（F3），目錄只是方便，不是相依 |
| 成本數字對不上（D3） | Phase 2 驗收第 7 項就是量這個，用實測值決定要不要做 (c) |
| 影像路徑（vision）行為不同 | 驗收第 5 項單獨驗；`.env` 的 `VISION_MODEL` 沒設就整條路徑不啟用，可先關 |

**回退**：`git checkout refactor/core`。這個分支不改 `.sessions/`、不改 `.usage/`、
不改任何持久化格式，所以回退**沒有資料遷移**。

---

## 11. 接手

進度、脈絡與下一步的具體做法在 [`HANDOFF-2026-08-29-pi.md`](HANDOFF-2026-08-29-pi.md)。
Phase -1 與 Phase 0 已完成，pi-ai 已安裝並 spike 驗過，`src/llm.ts` 還沒動。
