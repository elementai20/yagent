# HANDOFF — auth + 會議室多輪（2026-08-30）

> 接手這條線用的：脈絡、做完什麼、為什麼這樣選、下一步、會踩到什麼。
> 系統的靜態描述看 `CLAUDE.md` 與 `../.kg/`；上一條線（換 pi）看
> [`HANDOFF-2026-08-29-pi.md`](HANDOFF-2026-08-29-pi.md)。

---

## 0. 你在哪裡（接手先讀這一節）

| | |
|---|---|
| 分支 | `new-core/pi`（延續，這一輪 6 個 commit） |
| 狀態 | **auth 做完並實跑驗過**；會議室自動多輪做完並實跑驗過 |
| 檢查 | vitest **115** ＋ tsc ＋ pytest **31** 全綠；兩邊 `build` 綠 |
| 實跑 | 真 OpenRouter 跑過 4 場多輪會議室；auth 在瀏覽器跑完整條登入鏈 |
| kg | `../.kg` 已更新，**190 篇**、`GATE PASS`、`broken=0 orphans=0 asym=0` |
| 前端 repo | `../yagent-web` 是**獨立 git repo**，這一輪它有 3 個 commit |

**上一份 handoff 的建議順序是「auth + 多使用者」，這輪做了其中的 auth。**
多使用者隔離**沒有做**，是 Yale 拍板的（見 §2）。

### ⚠️ 這台機器現在的狀態

- `.env` 已經有一組**真的** Google OAuth client（`AUTH_GOOGLE_CLIENT_ID` 等），
  白名單是 `yale918@gmail.com`，已經成功登入過一次。
- **`WEB_ORIGIN` 還沒設**。前後端分開跑時一定要設，否則 refresh cookie 送不出去 ——
  見 §5.3。單站 monolith 部署則完全不需要。
- 機器上一度有**三個 Next dev server**（8/19、8/29、8/30 各一個）。舊的那些跑的是
  還不知道要帶 token 的 bundle，會每 1.5 秒撞一次 `/ws` 401。看到 log 洗版先查這個。
- `pi` CLI、OpenRouter 上游釘選那些，跟上一份 handoff 一樣，沒動。

### 接手可以做的三件事（建議順序）

1. **把 auth 部署到正式站** —— 這是整條線的目的，但**還沒真的部署過**。§6 有清單。
2. **多使用者隔離**（另開分支）。現在是「同一扇門後面共用一個工作區」，
   要按人隔離得動 `sessionKey`、rooms 擁有者、帳本歸戶、`/api/sessions` 只列自己的。
3. 小的：`.kg` 有 18 篇舊筆記的 `sources` 用的是 backend 相對路徑（`src/...`）而不是
   專案相對路徑（`yagent-backend/src/...`），manifest 對不上。不影響閱讀，但 `kg_stale.py`
   會誤報。這輪新增的 10 篇都是對的。

---

## 1. 為什麼有這條線

Yale：「目前網址是 public 出去，我需要 google auth 擋在前面，然後 jwt 跟 refresh token
也都幫我做起來。」

背景是 `.kg` 的「端點無認證」那篇早就記下來的事：**只要碰得到這個 port，任何人都能用你的
key、你的角色、你的工具跑一趟並開始花錢** —— 連上 `/ws` 送一個 `send` frame，或直接
`POST /api/dispatch`。`src/channels/web.ts` 裡 `/api/dispatch` 上方的 ⚠️ 註解自己寫了
這件事，而且寫了正確的結論：「兩個入口必須在同一次改動裡一起加認證，只鎖一個是自欺欺人。」

這一輪就是照那句話做的。

---

## 2. 兩個拍板決策

**Q：誰可以通過 Google 登入？**
→ **Email 白名單，而且用 env**。Yale：「幫我用 env 的方式，這樣才不用 commit 程式碼就能生效。」
所以是 `AUTH_ALLOWED_EMAILS`，逗號分隔。**空清單代表沒有人進得來**，不是所有人 ——
反過來讀會讓一個漏掉的環境變數變成一個開放的公開網址，也就是這功能存在的理由。

**Q：登入之後資料要不要按使用者隔離？**
→ **先純擋門**。所有登入者共用同一份 sessions／rooms／帳本，就是現在的樣子，只是外人進不來。
上一份 handoff 估「連使用者隔離一起做」是 4–5 週的主線，這一輪的範圍只有門本身。

**所以要記住：這是門，不是租戶模型。** `sessionKey` 沒有綁使用者，沒有任何東西按人隔離。
第二個人拿到白名單資格的那天，他會看到你的全部對話。

---

## 3. auth 做了什麼（`src/auth/`）

