# HANDOFF — 多使用者隔離（2026-08-30）

> 接手這條線用的。設計與判斷的完整記錄在
> [`stored_design_multi_user.md`](stored_design_multi_user.md)（§9 是實作後的實況）；
> 系統的靜態描述看 `CLAUDE.md`。同一天稍早的兩條線：
> [auth](HANDOFF-2026-08-30-auth.md)（門）、[任務流程](HANDOFF-2026-08-30-tasks.md)。

---

## 0. 你在哪裡

| | |
|---|---|
| 分支 | `refactor/vite_multiUser_stateFlow_pwa`（**沒有 push**，remote 是公開 repo）|
| 狀態 | 設計文件的期 0–3 全部做完；**期 4（能力按 operator）2026-08-30 晚補上** |
| 檢查 | vitest **189** ＋ tsc ＋ pytest **51** 全綠；兩邊 build 綠 |
| 實跑 | 開機遷移、雙人登入、**docker 沙箱雙人實跑**（見 §5.1）|

**這條線是 auth 那輪的續集**：auth 做的是「門」（誰進得來），這輪做的是門後面的
「牆」（進來之後誰看得到誰的東西）。

---

## 1. 一句話總結

**用路徑隔離，不是用檢查隔離。** 每一個屬於人的東西都住在
`WORKSPACE_DIR/<store>/<ownerSub>/` 底下，所以某個 handler 漏掉一次擁有者檢查，
仍然讀不到別人的東西 —— 因為那條路不通往那裡。

```
WORKSPACE_DIR/
  .sessions/<sub>/   .memory/<sub>/   .context/<sub>/   .rooms/<sub>/
  .tasks/<sub>/      .push/<sub>/     .geo/<sub>/
  files/<sub>/       ← 工具的工作區（write_file / read_file / shell 的 cwd）
  .usage/ledger.jsonl   .monitor/threads.jsonl   ← 刻意共用，讀的時候才切（§4）
  .auth/  .health/       ← 系統自己的，本來就不屬於任何人
```

`Owner.sub` 是 Google 的 `sub`（不是 email —— email 會被重新指派），或 auth 關掉時
的 `solo`。**CLI 與 Discord 沒有登入者，所以永遠是 `solo`。**

---

## 2. 兩條邊界，不是一條

`Owner` 是**誰**；`sessionKey` 是**他的哪一段對話**。

key 現在**只在同一個 owner 內唯一** —— 每個人都有一個 `cli`、都有一個 `room:main`。
所以任何跨人比對 key 的東西都必須把 owner 一起帶上。這輪有三個地方是這樣壞的：

| 地方 | 只用 key 的後果 |
|---|---|
| abort registry | 你按停止會停掉別人同名的回合；`listAborting()` 回報別人的 key |
| coding harness 行程表 | 你按停止會 SIGKILL 掉別人正在跑的 harness（幾分鐘的付費工作）|
| docker 沙箱 | 第二個人**接手第一個人還活著的容器**，裡面已經掛好對方的工作區 |

⚠️ `sandboxKey` 用 `.` 當分隔符是刻意的：`ownerSegment` 把 sub 驗證成
`[a-zA-Z0-9_-]`，所以 sub 永遠不含點。用 sub 可能包含的分隔符，
`owner "a_" + key "b"` 和 `owner "a" + key "_b"` 就是同一個沙箱。有測試釘住。

---

## 3. 三個「編譯器幫得上忙 / 幫不上忙」的教訓

1. **給 owner 預設值等於沒做隔離。** 第一版把 store 的 owner 寫成
   `owner: Owner = SOLO_OWNER` —— tsc 全綠，九個呼叫點一個都沒被要求改，全部安靜地
   記到 solo。**改成必填**，編譯器當場把九個都列出來。`BaseEvent.ownerSub` 同理，
   它一設必填就抓出 20 個發射點。
