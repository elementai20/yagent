# HANDOFF — 人助理任務流程 + Vite + PWA 推播（2026-08-30）

> 接手這條線用的：脈絡、做完什麼、為什麼這樣選、下一步、會踩到什麼。
> 系統的靜態描述看 `CLAUDE.md` 與 `../.kg/`；同一天稍早的 auth 那條線看
> [`HANDOFF-2026-08-30-auth.md`](HANDOFF-2026-08-30-auth.md)。

---

## 0. 你在哪裡（接手先讀這一節）

| | |
|---|---|
| 分支 | `refactor/vite_multiUser_stateFlow_pwa`（backend 與 web **同名**分支） |
| main | 兩邊都已 fast-forward 到這條線的起點，**沒有 push**（remote 是公開 repo） |
| 狀態 | 任務流程做完並用真模型驗過；Vite 遷移做完；PWA/推播程式面做完 |
| 檢查 | vitest **150** ＋ tsc ＋ pytest **44** 全綠；兩邊 `build` 綠（8/30 收工清理後重跑過）|
| 實跑 | 真 OpenRouter 走完整條流程兩次，四份交付物，$0.06/趟 |
| 設計文件 | [`stored_design_multi_user.md`](stored_design_multi_user.md)、[`stored_plan_assistant_poc.md`](stored_plan_assistant_poc.md) |

### ⚠️ 這台機器現在的狀態

- ~~**`.tasks/` 還沒有持久化保障。**~~ **Yale 已經掛上 volume**（2026-08-30）。
- **`WEB_ORIGIN` 現在是逗號分隔的清單**，`.env` 裡有三筆（dev server / monolith /
  一個 cloudflared quick tunnel）。tunnel 網址換了要同時改這裡和 Google console。
- **`AUTH_REDIRECT_URI` 被註解掉了**（`.env`）。不設時會從請求推導（讀
  `x-forwarded-proto`），localhost 推出來的值與原本那行完全相同，而經過 tunnel 時
  會正確推出 tunnel 的網址。**釘死它會讓手機永遠被導回 localhost。**
- **`.env` 有 VAPID 金鑰**（這輪產生的，gitignored）。
- 那些「別的 session 留下的未提交改動」**已經各自成 commit 收掉了**（web 的 📎 貼圖按鈕、
  四個 repo 的 `eai-erp` → `yerp` 路徑同步）。四個 repo 現在都是乾淨的工作目錄，
  唯一剩的是 `yerp-web/run_yale.sh`（Yale 自己的一行 dev script，沒動它）。

### 接手可以做的事（Yale 說任務系統先到這邊，之後再迭代）

1. **掛 volume**（他的操作）—— 不做的話下面全部會在 redeploy 時消失。
2. **手機上真的驗一次推播** —— 程式面做完了，但送達真實裝置沒驗過（§6）。
3. ~~`pi.ts` 把 OpenRouter 的 key 打到 OpenAI 端點~~ —— 已修，見 §6。
4. 之後的迭代清單見 §7。

---

## 1. 為什麼有這條線

Yale 手繪了一張流程圖：

```
內容 → 任務 ─○審核─→ 執行 → 成果 ─○編輯─→ 存檔 ─○回饋
```

圈起來的是 human-in-the-loop。要的是一個「人助理」：需求收進來、agent 擬成任務、
人審核、執行、產出、人確認、存檔、留回饋讓下次更貼近。

順帶三個附加目標：手機上能用（PWA + 推播）、任務系統不能跟 eai-erp 耦合、
以及「流程還沒很順，需要能除錯」。

---

## 2. 幾個拍板決策

**Q：回合結束才問，還是迴圈中途暫停？**
→ **回合結束才問。** 三個關卡全部落在階段*之間*，沒有一個落在階段中間。而人的
等待是小時級的，中途暫停會讓 `withSessionLock` 那把鎖被握幾小時，而且暫停中的
回合會在 redeploy 時蒸發。中途暫停是為了「我可以跑 `rm -rf` 嗎」那種十秒決定而
存在的，不是這個。

