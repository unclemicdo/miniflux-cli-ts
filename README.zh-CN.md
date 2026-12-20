# miniflux-cli

[English](./README.md) | [Español](./README.es.md) | [Français](./README.fr.md) | [简体中文](./README.zh-CN.md) | [繁體中文](./README.zh-TW.md)

[![CI](https://github.com/unclemicdo/miniflux-cli-ts/actions/workflows/ci.yml/badge.svg)](https://github.com/unclemicdo/miniflux-cli-ts/actions/workflows/ci.yml)
[![npm version](https://img.shields.io/npm/v/@unclemicdo/miniflux-cli.svg)](https://www.npmjs.com/package/@unclemicdo/miniflux-cli)
[![Node.js LTS](https://img.shields.io/badge/node-22%20%7C%2024%20%7C%2026%20LTS-339933)](package.json)
[![License: Apache-2.0](https://img.shields.io/badge/license-Apache--2.0-blue.svg)](./LICENSE)

**让编程 Agent 用按相关度排序、节省 token 的 JSON 查询你的 Miniflux 归档。**

面向自托管 [Miniflux](https://miniflux.app) 的 JSON-first CLI，走官方 `/v1` API：
一条进程，不另起 MCP，不建本地检索库，也没有 session。

## 为什么用这个

Miniflux 里已经有你的订阅。这个 CLI 让归档可查，而不用再搭一套系统：

| 不必再… | 你会得到… |
| --- | --- |
| 裸 `curl` / 按时间倒序的 HTML | `entries search`：对 CJK、拉丁文和技术 token 做 BM25+ 重排，带 snippet、去重和 `coverage.truncated` |
| MCP 服务或第二套数据库 | 继续用你已经在跑的 Miniflux。无状态进程，直连线上 API，本地不用建索引 |
| 整篇条目往外倒 | 默认 Markdown，`feed` 收成 `{id, title}`，再用 `--fields` / `--compact` / `--ndjson` 继续瘦身 |
| 临时拼写操作脚本 | 完整 `/v1`（订阅、分类、OPML、计数、用户、API key），密钥脱敏、拒绝重定向，JSON 删除必须 `--force` |
| 把 API 教给模型 | npm 包自带 [Agent skill](skills/miniflux-cli/SKILL.md)，退出码稳定，JSON 错误走 stdout |

## 快速开始

需要 **Node.js 22+** 和一台能连上的 Miniflux。在 *Settings → API keys* 创建
API key（没有 key 时可用 HTTP Basic Auth）。

```sh
npm install -g @unclemicdo/miniflux-cli
export MINIFLUX_URL="https://miniflux.example.com"
export MINIFLUX_API_KEY="<api-key>"

miniflux-cli --json health
miniflux-cli --json entries search "query" --limit 10 --dedupe-by url
miniflux-cli --json entries list --status unread --limit 10 --fields id,title,url
```

从源码目录安装（npm 包只含 `dist`、`README.md`、`CHANGELOG.md`、`LICENSE`、`skills`）：

```sh
npm ci && npm pack && npm install -g ./unclemicdo-miniflux-cli-*.tgz
```

## 给编程 Agent

安装 **整个** skill 目录（`SKILL.md` + `references/search.md`），不要只拷
`SKILL.md`。建议用符号链接，这样 `npm update` 后 skill 会跟着更新：

```sh
# after npm install -g (symlink stays current on npm updates)
mkdir -p ~/.agents/skills
ln -sfn "$(npm root -g)/@unclemicdo/miniflux-cli/skills/miniflux-cli" ~/.agents/skills/miniflux-cli
# Cursor project: mkdir -p .cursor/skills && ln -sfn "$(npm root -g)/@unclemicdo/miniflux-cli/skills/miniflux-cli" .cursor/skills/miniflux-cli

# from a source checkout
mkdir -p ~/.agents/skills
ln -sfn "$(pwd)/skills/miniflux-cli" ~/.agents/skills/miniflux-cli
```

多数流程四条就够：

1. **默认检索：** `miniflux-cli --json entries search "query" --limit 10 --dedupe-by url`。
2. **按返回结构排序**，不要按时间（`score`、`matched_terms`、`matched_fields`、`snippets`）。正文用 `entries get <id>`，不要一上来就 `--with-content`。
3. **截断了就续窗：** `coverage.truncated: true` 表示只扫了一段候选窗口，**即使 `results` 非空**。加 `--max-windows 3`，或把 `--published-before <coverage.next.published_before>` 原样重放。
4. **`entries list --search` 只用于时间线**，不是相关度。那是 Miniflux 官方按时间排序的全文检索，没有 score、snippet 和 coverage。

截断页大致长这样（完整结构见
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

## 配置

URL 和 API key 各自按下面顺序解析：

1. 命令行（`--url`、`--api-key`、`--api-key-file`）
2. 环境变量（`MINIFLUX_URL`、`MINIFLUX_API_KEY`）
3. 配置文件（`--config <path>`、`MINIFLUX_CONFIG`，或下表平台默认路径）
4. 默认值（`http://localhost:8080`，空 API key）

Basic Auth 回退用 `--basic-username` + `--basic-password`/`--basic-password-file`
（或 `MINIFLUX_USERNAME` / `MINIFLUX_PASSWORD`）。Basic 凭据不会写入配置。

| 平台 | 默认配置路径 |
| --- | --- |
| Linux | `$XDG_CONFIG_HOME/miniflux-cli/config.json` 或 `~/.config/miniflux-cli/config.json` |
| macOS | `~/Library/Application Support/miniflux-cli/config.json` |
| Windows | `%APPDATA%\miniflux-cli\config.json` |

`config save <file>` 只写 `url`，权限 `0600`（系统支持时），会创建缺失的父目录，URL 来自 `--url` 或 `MINIFLUX_URL`。读配置时仍接受旧字段 `api_key`；没有 `config set`。`config show` 报告生效的 URL、是否有 key、JSON 模式，以及已加载的配置路径。

## 命令

完整选项和默认值见 `miniflux-cli <command> --help`。

| 分组 | 子命令 |
| --- | --- |
| 服务 | `health`、`version`、`me`、`counters`、`integrations`、`icons <icon_id>` |
| 订阅 | `feeds list`、`get`、`add`、`update`、`refresh`（`--all`、`--force`）、`delete`、`mark-read`、`icon`、`import-entry` |
| 条目 | `entries search`（BM25+ 相关度）、`list`（官方过滤与 `--all`）、`get`（`--fetch-content` / `--update-content`）、`ids`、`mark`、`star`、`update`、`save`、`share` / `unshare` |
| 分类 | `categories list`（`--counts`）、`create`、`rename`、`update`、`delete`、`refresh`、`mark-read` |
| 用户 | `users list`、`get`、`create`、`update`、`delete`、`mark-read` |
| 附件 | `enclosures get <id>`、`enclosures update <id> --media-progression <s>` |
| OPML 与维护 | `discover <url>`、`export`（`-o <file>`）、`import <file\|->`、`flush-history` |
| API key 与配置 | `api-keys list`、`create --description <text>`（`--token-file`）、`delete`；`config show`、`save` |

## 相关度检索（`entries search`）

`entries search` 在客户端对线上 `/v1/entries` 的有界候选窗口做 BM25+ 重排：

- 多语言分词（CJK、拉丁文，以及 `C++`、`Node.js`、`HTTP/2`、`gpt-4o` 这类复合技术 token）
- 成对引号短语（`"..."`）和本地按 token 边界 / 短语排除（`--exclude`）
- 可重复的 `-q` 多查询 RRF 融合，以及 KWIC snippet
- 可选 `--dedupe-by <url|title|hash>`、`--max-windows <1-10>`、`--recency-half-life <days>`
- 明确的 `coverage` 元数据（`truncated`、`next`、`fallback_reason`、`stop_reason`）和零结果 `hints`。文本表格和 `--ndjson` 在窗口截断时也会提示续窗

```sh
miniflux-cli --json entries search "检索增强" --pool 200 --max-windows 3
miniflux-cli --json entries search -q "MCP" -q "Model Context Protocol" --status unread
miniflux-cli --json entries search '"MCP 协议"' --exclude ai --dedupe-by url
```

完整返回结构、枚举码和匹配 / 去重规则见
[`skills/miniflux-cli/references/search.md`](skills/miniflux-cli/references/search.md)。

## 输出、输入与脚本

- **全局选项** 可以写在命令前或后：`--json`、`--compact`、`--ndjson`、`--timeout <seconds>`（默认 30）、`--retry <n>`（默认 0；仅 `GET` 在网络 / 超时 / 408 / 429 / 5xx 时退避）、`--config <path>`、鉴权旗标和 `--version`。
- **条目格式**：`entries list` / `get` / `update` 默认把 HTML 转成 Markdown，并把 `feed` 收成 `{id, title}`。用 `--raw`、`--no-markdown`、`--full-feed` 或 `--fields <csv>` 覆盖（在 `entries list` 上，`--fields` 和 `--with-total` 会隐含 `--json`；`--fields` 与 `--metadata-only` 互斥）。分页用 `entries list --all --max-items <n>`（默认上限 1000）。
- **文件和 stdin（`-`）**：文本输入（`--content-file`、`--ids-file`、`import`）按 UTF-8 原样读取；密钥输入（`--api-key-file`、`--basic-password-file`、`--password-file`、`--cookie-file`）去掉一个尾随换行。每次调用 stdin 只能用一次，且不能和对应的行内选项一起用。文件缺失或不可读会失败，且不会把内容打出来。
- **时间过滤**（`--after`、`--before`、`--published-after`、`--published-before`、`--changed-after`、`--changed-before`）接受非负 Unix 秒，或带显式时区的 RFC3339。`feeds import-entry --published-at` 只接受 Unix 秒。
- **JSON 错误和退出码**：`--compact` 与 `--ndjson` 隐含 `--json`。JSON 错误走 **stdout**，形如 `{"error_message":"..."}`；非 JSON 错误走 stderr；提示一律走 stderr。退出码：`0` 成功，`1` API / 运行时错误，`2` 用法 / 校验错误（发请求前就会校验）。

## 安全

- **密钥脱敏**：所有结构化输出和错误信息会递归打码（不区分大小写）`password`、`api_key`、`token`、`cookie`、`apprise_service_urls`、`webhook_url`，以及以 `_token` 结尾的键，替换为 `[REDACTED]`。Feed 对象还会打码抓取用的 `username` 以及 `proxy_url` 里的 userinfo；Miniflux 账户 `username` 保持可见。从文件或 stdin 读入的密钥会登记到本次调用结束。API key 不会写入配置文件。
- **传输**：拒绝 HTTP 重定向，忽略代理环境变量（`HTTP_PROXY` 等）。
- **写入默认保守**：`entries get --fetch-content` 发送 `update_content=false`（要落库再加 `--update-content`）。`api-keys create --token-file <path>` 把 token 写进新建的 `0600` 文件且不打印（拒绝覆盖；失败则删除）。
- **破坏性命令**：`feeds delete`、`categories delete`、`users delete`、`api-keys delete`、`flush-history` 会要求确认。`--json` 模式没有提示，因此必须带 `--force`（否则退出 `2`）。
- 优先用 `MINIFLUX_API_KEY` 或 `--api-key-file`（以及 `--password-file`、`--cookie-file`、`--content-file` 或 stdin `-`），不要把密钥写在命令行旗标里。

## Miniflux API 兼容性

| 命令 / 选项 | 最低 Miniflux |
| --- | --- |
| `counters`（`/v1/feeds/counters`） | 2.0.37 |
| `icons`（`/v1/icons/{id}`） | 2.0.49 |
| `integrations`（`/v1/integrations/status`） | 2.2.2 |
| `entries ids`（`/v1/entries/ids`） | 2.3.2 |
| `feeds refresh <id> --force` | 2.3.5 |

条目列表一律请求 `GET /v1/entries`，使用官方过滤参数（`feed_id` 和 `category_id` 可以同时带）。

## 开发

```sh
npm ci
npm run build
npm test
```

`npm run test:e2e` 只打 **一次性** 的 Miniflux 2.3.x 实例（不要指向生产），需设置 `MINIFLUX_E2E_URL` 和 `MINIFLUX_E2E_API_KEY`；若 Miniflux 访问 fixture 主机要用别的地址，设 `MINIFLUX_E2E_FEED_URL_HOST`；测已安装的二进制则设 `MINIFLUX_E2E_BIN`。改这个仓库跟 [`AGENTS.md`](AGENTS.md)；调用已安装 CLI 的 Agent 跟 [`skills/miniflux-cli/SKILL.md`](skills/miniflux-cli/SKILL.md)。

## 平台支持

单元测试、mock server CLI 测试和包装安装冒烟测试在 Linux、macOS、Windows 上，对 Node.js 22 / 24 / 26 由 CI 覆盖。真实实例 E2E 在 Linux 上验证。Windows 上，交互式 TTY 提示不在无头 CI 范围内，POSIX `0600` 也不会落实成 NTFS ACL。

## 许可证

[Apache License 2.0](LICENSE)