2. **選填欄位是編譯器看不見的洞。** `track()` 的 `ownerSub` 是選填，健康探測沒帶，
   於是 `killSession` 永遠不匹配、逾時的探測子行程再也不會被殺。tsc 全綠。
3. **一個人的白名單是所有這些 bug 都看不見的設定。** pytest 每一個既有 fixture 都
   只放一個 email。新增的 `backend_two_users` 才是能看見問題的那個 —— 而它一上線就
   被啟動閘門擋下來，那也是對的。
4. **第 1 課漏了兩個地方，而且都是同一個形狀。**（2026-08-30 晚補）`RunTurnOptions.owner`
   當時留成 `owner?: Owner` 配 `?? SOLO_OWNER`，三個 `runTurn` 呼叫點裡
   `delegate_to_role` 就是沒傳 —— 所以**每一個委派的子回合都以 solo 在跑**：
   子 session、記憶、context、工具工作區全部寫到別人的目錄，兩個人同時委派還共用同一個。
   tsc 全綠、168 個 vitest 全綠、47 個 pytest 全綠。
   最毒的一點：那個檔案自己會讀 `ctx.owner` 去發事件，所以 **UI 上的歸屬是對的**，
   只有落地的檔案不對。改成必填之後編譯器立刻把它指出來。
5. **同一輪也漏了帳本，而帳本是唯一補不回來的那個。** `UsageEntry.ownerSub` 當時
   留成選填（`BaseEvent.ownerSub` 改必填了，這個沒有），於是 `geo/meter.ts` 呼叫
   `meterLlm` 時整個沒帶 —— **每一次 GEO 診斷的 probe / judge / synth 都記在 solo**。
   而且比歸屬錯更糟：`budgetGate` 查的是那個人的累計、記進去的是 solo 的，所以
   **他的 GEO 花費永遠不會累積到自己的額度上**，跑再多次都撞不到上限。
   `runGeoDiagnosis` 明明拿著 `Owner`（budgetGate 和 saveReport 都用了），
   只是往下傳給三個 helper 時只傳了 `sessionKey` 這個字串。
   修法：讀寫兩種形狀拆開 —— `UsageEntry` 維持選填（它同時描述**磁碟上已經有的**
   舊資料，那些行是真的沒有擁有者），新增 `NewUsageEntry = UsageEntry & { ownerSub: string }`
   給 `recordUsage`/`appendUsage`；`MeterContext.ownerSub`、triage / compact / vision
   的同名欄位全部改必填（那三個的真實呼叫端本來就有傳，是潛在洞）；
   GEO 則把 `sessionKey` 換成 `GeoMeter { sessionKey, ownerSub }`，讓「傳了一個忘了另一個」
   不可能發生。

---

## 4. 幾個拍板，以及為什麼

**Q：會議室共用還是按人？** → **按人。**「虛擬公司當然共用」是誘人的讀法，但那會讓
房間變成疊在第一套之上的**第二套隔離模型**：WS 要一條規則給私人 session、另一條給
房間事件，每加一個事件型別都要先歸類。按人只有一條規則。代價講明白：兩個人沒辦法
坐在同一間會議室 —— 真要的時候那是「共用房間」這個功能，刻意設計出來的。

**Q：帳本要不要拆成每人一份？** → **不要。** 拆了會打壞**每一個**預算，因為
`budgetGate` 是把整份加總的：每人一份帳本 = 一個全域上限被兩個人各花一次。
所以**逐筆按人過濾、聚合維持全域**。共用上限是你受它拘束的約束，藏起來只會讓
「預算已用盡」出現在畫面上時哪裡都找不到解釋。

monitor 的 `countToday()` 更硬：那是**這把 token 的**每日配額，不是人的。按人算會
告訴第二個使用者他今天第 1 次呼叫，而共用額度早就沒了。