**Q：yagent 需要資料庫嗎？**
→ **要，但不是現在。** `TaskStore` 介面留好了，SQLite 是加一個 factory。觸發條件：
監控需要一個全掃答不出來的聚合查詢，或出現第二個會寫同一筆的地方。
⚠️ 並且記住：**資料庫不是持久化的替代品** —— SQLite 檔放在 ephemeral 容器裡，
跟 JSON 檔一樣會消失。掛 volume 跟上 DB 是兩件獨立的事。

**Q：todo 跟 task 是兩個實體嗎？**
→ **同一個。** todo 就是處在 `backlog` 狀態的 task。兩個實體要多維護一組 owner、
一組 result 關聯、和一條會漂移的轉換。四個 UI 分頁是同一份資料的四個鏡頭。

**Q：多使用者現在做嗎？**
→ **介面現在就做對，實作之後再補。** 新的子系統（`.tasks/`、`.push/`）一出生就
按人分目錄、每個方法收 `owner`、REST 從第一天就按登入者過濾。舊的
（sessions/rooms/ledger）之後再補。形狀之後補要動每個呼叫點，而已經寫進去的資料
**永遠歸不了戶**。

---

## 3. 任務流程（`src/tasks/`）

```
backlog ─○怎麼做?─┬─ 交給成員 → draft ⇄ awaiting_input → pending_approval ─○審核✓─→ running ─┐
                  │                          ↑ ask_user / answer          └─○審核✗─→ draft   │
                  └─ 自己做 ──→ manual ──────────────────────────────────────────────────────┤
                                                                                              ↓
                                          archived ←─○編輯✓─ pending_review ←────────────────┘
                                             └─○回饋
                                          failed ←─ 執行失敗（第四道關卡）
                                          dropped ←─ 從 backlog/manual/draft/failed 修剪
```

### 幾個不明顯但重要的性質

**agent 只能把東西送進關卡，不能通過關卡。** 它手上沒有核准／驗收／退回的工具 ——
那條界線是用「工具不存在」實作的，不是靠 prompt 講。pytest 直接斷言這件事。

**徽章數的是「決定」，不是「工作」。** `backlog` 與 `manual` 刻意不算 open gate。
審核／確認／回饋都是幾秒鐘、而且會解開已經在跑的東西。backlog 是你寫下的三十件事，
算進去徽章永遠是 30，然後你就不看它了，代價是真正需要你的那三件被埋掉。

**「記錄下來」不等於「開始做」。** `POST /api/tasks` 落在 backlog 不派工。原本一收到
就擬稿，那等於每記一件事就花一次錢，而且假設每件事都由 agent 做。

**`manual` 是人的 `running`，而且匯流回同一道成果確認關卡。** 把人做的事排除在流程外
等於丟掉它的成果與回饋 —— 那正是把它留在系統裡的唯一理由。

**狀態機在 store 之上**（`flow.ts`，純函式）。兩個後端各自實作一次審核邏輯必然漂移，
而且要到有人切換 store 才看得到。同 `threads/parse.ts` 的手法。

**成果從第一天就是獨立集合**，不是 `Task.result: string`。yerp 的 outcome 有自己的 id、
一個 todo 掛多個，做成單一字串兩邊形狀就永遠對不上。

**沒有 fallback**（跟 threads 相反，故意的）：ERP 連不上就默默寫本機檔案，會讓任務散在
兩個 store 而 ERP UI 上看不到。連不上就報錯。

### 可切換的 source

`TASK_STORE=local|erp`，第四個同形狀的 registry（在 Executor / CodingAgent /
ThreadsSource 之後）。**只出 `local`**：`erp` 後端需要 yerp 補兩個關卡狀態與 feedback
欄位，那個決定該對著真需求做而不是現在猜。`coding-agent/codex.ts` 已經是一個對著
沒跑過的介面寫出來的後端，一個夠了。

---

## 4. 階段紀錄（`src/tasks/log.ts` + `turnlog.ts`）

除錯一張炸掉的任務時發現的缺口：它跨七個回合走錯，留下的只有最終狀態和一份 57 則
訊息的逐字稿。**階段轉換本身只以 bus 事件存在** —— 也就是只活到分頁關掉。

兩層，刻意不重疊：
- **階段紀錄** 回答「階段之間發生什麼」
- **逐字稿**（看執行過程）回答「某一個回合裡做了什麼」

所以只記轉換、以及能解釋轉換的少數回合內事件：**被擋下的呼叫**、回合的輪數／工具
錯誤數／花費。不記每一次工具呼叫 —— 逐字稿已經有，兩份同一個真相會漂移。

