# 規劃 — 人助理／任務管理 POC（2026-08-30）

> 狀態：**規劃完成，準備動工**。
> 相關：[`stored_design_multi_user.md`](stored_design_multi_user.md)（多使用者隔離的完整設計）、
> [`HANDOFF-2026-08-30-auth.md`](HANDOFF-2026-08-30-auth.md)（auth 那條線）。

---

## 0. 要做什麼

一個「人助理」：把使用者的需求收進來，agent 擬成任務、執行、產出成果、存檔，
**中間有三個 human-in-the-loop 的關卡**。

```
內容 → 任務 ─○審核─→ 執行 → 成果 ─○編輯─→ 存檔 ─○回饋
```

圈圈＝人介入。第四個關卡（圖上沒畫但一定會發生）：**執行失敗**。

### 前提（已拍板）

| 項目 | 決定 |
|---|---|
| 使用者 | **目前只有 Yale 自己**，先做 POC |
| 行動端 | **PWA**，不做原生殼；**Android 優先**，iOS 之後再驗 |
| 推播 | **Web Push**（Android Chrome 不需安裝即可用）；LINE 之後再說 |
| infra | **不搬遷**，維持現況 |
| yerp 關係 | **不耦合**。可切換的 source，可以合作也可以單獨用 |

---

## 1. 為什麼是「回合結束才問」而不是「迴圈中途暫停」

三個關卡**全部落在階段之間，沒有一個落在階段中間** —— 審核在「任務擬好、執行未開始」，
編輯在「執行完、存檔未做」。每個 gate 都是天然的回合邊界。

而且人類的等待時間是**小時級**的（在開會、在睡覺）。迴圈中途暫停的代價是
`withSessionLock`（`src/session.ts:5`）那把鎖被握住幾小時，該會話什麼都跑不了；
再加上 ephemeral FS，暫停中的回合會在 redeploy 時蒸發。

**中途暫停在這裡沒有任何好處。** 它是為了「我可以跑 `rm -rf` 嗎」那種十秒決定而存在的。

> 界線：如果之後要做「執行階段中，每個工具跑之前都要核准」，**那才是中途暫停**，
> 是另一個問題，不要跟這個混在一起。

### 但「回合結束才問」一個人不夠：要 **顯式狀態機**

單純的回合結束是「agent 講完話，人回一則新訊息」，狀態活在聊天記錄裡。
桌面勉強能用，**手機上不行** —— 你不會想用打字「可以」來核准任務。
你要的是一張卡片、一個 ✓、一個 ✗，通知點下去直接跳到那張卡。
那需要一個有 id、有 status 的任務物件。

---

## 2. 可切換的 Task source

這個 repo 已經做過三次同樣的事：`Executor`（sandbox）、`CodingAgent`、`ThreadsSource`。
照抄第四次。

```
src/tasks/
  types.ts    — Task / TaskResult / TaskStatus / TaskStore 介面 / Owner
  flow.ts     — 狀態機（轉場與守衛），後端無關
  index.ts    — factories map + getTaskStore() + listTaskStores()
  local.ts    — files-as-truth：.tasks/<ownerSub>/<id>.json
  erp.ts      — 之後才寫（理由見 §2.3）
```

```ts
export interface Owner {
  sub: string;      // AuthUser.sub；單使用者時就是一個固定值
  email?: string;   // erp 後端要用它對到 app_user
}

export interface TaskStore {
  readonly name: string;
  create(input: NewTask, owner: Owner): Promise<Task>;
  get(id: string, owner: Owner): Promise<Task | null>;
  list(filter: TaskFilter, owner: Owner): Promise<Task[]>;
  update(id: string, patch: TaskPatch, owner: Owner): Promise<Task | null>;
  addResult(taskId: string, r: NewResult, owner: Owner): Promise<TaskResult>;
  listResults(taskId: string, owner: Owner): Promise<TaskResult[]>;
}
```

選擇方式跟 `ThreadsSource` 一致：`TASK_STORE=local|erp`（預設 `local`）
＋ 每角色可覆寫 `role.taskStore`，`listTaskStores()` → `/api/task-stores`。

### 2.1 資料模型

