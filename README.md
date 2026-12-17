# miniflux-cli

A TypeScript command-line client for the self-hosted [Miniflux](https://miniflux.app)
RSS reader. It talks to the Miniflux REST API (`/v1`) and is designed for both
terminal use and scripted/agent use through JSON output. It keeps no session state:
only destructive confirmations and hidden password prompts read stdin.

## Requirements

- Node.js **22 or later**.
- A reachable Miniflux server and an API key from *Settings → API keys*.
- HTTP Basic Auth can be used as a fallback when no API key is configured.

## Installation

```sh
npm install -g miniflux-cli    # once published
npx miniflux-cli --help
```

From a source checkout:

```sh
npm ci
npm run build
node dist/bin.js --help
```

## Configuration

URL and API key are resolved independently, with the first non-empty value winning:

1. CLI options: `--url`, and `--api-key` or `--api-key-file`.
2. Environment variables: `MINIFLUX_URL`, `MINIFLUX_API_KEY`.
3. Config file.
4. Defaults: `http://localhost:8080` and an empty API key.

When no API key is configured, Basic Auth can be supplied with
`--basic-username` plus `--basic-password`/`--basic-password-file`, or with
`MINIFLUX_USERNAME` and `MINIFLUX_PASSWORD`. Basic credentials are never stored
in the config file.

### Config file

- `--config <path>` loads an explicit file and requires it to exist.
- `MINIFLUX_CONFIG` selects a file by environment variable and requires it to exist.
- Otherwise the platform default is loaded if present, and silently skipped if absent:

| Platform | Default path |
| --- | --- |
| Linux | `$XDG_CONFIG_HOME/miniflux-cli/config.json` or `~/.config/miniflux-cli/config.json` |
| macOS | `~/Library/Application Support/miniflux-cli/config.json` |
| Windows | `%APPDATA%\miniflux-cli\config.json` |

The file is a JSON object with a `url` string. A legacy `api_key` field is still
accepted as input, but `config save <file> --url <url>` writes only `url` with
mode `0600` (where supported). `config show` reports the effective URL, whether
an API key is set, JSON output state, and the loaded config path (`null` if none).
`config set` is not supported by this standalone CLI.

## Usage

Global options work before or after the command: `--json`, `--compact`,
`--ndjson`, `--url <url>`, `--api-key <key>`, `--api-key-file <path>`,
`--basic-username <user>`, `--basic-password <password>`,
`--basic-password-file <path>`, `--timeout <seconds>`, `--retry <n>`,
`--config <path>`, and `--version`. Running with no command prints help.

- `--timeout` is the per-request timeout in seconds (default 30).
- `--retry <n>` retries transient failures for `GET` only (network errors,
  timeouts, HTTP 408/429/5xx) with exponential backoff. Mutations are not retried.

### Files and stdin

- Long text / batch input accepts a file path or `-` for stdin:
  `entries update --content-file`, `feeds import-entry --content-file`,
  `entries mark --ids-file`, `import <file>`. Text is read verbatim as UTF-8.
- Secret input accepts a file path or `-`: `--api-key-file`,
  `--basic-password-file`, `--password-file`, and `--cookie-file` on feed/discover
  commands. One trailing newline (`\n` or `\r\n`) is stripped.
- A command can consume stdin at most once. Combining two `-` inputs, or combining
  an option with its inline counterpart (for example `--password` and
  `--password-file`), is a usage error before any request.
- Missing or unreadable files are usage errors; file contents are never echoed.

### Entry output modes

`entries list`, `entries get`, and `entries update` transform entries by default:
HTML `content`/`original_content` becomes Markdown, and the nested `feed` object is
reduced to `{id, title}`. Override per command with:

- `--raw`: keep raw HTML and the full nested feed.
- `--no-markdown`: keep HTML but still slim the feed.
- `--full-feed`: keep the full feed but still convert Markdown.
- `--fields <csv>` (`entries list` / `entries get`): project client-side to selected
  fields; unknown names are rejected before any request. On `entries list`,
  `--fields` and `--with-total` imply JSON, and `--fields` conflicts with `--metadata-only`.
- `entries list --all --max-items <n>`: page through results with `offset`
  (default limit 1000 collected entries; page size follows `--limit`).

`--compact` and `--ndjson` imply `--json`. `--compact` emits one-line JSON;
`--ndjson` emits one JSON value per line for arrays (and one line for non-arrays).

## Commands

Run `miniflux-cli <command> --help` for the full option list.

| Command | Description |
| --- | --- |
| `health` | Check server response (`/healthcheck`, no authentication required) |
| `version` | Show Miniflux server build/version information |
| `me` | Show the authenticated user |
| `feeds list` | List feeds (`--category <id>` filters by category) |
| `feeds get <id>` | Show a feed |
| `feeds add <url>` | Create a feed with documented feed options (category, crawler, credentials/cookie files, proxy, TLS/HTTP2/cache flags, rules, visibility) |
| `feeds update <id>` | Partially update feed fields, including `--title`, `--feed-url`, `--site-url`, `--description` |
| `feeds refresh [id]` | Refresh one feed, all feeds (`--all`), or force reprocessing (`--force`) |
| `feeds delete <id>` | Delete a feed (confirmation / `--force`) |
| `feeds mark-read <id>` | Mark all entries in a feed as read |
| `feeds icon <id>` | Show a feed icon |
| `feeds import-entry <feed_id> <url>` | Import an external URL as an entry (`--title`, `--content/--content-file`, `--author`, `--comments-url`, `--published-at`, `--status`, `--starred/--no-starred`, `--tag`, `--external-id`) |
| `entries list` | List entries; supports the full official filter set (`--status`, `--starred/--no-starred`, `--feed`, `--category`, `--tags`, `--search`, timestamps, entry IDs), sorting (`--order`, `--direction`), pagination (`--limit`, `--offset`, `--all`), and output options. Defaults: limit 50, `published_at` desc |
| `entries get <id>` | Show one entry; `--fetch-content` fetches original content without saving, and `--update-content` persists it |
| `entries ids` | List matching entry IDs (`--limit` 1-10000; `--with-total` returns `{total, entry_ids}`; Miniflux >= 2.3.2) |
| `entries mark [id…]` | Set entry status (`--status read\|unread`) and/or starred state (`--starred/--no-starred`); accepts positional IDs or `--ids-file <path\|->` (whitespace/comma-separated or JSON array) |
| `entries star <id>` | Toggle an entry bookmark (use `entries mark --starred/--no-starred` for explicit state) |
| `entries update <id>` | Update an entry title and/or content (`--title`, `--content` or `--content-file`; empty values are rejected) |
| `entries save <id>` | Send an entry to enabled third-party integrations |
| `entries share <id>` / `entries unshare <id>` | Create or remove a public share link; `share` adds `share_url` using `BASE_URL/share/<share_code>` |
| `categories list` | List categories (`--counts` adds `feed_count` and `total_unread`) |
| `categories create <title>` | Create a category (`--hide-globally`) |
| `categories rename <id> <title>` | Rename a category |
| `categories update <id>` | Update a category title and/or global visibility |
| `categories delete <id>` | Delete a category (confirmation / `--force`) |
| `categories refresh <id>` / `categories mark-read <id>` | Refresh feeds in a category / mark its entries read |
| `users list` | List users (admin) |
| `users get <id\|username>` | Show one user (admin) |
| `users create <username> [password]` | Create a user (`--password-file`, `--admin`, `--google-id`, `--openid-connect-id`); missing password is prompted twice |
| `users update <id>` | Update documented user settings (identity/password, admin, appearance, sorting, pagination, reading preferences, rules, stylesheet/custom JS) |
| `users delete <id>` | Delete a user (confirmation / `--force`) |
| `users mark-read <id>` | Mark a user's entries read (current user only) |
| `discover <url>` | Discover feeds at a URL (fetch credentials/proxy/TLS options) |
| `export` | Export OPML (`-o <file>` writes a file; `--json` emits OPML as a JSON string) |
| `import <file>` | Import an OPML file (`-` reads stdin) |
| `counters` | Show read/unread counters per feed (Miniflux >= 2.0.37) |
| `integrations` | Show integration status (Miniflux >= 2.2.2) |
| `icons <icon_id>` | Show an icon by ID (Miniflux >= 2.0.49) |
| `enclosures get <id>` / `enclosures update <id> --media-progression <seconds>` | Read an enclosure or save playback position |
| `config show` / `config save <file> --url <url>` | Inspect configuration / write a URL-only config file |
| `flush-history` | Remove read, non-starred, non-shared entries (confirmation / `--force`) |
| `api-keys list` / `api-keys create --description <text>` / `api-keys delete <key_id>` | Manage API keys; `create --token-file <path>` writes the token to a new `0600` file without printing it |

`--force` is available on `feeds refresh` for forced reprocessing (Miniflux >= 2.3.5).

## JSON output and scripting

With `--json`, every command writes one JSON value to stdout. List commands
return the API's objects (for example, `api-keys list --json` keeps raw
`id`/`description`/`created_at` fields).