**Q：`PROJECTS_ROOT` 怎麼隔離？** → **隔離不了，但可以只給一個人。**
它是機器的磁碟，不是誰的資料，所以沒有「按人切目錄」這個選項。
原本的處理是啟動閘門擋住「兩個人 + 它還開著」；**期 4 把它改成按 operator 授權**
（§5）—— 分辨出「可以登入」和「可以碰這台機器」是兩句不同的話之後，
第二個人進來就不用再拿你自己的工具去換。

**Q：資料庫呢？** → **還是不用。** 三個觸發條件（多 replica / 真的做使用者管理 /
跨使用者稽核查詢）一個都還沒到。而且就算上了 DB，`write_file` 和 `shell` 還是需要
一個目錄 —— DB 只買到一半。

---

## 5. 能力按 operator（`src/capabilities.ts`）＋ 啟動硬閘門（`src/startupGuard.ts`）

三項通到主機的能力 —— `shell`（host 後端）、`PROJECTS_ROOT` 的兩個讀取工具、
`dispatch_coding_task` —— **沒有路徑可以隔離**。所以它們改成只有 **operator** 拿得到：

```
AUTH_OPERATOR_EMAILS=yale918@gmail.com   # AUTH_ALLOWED_EMAILS 的子集
```

- 沒設 ＋ 白名單只有一個人 → 就是那個人（本 repo 一直以來的樣子，行為不變）
- 沒設 ＋ 白名單兩個人以上 → **沒有人**。忘了設一個環境變數不可以等於把主機發出去
- auth 整個關掉 → 都算 operator（單人共用工作區，本來就是這樣）
- `SOLO_OWNER`（CLI／Discord）→ 算 operator。人已經坐在這台機器前面了，拿掉 shell 沒有換到任何安全

過濾點只有一個：`runTurn` 的工具過濾鏈。使用者回合、房間發言、`/api/dispatch`、
以及**委派的子回合**全部經過它。另外補了 `/api/files` ——它是 `PROJECTS_ROOT`
唯一不經過工具的出口，而且前端不帶 `root` 參數時預設會掃兩個根。

還有 `POST /api/roles/:id`（原本的漏點 #11，**現在拍板了**）：讀開放、寫只有 operator。
`saveRole` 寫的是 `roles/roles.json`，一個路徑上沒有任何 owner 目錄的 repo 檔 ——
它是公司設定，跟 `PROJECTS_ROOT` 同一類「本來就共用」，不是忘了分割的個人資料。
所以 guest 改它會改到**operator 的回合**（每個角色的模型、harness、工具白名單）。
它**不是**提權路徑（`agent.ts` 的 operator 過濾跑在 `role.tools` 之後，
guest 把 `shell` 加進白名單也照樣被剝掉），理由只是「一個人能替所有人改寫的共用設定，
歸 operator」。要做成按人覆寫是一個真的功能，不是一行。

### 5.1 `shell` 是條件式的 —— 而且 docker 已經解決了第二個人的問題

第一版的 `HOST_TOOLS` 無條件包含 `shell`，但 `startupGuard.ts` 兩個檔案之外早就寫著
docker / e2b 是安全的。**兩處對同一件事意見不一致，而嚴格的那邊是錯的那邊**：
它擋掉了唯一一個「可以安全分享」的通主機能力。

閘門的理由查證過，是真的：沙箱 key 是 `${ownerSub}.${sessionKey}`
（`sandbox/types.ts`），唯一的掛載是那個 owner 自己的工作區，容器跑
`--cap-drop ALL --security-opt no-new-privileges --read-only`，而且
**一個環境變數都沒傳進去** —— 裡面沒有 operator 的任何金鑰。

**2026-08-30 晚實跑**（`SHELL_BACKEND=docker`，真 docker daemon，兩個 owner 同一個
sessionKey `cli`）：

