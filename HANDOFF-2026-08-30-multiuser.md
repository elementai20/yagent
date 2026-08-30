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
| 狀態 | 設計文件的期 0–3 全部做完 |
| 檢查 | vitest **168** ＋ tsc ＋ pytest **47** 全綠；兩邊 build 綠 |
| 實跑 | 真 workspace 複本上開機遷移、以搬遷後的 sub 登入拿回 21 個 session |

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

**Q：`PROJECTS_ROOT` 怎麼隔離？** → **隔離不了。** 它是機器的磁碟，不是誰的資料。
這是這輪唯一一個「做不到，所以改成拒絕」的地方 —— 由啟動閘門擋住「兩個人 + 它還開著」
這個組合。

**Q：資料庫呢？** → **還是不用。** 三個觸發條件（多 replica / 真的做使用者管理 /
跨使用者稽核查詢）一個都還沒到。而且就算上了 DB，`write_file` 和 `shell` 還是需要
一個目錄 —— DB 只買到一半。

---

## 5. 啟動硬閘門（`src/startupGuard.ts`）

`AUTH_ALLOWED_EMAILS` 超過一個人時，下面三項還開著就**拒絕啟動**：

| 開著的東西 | 為什麼擋 | 怎麼關 |
|---|---|---|
| `ALLOW_SHELL=true` + `SHELL_BACKEND=host` | host 後端沒有沙箱。cwd 已經是他自己的目錄了，但 `cd /` 照樣能跑 | `SHELL_BACKEND=docker`（會過）或 `ALLOW_SHELL=false` |
| `PROJECTS_ROOT` | 機器的磁碟，本質隔離不了 | 拿掉它 |
| `ALLOW_CODING_AGENT=true` | 在模型自己選的目錄裡，用你的訂閱跑 harness | `ALLOW_CODING_AGENT=false` |

**為什麼是拒絕而不是警告**：警告是一行印在沒人看的伺服器上的日誌，而它預告的失敗是
無聲的。閘門的意義是「不安全的設定不能靠**忘記**抵達」。

**為什麼看白名單而不是看現在誰登入**：兩個人在場會不安全的能力，從第二個人**可以**
登入的那一刻就不安全了。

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

- **第二個人可以登入了，但用不了工具。** shell / coding harness / `PROJECTS_ROOT`
  對他是關著的（閘門要求）。要讓他也能用，需要**每人自己帶憑證** —— 沒設計。
- **`POST /api/roles/:id` 誰都能改全公司設定**（漏點 #11）。大概是刻意共用，
  同 `roles.json` / `skills/` / `knowledge/` —— 但沒有人明確決定過。
- **從來沒有兩個真人同時用過。** 雙人路徑全部是 pytest 用兩把 JWT 驗的
  （`tests/api/test_multi_user.py`），不是兩台裝置兩個 Google 帳號。
- **`SHELL_BACKEND=docker` 的雙人情境沒實跑過。** 容器命名與掛載的邏輯改了，
  單元測試釘住 key 的形狀，但沒有真的起過兩個容器。
- **前端一行都沒動**，所以 UI 上沒有任何「這是誰的」的呈現。目前不需要（每個人
  只看得到自己的），但將來若要顯示擁有者就得動。

---

## 8. 這一輪的 commit

`aad2303` Owner 搬出 tasks/ → `bbdbe0a` 期 0 擁有者寫進資料 →
`345a9cd` 期 1a 四個對話 store 按人 → `0e51c12` 期 1b WS 過濾＋停止按人 →
`9a98b10` 啟動硬閘門 → `6b68fc3` 遷移的 CLI/Discord 提醒 →
`565d60a`/`b43bc85` 文件 → `df14b5d` 雙人 fixture →
`1abff84` 期 2a 工具工作區 → `cb17880` 期 2b+3b monitor/geo/帳本視野＋user 預算

---

## 9. 一句話提醒

這輪反覆出現的是同一件事：**「編譯器沒有抱怨」不等於「做對了」。**
給 owner 一個預設值、把欄位設成選填、白名單只放一個人 —— 三種寫法都全綠，
而三種都讓隔離不存在。要讓編譯器幫忙，就得刻意把東西設成**必填**，
並且**測試要跑在會出問題的那個設定上**。
