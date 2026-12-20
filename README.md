# miniflux-cli

[English](./README.md) | [Español](./README.es.md) | [Français](./README.fr.md) | [简体中文](./README.zh-CN.md) | [繁體中文](./README.zh-TW.md)

[![CI](https://github.com/unclemicdo/miniflux-cli-ts/actions/workflows/ci.yml/badge.svg)](https://github.com/unclemicdo/miniflux-cli-ts/actions/workflows/ci.yml)
[![npm version](https://img.shields.io/npm/v/@unclemicdo/miniflux-cli.svg)](https://www.npmjs.com/package/@unclemicdo/miniflux-cli)
[![Node.js LTS](https://img.shields.io/badge/node-22%20%7C%2024%20%7C%2026%20LTS-339933)](package.json)
[![License: Apache-2.0](https://img.shields.io/badge/license-Apache--2.0-blue.svg)](./LICENSE)

**Give coding agents ranked, token-lean JSON over your Miniflux archive.**

A JSON-first CLI for self-hosted [Miniflux](https://miniflux.app) over the
official `/v1` API: one process, no MCP server, no local search index, no
session state.

## Why this

Miniflux already stores your feeds. This CLI makes that archive queryable
without standing up another stack:

| Instead of… | You get… |
| --- | --- |
| Raw `curl` / newest-first HTML | `entries search`: BM25+ over CJK, Latin, and technical tokens, with snippets, dedupe, and `coverage.truncated` |
| An MCP server or second database | The Miniflux you already run. Stateless process, live API, nothing to index locally |
| Dumping full entries | Markdown by default, slim `{id, title}` feeds, plus `--fields` / `--compact` / `--ndjson` |
| Ad-hoc write scripts | Full `/v1` coverage (feeds, categories, OPML, counters, users, API keys) with secret redaction, redirect refusal, and `--force` on JSON deletes |
| Teaching the model the API | A bundled [Agent skill](skills/miniflux-cli/SKILL.md) in the npm package, stable exit codes, JSON errors on stdout |

## Quick start

Requires **Node.js 22+** and a reachable Miniflux server. Create an API key
under *Settings → API keys* (or use HTTP Basic Auth when no key is set).

```sh
npm install -g @unclemicdo/miniflux-cli
export MINIFLUX_URL="https://miniflux.example.com"
export MINIFLUX_API_KEY="<api-key>"

miniflux-cli --json health
miniflux-cli --json entries search "query" --limit 10 --dedupe-by url
miniflux-cli --json entries list --status unread --limit 10 --fields id,title,url
```

From a source checkout (the npm tarball ships only `dist`, `README.md`,
`CHANGELOG.md`, `LICENSE`, and `skills`):

```sh
npm ci && npm pack && npm install -g ./unclemicdo-miniflux-cli-*.tgz
```

## For coding agents

Install the **whole** skill directory (`SKILL.md` + `references/search.md`),
not `SKILL.md` alone. Prefer a symlink so npm updates refresh the skill:

```sh
# after npm install -g (symlink stays current on npm updates)
mkdir -p ~/.agents/skills
ln -sfn "$(npm root -g)/@unclemicdo/miniflux-cli/skills/miniflux-cli" ~/.agents/skills/miniflux-cli
# Cursor project: mkdir -p .cursor/skills && ln -sfn "$(npm root -g)/@unclemicdo/miniflux-cli/skills/miniflux-cli" .cursor/skills/miniflux-cli

# from a source checkout
mkdir -p ~/.agents/skills
ln -sfn "$(pwd)/skills/miniflux-cli" ~/.agents/skills/miniflux-cli
```

Four rules cover most workflows:

1. **Default retrieval:** `miniflux-cli --json entries search "query" --limit 10 --dedupe-by url`.
2. **Rank from the envelope**, not from recency (`score`, `matched_terms`, `matched_fields`, `snippets`). Fetch full text with `entries get <id>` instead of starting with `--with-content`.
3. **Continue when truncated:** `coverage.truncated: true` means only a candidate window was scanned — even when `results` is non-empty. Pass `--max-windows 3` or replay `--published-before <coverage.next.published_before>`.
4. **Keep `entries list --search` for timelines**, not relevance. That flag is Miniflux's time-ordered FTS with no scores, snippets, or coverage.

A truncated page looks like this (full envelope in
[`skills/miniflux-cli/references/search.md`](skills/miniflux-cli/references/search.md)):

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

## Configuration

URL and API key resolve independently in order:

1. CLI flags (`--url`, `--api-key`, `--api-key-file`)
2. Environment variables (`MINIFLUX_URL`, `MINIFLUX_API_KEY`)
3. Config file (`--config <path>`, `MINIFLUX_CONFIG`, or platform default below)
4. Defaults (`http://localhost:8080`, empty API key)

Basic Auth fallback uses `--basic-username` + `--basic-password`/`--basic-password-file`
(or `MINIFLUX_USERNAME` / `MINIFLUX_PASSWORD`). Basic credentials are never saved.

| Platform | Default config path |
| --- | --- |
| Linux | `$XDG_CONFIG_HOME/miniflux-cli/config.json` or `~/.config/miniflux-cli/config.json` |
| macOS | `~/Library/Application Support/miniflux-cli/config.json` |
| Windows | `%APPDATA%\miniflux-cli\config.json` |

`config save <file>` writes only `url` with mode `0600` (where supported),
creates missing parent directories, and takes the URL from `--url` or
`MINIFLUX_URL`. A legacy `api_key` field is still accepted when reading;
`config set` is not supported. `config show` reports effective URL, key
presence, JSON mode, and loaded config path.

## Commands

Run `miniflux-cli <command> --help` for full options and defaults.

| Group | Subcommands |
| --- | --- |
| Server | `health`, `version`, `me`, `counters`, `integrations`, `icons <icon_id>` |
| Feeds | `feeds list`, `get`, `add`, `update`, `refresh` (`--all`, `--force`), `delete`, `mark-read`, `icon`, `import-entry` |
| Entries | `entries search` (ranked BM25+), `list` (official filters & `--all`), `get` (`--fetch-content` / `--update-content`), `ids`, `mark`, `star`, `update`, `save`, `share` / `unshare` |
| Categories | `categories list` (`--counts`), `create`, `rename`, `update`, `delete`, `refresh`, `mark-read` |
| Users | `users list`, `get`, `create`, `update`, `delete`, `mark-read` |
| Enclosures | `enclosures get <id>`, `enclosures update <id> --media-progression <s>` |
| OPML & maintenance | `discover <url>`, `export` (`-o <file>`), `import <file\|->`, `flush-history` |
| API keys & config | `api-keys list`, `create --description <text>` (`--token-file`), `delete`; `config show`, `save` |

## Ranked search (`entries search`)

`entries search` runs client-side BM25+ reranking over a bounded candidate
window from the live `/v1/entries` API:

- Multilingual tokenization (CJK, Latin, and composite technical tokens like `C++`, `Node.js`, `HTTP/2`, `gpt-4o`)
- Paired quoted phrases (`"..."`) and local token-boundary/phrase exclusions (`--exclude`)
- Repeatable `-q` multi-query RRF fusion and KWIC snippets
- Optional `--dedupe-by <url|title|hash>`, `--max-windows <1-10>`, and `--recency-half-life <days>`
- Explicit `coverage` metadata (`truncated`, `next`, `fallback_reason`, `stop_reason`) and zero-result `hints`. Text tables and `--ndjson` also warn when the window is truncated

```sh
miniflux-cli --json entries search "检索增强" --pool 200 --max-windows 3
miniflux-cli --json entries search -q "MCP" -q "Model Context Protocol" --status unread
miniflux-cli --json entries search '"MCP 协议"' --exclude ai --dedupe-by url
```

See [`skills/miniflux-cli/references/search.md`](skills/miniflux-cli/references/search.md)
for the complete envelope schema, enum codes, and matching/dedupe rules.

## Output, inputs, and scripting

- **Global options** work before or after the command: `--json`, `--compact`,
  `--ndjson`, `--timeout <seconds>` (default 30), `--retry <n>` (default 0;
  `GET`-only backoff on network/timeout/408/429/5xx), `--config <path>`, auth
  flags, and `--version`.
- **Entry formatting**: `entries list`/`get`/`update` convert HTML to Markdown
  and slim `feed` to `{id, title}` by default. Override with `--raw`,
  `--no-markdown`, `--full-feed`, or `--fields <csv>` (on `entries list`,
  `--fields` and `--with-total` imply `--json`; `--fields` conflicts with
  `--metadata-only`). Use `entries list --all --max-items <n>` to paginate
  (default cap 1000).
- **Files and stdin (`-`)**: text inputs (`--content-file`, `--ids-file`,
  `import`) read UTF-8 verbatim; secret inputs (`--api-key-file`,
  `--basic-password-file`, `--password-file`, `--cookie-file`) strip one
  trailing newline. Stdin may be consumed once per invocation and cannot be
  combined with its inline option. Missing/unreadable files fail without echoing
  contents.
- **Time filters** (`--after`, `--before`, `--published-after`,
  `--published-before`, `--changed-after`, `--changed-before`) accept
  non-negative Unix seconds or RFC3339 timestamps with an explicit timezone.
  `feeds import-entry --published-at` accepts Unix seconds only.
- **JSON errors & exit codes**: `--compact` and `--ndjson` imply `--json`.
  JSON errors go to **stdout** as `{"error_message":"..."}`; non-JSON errors go
  to stderr; prompts always go to stderr. Exit codes: `0` success, `1`
  API/runtime error, `2` usage/validation error (validated before any request).

## Security and safety

- **Secret redaction**: all structured output and error messages recursively
  redact (case-insensitive) `password`, `api_key`, `token`, `cookie`,
  `apprise_service_urls`, `webhook_url`, and keys ending in `_token` as
  `[REDACTED]`. Feed objects also redact fetch `username` and userinfo in
  `proxy_url`; Miniflux account `username` values stay visible. Secrets loaded
  from files or stdin are registered for redaction for the rest of the
  invocation. API keys are never written to config files.
- **Transport hardening**: HTTP redirects are refused and proxy environment
  variables (`HTTP_PROXY`, etc.) are ignored.
- **Safe defaults on writes**: `entries get --fetch-content` sends
  `update_content=false` (add `--update-content` to persist).
  `api-keys create --token-file <path>` writes the token to a new `0600` file
  without printing it (refuses to overwrite; removes on failure).
- **Destructive commands**: `feeds delete`, `categories delete`, `users delete`,
  `api-keys delete`, and `flush-history` prompt for confirmation. In `--json`
  mode prompts are disabled, so `--force` is required (exit `2` without it).
- Prefer `MINIFLUX_API_KEY` or `--api-key-file` (and `--password-file`,
  `--cookie-file`, `--content-file`, or stdin `-`) over inline secret flags.

## Miniflux API compatibility

| Command / option | Minimum Miniflux |
| --- | --- |
| `counters` (`/v1/feeds/counters`) | 2.0.37 |
| `icons` (`/v1/icons/{id}`) | 2.0.49 |
| `integrations` (`/v1/integrations/status`) | 2.2.2 |
| `entries ids` (`/v1/entries/ids`) | 2.3.2 |
| `feeds refresh <id> --force` | 2.3.5 |

Entry listings always query `GET /v1/entries` with official filter parameters
(including `feed_id` and `category_id` together).

## Development

```sh
npm ci
npm run build
npm test
```

`npm run test:e2e` runs against a **disposable** Miniflux 2.3.x instance only
(never production) with `MINIFLUX_E2E_URL` and `MINIFLUX_E2E_API_KEY` set; set
`MINIFLUX_E2E_FEED_URL_HOST` if Miniflux reaches the fixture host under another
address, or `MINIFLUX_E2E_BIN` to test an installed binary. Contributors should
follow [`AGENTS.md`](AGENTS.md); agents calling the installed CLI should follow
[`skills/miniflux-cli/SKILL.md`](skills/miniflux-cli/SKILL.md).

## Platform support

Unit tests, mock-server CLI tests, and package install smoke tests are verified
in CI on Linux, macOS, and Windows across Node.js 22, 24, and 26. Real-instance
E2E acceptance is verified on Linux. On Windows, interactive TTY prompts are not
covered by headless CI, and POSIX `0600` file modes do not enforce NTFS ACLs.

## License

[Apache License 2.0](LICENSE)