```ts
Task {
  id, title, status, roleId, sessionKey
  content   // 內容 —— 使用者原始需求，永不覆蓋（raw 的精神，已驗證過的原則）
  spec      // 任務 —— agent 擬的可執行架構
  feedback  // 回饋 —— 這次 flow 的改善意見
  rejectCount, error?, ownerSub, todoId?   // todoId = 跟 yerp 的可選橋接
  createdAt, updatedAt
}

TaskResult {  // 獨立集合，不是 Task 上的字串欄位 —— 見 §2.2 第 2 點
  id, taskId, kind, title, body, url?, ownerSub, createdAt
}
```

```
draft ──(agent 擬好)──→ pending_approval ──○審核✓──→ running ──→ pending_review
                              │                                        │
                              └──○審核✗──→ draft（帶理由，上限 3 次）    ○編輯✓
                                                                        ↓
running ──執行失敗──→ failed ──○(第四個 gate)                        archived ──○回饋──→ done
```

### 2.2 三個刻意的設計判斷

1. **狀態機在 store 之上，不在每個後端裡。** `flow.ts` 擁有所有轉場，store 只做笨的 CRUD。
   不這樣切，`local.ts` 和 `erp.ts` 會各自實作一次審核邏輯然後**必然漂移**。
   同一個手法見 `src/threads/parse.ts`（兩個後端餵進同一個共用解析器）。

2. **成果從第一天就是獨立集合。** yerp 的 outcome 是獨立 entity、有自己的 id、
   一個 todo 可以有多個（`list_outcomes` 收 `todoId`）。local 若做成
   `Task.result: string`，兩個後端形狀就對不上，`erp.ts` 永遠接不進來。

3. **沒有 fallback —— 跟 threads 相反，是故意的。** `threads_trend` 配額用完退回 browser
   沒問題（讀取，最壞換個地方拿資料）。**task 不能這樣**：ERP 連不上就默默寫本機檔案，
   結果是任務散在兩個 store、ERP UI 上看不到，而你以為它在那裡。連不上就報錯。

### 2.3 `erp.ts` 現在不要寫

yerp 現在缺三樣：`PENDING_APPROVAL`、`PENDING_REVIEW`（它只有 OPEN/DOING/DONE）、
以及 feedback 欄位。要嘛改 yerp schema，要嘛流程狀態留在 yagent 而 ERP 只當鏡像 ——
**這個決定等真的要用 ERP 當 source 那天再做**，現在做等於猜。

而且這個 repo 已經有現成教訓：`src/coding-agent/codex.ts` 從沒對真的 binary 跑過，
CLAUDE.md 自己寫著「這種東西一個就夠了」。

**期 1 只出 `local`**，`listTaskStores()` 回 `['local']`。介面留好，第二個後端是加一個 factory。

### 2.4 這也解掉了「兩套 todo 會不會搞混」

同一時間只有一個 source 有效，模型根本看不到另一套工具。
比用 `role.tools` 白名單擋乾淨。

---

## 3. 多使用者：介面現在就做對，實作之後再補

切開兩件事：

- **形狀決定** —— 現在做。之後補要動每一個呼叫點，而且已寫進去的資料**永遠歸不了戶**
- **實作**（過濾、擁有者檢查、per-user workspace root）—— 之後做，純加法，不回頭改介面

`src/tasks/` 現在就做這四件（成本接近零）：

1. **每個方法都收 `owner`** —— POC 傳同一個常數。多使用者版本是改一個過濾條件，不是改六個簽名
2. **`.tasks/<ownerSub>/<id>.json`** —— 第一天就按人分目錄，路徑守衛自動變成按人守衛
   （`stored_design_multi_user.md` 選項 2 的核心論證）
3. **`GET /api/tasks` 第一天就按已認證使用者過濾** —— 現在是 no-op，但那行程式碼**存在**
4. **`ownerSub` 寫進每一筆 Task 和 TaskResult**

立場：**新的子系統一出生就是多使用者正確的，舊的（sessions / rooms / ledger）之後再補。**
不用現在停下來重構 20 個檔案，也不用之後為新資料付遷移成本。

`stored_design_multi_user.md` 期 1–3 維持不排期，但期 0 的
「`ownerSub` 寫進 ledger / rooms / sessions」跟這次一起做，就三個欄位。

---

## 4. 分期

### 期 1 — 任務狀態機（後端，~3 天，完全不動 UI）