```sh
miniflux-cli --json me
miniflux-cli --json entries list --limit 5 --with-total
miniflux-cli --json api-keys list
```

- Errors in JSON mode are written to **stdout** as `{"error_message":"…"}`.
- Exit codes: `0` success; `1` API/runtime errors (including unhealthy server);
  `2` usage/validation errors.
- Without `--json`, errors go to stderr as `Error: <message>`.
- Prompts go to stderr, keeping stdout valid JSON.
- Numeric ranges, IDs, timestamp ordering, and required non-empty entry fields are
  validated before any network request.
- `export --json` without `-o` emits the OPML document as a JSON string.

## Destructive commands

`feeds delete`, `categories delete`, `users delete`, and `flush-history` prompt for
confirmation. In `--json` mode prompts are disabled, so these commands require
`--force` and otherwise exit with code 2. `--force` only skips the interactive
prompt; verify the target yourself first. All other mutating commands run without
confirmation.

## Security

- All structured output is recursively redacted by key name (case-insensitive):
  `password`, `api_key`, `token`, `cookie`, `apprise_service_urls`, `webhook_url`,
  and keys ending in `_token` (for example `gotify_token`). Matching values are
  replaced with `[REDACTED]`, including in error messages. The API key is never
  written to config files.
- HTTP redirects are refused. Configure the final server URL instead.
- Proxy environment variables (`HTTP_PROXY`, etc.) are ignored.
- Secret values from files or stdin are registered for redaction for the rest of
  the invocation.
