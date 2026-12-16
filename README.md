# miniflux-cli

A cross-platform command-line client for the [Miniflux](https://miniflux.app) RSS reader,
implemented in TypeScript. It talks to the Miniflux REST API (`/v1`) and can be used
from a terminal or in scripts and CI pipelines, with JSON output for machine consumption.
This release is non-interactive: it has no REPL or session state, and only destructive
confirmations and password prompts read stdin.

## Requirements

- Node.js **20 or later** (runtime only; no native dependencies).
- A reachable Miniflux server (self-hosted) and an API key generated from
  *Settings → API keys* in the Miniflux web UI.

## Installation

The package is intended to be installed via npm/npx once published:

```sh
# not published yet — when available:
npm install -g miniflux-cli
npx miniflux-cli --help
```

You can also run it from a source checkout:

```sh
npm ci
npm run build
node dist/bin.js --help
```

## Configuration

`miniflux-cli` needs the base URL of your Miniflux server and authentication.
API key authentication is preferred; HTTP Basic Auth is supported as a fallback
when no API key is configured. URL and API key are resolved per field, in this
order of precedence:

1. **CLI options** (`--url`, `--api-key` or `--api-key-file`) — a non-empty value wins.
2. **Environment variables** `MINIFLUX_URL` and `MINIFLUX_API_KEY`.
3. **Config file** (see below).

Missing values fall back to the defaults `http://localhost:8080` (URL) and an
empty API key.

If no API key is configured, HTTP Basic Auth credentials can come from
`--basic-username` plus `--basic-password` / `--basic-password-file`, or from
`MINIFLUX_USERNAME` and `MINIFLUX_PASSWORD`. Basic credentials are never stored
in the config file.

### Config file

- `--config <path>` uses an explicit file; the file must exist and contain a JSON
  object with a `url` string (a legacy `api_key` string key is still accepted and
  remains readable).
- `MINIFLUX_CONFIG` selects a file by environment variable; it must exist.
- Otherwise the platform default path is used and silently skipped if absent:

| Platform | Default config path |
| --- | --- |
| Linux | `$XDG_CONFIG_HOME/miniflux-cli/config.json`, falling back to `~/.config/miniflux-cli/config.json` |
| macOS | `~/Library/Application Support/miniflux-cli/config.json` |
| Windows | `%APPDATA%\miniflux-cli\config.json` |

`config save <file> --url <url>` writes a config file containing **only the URL**
(never the API key) with restrictive file permissions (0600 where supported).
Existing files that contain a legacy `api_key` field keep working as input.

`config show` prints the effective configuration:

```json
{ "url": "https://miniflux.example.com", "api_key_set": true, "json_output": false, "config_file": "/home/user/.config/miniflux-cli/config.json" }
```

`config file` is reported by `config show` as the path that was actually loaded, or
`null` if no file was read. `config set` is not a standalone command; it is rejected with
a usage error.

## Commands

Global options (usable before or after the command): `--json`, `--compact`,
`--ndjson`, `--url <url>`, `--api-key <key>`, `--api-key-file <path>`,
`--basic-username <user>`, `--basic-password <password>`,
`--basic-password-file <path>`, `--timeout <seconds>`, `--retry <n>`,
`--config <path>`, `--version`. Running without a command prints help.

`--timeout` sets the per-request timeout in seconds (default 30). `--retry <n>`
retries transient failures for `GET` requests only (network errors, timeouts,
and HTTP 408/429/5xx) with exponential backoff; mutations are never retried.

### File and stdin input

Options that accept a path also accept `-` to read from stdin:

- Long text: `entries update --content-file <path|->`,
  `feeds import-entry --content-file <path|->`, `import <file|->`.
  Text is used byte-for-byte (UTF-8) with no trimming or shell interpretation.
- Secrets: `--api-key-file`, `--basic-password-file`, `--password-file`,
  `--cookie-file` on `users`, `feeds` and `discover`. Secret values strip one
  trailing newline (`\n` or `\r\n`) so files created with `echo` work naturally.
- A command may consume stdin at most once; combining two `-` inputs is a usage
  error before any request. No option can be combined with its inline counterpart
  (for example `--password` with `--password-file`, or `--content` with
  `--content-file`).
- Missing or unreadable input files are usage errors (exit 2). File contents are
  never echoed in error messages.

### Entry output modes

`entries list`, `entries get` and `entries update` transform entries by default:
HTML `content` / `original_content` is converted to Markdown and the nested
`feed` object is reduced to `{id, title}`. Override per command:

- `--raw`: no Markdown conversion and keep the full nested feed (raw form fields).
- `--no-markdown`: keep HTML content but still slim the feed.
- `--full-feed`: keep the full nested feed but still convert Markdown.
- `--fields <csv>` (`entries list` / `entries get`): client-side projection, e.g.
  `--fields id,title,status,url`; unknown field names are rejected before any
  request. On `entries list`, `--fields` and `--metadata-only` are mutually
  exclusive.
- `entries list --all --max-items <n>`: page through results automatically using
  `offset` (default maximum 1000 entries; page size follows `--limit`).

Output format flags `--compact` and `--ndjson` imply `--json`: `--compact` emits
one-line JSON per command, while `--ndjson` emits one JSON object per array item
(one line for non-arrays).

| Command | Description |
| --- | --- |
| `health` | Check that the server responds (`/healthcheck`) |
| `version` | Show the Miniflux server version |
| `me` | Show the authenticated user |
| `feeds list` | List feeds (`--category <id>` restricts to a category) |
| `feeds get <id>` | Show one feed |
| `feeds add <url>` | Create a feed (all documented feed fields: `--category`, `--crawler/--no-crawler`, `--user-agent`, `--cookie/--cookie-file`, credentials with `--password-file`, proxy, fetch flags, scraper/rewrite/filter rules, `--hide-globally`, `--disabled`, ...) |
| `feeds update <id>` | Partially update any feed field (`--title`, `--feed-url`, `--site-url`, `--description`, plus every field accepted by `feeds add`, including `--cookie-file` and `--password-file`) |
| `feeds refresh [id]` | Refresh one feed, all feeds (`--all`), or force (`--force`) |
| `feeds delete <id>` | Delete a feed (confirmation / `--force`) |
| `feeds mark-read <id>` | Mark all entries of a feed as read |
| `feeds icon <id>` | Show a feed's icon |
| `feeds import-entry <feed_id> <url>` | Import an external URL as an entry of a feed (`--title`, `--content/--content-file`, `--author`, `--comments-url`, `--published-at`, `--status`, `--starred`, `--tag`, `--external-id`) |
| `entries list` | List entries (filters: repeated `--status`, `--starred/--no-starred`, `--feed`, `--category`, repeated `--tags`, `--search`, `--globally-visible`, `--after/--before`, `--published-after/-before`, `--changed-after/-before`, `--after-entry-id/-before-entry-id`; sorting `--order`, `--direction`; pagination `--limit` 1-1000, `--offset`, `--all` with `--max-items`; output `--with-total`, `--metadata-only`, `--fields`, `--raw/--no-markdown/--full-feed`). Defaults: limit 50, `published_at` desc |
| `entries get <id>` | Show one entry (`--fetch-content` fetches original content; add `--update-content` to persist it; `--fields`, `--raw/--no-markdown/--full-feed`) |
| `entries ids` | List entry IDs matching the same filters as `entries list` (`--limit` 1-10000; `--with-total` returns `{total, entry_ids}`; Miniflux >= 2.3.2) |
| `entries mark <id…>` | Update entries with `--status read\|unread` and/or `--starred/--no-starred` (at least one required) |
| `entries star <id>` | Toggle a bookmark |
| `entries update <id>` | Change an entry's title and/or content (`--title`, `--content` or `--content-file`; empty content rejected; `--raw/--no-markdown/--full-feed`) |
| `entries save <id>` | Save an entry to a third-party integration |
| `entries share <id>` / `entries unshare <id>` | Create or remove a public share link; `share` adds `share_url` using the configured server URL (`/share/<share_code>`) |
| `categories list` | List categories (`--counts` adds `feed_count` and `total_unread`) |
| `categories create <title>` | Create a category (`--hide-globally`) |
| `categories rename <id> <title>` | Rename a category (`--hide-globally/--no-hide-globally`) |
| `categories update <id>` | Update category title and/or global visibility (`--title`, `--hide-globally/--no-hide-globally`) |
| `categories delete <id>` | Delete a category (confirmation / `--force`) |
| `categories refresh <id>` | Refresh all feeds in a category |
| `categories mark-read <id>` | Mark a category's entries as read |
| `users list` | List users |
| `users create <username> [password]` | Create a user (`--password-file`, `--admin`, `--google-id`, `--openid-connect-id`; hidden password is prompted twice if neither argument nor file is given) |
| `users get <id\|username>` | Show one user |
| `users update <id>` | Update any documented user setting: identity/password (`--password` or `--password-file`), `--admin/--no-admin`, theme, language, timezone, sorting, pagination, display/gesture/default home, reading speeds, playback rate, fonts, filter rules, stylesheet/custom JS, and all boolean display preferences |
| `users delete <id>` | Delete a user (confirmation / `--force`) |
| `users mark-read <id>` | Mark a user's entries as read (current user ID only; others get 403) |
| `discover <url>` | Discover feeds at a website URL (`--user-agent`, `--cookie/--cookie-file`, `--username`, `--password/--password-file`, `--proxy-url`, proxy/TLS/HTTP2 flags) |
| `export` | Export subscriptions as OPML (`-o <file>` writes a file; `--json` emits the OPML as a JSON string) |
| `import <file>` | Import an OPML file (`-` reads from stdin) |
| `counters` | Show unread/starred counters per feed |
| `integrations` | Show third-party integration status |
| `icons <icon_id>` | Show a feed icon by icon ID |
| `enclosures get <id>` / `enclosures update <id> --media-progression <seconds>` | Read an enclosure or save its playback position (non-negative seconds) |
| `config show` / `config save <file> --url <url>` | Inspect or write the config file |
| `flush-history` | Remove all history (confirmation / `--force`) |
| `api-keys list` / `create --description <text>` / `delete <key_id>` | Manage API keys (`--description` is required and non-empty; `create --token-file <path>` writes the new token to a new 0600 file without printing it) |

Run `miniflux-cli <command> --help` for the full option list of each command.

## JSON mode

With `--json`, all command output is a single JSON value on stdout, which makes
the CLI scriptable. `--compact` produces single-line JSON and `--ndjson` emits
one JSON value per line for arrays; both imply `--json`.

```sh
miniflux-cli --json me
miniflux-cli --json entries list --limit 5 --with-total
```

- Errors are written to **stdout** as `{"error_message": "…"}` so they can be
  parsed alongside regular output.
- Exit codes: `0` success, `1` API or runtime errors (including an unhealthy
  server), `2` usage/option validation errors.
- Without `--json`, errors go to stderr as `Error: <message>`.
- Interactive prompts are written to stderr, keeping stdout valid JSON even
  when a command prompts for a password.
- Validation of numeric ranges and IDs happens before any network request:
  IDs must be positive, `entries list --limit` is 1-1000, `entries ids --limit`
  is 1-10000, offsets/timestamps are non-negative, bound pairs must be ordered,
  and `--title`/`--content` on entry updates cannot be empty.
- `export --json` without `-o` outputs the OPML document as a JSON string, so
  every `--json` invocation still emits exactly one JSON value.

## Destructive commands

`feeds delete`, `categories delete`, `users delete` and `flush-history` ask for
interactive confirmation. In `--json` mode there is no prompt, so these
commands require `--force` and otherwise exit with code 2.

`--force` is not an authorization to skip verification: it only replaces the
interactive confirmation once you have verified the target yourself. All other
mutating commands run without confirmation.

## Security notes

- All output is recursively scanned for keys named (case-insensitively)
  `password`, `api_key`, `token`, `cookie` and `apprise_service_urls`; matching
  values are replaced with `[REDACTED]` before anything is printed, including
  error messages. The API key itself is never written to config files.
- The client never follows HTTP redirects; if the server answers with a
  redirect, the request fails and you are asked to configure the final server
  URL explicitly.
- No proxy is configured from environment variables (`HTTP_PROXY` etc. are
  ignored).
- `entries get --fetch-content` fetches the original content with
  `update_content=false`, i.e. the server-side entry is not modified; pass
  `--update-content` to save the fetched content to the entry.
- `api-keys create` hides any returned token in output. Use `--token-file <path>`
  to create a privileged (0600) file containing the token so the new key is
  actually usable; the command refuses to overwrite existing paths and removes
  the file if key creation fails. Prefer `MINIFLUX_API_KEY` or `--api-key-file`
  over `--api-key` so the key does not appear in shell history or process
  arguments. Use `--password-file` / `--cookie-file` (or stdin via `-`) for feed
  and user credentials instead of inline flags, and pass long entry content with
  `--content-file` to avoid shell quoting and command-line length limits.
- `--basic-password-file` / `MINIFLUX_PASSWORD` values are redacted from API
  error output just like the API key.
- Secret values read from files or stdin are registered as redaction values for
  the rest of the invocation, so API error messages cannot echo them back.
- Feed `password`, `cookie`, user `password`, and API key responses are redacted
  in JSON and text output by key name.

## Miniflux API version notes

Some endpoints require a minimum Miniflux server version:

| Endpoint | Minimum Miniflux |
| --- | --- |
| `counters` (`/v1/feeds/counters`) | 2.0.37 |
| `entries ids` (`/v1/entries/ids`) | 2.3.2 |
| `integrations` | 2.2.2 |
| `icons` | 2.0.49 |
| `feeds refresh --force` | 2.3.5 |

## Examples

```sh
export MINIFLUX_URL="https://miniflux.example.com"
export MINIFLUX_API_KEY="<api-key>"

miniflux-cli health
miniflux-cli --json me
miniflux-cli entries list --status unread --limit 10
miniflux-cli --json entries list --limit 1 --with-total
miniflux-cli feeds refresh --all
miniflux-cli export -o subscriptions.opml
```

## Development

```sh
npm ci            # install dependencies
npm run build     # compile TypeScript to dist/
npm test          # build and run the test suite
```

### Real-instance E2E acceptance

`npm test` uses local unit and mock-server integration tests. The full
read/write acceptance test in `test/e2e.test.ts` runs against a disposable
Miniflux 2.3.x instance and exercises feeds, entries, categories, users, API
keys, OPML import/export, counters, interactive confirmations, error paths,
redirect refusal, proxy ignoring and secret redaction:

```sh
MINIFLUX_E2E_URL=http://127.0.0.1:18080 \
MINIFLUX_E2E_API_KEY="<admin-api-key>" \
npm run test:e2e
```

The test starts its own HTTP fixture server and expects Miniflux to be able to
reach `MINIFLUX_E2E_FEED_URL_HOST` on the fixture port (defaults to
`127.0.0.1`; both host variables can be set for container setups). A minimal
disposable Docker stack on Linux, with the fixture and Miniflux on the host
network:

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

Create an admin API key in the disposable web UI or via the API, then run the
command above. Never point `test:e2e` at a production Miniflux instance: it
creates and deletes feeds, entries, categories, users and API keys, and runs
`flush-history`. For a packaged-artifact check, set `MINIFLUX_E2E_BIN` to an
installed `miniflux-cli` executable.

## Platform support

Linux behaviour is verified locally and in CI. Windows and macOS are supported
targets through the Node.js toolchain, and a GitHub Actions matrix for them is
configured, but native behaviour on those platforms has not been verified yet.
Path handling and TTY prompts may differ slightly in practice until those runs
are completed.

## License

[Apache License 2.0](LICENSE)
