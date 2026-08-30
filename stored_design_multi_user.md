# 設計評估 — 多使用者隔離（2026-08-30）

> 狀態：**期 0–3 全部實作完**（2026-08-30 晚）。剩下的只有「第二個人要能用工具」那件事 —— 見 §7 的表與 §9。
> 起點是 [`HANDOFF-2026-08-30-auth.md`](HANDOFF-2026-08-30-auth.md) §0
> 建議的第 2 項。auth 那輪做的是**門**，這份談的是門後面的**牆**。
> 事實基準是程式碼（2026-08-30，`new-core/pi` @ `7de15ec`），不是既有文件。

---

## 1. 現況：沒有資料庫，一顆都沒有

`package.json` 無任何 DB 依賴（pg / sqlite / prisma / drizzle / mongo / redis 全無）。
所有執行期狀態都是 `WORKSPACE_DIR` 底下的檔案（[[files-as-truth]]）：

| 落點 | 存什麼 |
|---|---|
| `.sessions/<key>.json` | 對話歷史 |
| `.memory/<key>.md` | 跨對話記憶 |
| `.rooms/<id>.json` | 會議室逐字稿 |
| `.usage/ledger.jsonl` | 每一筆花費 |
| `.context/<key>.json` | 視窗讀數 |
| `.monitor/threads.jsonl` | 外部呼叫紀錄 |
| `.auth/refresh/` | refresh token 雜湊 |

唯一在圖裡的資料庫是 **eai-erp 的**，另一個服務、走 HTTP，不歸這裡管。

### ⚠️ 前置條件：Zeabur volume 還沒掛

Zeabur 檔案系統是 ephemeral，**redeploy 會清掉上表全部內容**（`HANDOFF.md` §2.5 記著，
至今未處理）。這跟多使用者無關，但**必須先解決**，否則做出來的是「每人一份會在下次
部署消失的資料」。

---

## 2. 「多使用者隔離」是兩個問題，難度差一個數量級

- **(A) 資料隔離** — 誰的對話是誰的。
- **(B) 執行隔離** — 誰的 workspace 檔案、shell 沙箱、coding harness、API key、預算是誰的。

auth handoff 寫的「第二個人進來會看到你的全部對話」是 (A)。
**(B) 更嚴重而且沒被寫出來**：第二個人的 agent 會用**你的機器、你的 key、你的 Claude 訂閱**
跑 `shell` 與 `dispatch_coding_task`，還能用 `read_project_file` 讀 `PROJECTS_ROOT`
底下你機器上的每一個 repo。

---

## 3. 實際漏在哪（逐條有程式碼依據）

> **2026-08-30 更新**：1–8、10 全部堵掉了。**9（`PROJECTS_ROOT`）本質上堵不掉** ——
> 它是機器的磁碟，不是誰的資料 —— 所以改由啟動閘門擋住「兩個人 + 它還開著」這個組合。
> 11（`POST /api/roles/:id` 誰都能改全公司設定）還開著，那大概是刻意共用（同
> `roles.json` / `skills/` / `knowledge/`，公司共用設定不按人複製）。

| # | 漏點 | 位置 | 嚴重度 |
|---|---|---|---|
| 1 | **WS 無條件廣播給所有 client** | `src/channels/web.ts:502` `bus.onEvent` 迴圈整個 `clients` Set | 最高 — 不用猜 key，別人的 `llm:delta` 逐字流進你瀏覽器 |
| 2 | `/api/sessions` 列出磁碟上全部 key | `src/channels/web.ts:372` | 高 |
| 3 | `/api/sessions/:key`、`/memory`、`/context` 無擁有者檢查 | `src/channels/web.ts:378` | 高 |
| 4 | `/api/sessions/:key/abort` 誰都能中止誰 | `src/channels/web.ts:161` | 中 |
| 5 | **sessionKey 由前端自己產、伺服器完全信任** | `../yagent-web/lib/store.ts:526`（`web-<role>-<rand>`） | 高 — 任何 key 都送得進來 |
| 6 | 帳本全域，`UsageEntry` **沒有 owner 欄位** | `src/usage/types.ts:6` | 高 — 帳分不回去 |
| 7 | Budget scope 只有 `global\|provider\|key\|role`，**沒有 user** | `src/usage/types.ts:55` | 高 — 別人花完你的額度 |
| 8 | 工具 workspace 共用：`write_file` / `notes.md` / shell cwd | 全部同一個 `ctx.workspaceDir` | 高 |
| 9 | `PROJECTS_ROOT` 是機器的磁碟，本質無法按人隔離 | `src/tools/projectFiles.ts` | 高 |
| 10 | rooms / geo / monitor 全域 | `rooms/store.ts`、`geo/store.ts`、`monitor/threadsLog.ts` | 中 |
| 11 | `POST /api/roles/:id` 誰都能改全公司設定 | `src/channels/web.ts:239` | 中（可能是刻意共用） |

---

## 4. 要不要資料庫？**不要，現在不要**

理由不是「files-as-truth 很神聖」，是**資料庫解決不了會先痛的那個問題**。