- [ ] `src/tasks/types.ts` — Task / TaskResult / Owner / TaskStore 介面
- [ ] `src/tasks/flow.ts` — 狀態機（轉場、退回上限 3、失敗路徑）
- [ ] `src/tasks/local.ts` — `.tasks/<ownerSub>/<id>.json`
- [ ] `src/tasks/index.ts` — factories + `getTaskStore()` + `listTaskStores()`
- [ ] agent 工具：`create_task` / `submit_task_spec` / `submit_result`
- [ ] REST：`GET /api/tasks`、`POST /api/tasks/:id/{approve,reject,accept,feedback}`、`GET /api/task-stores`
- [ ] 核准 → 走 `/api/dispatch` 起回合，跑在子 session `task:<id>`
- [ ] `AgentEvent` 加 `task:*`
- [ ] 回饋注入 `buildSystemPrompt`（tag = 角色＋任務類型，同 tag 最近 5 條）
- [ ] `skills/task-flow/SKILL.md`
- [ ] 順手：`ownerSub` 補進 `UsageEntry` / room / session
- [ ] **✅ 驗收：用現有聊天介面把整條 flow 走一遍**

> **分工要守住**：agent 有工具**送進** gate，人有 endpoint **通過** gate。
> agent 不能自己核准自己 —— 這條界線就是之後三張卡片能成立的原因。

### 期 1.5 — Vite 遷移（~1 天）

排在這裡而不是最後，因為期 2/3 是四五天的新 UI：先換再寫，只寫一次、
而且是在最終的棧上寫。HMR 也快很多。

- [ ] 照 `eai-erp-web` 的形狀（**不要用 CRA，已不維護**）
- [ ] 元件完全不動（純 React + Tailwind + shadcn）；只換入口、建置、env 命名
- [ ] Vite 預設輸出 `dist/`，**正好對上 `WEB_DIST`** → `out/`→`dist/` 改名 hack 消失
- [ ] 清掉 `zbpack.json` 那個「別刪這檔」的地雷

### 期 2 — Gate UI（~2 天）

- [ ] 任務清單（按 status 分組，「等你」的排最前）
- [ ] 三張卡：審核（✓/✗＋理由）、編輯（可改 result 再 ✓）、回饋（純輸入）
- [ ] 手機版 layout（sidebar 已有 Sheet 抽屜，接著改）
- [ ] 「內容」入口：打字 / 語音（`useSpeech.ts`）/ 拍照（`/api/describe`）—— **預設語音**

### 期 3 — 推播與 PWA（~2 天）

- [ ] `needs_attention` 事件（帶 taskId + 哪個 gate）
- [ ] VAPID + `.push/` 訂閱存放 + `web-push` 送出 + 410 端點清理
- [ ] `vite-plugin-pwa`：manifest + SW + precache
- [ ] `push` → 通知 + `navigator.setAppBadge()`；點擊 deep link 到卡片
- [ ] **需要一個 HTTPS 網址** —— SW 強制 secure context，`http://192.168.x.x` 註冊不了

### 之後（不排期）

多使用者實作、`erp.ts` 後端、LINE channel、iOS 驗證、Capacitor。

---

## 5. 記著但不擋 POC 的兩個風險

1. **Zeabur FS 是 ephemeral，`.tasks/` 會在 redeploy 時消失。**
   POC 在本機不影響。上線前必須解（掛 volume，或搬到 ERP 那台 Hetzner k3s）。
2. **PWA 的 service worker 強制 HTTPS。** 手機連 `http://192.168.x.x:3001` 註冊不了 SW，
   就沒有推播也沒有紅點。期 3 之前要準備一個 HTTPS 入口（Zeabur 或 tunnel）。

---

## 6. 平台事實（查證過，供之後參考）

- **紅點不能脫離推播存在。** `navigator.setAppBadge()` 只能在程式碼執行時呼叫；
  app 關著時唯一能喚醒 service worker 的就是推播事件。
  「不要推播但要紅點」＝紅點只在你打開 app 時更新＝沒有意義。
- **iOS Web Push 需要 16.4+ 且必須「加入主畫面」**，無法程式化提示安裝。
  **Android Chrome 不需安裝即可推播。**
- **LINE Notify 已於 2025-03-31 停止服務**，要走 LINE Messaging API。
- Web Push payload 是端對端加密的（aes128gcm），推播服務讀不到內容；
  但鎖定畫面的文字看得見 → 通知只寫「任務 #12 等你審核」，內容進 app 才看。
