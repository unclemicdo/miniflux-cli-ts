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

`miniflux-cli` needs exactly two values: the base URL of your Miniflux server
and an API key. They are resolved per field, in this order of precedence:

1. **CLI options** (`--url`, `--api-key`) — a non-empty value wins.
2. **Environment variables** `MINIFLUX_URL` and `MINIFLUX_API_KEY`.
3. **Config file** (see below).

Missing values fall back to the defaults `http://localhost:8080` (URL) and an
empty API key.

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

Global options (usable before or after the command): `--json`, `--url <url>`,
`--api-key <key>`, `--config <path>`, `--version`. Running without a command
prints help.

| Command | Description |
| --- | --- |
| `health` | Check that the server responds (`/healthcheck`) |
| `version` | Show the Miniflux server version |
| `me` | Show the authenticated user |
| `feeds list` | List feeds (`--category <id>` restricts to a category) |
| `feeds get <id>` | Show one feed |
| `feeds add <url>` | Create a feed (`--category`, `--crawler`, `--user-agent`) |
| `feeds update <id>` | Update feed fields (`--title`, `--category`, `--crawler/--no-crawler`) |
| `feeds refresh [id]` | Refresh one feed, all feeds (`--all`), or force (`--force`) |
| `feeds delete <id>` | Delete a feed (confirmation / `--force`) |
| `feeds mark-read <id>` | Mark all entries of a feed as read |
| `feeds icon <id>` | Show a feed's icon |
| `entries list` | List entries (filters: `--status`, `--starred`, `--limit`, `--offset`, `--order`, `--direction`, `--search`, `--category`, `--feed`, `--published-after/-before`, `--after-entry-id/-before-entry-id`, `--with-total`, `--metadata-only`) |
| `entries get <id>` | Show one entry (`--fetch-content` fetches original content) |
| `entries ids` | List entry IDs matching filters (`--status`, `--starred`, `--limit`, `--offset`) |
| `entries mark <id…>` | Mark entries `--status read\|unread` |
| `entries star <id>` | Toggle a bookmark |
| `entries update <id>` | Change an entry's title and/or content (`--title`, `--content`) |
| `entries save <id>` | Save an entry to a third-party integration |
| `categories list` | List categories |
| `categories create <title>` | Create a category |
| `categories rename <id> <title>` | Rename a category |
| `categories delete <id>` | Delete a category (confirmation / `--force`) |
| `categories refresh <id>` | Refresh all feeds in a category |
| `categories mark-read <id>` | Mark a category's entries as read |
| `users list` | List users |
| `users create <username> [password]` | Create a user (`--admin`; hidden password is prompted twice if omitted) |
| `users get <id\|username>` | Show one user |
| `users update <id>` | Update user fields (`--username`, `--password`, `--timezone`, `--language`, `--theme`) |
| `users delete <id>` | Delete a user (confirmation / `--force`) |
| `users mark-read <id>` | Mark a user's entries as read |
| `discover <url>` | Discover feeds at a website URL |
| `export` | Export subscriptions as OPML (`-o <file>` writes a file) |
| `import <file>` | Import an OPML file |
| `counters` | Show unread/starred counters per feed |
| `integrations` | Show third-party integration status |
| `icons <icon_id>` | Show a feed icon by icon ID |
| `config show` / `config save <file> --url <url>` | Inspect or write the config file |
| `flush-history` | Remove all history (confirmation / `--force`) |
| `api-keys list` / `create --description <text>` / `delete <key_id>` | Manage API keys |

Run `miniflux-cli <command> --help` for the full option list of each command.

## JSON mode

With `--json`, all command output is a single JSON value on stdout, which makes
the CLI scriptable:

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
- Validation of numeric ranges (`--limit`, `--offset`, …) happens before any
  network request.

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
  `update_content=false`, i.e. the server-side entry is not modified.
- `api-keys create` hides any returned token; manage actual credentials in the
  Miniflux web UI. Prefer `MINIFLUX_API_KEY` over `--api-key` so the key does not
  appear in shell history or process arguments.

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