按人隔離資料，檔案完全做得到 —— `WORKSPACE_DIR/.sessions/` 變成
`WORKSPACE_DIR/users/<sub>/.sessions/`，就這樣。而且**就算上了 DB，`write_file` 和
`shell` 還是需要一個目錄**，第 8、9 點一樣得用檔案系統解。DB 只解決一半，卻要付整個遷移。

### DB 變成必要的三個觸發條件（一個都還沒到）

1. **後端要跑多個 replica** —— 現在 `withSessionLock` 是行程內的一個 `Map`
   （`src/session.ts:5`），兩個實例就沒有鎖了。這是擴充問題，不是多使用者問題。
2. **要真的做使用者管理** —— 邀請、停權、角色權限。現在是一個 env 白名單
   `AUTH_ALLOWED_EMAILS`。人數到十幾個、要能在 UI 裡加人時，env 就不夠了。
3. **要跨使用者查詢或稽核** —— 誰在什麼時候花了多少。jsonl + grep 撐得住一段時間，撐不久。

### 但有一件事現在就要做，之後補不回來

**把擁有者寫進資料**：`UsageEntry` 加 `ownerSub`、room 加 `ownerSub`、session 檔加 owner。
零成本，而且是唯一一件「現在不做，將來要上 DB 時歷史資料就永遠歸不了戶」的事。

身分來源已經有了：`AuthUser.sub`（Google 穩定帳號 id，`src/auth/types.ts`），
刻意不是 email —— email 會被重新指派。

---

## 5. 三個設計選項

### 選項 1 — 把身分編進 sessionKey（`u:<sub>:web-<role>-<rand>`）

擁有者從 key 本身推得出來，每個端點的檢查就是字串比對，不需要新儲存。

- ✅ 最快，儲存形狀完全不動
- ❌ **`normalizeSessionKey` 是有損的**（`[^a-zA-Z0-9_-]` → `_`，`src/session.ts:26`，
  kg 筆記 [[sessionKey]] 明確警告過）。把身分放進一個會被有損轉換的字串，
  是拿安全邊界去賭一個消毒函式
- ❌ 解決不了第 8 點（工具 workspace 還是共用）

### 選項 2 — 每人一個 workspace root（**推薦**）

`WORKSPACE_DIR/users/<sub>/{.sessions,.memory,.rooms,.usage,...}`，
從已認證的使用者解析出 root，一路帶下去。

- ✅ **隔離是結構性的**：`resolveInWorkspace` 的路徑守衛已經存在
  （`src/tools/readFile.ts:7`），它會自動變成按人守衛。漏掉一個擁有者檢查也不會外洩，
  因為路徑根本走不到別人的檔案
- ✅ 同時解決第 8 點 —— 工具層**已經走 `ctx.workspaceDir`**（`src/tools/types.ts:3`），
  而 `src/agent.ts:282` 是**唯一的指派點**。這比直覺估的便宜非常多
- ✅ 刪一個使用者 = `rm -rf` 一個目錄
- ⚠️ 真正的工作量在另外 12 個**直接讀 `config.workspaceDir`** 的模組
  （session / memory / context / rooms / geo / ledger / monitor / sandbox / files-browse），
  要改成從回合上下文拿。其中 `src/monitor/threadsLog.ts:34` 的 `LOG_DIR` 是
  **module-level const**，這種最容易漏又最容易在測試裡看起來是對的
- ⚠️ 要明確切開「公司共用設定」（`roles.json` / `skills/` / `knowledge/` /
  `billing.json` 價目表）與「使用者狀態」。前者絕對不能按人複製

### 選項 3 — 上 SQLite

現在做等於用一次遷移換走一個能動的設計，而且第 8、9 點還是得另外解。
**建議延後**，觸發條件見 §4。

---

## 6. 需要拍板的四件事

1. **會議室是共用還是按人？** 「虛擬公司」在概念上是共用的。若共用，WS 過濾就不是
   「按使用者」而是「按房間成員」，規則完全不同。這一題會改變選項 2 的設計。
2. **錢怎麼算？** 加一個 `user` budget scope（同一把 key、每人一個上限），
   還是每人自己帶 key？前者簡單、你仍然付錢；後者才是真隔離。
3. **第二個人是真人還是你自己的另一台裝置？** 若只是後者，(B) 執行隔離整段可以不做，
   範圍砍掉三分之二。
4. **真人進來的話，`SHELL_BACKEND=host` 和 `PROJECTS_ROOT` 要不要硬性關掉？**
   建議做成啟動時的**硬閘門**而非設定偏好 —— 白名單超過一人時就拒絕以 host 後端啟動。

---

## 7. 建議分期

