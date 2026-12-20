# miniflux-cli

[English](./README.md) | [Español](./README.es.md) | [Français](./README.fr.md) | [简体中文](./README.zh-CN.md) | [繁體中文](./README.zh-TW.md)

[![CI](https://github.com/unclemicdo/miniflux-cli-ts/actions/workflows/ci.yml/badge.svg)](https://github.com/unclemicdo/miniflux-cli-ts/actions/workflows/ci.yml)
[![npm version](https://img.shields.io/npm/v/@unclemicdo/miniflux-cli.svg)](https://www.npmjs.com/package/@unclemicdo/miniflux-cli)
[![Node.js LTS](https://img.shields.io/badge/node-22%20%7C%2024%20%7C%2026%20LTS-339933)](package.json)
[![License: Apache-2.0](https://img.shields.io/badge/license-Apache--2.0-blue.svg)](./LICENSE)

**讓程式設計 Agent 用依相關度排序、節省 token 的 JSON 查詢你的 Miniflux 彙整。**

面向自架 [Miniflux](https://miniflux.app) 的 JSON-first CLI，走官方 `/v1` API：
一條行程，不必另開 MCP、不必建本機檢索庫，也沒有 session。

## 為什麼用這個

Miniflux 裡已經有你的訂閱。這個 CLI 讓彙整可查，而不用再搭一套系統：

| 不必再… | 你會得到… |
| --- | --- |
| 裸 `curl` / 依時間倒序的 HTML | `entries search`：對 CJK、拉丁文與技術 token 做 BM25+ 重排，含 snippet、去重與 `coverage.truncated` |
| MCP 服務或第二套資料庫 | 繼續用你已經在跑的 Miniflux。無狀態行程，直連線上 API，本機不用建索引 |
| 整篇條目往外倒 | 預設 Markdown，`feed` 收成 `{id, title}`，再用 `--fields` / `--compact` / `--ndjson` 繼續瘦身 |
| 臨時拼湊的寫入指令稿 | 完整 `/v1`（訂閱、分類、OPML、計數、使用者、API key），祕密脫敏、拒絕重新導向，JSON 刪除必須 `--force` |
| 把 API 教給模型 | npm 套件內附 [Agent skill](skills/miniflux-cli/SKILL.md)，結束代碼穩定，JSON 錯誤走 stdout |

## 快速開始

需要 **Node.js 22+** 與一台連得上的 Miniflux。在 *Settings → API keys* 建立
API key（沒有 key 時可用 HTTP Basic Auth）。

```sh
npm install -g @unclemicdo/miniflux-cli
export MINIFLUX_URL="https://miniflux.example.com"
export MINIFLUX_API_KEY="<api-key>"

miniflux-cli --json health
miniflux-cli --json entries search "query" --limit 10 --dedupe-by url
miniflux-cli --json entries list --status unread --limit 10 --fields id,title,url
```

從原始碼目錄安裝（npm 套件只含 `dist`、`README.md`、`CHANGELOG.md`、`LICENSE`、`skills`）：

```sh
npm ci && npm pack && npm install -g ./unclemicdo-miniflux-cli-*.tgz
```

## 給程式設計 Agent

安裝 **整個** skill 目錄（`SKILL.md` + `references/search.md`），不要只拷
`SKILL.md`。建議用符號連結，這樣 `npm update` 後 skill 會跟著更新：

```sh
# after npm install -g (symlink stays current on npm updates)
mkdir -p ~/.agents/skills
ln -sfn "$(npm root -g)/@unclemicdo/miniflux-cli/skills/miniflux-cli" ~/.agents/skills/miniflux-cli
# Cursor project: mkdir -p .cursor/skills && ln -sfn "$(npm root -g)/@unclemicdo/miniflux-cli/skills/miniflux-cli" .cursor/skills/miniflux-cli

# from a source checkout
mkdir -p ~/.agents/skills
ln -sfn "$(pwd)/skills/miniflux-cli" ~/.agents/skills/miniflux-cli
```

多數流程四條就夠：

1. **預設檢索：** `miniflux-cli --json entries search "query" --limit 10 --dedupe-by url`。
2. **依回傳結構排序**，不要依時間（`score`、`matched_terms`、`matched_fields`、`snippets`）。正文用 `entries get <id>`，不要一開始就 `--with-content`。
3. **截斷了就續窗：** `coverage.truncated: true` 表示只掃了一段候選視窗，**即使 `results` 非空**。加 `--max-windows 3`，或把 `--published-before <coverage.next.published_before>` 原樣重放。
4. **`entries list --search` 只用於時間軸**，不是相關度。那是 Miniflux 官方依時間排序的全文檢索，沒有 score、snippet 與 coverage。

截斷頁大致長這樣（完整結構見
[`skills/miniflux-cli/references/search.md`](skills/miniflux-cli/references/search.md)）：

```json
{
  "queries": ["MCP"],
  "strategy": "server+rerank",
  "total_hits": 42,
  "coverage": {
    "truncated": true,
    "next": { "published_before": 1760000000 }
  },
  "results": [
    {
      "id": 12345,
      "title": "…",
      "url": "https://example.com/mcp",
      "score": 14.82,
      "matched_terms": ["mcp"],
      "matched_fields": ["title", "content"],
      "snippets": ["… Model Context Protocol …"]
    }
  ]
}
```

## 設定

URL 與 API key 各自依下面順序解析：

1. 命令列（`--url`、`--api-key`、`--api-key-file`）
2. 環境變數（`MINIFLUX_URL`、`MINIFLUX_API_KEY`）
3. 設定檔（`--config <path>`、`MINIFLUX_CONFIG`，或下表平台預設路徑）
4. 預設值（`http://localhost:8080`，空 API key）

Basic Auth 後援用 `--basic-username` + `--basic-password`/`--basic-password-file`
（或 `MINIFLUX_USERNAME` / `MINIFLUX_PASSWORD`）。Basic 憑證不會寫入設定。

| 平台 | 預設設定路徑 |
| --- | --- |
| Linux | `$XDG_CONFIG_HOME/miniflux-cli/config.json` 或 `~/.config/miniflux-cli/config.json` |
| macOS | `~/Library/Application Support/miniflux-cli/config.json` |
| Windows | `%APPDATA%\miniflux-cli\config.json` |

`config save <file>` 只寫 `url`，權限 `0600`（系統支援時），會建立缺失的父目錄，URL 來自 `--url` 或 `MINIFLUX_URL`。讀設定時仍接受舊欄位 `api_key`；沒有 `config set`。`config show` 回報生效的 URL、是否有 key、JSON 模式，以及已載入的設定路徑。

## 命令

完整選項與預設值見 `miniflux-cli <command> --help`。

| 分組 | 子命令 |
| --- | --- |
| 伺服器 | `health`、`version`、`me`、`counters`、`integrations`、`icons <icon_id>` |
| 訂閱 | `feeds list`、`get`、`add`、`update`、`refresh`（`--all`、`--force`）、`delete`、`mark-read`、`icon`、`import-entry` |
| 條目 | `entries search`（BM25+ 相關度）、`list`（官方過濾與 `--all`）、`get`（`--fetch-content` / `--update-content`）、`ids`、`mark`、`star`、`update`、`save`、`share` / `unshare` |
| 分類 | `categories list`（`--counts`）、`create`、`rename`、`update`、`delete`、`refresh`、`mark-read` |
| 使用者 | `users list`、`get`、`create`、`update`、`delete`、`mark-read` |
| 附件 | `enclosures get <id>`、`enclosures update <id> --media-progression <s>` |
| OPML 與維護 | `discover <url>`、`export`（`-o <file>`）、`import <file\|->`、`flush-history` |
| API key 與設定 | `api-keys list`、`create --description <text>`（`--token-file`）、`delete`；`config show`、`save` |

## 相關度檢索（`entries search`）

`entries search` 在用戶端對線上 `/v1/entries` 的有界候選視窗做 BM25+ 重排：

- 多語言分詞（CJK、拉丁文，以及 `C++`、`Node.js`、`HTTP/2`、`gpt-4o` 這類複合技術 token）
- 成對引號片語（`"..."`）與本機依 token 邊界 / 片語排除（`--exclude`）
- 可重複的 `-q` 多查詢 RRF 融合，以及 KWIC snippet
- 可選 `--dedupe-by <url|title|hash>`、`--max-windows <1-10>`、`--recency-half-life <days>`
- 明確的 `coverage` 中繼資料（`truncated`、`next`、`fallback_reason`、`stop_reason`）與零結果 `hints`。文字表格與 `--ndjson` 在視窗截斷時也會提示續窗

```sh
miniflux-cli --json entries search "检索增强" --pool 200 --max-windows 3
miniflux-cli --json entries search -q "MCP" -q "Model Context Protocol" --status unread
miniflux-cli --json entries search '"MCP 协议"' --exclude ai --dedupe-by url
```

完整回傳結構、列舉碼與比對 / 去重規則見
[`skills/miniflux-cli/references/search.md`](skills/miniflux-cli/references/search.md)。

## 輸出、輸入與指令稿

- **全域選項** 可以寫在命令前或後：`--json`、`--compact`、`--ndjson`、`--timeout <seconds>`（預設 30）、`--retry <n>`（預設 0；僅 `GET` 在網路 / 逾時 / 408 / 429 / 5xx 時退避）、`--config <path>`、認證旗標與 `--version`。
- **條目格式**：`entries list` / `get` / `update` 預設把 HTML 轉成 Markdown，並把 `feed` 收成 `{id, title}`。用 `--raw`、`--no-markdown`、`--full-feed` 或 `--fields <csv>` 覆寫（在 `entries list` 上，`--fields` 與 `--with-total` 會隱含 `--json`；`--fields` 與 `--metadata-only` 互斥）。分頁用 `entries list --all --max-items <n>`（預設上限 1000）。
- **檔案與 stdin（`-`）**：文字輸入（`--content-file`、`--ids-file`、`import`）依 UTF-8 原樣讀取；祕密輸入（`--api-key-file`、`--basic-password-file`、`--password-file`、`--cookie-file`）去掉一個結尾換行。每次呼叫 stdin 只能用一次，且不能和對應的列內選項一起用。檔案缺失或無法讀取會失敗，且不會把內容印出來。
- **時間過濾**（`--after`、`--before`、`--published-after`、`--published-before`、`--changed-after`、`--changed-before`）接受非負 Unix 秒，或帶明確時區的 RFC3339。`feeds import-entry --published-at` 只接受 Unix 秒。
- **JSON 錯誤與結束代碼**：`--compact` 與 `--ndjson` 隱含 `--json`。JSON 錯誤走 **stdout**，形如 `{"error_message":"..."}`；非 JSON 錯誤走 stderr；提示一律走 stderr。結束代碼：`0` 成功，`1` API / 執行期錯誤，`2` 用法 / 驗證錯誤（送請求前就會驗證）。

## 安全

- **祕密脫敏**：所有結構化輸出與錯誤訊息會遞迴遮罩（不分大小寫）`password`、`api_key`、`token`、`cookie`、`apprise_service_urls`、`webhook_url`，以及以 `_token` 結尾的鍵，替換為 `[REDACTED]`。Feed 物件還會遮罩抓取用的 `username` 以及 `proxy_url` 裡的 userinfo；Miniflux 帳戶 `username` 保持可見。從檔案或 stdin 讀入的祕密會登記到本次呼叫結束。API key 不會寫入設定檔。
- **傳輸**：拒絕 HTTP 重新導向，忽略代理環境變數（`HTTP_PROXY` 等）。
- **寫入預設保守**：`entries get --fetch-content` 傳送 `update_content=false`（要落盤再加 `--update-content`）。`api-keys create --token-file <path>` 把 token 寫進新建的 `0600` 檔案且不列印（拒絕覆寫；失敗則刪除）。
- **破壞性命令**：`feeds delete`、`categories delete`、`users delete`、`api-keys delete`、`flush-history` 會要求確認。`--json` 模式沒有提示，因此必須帶 `--force`（否則結束 `2`）。
- 優先用 `MINIFLUX_API_KEY` 或 `--api-key-file`（以及 `--password-file`、`--cookie-file`、`--content-file` 或 stdin `-`），不要把祕密寫在命令列旗標裡。

## Miniflux API 相容性

| 命令 / 選項 | 最低 Miniflux |
| --- | --- |
| `counters`（`/v1/feeds/counters`） | 2.0.37 |
| `icons`（`/v1/icons/{id}`） | 2.0.49 |
| `integrations`（`/v1/integrations/status`） | 2.2.2 |
| `entries ids`（`/v1/entries/ids`） | 2.3.2 |
| `feeds refresh <id> --force` | 2.3.5 |

條目列表一律請求 `GET /v1/entries`，使用官方過濾參數（`feed_id` 與 `category_id` 可以同時帶）。

## 開發

```sh
npm ci
npm run build
npm test
```

`npm run test:e2e` 只打 **一次性** 的 Miniflux 2.3.x 執行個體（不要指向正式環境），需設定 `MINIFLUX_E2E_URL` 與 `MINIFLUX_E2E_API_KEY`；若 Miniflux 存取 fixture 主機要用別的位址，設 `MINIFLUX_E2E_FEED_URL_HOST`；測已安裝的二進位則設 `MINIFLUX_E2E_BIN`。改這個倉庫跟 [`AGENTS.md`](AGENTS.md)；呼叫已安裝 CLI 的 Agent 跟 [`skills/miniflux-cli/SKILL.md`](skills/miniflux-cli/SKILL.md)。

## 平台支援

單元測試、mock server CLI 測試與套件安裝煙霧測試在 Linux、macOS、Windows 上，對 Node.js 22 / 24 / 26 由 CI 涵蓋。真實執行個體 E2E 在 Linux 上驗證。Windows 上，互動式 TTY 提示不在無頭 CI 範圍內，POSIX `0600` 也不會落成 NTFS ACL。

## 授權條款

[Apache License 2.0](LICENSE)