`turnlog.ts` 用**聽 bus** 做回合帳而不是改迴圈：迴圈本來就把需要的都發出來了。

> 它上線第一天就抓到一個 bug：`執行 turn:start` 出現在 `擬稿回合結束` 之前 ——
> 核准插隊到還沒收尾的回合前面，兩個回合的帳互相沾到。已用 `isLive` 擋掉。

---

## 5. 地雷（這一輪新的）

### 5.1 `claude` CLI 的憑證跟 Claude Code Desktop 是兩回事

CLI 的 Keychain 項目可以是**空殼**（`accessToken` 長度 0）而你的終端機用得好好的
—— 因為那個 session 的 auth 在 app 那一側。**「我終端機打得開」不能當驗證。**

驗證要用同樣的 spawn 方式。而「乾淨環境」也不等於 yagent 的環境：`env -i` 會剝掉
macOS Keychain 需要的東西，讓一個登入正常的 claude 回報 `Not logged in`。
**這輪我被環境騙了三次。**

### 5.2 健康探測的目錄要存在，而且要是 git repo

cwd 不存在時 spawn 也是 `ENOENT` → 每個 harness 都會被誤判成「沒安裝」。
codex 還會拒絕在非 git repo 的目錄執行（`Not inside a trusted directory`）。
**假紅燈比沒有面板更糟** —— 它會叫人去修一個沒壞的東西。已改成在
`WORKSPACE_DIR/.health` 裡 `git init` 一個丟棄式的。

### 5.3 `WEB_ORIGIN` 單一值會無聲打壞另外兩個

把它指到 tunnel（為了手機登入），dev server 就全掛 —— 每個 API 被 CORS 擋掉，
畫面上只有一顆灰燈，**哪裡都沒有錯誤訊息**。現在是允許清單。仍然是允許清單：
列在裡面的才 echo，沒列的永遠不會。

### 5.4 tunnel 換網址要改三個地方

Google console 的 redirect URI、`.env` 的 `WEB_ORIGIN`、以及**手機上已建立的推播
訂閱會死掉**（不同 origin）。要長期用就走具名 tunnel 或正式部署。

### 5.5 ngrok 免費版有攔截頁

`ERR_NGROK_6024` 會擋在 app 前面，影響 PWA 安裝與 SW scope。用 `cloudflared`
（`cloudflared tunnel --url http://localhost:3001`，沒有攔截頁）。網址只印一次，
在 `Your quick Tunnel has been created` 那個方框裡，後面全是連線細節會洗掉它。

### 5.6 模型會無視「這個回合只有 N 種合法結束方式」

**兩次**在該用 `ask_user` 的時候改用純文字問問題（一次產出是空的，一次產出有三份）。
prompt 規則管不住它。所以結構上要接住：有成果就開審核關卡、回合最後說的話一律寫進
階段紀錄。**下次想加強 prompt 之前，先想結構上怎麼接。**

### 5.7 `.env.bak-*` 這種備份沒有被 gitignore

裡面有金鑰，`git add -A` 遲早會掃到。這輪產生過一個，已刪。
**已修**（`50a71f3`）：`.gitignore` 從只擋 `.env` 這一個檔名改成 `.env.*` 加
`!.env.example` 的例外，兩種檔名都實測擋掉了。

---

## 6. 沒驗證的事（照實記）

- **推播從來沒有真的送達一台裝置。** 送出端驗過（合法 P-256 金鑰但 token 不存在 →
  FCM 回 410 → 正確剪除；金鑰不合法 → 本機擋下且**正確地沒有剪枝**），SW 註冊、
  manifest、icon 都驗過。但自動化瀏覽器的通知權限是 `denied`，拿不到授權。
  **要在真手機上做**：Settings →「開啟通知」→「送一則測試」。
