# AGENTS.md

Repository guidance for coding agents. User-facing installation, usage, and
command reference live in `README.md`; keep that file updated for user-visible
behavior and keep implementation details here.

## Project map

- `src/bin.ts` — executable entry point (`process.exitCode = await runCli(...)`).
- `src/cli.ts` — Commander command tree, shared option builders, argument
  validation, output-mode selection, config/secret handling.
- `src/client.ts` — Miniflux `/v1` HTTP client: auth headers, query serialization,
  timeouts, GET retries, redirect refusal, error parsing.
- `src/config.ts` — URL/API-key resolution, platform config paths, URL-only config
  persistence (`0600`).
- `src/output.ts` — `emit`/`emitTable`, JSON/compact/NDJSON formatting, stdin line
  buffering, confirmation and hidden-password prompts.
- `src/redact.ts` — recursive secret-key redaction and text redaction.
- `src/markdown.ts` — HTML-to-Markdown entry conversion and feed slimming.
- `src/errors.ts`, `src/version.ts` — shared error types and CLI version.
- `test/` — `node:test` suites: `config`, `core` (modules/client/output),
  `cli` (mock-server subprocess integration), `e2e` (real Miniflux acceptance);
  `test/helpers.ts` holds the mock server and CLI harness.
- `dist/`, `.test-dist/` — generated build/test output; never hand-edit.

## Build and verification

- `npm test` — builds and runs config/core/CLI tests. Required after code changes.
- `npm run build` — TypeScript compile only.
- `npm run test:e2e` — disposable Miniflux 2.3.x instance only; requires
  `MINIFLUX_E2E_URL` and `MINIFLUX_E2E_API_KEY`. Never point at production. See
  `README.md` for the local fixture/Docker setup.
- No separate lint script; `tsc` strict mode is the static check.

## API contract invariants

- The official Miniflux API reference is the source of truth:
  `https://github.com/miniflux/v2/blob/main/internal/api/README.md`. Verify
  endpoint path/method/query/body and field names there before changing
  `client.ts` or command options.
- Entry listings use `GET /v1/entries` with official filter params, including
  `feed_id` and `category_id` together; do not route to `/v1/feeds/{id}/entries`
  or `/v1/categories/{id}/entries` because each scoped endpoint rejects the other
  scope parameter. Entry IDs use `GET /v1/entries/ids`.
- Auth: `X-Auth-Token` when an API key is set; otherwise HTTP Basic Auth. API
  key wins when both are configured.
- HTTP semantics: non-2xx throws `MinifluxAPIError` and parses JSON
  `error_message`; redirects are refused (never followed); `204` becomes
  `{status:"success"}`; empty `200`/`202` bodies become `{}`; only non-mutating
  `GET` requests retry (408/429/5xx, timeouts, network errors; `fetch-content`
  with `update_content=true` is excluded) with backoff.
- CLI validation runs before any network request. `UsageError` exits `2`;
  runtime/API failures exit `1`. In JSON mode errors go to stdout as
  `{"error_message":"..."}`; non-JSON errors go to stderr. Prompts always go to
  stderr so stdout stays valid JSON.

## CLI and data-safety invariants

- Structured output flows through `emit` so recursive secret-key redaction
  applies. Table renderers (`emitTable`) format pre-selected display columns;
  never add secret-bearing fields to table rows. When adding secret-bearing
  fields to API output, update `SECRET_KEYS`/`isSecretKey` in `src/redact.ts`
  and the security notes in `README.md`.
- Secret file/stdin values must use `readSecretInput` (strips one trailing
  newline) and be registered in the `secrets` list used for error redaction.
  Text inputs use `readTextInput` verbatim. Stdin (`-`) may be consumed once per
  invocation; reject inline/file and double-`-` conflicts as usage errors.
- Entry formatting belongs in `markdown.ts`; `entries list`/`get`/`update` output
  modes are `--raw`, `--no-markdown`, `--full-feed`, and `--fields`. The
  `--fields` whitelist must track official Entry object fields; on `entries list`,
  `--fields` and `--with-total` imply JSON, and `--fields` conflicts with
  `--metadata-only`.
- Destructive commands (`feeds delete`, `categories delete`, `users delete`,
  `flush-history`) prompt for confirmation, except JSON mode requires `--force`
  and exits `2` without it.
- Commander negation options: define the positive option before its `--no-*`
  counterpart so the default stays `undefined`. Reverse order makes Commander
  default the boolean to `true` and changes request payloads.
- Config precedence is CLI option → environment → config file → default. Config
  files never store the API key; `config save` writes only `url` with mode `0600`.

## Engineering rules

- Match existing strict TypeScript style, NodeNext `.js` import specifiers, and
  shared option builders (`addEntryFilterOptions`, `addFeedFieldOptions`, etc.)
  rather than adding parallel conventions.
- Keep changes compact; reuse existing helpers and avoid new dependencies unless
  clearly required. Generated/build artifacts are not source.
- Update or add focused tests in `test/` for API-contract, validation, redaction,
  and edge-case fixes. Assert exact request method/path/query/body, exit code,
  stdout/stderr channel, and that invalid usage makes no request.
- Update `README.md` when a user-visible command, option, output shape, exit
  behavior, or security rule changes.