```
A 寫入 → A 的機密        B 寫入 → B 的機密
A 讀回 → A 的機密        ✅ 沒被 B 蓋掉
A 的容器看得到的檔案 → secret.txt   （只有自己的）
容器裡的憑證數量 → 0     ✅
實際容器 → yagent-sbx-user-a.cli / yagent-sbx-user-b.cli   ← 兩個，不是一個
```

最後一行正是 §2 表格裡「第二個人接手第一個人還活著的容器」那條，現在證實堵住了。

**所以那個結論要改**：讓第二個人能用 `shell`，**不需要**那個沒設計的「每人自帶憑證」，
只需要 `SHELL_BACKEND=docker`。真的沒救的只剩兩項 ——
`dispatch_coding_task`（花你的訂閱）和 `PROJECTS_ROOT`（機器的磁碟）。

⚠️ **這是「檢查」，不是「路徑」**，跟這輪的核心原則相反 —— 但 `shell` 沒有別的地方
可以指。所以緩解方式是這個 repo 已經在用的那招（`isPublicApiPath()`）：
把**受限的東西**列成一份名單 `HOST_TOOLS`，`tests/unit/capabilities.test.ts`
拿它跟真的工具名對釘，新增工具忘了列進去會在那裡爆掉。

**閘門的觸發條件因此改了**：從「`AUTH_ALLOWED_EMAILS` 超過一個人」變成
「**operator** 超過一個人」。第二個人登入不再需要關掉你自己的工具；但兩個 operator
還是拒絕啟動 —— 那就是兩個人用你的身分在同一台機器上跑任意程式，process 裡的任何
過濾都不會讓它變安全。

**為什麼是拒絕而不是警告**：警告是一行印在沒人看的伺服器上的日誌，而它預告的失敗是
無聲的。閘門的意義是「不安全的設定不能靠**忘記**抵達」。開機另外印一行
`describeOperators()`，因為「roster 解析成沒有人」跟「解析成你」在開機畫面上長得一樣。

錯誤訊息一次列出全部違規項、每項都帶怎麼關 —— 只說「不行」的拒絕會被人用刪掉檢查
來繞過，一次報一個問題會把五分鐘的修正變成五次部署。

---

## 6. 遷移（`src/migrate.ts`，開機跑一次，冪等）

舊的扁平 workspace 會被搬成新佈局。麻煩的地方**正好證明了期 0 的必要**：舊檔案身上
沒有寫擁有者，只能推論 ——

1. `MIGRATE_OWNER_SUB` 如果有設，它贏
2. 否則 `.tasks/` 底下如果**剛好只有一個**非 solo 的 owner 目錄，就是他
3. 否則 `solo`

**有歧義就不搬**：兩個 sub 代表舊資料是混的，猜任何一個都是把某人的對話歸給另一個人。

⚠️ 兩個副作用，都會印在開機日誌上：
- **CLI 與 Discord 會從空的開始**（它們永遠是 solo，而資料歸給了真 sub）。
  要改回來就 `MIGRATE_OWNER_SUB=solo` 重搬。
- **virtualenv 搬了就壞**（絕對路徑烙在 `bin/activate` 裡）。這台機器上的
  `.venv-docx` 就是，要用的話請 agent 重建。

---

## 7. 沒做 / 沒驗證的事（照實記）

- **第二個人可以登入，你自己的工具也還在。`shell` 他也能用了** —— 只要
  `SHELL_BACKEND=docker`（見 §5.1，已實跑）。真的給不了的只剩
  `dispatch_coding_task` 和 `PROJECTS_ROOT`，那兩項要「每人自己帶憑證」，仍然沒設計。
- **`POST /api/roles/:id` 誰都能改全公司設定**（漏點 #11）。大概是刻意共用，
  同 `roles.json` / `skills/` / `knowledge/` —— 但沒有人明確決定過。
- **從來沒有兩個真人同時用過。** 雙人路徑全部是 pytest 用兩把 JWT 驗的
  （`tests/api/test_multi_user.py`），不是兩台裝置兩個 Google 帳號。
  **這是現在該做的下一件事** —— 期 4 就是為了讓它做得成而做的。