- **iOS 完全沒碰。** Android 優先是拍板過的。iOS Web Push 要 16.4+ 且必須「加入主畫面」。
- **紅點（badge）沒驗過** —— 它只在 app 已安裝且收到推播時才會更新。
- ~~**`pi.ts` 把 `sk-or-` 的 OpenRouter key 打到 OpenAI 端點**~~ —— **2026-08-30 已修並實測**
  （`81fb08b`）。診斷比原本記的更難看一點：不只是「base URL 沒傳過去」，而是
  **`--provider openrouter` 在找不到 OpenRouter 憑證時會被無聲忽略** —— pi 退回預設的
  `openai` / `gpt-5.5`，撿走 `OPENAI_API_KEY`，然後 exit 0。修法是在
  `OPENROUTER_API_KEY` 沒設、而 `OPENAI_BASE_URL` 已經指著 openrouter.ai 時回退
  （反方向不回退，否則會把真的 OpenAI key 送給第三方）。真 binary 跑過一趟派工：
  summary、121/28 tokens、$0.00015 都進得了帳本。
- **`opencode` 沒裝**（沒有角色綁它）。**`codex` 只被健康探測跑過**，沒有真的派過工。
- **`erp.ts` 這個 TaskStore 後端不存在**（刻意，見 §2）。
- ~~**多使用者只做了形狀**，沒有實作。~~ **已實作**（期 0–3），見
  [`HANDOFF-2026-08-30-multiuser.md`](HANDOFF-2026-08-30-multiuser.md)。
  ⚠️ 副作用：WS 現在**按 owner 過濾**，所以 Yale 自己兩台裝置只要登入同一個 Google
  帳號仍然會互相看到（同一個 `sub`）—— 那正是他要的行為，只是理由變了。

---

## 7. 之後的迭代清單

| 項目 | 觸發條件 / 備註 |
|---|---|
| ~~掛 volume~~ | **Yale 已掛**（2026-08-30）|
| 手機實測推播 | 程式面已完成 |
| 任務系統迭代 | Yale 說先到這邊 |
| SQLite（`TaskStore` 第二個後端） | 監控需要全掃答不出來的聚合查詢，或出現第二個寫同一筆的地方 |
| ~~多使用者實作~~ | **已做完**（期 0–3），見 [`HANDOFF-2026-08-30-multiuser.md`](HANDOFF-2026-08-30-multiuser.md) |
| `erp.ts` 後端 | 真的要用 yerp 當唯一清單時（需要 yerp 補兩個狀態＋feedback 欄位） |
| LINE channel / iOS / Capacitor | 都還沒到 |

---

## 8. 這一輪的 commit

**backend（14 筆）**：`02d9e1e` 任務流程 → `ddbf4e0` 設計文件 → `6fe8ce2` Vite 文件同步
→ `c58ebf0` owner 沒串進起回合的路 → `444bcd6`/`574aec6` harness 分類與健康探測
→ `e23fc22` backlog/manual → `53c2057` 推播 → `4e948a6` CORS 清單
→ `d1b0de5` 反問不是失敗 → `204722d` 階段紀錄 → `282bbfc` 重播/打錯系統/退回理由
→ `f88f09d` 實跑抓到的三件事 → `0eee049` 有成果卻說沒交出東西

**收工清理（8/30 晚，4 個 repo）**：`81fb08b` pi 的 key 打錯端點（＋迴歸測試）
→ `4dd4292` 舊路徑（含 `project-workspaces.md` 那列會讓 coding agent 改到錯 repo 的）
→ `50a71f3` `.env.*` gitignore ＋ 刪掉 pi swap 之前就停住的 pnpm-lock
→ web `05501ce` 📎 貼圖按鈕 → yerp `1308d09` / yerp-web `a37404a` 路徑同步。

**web（10 筆）**：`8cb88b5` Next→Vite → `d3db87d` 四張關卡卡片 → `442f4bc` 重擬＋執行過程連結
→ `7775708` harness 健康面板 → `240c4de` 四個 view → `fa4d6ac`/`8f47320` PWA 與通知
→ `4fd1244` 等你回答 → `bbcbf98` 階段紀錄時間軸 → `be13ac0` 退回理由長度

---

## 9. 一句話提醒

這輪最貴的教訓不是任何一段程式：**每一次「我以為它是這樣」都應該先量一次。**
claude CLI 的登入、健康探測的環境、CORS 打壞 dev server、「沒有交出任何東西」
其實交出了三份 —— 四個都是量了才知道自己錯的，而其中三個是我自己造成的。

而模型會無視 prompt 規則這件事，是這輪唯一一個**確定無法靠寫得更用力解決**的問題。
遇到它，去想結構。