Google OAuth（Authorization Code + PKCE）→ 短命 JWT access token ＋ 長命、單次使用、
會輪替的 refresh token。細節在 `CLAUDE.md` 的 auth 一節與 `.kg` 的六篇
（`Google 登入閘門` / `兩顆 token 分開存放` / `Refresh token 輪替與重放偵測` /
`Email 白名單即權限模型` / `WebSocket 認證走 query token` / `帶憑證的 CORS 只認指名 origin`），
這裡只記**為什麼**。

### 3.1 自動關閉，但會大聲說

沒設 `AUTH_GOOGLE_CLIENT_ID` 就完全是以前的行為 —— 整套 pre-auth 的 pytest 對它照跑照過，
這是刻意保留的性質。危險在於這個預設 **fail-open**，所以有兩道補償：

- 啟動時印 `[auth] DISABLED — /ws 與 /api/* 對任何摸得到這個 port 的人開放`
- 三個 secret **只設了兩個會直接啟動失敗**。設了兩個的人以為門鎖上了，那比完全沒設更糟。

### 3.2 兩顆 token 存放方式不同，這就是整個安全論證

access token 只放**瀏覽器記憶體**（模組變數），refresh token 是 **HttpOnly cookie**、
`Path=/api/auth`、伺服器只存 sha256。前端程式碼看不到後者。

理由：頁面上的 script 讀得到任何交到它手上的東西。把長命那顆放進 localStorage，
一次 XSS 就從「十五分鐘的麻煩」變成「永久接管」。

### 3.3 輪替換到的是重放偵測

每次 refresh 換發新的、舊的標記 used。**用過的再出現 → 撤銷整個 family，包含還活著的那張。**
兩個人握著同一張而分不出誰是小偷時，這是唯一誠實的處理：無聲的竊取變成一次看得見的登出。

### 3.4 白名單每次 refresh 都重驗

不只登入當下。否則把 email 移出清單之後，那個人手上的 refresh token 還能再用一個月。

### 3.5 WebSocket 是門的另一半

瀏覽器不能在 handshake 帶 header，所以 access token 走 query string，
在 `verifyClient` 裡擋、**在 upgrade 完成之前**。query 會進 log，這正是那顆 token
必須是短命那顆的原因。

### 3.6 前端用攔截器，不是包 wrapper

`window.fetch` 被包起來，自動補 Bearer、401 時 refresh 一次重試一次。
前端有 21 個 API 呼叫點散在六個檔案，「你有記得包 wrapper 嗎」正是下一個新端點會答錯的問題。
一個攔截點忘不掉。

---

## 4. 會議室自動多輪（同一輪順手做的）

起因是 Yale 實測：「討論到一半就停了，後續應該其他角色要接著思考討論。」

**那不是壞掉，是設計如此** —— 一則使用者發言＝一輪，主持人挑 ≤3 人、各講一次、結束。
於是成員收尾的「@CFO 給我 break-even」只是裝飾，角色互相點名不會叫醒任何人。

改成一則訊息最多 `ROOM_MAX_ROUNDS`（預設 3）輪，每輪結束再問一次主持人。
外加 `ROOM_AUTO_INVITE`：候選名單是整間公司，需要誰就把誰請進房並持久化。

### ⚠️ 這裡有一個值得記住的教訓

**跟進輪的判準是量出來的，不是猜的。** 第一版寫成「預設是結束，只有被點名沒回應或有分歧
才挑人」—— 實跑三場有三場停在第 1 輪，即使成員彼此點名。**功能等於沒生效。**
真正能讓會議繼續的判準是「還有關鍵專業沒表態」。成本該由輪數上限管，不是靠主持人畏縮。

改完之後第 4 場實跑：房裡只放 PM → 主持人拉進 CEO、COO 各自表態 → 第 2 輪 PM 回答 COO
提的三個前提 → 第 3 輪再拉 Engineer 回答技術可行性。一場 13 次呼叫、**$0.024**。

同時修掉兩個相關的洞：

- **`clearAbort` 會清掉祖先的旗標** → 你按停止，正在發言的成員停下來、離開前把房間的旗標
  也刪了，房間迴圈下一次檢查回 false，**若無其事地叫下一個人講**。`delegate_to_role`
  是同一個形狀。改成只清自己與後代。單輪時只浪費一個回合所以沒被發現，多輪把它變成七個。
- **撞到輪數上限會安靜地停** → 截斷跟收斂在畫面上長得一模一樣，而截斷的形狀正好是
  「最後一句丟給同事的問題沒人回」，也就是這功能本來要消滅的症狀。現在會補一行系統訊息。

---

## 5. 地雷（這一輪新的）

### 5.1 access token 過期後 WebSocket 永遠連不回來（已修）

`ensureAccessToken` 原本只看 token 存不存在，不看過不過期。而 **WS 是唯一一個 fetch 攔截器
看不到 401 的呼叫者** —— handshake 被拒不是 fetch 回應，不會觸發 refresh。所以閒置 15 分鐘
後 socket 一斷，就會拿同一張死 token 每 1.5 秒重連到天荒地老。

