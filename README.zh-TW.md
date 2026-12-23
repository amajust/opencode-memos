# @9to9/opencode-memos

**[English](README.md) | [简体中文](README.zh-CN.md) | [繁體中文](README.zh-TW.md)**

> 為 [opencode](https://opencode.ai) 打造的持久記憶——每次提示前自動**召回**相關記憶，每次執行結束後**儲存**新的對話輪次，由 [MemOS Cloud](https://memos.memtensor.cn) 提供支援。

這是官方 MemOS Cloud 生命週期外掛（`@memtensor/memos-cloud-openclaw-plugin`，為 OpenClaw / Moltbot / ClawDBot 打造）的 **opencode** 對應版本。它把同一套生命週期——**召回 → 回答 → 新增**——移植到 opencode 的外掛鉤子上。

---

## 目錄

- [為什麼](#為什麼)
- [工作原理](#工作原理)
- [生命週期對照](#生命週期對照)
- [環境需求](#環境需求)
- [安裝](#安裝)
- [設定](#設定)
  - [選項](#選項)
  - [憑證](#憑證)
- [MemOS API 約定](#memos-api-約定)
- [行為細節](#行為細節)
- [檔案與狀態](#檔案與狀態)
- [安全性](#安全性)
- [疑難排解](#疑難排解)
- [開發](#開發)
- [發布與維護](#發布與維護)
- [常見問題](#常見問題)
- [授權條款](#授權條款)

---

## 為什麼

LLM 工作階段是無狀態的。沒有記憶，每個新的 opencode 工作階段都從零開始——昨天的決策、ID、部署步驟與偏好全都被遺忘。

`@9to9/opencode-memos` 解決了這個問題：

- **召回（Recall）**——在模型回答之前，外掛會在你的 MemOS 專案中搜尋與目前訊息相關的記憶，並將它們注入系統上下文。
- **新增（Add）**——當一輪對話結束（觸發 `session.execution.succeeded`，並保留 `session.idle` 作為備援）時，外掛會把新增的對話輪次傳送給 MemOS，由伺服器端擷取出持久的記憶。

不需要手動輸入「記住這個」。不需要額外呼叫工具。一切自動發生。

---

## 工作原理

```
                 ┌────────────────────────────────┐
 使用者訊息   ──▶│ session 鉤子："context"        │
                 │  → 取最後一則使用者訊息        │
                 │  → POST /search/memory         │
                 │  → 將 "## MemOS recall" 附加到 │
                 │    系統上下文                  │
                 └───────────────┬────────────────┘
                                 │
                             LLM 回應
                                 │
                 ┌───────────────▼───────────────────────────┐
                 │ 事件：session.execution.succeeded / .idle │
                 │  → 讀取新訊息（分批 + 加鎖）              │
                 │  → POST /add/message                      │
                 └───────────────────────────────────────────┘
```

1. **召回**（`ctx.session.hook("context")`）：讀取工作階段訊息，取最新一則使用者訊息作為查詢，呼叫 `POST /search/memory`，拆開 MemOS 回傳的 `{ code, data }` 封裝結構，接著把格式化後的 `## MemOS recall` 區塊附加到 `event.system`（並在多個外掛執行個體之間去重）。
2. **新增**（`session.execution.succeeded` / `session.idle` 事件）：取得依工作階段區分的跨執行個體檔案鎖，只讀取自上次同步以來新增的使用者／助理文字訊息（能因應上下文壓縮與輪次回溯），將它們分成有上限的批次傳送，避免大型工作階段觸及 MemOS 輸入 token 上限；只有在 HTTP 200 且 `code === 0` 時才推進游標。

這兩個步驟都是 **fail-open（失敗不影響主流程）**：網路錯誤、逾時或錯誤回應只會寫入日誌，絕不會中斷工作階段。

---

## 生命週期對照

| 能力 | 官方 MemOS Cloud（OpenClaw） | 本外掛（opencode） |
|---|---|---|
| 宿主 | OpenClaw / Moltbot / ClawDBot | **opencode** |
| 召回 / 注入 | `before_prompt_build` → `/search/memory` | `session.hook("context")` → `/search/memory` ✅ |
| 新增 | `agent_end` → `/add/message` | `session.execution.succeeded`（+ `session.idle`） → `/add/message` ✅ |
| 驗證 | `Authorization: Token <key>` | 相同 ✅ |
| 對話 ID | `md5(user_id + "\n" + first message)` | 相同 ✅ |
| 標籤 / 知識庫 ID | `tags`、`allow_knowledgebase_ids`、`knowledgebase_ids` | 相同 ✅ |
| 去重 | 以快照為準 | 依工作階段游標 ✅ |
| 設定介面 | 本機 Web UI（`:38463`） | —（使用 `opencode.json`） |
| 多代理 / 環境變數檔解析 / 自動更新檢查 | 有 | —（不適用 / 未實作） |

**核心生命週期是等價的**。宿主特有的額外功能（設定介面、多代理隔離、環境變數檔優先順序、自動更新）刻意不納入範圍，因為 opencode 解析外掛與設定的方式不同。

---

## 環境需求

- [opencode](https://opencode.ai) **v2.x 或更新版本**（V2 外掛 API：帶 `id` + `setup` 的 `Plugin.define`；V1 外掛已無法載入）
- 一組 MemOS Cloud API 金鑰（`mpg-…`）——https://memos-dashboard.openmem.net/cn/apikeys/
- 一個 `MEMOS_USER_ID`（通常是你的電子郵件）
- opencode 所使用的 Node/Bun 執行環境（此外掛只用到 `node:` 內建模組與全域 `fetch`）

執行時期相依套件：`@opencode/plugin`（V2 外掛 SDK，已在 `package.json` 中宣告）。

---

## 安裝

### 方案 A：npm 安裝（推薦大多數使用者）

從 npm 儲存庫安裝（npm 套件名稱：`@9to9/opencode-memos`），然後在 `~/.config/opencode/opencode.json`（或專案層級的 `opencode.json`）中以套件名稱引用它：

```json
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [
    {
      "package": "@9to9/opencode-memos@latest",
      "options": {
        "match": ["kirimwa"],
        "knowledgebaseIds": ["base-xxxxxxxx"],
        "tags": ["kirimwa", "opencode"]
      }
    }
  ]
}
```

要固定版本，請寫 `"package": "@9to9/opencode-memos@0.2.0"`。

### 方案 B：本機目錄（開發 / 私人使用）

V2 只能從**目錄**載入本機外掛（單一 `.ts` 檔案會被略過），因此請指向複製下來的儲存庫：

```json
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [
    {
      "package": "/Users/ama/Repositories/opencode-memory-sync",
      "options": {
        "match": ["kirimwa"],
        "knowledgebaseIds": ["base-xxxxxxxx"],
        "tags": ["kirimwa", "opencode"]
      }
    }
  ]
}
```

> 建議放在固定位置（將儲存庫複製到長期保留的目錄）——重新啟動後路徑必須仍然有效，且必須已透過 `npm run build` 產生 `dist/index.js`。

接著**重新啟動 opencode**（外掛於啟動時載入；設定不會熱重新載入）。

外掛還需要一個 `memos-mcp` 項目來讀取憑證（見[憑證](#憑證)），例如：

```json
{
  "mcp": {
    "memos-mcp": {
      "type": "local",
      "command": ["npx", "-y", "@memtensor/memos-api-mcp@latest"],
      "enabled": true,
      "environment": {
        "MEMOS_API_KEY": "mpg-…",
        "MEMOS_USER_ID": "you@example.com"
      }
    }
  }
}
```

> 本機目錄必須留在原位（複製到固定位置），這樣重新啟動後路徑才能解析。

設定目錄下的變更會被監看；編輯 `opencode.json` 後外掛清單會自動重新載入（若未生效，請執行 `opencode service restart`）。

---

## 設定

選項透過外掛項目的 `options` 物件傳入。全部皆為選填。

### 選項

| 選項 | 類型 | 預設值 | 說明 |
|---|---|---|---|
| `match` | `string[]` | `[]` | 僅對 `worktree`、`directory` 或訊息內容包含任一指定字串的工作階段生效（不分大小寫）。`[]` = 對所有工作階段生效。用於隔離不同專案的記憶。 |
| `knowledgebaseIds` | `string[]` | `[]` | 傳送給 `/search/memory` 的知識庫 ID（從精選文件召回）。 |
| `allowKnowledgebaseIds` | `string[]` | `[]` | 以 `allow_knowledgebase_ids` 傳送給 `/add/message` 的知識庫 ID。 |
| `tags` | `string[]` | `[]` | 附加到 `/add/message` 的標籤。 |
| `recallEnabled` | `boolean` | `true` | 啟用召回注入。 |
| `addEnabled` | `boolean` | `true` | 啟用回合結束時的新增。 |
| `memoryLimit` | `number` | `6` | 召回的陳述性記憶數量（`memory_limit_number`）。 |
| `preferenceLimit` | `number` | `5` | 召回的偏好記憶數量（`preference_limit_number`）。 |
| `relativity` | `number` | — | `/search/memory` 的相關度門檻 `0..1`。 |
| `recallThrottleMs` | `number` | `3000` | 同一工作階段兩次搜尋之間的最小間隔。 |
| `recallCacheTtlMs` | `number` | `60000` | 相同查詢的結果在此時間內重複使用。 |
| `timeoutMs` | `number` | `6000` | `/search/memory` 召回請求的 HTTP 逾時。 |
| `addTimeoutMs` | `number` | `max(timeoutMs, 20000)` | 背景 `/add/message` 新增請求的 HTTP 逾時。 |

### 憑證

解析順序：

1. 環境變數 `MEMOS_API_KEY`、`MEMOS_USER_ID`、`MEMOS_BASE_URL`、`MEMOS_SOURCE`
2. `~/.config/opencode/opencode.json` 中的 `mcp.memos-mcp.environment`

`MEMOS_BASE_URL` 預設為 `https://memos.memtensor.cn/api/openmem/v1`。
`MEMOS_SOURCE` 預設為 `MEMOS`。

---

## MemOS API 約定

每個請求都帶驗證標頭：

```
Authorization: Token <MEMOS_API_KEY>
Content-Type: application/json
```

### 召回 — `POST {base}/search/memory`

```json
{
  "query": "<latest user message>",
  "user_id": "you@example.com",
  "memory_limit_number": 6,
  "include_preference": true,
  "preference_limit_number": 5,
  "knowledgebase_ids": ["base-..."],
  "relativity": 0.4,
  "source": "MEMOS"
}
```

外掛會讀取回應中的 `memory_detail_list[]` 與 `preference_detail_list[]`，將排在前面的項目格式化進 `## MemOS recall` 區塊。

### 新增 — `POST {base}/add/message`

```json
{
  "user_id": "you@example.com",
  "conversation_id": "<md5(user_id + \"\\n\" + first user message)>",
  "messages": [
    { "role": "user", "content": "..." },
    { "role": "assistant", "content": "..." }
  ],
  "tags": ["kirimwa", "opencode"],
  "allow_knowledgebase_ids": ["base-..."],
  "source": "MEMOS"
}
```

`conversation_id` 的產生方式與官方外掛 / MemOS MCP 完全一致，因此記憶會落入同一個對話執行緒。

---

## 行為細節

- **作用域（`match`）。** 若有提供，只有在工作階段的 worktree、目錄或任何訊息文字包含任一所列關鍵字時，外掛才會動作。這讓你能在同一個 opencode 安裝中處理其他工作時，讓某個 MemOS 專案保持乾淨。
- **增量新增。** 依工作階段的游標（`state.json`）記錄已傳送多少筆訊息項目，只提交新增的項目。不會產生重複記憶。
- **召回快取。** 在 `recallCacheTtlMs` 內重複的相同查詢會沿用上一次的結果；`recallThrottleMs` 限制快速連續的提示建構（如工具迴圈）中的請求頻率。
- **內容上限。** 僅處理文字部分（忽略工具輸出）；每則訊息上限 8,000 字元，召回區塊上限 4,000 字元。
- **失敗不影響主流程（Fail-open）。** 任何錯誤都會寫入日誌，工作階段照常繼續。

---

## 檔案與狀態

| 路徑 | 用途 |
|---|---|
| `~/.local/share/opencode-memory-sync/state.json` | 依工作階段的游標、最近的訊息 ID 以及 `conversation_id`（用於去重） |
| `~/.local/share/opencode-memory-sync/locks/` | 依工作階段的鎖檔，防止多個 location 執行個體重複寫入 |
| `~/.local/share/opencode-memory-sync/plugin.log` | 執行時期日誌（同步、失敗） |

刪除 `state.json` 可強制對所有新工作階段重新完整同步；刪除 `plugin.log` 可重設日誌。

---

## 安全性

- **本儲存庫不包含任何密鑰。** 憑證在執行時期從你的 opencode 設定或環境變數讀取。
- 只有訊息的**文字部分**會傳送給 MemOS；工具呼叫與工具輸出會被排除。
- 請求範圍限定在你的 API 金鑰所對應的 MemOS 專案內。
- 逾時會被強制套用；失敗絕不會中斷 opencode。

---

## 疑難排解

**什麼都沒發生 / 沒有日誌檔**

- 編輯 `opencode.json` 後是否重新啟動（或重新載入）了 opencode？
- 確認所設定的套件／目錄路徑存在，且 `dist/index.js` 已建置（`npm run build`）。
- 查看 `~/.local/share/opencode-memory-sync/plugin.log`。
- 在 opencode 伺服器日誌中尋找 `failed to load plugin target=@9to9/opencode-memos`——V2 要求預設匯出為 `{ id, setup }`。

**`add/message failed (401)`**

- `MEMOS_API_KEY` 錯誤或已過期，或未在 `memos-mcp` 的環境變數 / `MEMOS_API_KEY` 中設定。

**召回結果為空**

- 該使用者尚無任何記憶，或 `knowledgebaseIds` 指向空的知識庫。
- 嘗試調低 `relativity` 或調高 `memoryLimit`。

**工作階段沒有同步**

- `match` 可能將它們排除了。用 `match: []` 同步所有工作階段，或加入正確的關鍵字。

**記憶重複**

- 刪除 `state.json` 並重新啟動以重設游標（這會重新傳送最近的訊息）。

**提示變慢**

- 調高 `recallThrottleMs` / `recallCacheTtlMs`，調低 `memoryLimit`，或以 `recallEnabled: false` 關閉召回。

---

## 開發

此外掛只使用 `node:` 內建模組 + 全域 `fetch`，外加 V2 外掛 SDK（`@opencode/plugin`，由 esbuild 透過 `--external` 打包，執行時期從 `node_modules` 解析）。

快速載入檢查：

```bash
npm run check    # builds dist/index.js and verifies the V2 default export
```

應輸出 `plugin ok: opencode-memos`。預設匯出必須是帶有 `id` 與 `setup` 的物件——一般函式（V1 形式）在 OpenCode 2.x 中會載入失敗，並顯示 `Plugin must export a default definition with an id and an effect or setup function.`

---

## 發布與維護

**建置可發布的 bundle**（純 ESM 的 `dist/index.js`，讓 opencode 與一般 Node 使用者都能匯入）：

```bash
npm run build          # npx esbuild ... -> dist/index.js
npm pack               # produces 9to9-opencode-memos-X.Y.Z.tgz
```

`package.json` 將 `main`/`exports` 指向 `dist/index.js`，`prepublishOnly` 會在發布前自動建置。

**發布到 npm**（擇一）：

```bash
# manual
npm login
npm publish --access public

# or: bump version, tag, push — the Release workflow publishes
npm version patch        # creates vX.Y.Z tag
git push --follow-tags
```

**GitHub Actions**（位於 `.github/workflows/`）：

- `ci.yml` — 在 push/PR 時：以 esbuild 打包、驗證 V2 預設匯出（`id` + `setup`），並執行 `npm pack --dry-run`。
- `release.yml` — 在 `v*` 標籤（或手動觸發）時：建置並透過 **npm Trusted Publishing（OIDC）** 執行 `npm publish --access public`——不需要 token。

若要啟用自動發布，請在 npm 上為 `@9to9/opencode-memos` 註冊 **Trusted Publisher**：套件 **Settings → Trusted publishing → GitHub Actions**，user `amajust`，repo `opencode-memos`，workflow `release.yml`。不需要 `NPM_TOKEN` secret。安裝不需要任何 Actions——它們只用於自動化驗證與發布。

---

## 常見問題

**它會取代 `memos-mcp` MCP 伺服器嗎？**

不會。MCP 為模型提供明確的 `search_memory` / `add_message` 工具；此外掛則在生命週期事件上自動完成召回與新增。兩者可以共存（若模型也手動呼叫 `add_message`，會有輕微重複風險——隨附的指示檔會停用該呼叫）。

**它會依專案生效嗎？**

會——MemOS 專案由 API 金鑰決定。外掛會寫入所設定金鑰所屬的專案；`match` 可讓工作階段保持在限定範圍內。

**我可以把它用於另一個 MemOS 專案嗎？**

變更 `MEMOS_API_KEY`（以及選用的 `knowledgebaseIds`/`tags`）並重新啟動。

**它和官方 OpenClaw 外掛一樣嗎？**

生命週期與 API 相同；宿主不同，功能集較小（沒有設定介面、多代理、自動更新）。

---

## 授權條款

MIT © 2026 Ama