| 期 | 內容 | 狀態 |
|---|---|---|
| **0** | `ownerSub` 寫進 ledger / rooms / sessions / **AgentEvent** | ✅ 做完 |
| **1** | WS fan-out 過濾 + session 端點按人 + 不信任 client 給的 key | ✅ 做完 |
| **1.5** | 選項 2 的做法用在四個對話 store 上（`.sessions` / `.memory` / `.context` / `.rooms`）+ 舊資料遷移 | ✅ 做完 |
| **3a** | host shell / `PROJECTS_ROOT` / coding harness 的**啟動硬閘門** | ✅ 提前做完 |
| **0'** | 掛 Zeabur volume | ✅ Yale 已掛 |
| **2a** | `ctx.workspaceDir` → `files/<sub>/`、shell 沙箱按 owner、`/api/files` 按人 | ✅ 做完 |
| **2b** | monitor / geo / 帳本的視野 | ✅ 做完 |
| **3b** | `user` budget scope | ✅ 做完 |
| — | 讓第二個人也能用 shell / coding harness | ⬜ 需要真沙箱或每人自己帶憑證，見 §9 |

期 0 與期 1 就算最後決定不做完整隔離也值得做。

---

## 8. 與前端重構的關係

這份設計不依賴前端形態。~~期 1 的「伺服器不信任 client 給的 sessionKey」會動到前端~~
—— **結果前端一行都沒動**：改用每人一個目錄之後，client 給的 key 只是某個 owner
目錄「裡面」的檔名，它想送什麼 key 都行，最壞也只是命名到自己的一個檔案。
不信任變成了結構上的事實，而不是一條要去寫的檢查。

行動裝置 webview 那條線另有一個直接衝突：refresh token 是 **HttpOnly cookie，
`Path=/api/auth`**，而 webview 的 cookie 行為與 Google 對 embedded webview 的
OAuth 封鎖會讓這條路走不通 —— 那是 auth 的問題，不是 CSR/SSR 的問題。

---

## 9. 做完之後的實況（2026-08-30）

**拍板結果**：第二個人是真人（馬上）；會議室按人不共用；這一輪做到期 1。

**選項 2 贏了，而且比預估便宜。** 但它是分兩半的：四個「對話」store（sessions /
memory / context / rooms）現在就搬了 —— 因為期 1 的擁有者檢查在它們身上，做成路徑
比做成檢查更省也更安全。工具那半（`ctx.workspaceDir`、ledger、monitor、geo、sandbox、
files-browse）留在期 2。

**實作時才發現的三件事**（原文沒寫）：

1. **`owner` 給預設值等於沒做。** 第一版把 store 的 `owner` 寫成
   `owner: Owner = SOLO_OWNER`，tsc 全綠、九個呼叫點一個都沒被要求改，全部安靜地
   記到 solo。改成必填，編譯器當場列出全部。同理 `BaseEvent.ownerSub` 也是必填 ——
   它一上必填就抓出 20 個發射點，其中 `runRoomMessage` 整條路本來就沒有 owner。
2. **key 的碰撞不只在檔案上。** abort registry 和 coding harness 的行程登記表都只用
   sessionKey 當 key，而 key 現在只在 owner 內唯一 —— 兩個人都有 `cli`。前者會讓你
   按停止停掉別人的回合，後者會 SIGKILL 掉別人正在跑的 harness。
3. **選填欄位是編譯器看不見的洞。** `track()` 的 `ownerSub` 是選填，健康探測沒帶，
   於是 `killSession` 永遠不匹配、逾時的探測子行程再也不會被殺 —— tsc 全綠。

**舊資料歸戶是這輪最麻煩的地方，而它正好證明了期 0 的必要**：扁平檔案身上沒有寫
擁有者，只能推論（`MIGRATE_OWNER_SUB` > `.tasks/` 裡唯一登入過的 sub > `solo`），
而且有歧義時**拒絕搬**。這台機器上 `.tasks/` 底下是一個真的 Google sub，所以直接
搬去 `solo` 會讓人登入後看到空的 session 列表配滿的任務列表。

### 期 2、3 做完之後（同一天稍晚）

工具那半也搬了：`ctx.workspaceDir` → `files/<ownerSub>/`，shell 沙箱按 owner 分，
`/api/files` 只列自己的。monitor / geo / 帳本改成「共用檔案、讀的時候才切」。
`user` budget scope 補上。

**兩個新的判斷，都是同一條原則的兩面：**

1. **帳本與 monitor 不拆檔案。** 拆了會打壞每一個預算 —— `budgetGate` 是把整份
   加總的，每人一份帳本等於一個全域上限被兩個人各花一次。所以逐筆按人過濾，
   **聚合維持全域**：共用上限是你受它拘束的約束，藏起來只會讓「預算已用盡」
   出現時哪裡都找不到解釋。monitor 的 `countToday()` 更硬 —— 那是 **token 的**
   配額不是人的，按人算會告訴第二個人他今天第一次呼叫，而額度早就沒了。
2. **`PROJECTS_ROOT` 本質上隔離不了。** 它是機器的磁碟，不是誰的資料。所以它不是
   被「修好」，是被閘門擋住 —— 這是這輪唯一一個「做不到，所以改成拒絕」的地方。

**第二個人現在可以登入了，但能做的事會少一些。** 閘門仍然要求關掉 host shell、
`PROJECTS_ROOT`、`dispatch_coding_task` —— 那三項繞過工作區，不是換個目錄擋得住的。
`SHELL_BACKEND=docker` 已經可以通過（容器按 owner 命名、只掛他自己的工作區）。
要讓第二個人也能用 coding harness，需要的是**每人自己帶憑證**，那還沒設計。
