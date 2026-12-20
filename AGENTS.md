# AGENTS.md

Repository guidance for **coding agents working on this source tree**.

If you are *using* the installed `miniflux-cli` rather than changing this
repository, stop here: follow `README.md` (For coding agents) and
`skills/miniflux-cli/SKILL.md` (plus `skills/miniflux-cli/references/search.md`
for the full search envelope contract). Do not treat this file as the
user-facing Agent contract.

User-facing installation, positioning, usage, and command reference live in
`README.md`; keep that file updated for user-visible behavior and keep
implementation invariants here. Localized GitHub READMEs (`README.es.md`,
`README.fr.md`, `README.zh-CN.md`, `README.zh-TW.md`) stay aligned with the
English `README.md`. npm `files` ships `dist`, English `README.md`,
`CHANGELOG.md`, `LICENSE`, and `skills`. Locale `README.*` files stay at the
repo root for GitHub; `prepack`/`postpack` stash them so npm does not treat
them as the package README.
Keep `skills/miniflux-cli/SKILL.md` aligned with the default Agent
invocation, and ship it as a directory with `references/search.md` (never
`SKILL.md` alone).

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
- `src/search.ts` — lightweight HTML-to-text extraction, multilingual
  normalization/tokenization (query CJK `Intl.Segmenter`, indexed CJK 2-grams,
  Latin diacritic folding), MiniSearch BM25+ reranking with coverage/phrase
  weighting and field boosts, RRF multi-query fusion, tiered KWIC snippets, and
  optional recency decay.
- `src/errors.ts`, `src/version.ts` — shared error types and CLI version.
- `test/` — `node:test` suites: `config`, `core` (modules/client/output),
  `search` (tokenizer/reranker/snippets/perf), `cli` (mock-server subprocess
  integration), `e2e` (real Miniflux acceptance);
  `test/helpers.ts` holds the mock server and CLI harness.
- `dist/`, `.test-dist/` — generated build/test output; never hand-edit.

## Build and verification

- `npm test` — builds and runs config/core/search/CLI tests. Required after code changes.
- `npm run build` — TypeScript compile only.
- `npm run test:e2e` — disposable Miniflux 2.3.x instance only; requires
  `MINIFLUX_E2E_URL` and `MINIFLUX_E2E_API_KEY` (and optional
  `MINIFLUX_E2E_FEED_URL_HOST` / `MINIFLUX_E2E_BIN`). Never point at
  production.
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
  (feed objects also redact fetch `username` and `proxy_url` userinfo) and the
  security notes in `README.md`.
- Secret file/stdin values must use `readSecretInput` (strips one trailing
  newline) and be registered in the `secrets` list used for error redaction.
  Text inputs use `readTextInput` verbatim. Stdin (`-`) may be consumed once per
  invocation; reject inline/file and double-`-` conflicts as usage errors.
- Entry formatting belongs in `markdown.ts`; `entries list`/`get`/`update` output
  modes are `--raw`, `--no-markdown`, `--full-feed`, and `--fields`. The
  `--fields` whitelist must track official Entry object fields; on `entries list`,
  `--fields` and `--with-total` imply JSON, and `--fields` conflicts with
  `--metadata-only`.