- ~~`AUTH_OPERATOR_EMAILS` 沒有 pytest 覆蓋~~ **已補**：`tests/api/test_operator_capabilities.py`
  ＋ `backend_operator` fixture（兩人白名單、一個 operator、**主機工具全開** —— 那正是
  期 4 之前開不起來、所以從來沒被測過的那個設定）。四個測試都驗證過「把
  `isOperator` 改成永遠 true 就會紅」。
  ⚠️ 過程中撞到兩個坑，都記在測試檔的 docstring 裡：`saveRole` 解析的是 cwd 的
  `./roles/roles.json`（不是 `WORKSPACE_DIR`），所以成功的寫入會改到開發者的 repo 檔 ——
  這大概就是這個端點一直沒有測試的原因；還有 `/api/dispatch` 回 202 之後回合還在背景跑，
  helper 提早返回會讓那個回合吃掉**下一個測試檔**排隊的假回覆（症狀是每次跑都換一個
  無關的測試失敗）。
- ~~`SHELL_BACKEND=docker` 的雙人情境沒實跑過~~ **已實跑**，見 §5.1。
- **前端一行都沒動**，所以 UI 上沒有任何「這是誰的」的呈現。目前不需要（每個人
  只看得到自己的），但將來若要顯示擁有者就得動。

---

## 8. 這一輪的 commit

`aad2303` Owner 搬出 tasks/ → `bbdbe0a` 期 0 擁有者寫進資料 →
`345a9cd` 期 1a 四個對話 store 按人 → `0e51c12` 期 1b WS 過濾＋停止按人 →
`9a98b10` 啟動硬閘門 → `6b68fc3` 遷移的 CLI/Discord 提醒 →
`565d60a`/`b43bc85` 文件 → `df14b5d` 雙人 fixture →
`1abff84` 期 2a 工具工作區 → `cb17880` 期 2b+3b monitor/geo/帳本視野＋user 預算 →
`fbfa289` 本文件

**期 4（2026-08-30 晚）**：`ab61901` 修 `delegate_to_role` 掉 owner ＋ `owner` 改必填 →
`bf68ea7` 能力按 operator（`src/capabilities.ts`）＋ 閘門改看 operator 人數 →
帳本那一輪：GEO 計費掉 owner、寫入端 `ownerSub` 改必填、清掉剩下的預設值。

---

## 9. 一句話提醒

這輪反覆出現的是同一件事：**「編譯器沒有抱怨」不等於「做對了」。**
給 owner 一個預設值、把欄位設成選填、白名單只放一個人 —— 三種寫法都全綠，
而三種都讓隔離不存在。要讓編譯器幫忙，就得刻意把東西設成**必填**，
並且**測試要跑在會出問題的那個設定上**。

而期 4 補的那一課是這句話的下一層：**這條規則自己也會被漏掉。**
第 1 課寫下來的當天，`RunTurnOptions` 還留著一個 `owner?:` 配 `?? SOLO_OWNER`，
`UsageEntry.ownerSub` 也還是選填 —— 兩個都撐過了整整一輪的「全綠」，
而後者害每一次 GEO 診斷的花費都記錯人、還繞過了那個人的預算上限。

所以把欄位設成必填不是收工的動作，是**要一路做到沒有任何一個預設值為止**。
2026-08-30 晚做完的那一遍：`src/` 裡剩下的 `SOLO_OWNER` 全部是「這裡確實沒有登入者」
的明講（CLI、Discord、dogfood 腳本、健康探測、遷移），沒有一個是預設值。
下次改到這一塊，先跑：

```bash
grep -rn "?? SOLO_OWNER\|= SOLO_OWNER\|owner?:" src --include="*.ts"
```

有東西冒出來，先問它是不是又一個沒人會發現的洞。