- Prefer `MINIFLUX_API_KEY` or `--api-key-file` over `--api-key`, and use
  `--password-file`/`--cookie-file`/`--content-file` (or stdin `-`) to avoid shell
  history, process argument, and quoting limits.
- `entries get --fetch-content` uses `update_content=false`; pass
  `--update-content` to persist fetched content server-side.
- `api-keys create` hides returned tokens. `--token-file <path>` writes the token
  to a new `0600` file and refuses to overwrite existing paths; on failure the
  file is removed.

## Miniflux API compatibility

Some commands require newer Miniflux servers:

| Command / endpoint | Minimum Miniflux |
| --- | --- |
| `counters` (`/v1/feeds/counters`) | 2.0.37 |
| `icons` (`/v1/icons/{id}`) | 2.0.49 |
| `integrations` (`/v1/integrations/status`) | 2.2.2 |
| `entries ids` (`/v1/entries/ids`) | 2.3.2 |
| `feeds refresh <id> --force` | 2.3.5 |

Entry listings use `GET /v1/entries` with the official filter query parameters
(including `feed_id` and `category_id`).

## Examples

```sh
export MINIFLUX_URL="https://miniflux.example.com"
export MINIFLUX_API_KEY="<api-key>"

miniflux-cli health
miniflux-cli --json me
miniflux-cli entries list --status unread --limit 10
miniflux-cli --json entries list --limit 1 --with-total
miniflux-cli --json entries list --fields id,title,url --compact
miniflux-cli feeds refresh --all
miniflux-cli export -o subscriptions.opml
```

## Development

```sh
npm ci
npm run build
npm test
```

`npm test` builds the TypeScript sources and runs unit and mock-server CLI tests.
The real-instance acceptance suite is separate and requires a disposable Miniflux
2.3.x server (never point it at production; it creates/deletes feeds, entries,
categories, users, API keys, and flushes history):

```sh
MINIFLUX_E2E_URL=http://127.0.0.1:18080 \
MINIFLUX_E2E_API_KEY="<admin-api-key>" \
npm run test:e2e
```

The E2E test starts a local fixture HTTP server; Miniflux must be able to reach it
at `MINIFLUX_E2E_FEED_URL_HOST` (default `127.0.0.1`). A disposable local stack:

```sh
docker run --rm --name mf-e2e-pg -p 127.0.0.1:15432:5432 \
  -e POSTGRES_USER=miniflux -e POSTGRES_PASSWORD=miniflux-e2e \
  -e POSTGRES_DB=miniflux postgres:16-alpine

docker run --rm --name mf-e2e-miniflux --network host \
  -e 'DATABASE_URL=postgres://miniflux:miniflux-e2e@127.0.0.1:15432/miniflux?sslmode=disable' \
  -e RUN_MIGRATIONS=1 -e CREATE_ADMIN=1 \
  -e ADMIN_USERNAME=admin -e ADMIN_PASSWORD=e2e-admin-password \
  -e BASE_URL=http://127.0.0.1:18080 -e LISTEN_ADDR=127.0.0.1:18080 \
  -e FETCHER_ALLOW_PRIVATE_NETWORKS=1 \
  miniflux/miniflux:2.3.6
```

Create an admin API key in the disposable web UI or via the API, then run
`npm run test:e2e`. Set `MINIFLUX_E2E_BIN` to test an installed executable.

## Platform support

Unit tests, mock-server CLI tests, and package install smoke tests are verified
in CI on Linux, macOS, and Windows across active Node.js LTS releases (22, 24,
and 26). Real-instance E2E acceptance is verified on Linux. On Windows,
interactive TTY prompts (such as hidden password entry) are not covered by
headless CI, and POSIX `0600` permissions on `config save` / `api-keys create
--token-file` do not enforce NTFS ACLs.

## License

[Apache License 2.0](LICENSE)