- `entries search` stays independent from `entries list`. `entries list --search`
  remains official time-ordered FTS; `--help` for `entries`, `entries list`, and
  `--search` must point ranked retrieval to `entries search`. The user-facing
  Agent default is `--json entries search "q" --limit 10 --dedupe-by url`;
  `coverage.truncated` requires continuation even when `results` is non-empty.
  Keep the bundled skill in `skills/miniflux-cli/SKILL.md` aligned with that
  path. All query/option/filter
  validation (empty query, ranges, `--mode`, `--fields`, bounds, `--no-markdown`
  without content, `--fields content` without `--with-content`/`--raw`,
  `--fields original_content` without `--raw`) runs before any HTTP request. The
  search `--fields` whitelist tracks emitted search-result fields, not all Entry
  fields. Multi-query server recall and paginated `fetchWindow` tails run at
  bounded concurrency (4) while keeping page/query order. Entry time filters
  accept non-negative Unix seconds or RFC3339 timestamps with an explicit
  timezone via the shared `timestampParser` (UTC floor seconds; `feeds
  import-entry --published-at` stays Unix seconds only). `auto` mode always tries server
  recall first, including CJK/mixed queries, and applies one strong-hit
  threshold to all scripts: zero local hits (`zero_local_hits`, checked first),
  zero CJK server recall (`cjk_zero_server_recall`), or fewer than
  `min(limit, 3)` strong hits without reaching `--pool` (`low_strong_hits`)
  triggers one filter-only scan merged by entry ID; weak hits with a saturated
  pool skip the scan and record `skipped_pool_saturated`. `--mode server` never
  falls back. Technical composite tokens are extracted by a shared
  `extractTechTokens` helper on both query and index paths (including the ASCII
  fast path) without swallowing URL path/query fragments; paired/unmatched quote
  characters are dropped before the server `search=` parameter and paired
  quotes are hard phrase filters; `--exclude` filters locally on token
  boundaries for single Latin/technical terms and as a normalized contiguous
  phrase for CJK/multi-word terms. Candidate content uses lightweight
  `htmlToPlainText`; only returned top results run `node-html-markdown` when
  `--with-content`/`--raw` is requested. Search envelopes include `total_hits`,
  `per_query` (order-aligned with `queries`; `server_returned` is `null` in
  `--mode scan`), zero-result `hints`, `coverage.server_total_scope`
  (`query|window|mixed`), Unix timestamp fields, and conditional
  `coverage.next`/`fallback_reason`, and flow through `emit` for recursive
  redaction; text tables must not include secret-bearing fields. Continuation
  uses `coverage.next.published_before` only: never add 1 to the oldest
  timestamp or attach `before_entry_id` to `order=published_at`.
  `--max-windows` advances cursor windows sequentially (dedupe by entry ID and
  one global rerank) with a 4000-candidate global cap; stop reasons are
  `not_truncated`, `max_windows`, `candidate_budget`, `no_new_entries`, and
  `cursor_stalled`. `--pool` stays per-window, `--mode server` continuation
  never scans, later-window failures propagate as exit `1`, and
  `windows_scanned`/`stop_reason` are emitted only when `--max-windows > 1`.
  `--dedupe-by <url|title|hash>` runs after global ranking and before `--limit`,
  keeps `total_hits` pre-dedupe, reports `duplicates_removed` only when enabled,
  normalizes URLs conservatively (tracking params only, sorted query, invalid
  URLs never merge), and never falls back from missing `hash` to `url`.
  The index includes normalized `url` at low boost (hostname without `www.` plus
  decoded pathname; no scheme, query, fragment, or `feed.site_url`), falls back
  to `original_content` only when `htmlToPlainText(content)` is empty, and
  indexes long content up to 131,072 characters or head 65,536 + tail 65,536
  beyond that while snippets use the full plain text. Named entity decoding is
  case-sensitive and skips UTF-16 surrogate numeric entities.
- Destructive commands (`feeds delete`, `categories delete`, `users delete`,
  `api-keys delete`, `flush-history`) prompt for confirmation, except JSON mode
  requires `--force` and exits `2` without it.
- Commander negation options: define the positive option before its `--no-*`
  counterpart so the default stays `undefined`. Reverse order makes Commander
  default the boolean to `true` and changes request payloads.
- Config precedence is CLI option → environment → config file → default. Config
  files never store the API key; `config save` writes only `url` with mode
  `0600`, creates parent directories, and requires `--url` or `MINIFLUX_URL`.

## Engineering rules

- Match existing strict TypeScript style, NodeNext `.js` import specifiers, and
  shared option builders (`addEntryFilterOptions`, `addFeedFieldOptions`, etc.)
  rather than adding parallel conventions.
- Keep changes compact; reuse existing helpers and avoid new dependencies unless
  clearly required. Generated/build artifacts are not source.
- Update or add focused tests in `test/` for API-contract, validation, redaction,
  and edge-case fixes. Assert exact request method/path/query/body, exit code,
  stdout/stderr channel, and that invalid usage makes no request.
- Update `README.md` and its localized siblings when a user-visible command,
  option, output shape, exit behavior, or security rule changes.

## Public GitHub and npm release

- Private Gitea (`origin`) holds internal development history and PRs; public
  GitHub (`github`) is a release-only mirror. Never push or merge Gitea
  development history directly to `github`.
- Keep the local `github` push URL disabled (`git remote set-url --push github
  no_push`) during routine development; publish only with explicit user
  authorization.
- To publish a release to GitHub, create a clean snapshot branch/worktree from
  `github/main`, copy the target file tree from `origin/main` without merging
  its history (`git rm -rf . && git checkout <gitea-sha> -- .`), drop
  internal-only paths (such as `docs/` and `.gitea/`), verify no internal
  identifiers/secrets appear, run `npm test` and `npm pack --dry-run`, commit
  one release commit, and explicitly push `<release-branch>:main` (plus tag) to
  GitHub.
- Publish npm only from the same clean tree; `package.json` `files` must stay
  limited to `dist`, `README.md`, `CHANGELOG.md`, `LICENSE`, and `skills`
  (never `docs/`).