修法是前端記下 `expiresIn`、提早 60 秒換新。**動 WS 連線或 token 生命週期時要記得這條。**

### 5.2 `/ws` 401 洗版通常是舊分頁

那行 log 現在帶 origin 並按來源每分鐘節流一次。看到它先查有沒有跑著舊的 dev server ——
停在 auth 之前的 bundle 的分頁會無限重試。

### 5.3 前後端分開部署要設 `WEB_ORIGIN`，而且它不只是 CORS

- `WEB_ORIGIN='*'`（預設）時**不發** `Allow-Credentials`。這不是可以繞過的限制：
  反射任意 origin 又允許帶憑證，等於讓網路上任何頁面用訪客的 cookie 打
  `/api/auth/refresh` 讀回一張可用的 access token。
- 跨來源時 refresh cookie 是 `SameSite=None`，**強制 `Secure`**（`AUTH_COOKIE_SECURE=false`
  蓋不掉）。`http://localhost` 在 Chrome／Edge 可以，Safari 不一定。
- `WEB_ORIGIN` 也兼作**登入成功後的落地點**。少設它會讓瀏覽器停在後端根路徑，
  dev 模式下就是「This port is the API, not the UI」那頁 —— 看起來像登入失敗，其實成功了。
  （Yale 實際踩過這個，所以現在 `WEB_ORIGIN` 會自動當 fallback。）

**要跳過這整組設定：跑單站形態。** `npm run build && npm run web:build && npm start`，
只有一個 origin，跟正式站同形狀。驗證整條登入鏈就是用這個方式跑的。

### 5.4 port 會漂，而 Google 是逐字比對

`listenWithRetry` 在 port 被佔用時往上掃 10 個。`AUTH_REDIRECT_URI` 釘死了但伺服器漂走，
Google 會把瀏覽器導到舊 port 而伺服器在新 port。**釘 port 和填 redirect URI 要一起做。**

### 5.5 測試環境變數會洩漏到下一個測試（已修）

`freshEnv` 只還原 baseline 列出的 key，所以測試新設的變數會留給後面每一個測試。
**這一輪被咬兩次**，症狀都是「後面某個沒提到那個變數的測試爆掉」。
現在 `freshEnv` 會記住自己引入的 key 並在下一次呼叫時刪掉。

### 5.6 前端是獨立 repo，`git add -A` 會掃到別人的工作

這輪一度把另一個 session 未提交的 📎 附圖工作掃進 commit，發現後拆回來了。
`../yagent-web` 有自己的 git 歷史，commit 前先看 `git status`。

---

## 6. 沒驗證的事（照實記）

- **完整的 Google 同意畫面往返只跑過一次**（Yale 自己在本機跑的，成功發出 refresh token）。
  程式面的其他部分是用 PyJWT 直接鑄 token、或直接種一張 refresh cookie 驗的。
- **從來沒有部署到正式站。** 正式站要做的：
  1. Google console 加一條 `https://<網域>/api/auth/google/callback`
  2. `AUTH_REDIRECT_URI` 指到它、`AUTH_COOKIE_SECURE` 拿掉（預設 true）
  3. 前後端分開的話設 `WEB_ORIGIN`
  4. 確認 OAuth 同意畫面的**測試使用者**有你的 email（發布狀態是「測試中」時）
- **沒有速率限制、沒有登入失敗鎖定**。白名單擋住了誰能進來，但沒有東西擋住有人一直敲。
- **`AUTH_JWT_SECRET` 沒有輪替機制**。換掉等於把所有人登出，這是預期行為但沒有平滑路徑。
- **多使用者隔離完全沒做**（§2），第二個人進來會看到你的全部對話。
- 會議室多輪只在 `minimax/minimax-m2.7` 上跑過。主持人的判準是 prompt，換模型要重測。

---

## 7. 這一輪的 commit

**backend（`yagent-backend`）**

| commit | 內容 |
|---|---|
| `14333ff` | fix(abort): 中止要往上傳，子 session 不能清掉父層的旗標 |
| `7e7c0ab` | feat(rooms): 會議室自動多輪，需要誰就把誰拉進來 |
| `7cd74cc` | feat(auth): Google 登入擋在 /ws 與 /api/* 前面 |
| `128674c` | fix(auth): access token 過期後 WebSocket 永遠重連不回來 |

**frontend（`yagent-web`，獨立 repo）**

| commit | 內容 |
|---|---|
| `36585e2` | feat(rooms): 跟上後端的多輪會議室協定 |
| `3e2a19c` | feat(auth): Google 登入畫面與 token 接線 |
| `d826e6e` | fix(auth): access token 要看過期時間，不是只看存不存在 |

---

## 8. 一句話提醒

這輪補的是**門**，不是**牆**。門後面仍然是一個共用的工作區、沒有速率限制、
沒有審計軌跡。如果下一步要讓第二個人進來，先做 §0 的第 2 項，
不要以為登入畫面出現了就代表可以多人用。
