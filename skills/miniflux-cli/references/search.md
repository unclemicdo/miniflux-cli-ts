# `entries search` Reference

Runtime contract for `miniflux-cli entries search [query]`. Load this file
when interpreting search JSON, continuing a truncated window, or changing
`--mode` / `--dedupe-by` / `--fields`. Run
`miniflux-cli entries search --help` for the live flag list.

Accepts the same official entry filter options as `entries list` except
`--search`, `--order`, and `--direction`. Supports one positional `[query]`
and repeatable `-q`/`--query` terms.

## Options and bounds

| Option | Range / values | Default | Notes |
| --- | --- | --- | --- |
| `--mode` | `auto`, `server`, `scan` | `auto` | `server` never falls back to a scan |
| `--pool` | `1`–`2000` | `200` | Per-window candidate limit (first page up to 200; remaining pages concurrency 4) |
| `--max-windows` | `1`–`10` | `1` | Sequential cursor windows, global cap `4000` merged candidates |
| `--limit` | `1`–`200` | `20` | Returned results after ranking and optional dedupe |
| `--dedupe-by` | `url`, `title`, `hash` | off | Runs after ranking, before `--limit`; adds `duplicates_removed` |
| `--snippet-chars` | `40`–`500` | `160` | Snippet length |
| `--max-snippets` | `0`–`5` | `2` | Snippets per result |
| `--recency-half-life` | positive days | off | Optional recency decay |
| `--exclude` | repeatable term | off | Local exclusion only; empty or `-term` syntax exits `2` |
| `--with-content` | flag | off | Markdown body on returned top results only |
| `--raw` | flag | off | Raw HTML + full nested `feed` |
| `--no-markdown` | flag | off | Keep HTML (with `--with-content`); still slims `feed` |
| `--full-feed` | flag | off | Keep full nested `feed`; still converts Markdown |
| `--fields` | comma-separated | all | Implies `--json`; unknown fields exit `2` before any request |

Valid `--fields` values: `id`, `title`, `url`, `author`, `published_at`,
`status`, `starred`, `reading_time`, `tags`, `feed`, `score`, `matched_terms`,
`matched_fields`, `snippets`, `content` (requires `--with-content` or `--raw`),
`original_content` (requires `--raw`).

## Output envelope

`--json` / `--compact` emits:

```json
{
  "queries": ["MCP", "Model Context Protocol"],
  "mode": "auto",
  "strategy": "server+rerank",
  "total_hits": 142,
  "coverage": {
    "scanned_entries": 142,
    "pool_limit": 200,
    "server_total": 142,
    "server_total_scope": "query",
    "truncated": false,
    "oldest_published_at": "2026-09-12T08:10:00Z",
    "oldest_published_ts": 1789200600,
    "newest_published_at": "2026-12-17T05:00:00Z",
    "newest_published_ts": 1797483600
  },
  "per_query": [
    { "query": "MCP", "server_returned": 10, "local_hits": 4, "strong_hits": 2 },
    { "query": "Model Context Protocol", "server_returned": 8, "local_hits": 5, "strong_hits": 3 }
  ],
  "returned": 20,
  "results": [
    {
      "id": 12345,
      "title": "...",
      "url": "...",
      "author": "...",
      "published_at": "2026-12-16T12:00:00Z",
      "status": "unread",
      "starred": false,
      "reading_time": 6,
      "tags": ["ai"],
      "feed": { "id": 7, "title": "..." },
      "score": 14.82,
      "matched_terms": ["mcp", "protocol"],
      "matched_fields": ["title", "content"],
      "snippets": ["..."]
    }
  ]
}
```

- `--ndjson` emits one JSON object per line from `results` and omits the
  envelope. When `coverage.truncated` is true it writes a continuation hint to
  **stderr** (`--published-before` / `--max-windows`) so stdout stays valid
  NDJSON. Prefer `--json` for `coverage`. Default text mode renders a compact
  table with strategy and scanned count, then prints the same continuation
  hint on stdout when truncated.
- `strategy`: `"server+rerank"`, `"window-scan"`, or `"server+fallback-scan"`.
- `total_hits`: pre-dedupe, pre-`--limit` matching candidates in the pool.
- `duplicates_removed`: present only when `--dedupe-by` is set.
- `coverage.server_total_scope`: `"query"` (`server+rerank`), `"window"`
  (`window-scan`), or `"mixed"` (`server+fallback-scan`).
- `coverage.next`: present only when `coverage.truncated` is `true` and
  `oldest_published_ts` is available (`{ "published_before": <ts> }`).
- `coverage.fallback_reason` (conditional): `"zero_local_hits"` (checked
  first), `"cjk_zero_server_recall"`, `"low_strong_hits"` (fewer than
  `min(limit, 3)` strong hits without reaching `--pool`), or
  `"skipped_pool_saturated"`.
- `coverage.windows_scanned` and `coverage.stop_reason`: present only when
  `--max-windows > 1`. Stop reasons: `"not_truncated"`, `"max_windows"`,
  `"candidate_budget"`, `"no_new_entries"`, `"cursor_stalled"`.
- `per_query`: ordered like `queries`. `server_returned` is `null` in
  `--mode scan`. After fallback, `local_hits`/`strong_hits` reflect the merged
  pool while `server_returned` keeps the server recall count.
- `hints`: present only when `results` is empty. Codes: `pool_truncated`,
  `filters_active` (includes `--exclude`), `quoted_phrase_strict`,
  `suggest_scan_mode`, `broaden_query`.

## Continuation and matching rules

- **Cursor continuation**: Miniflux treats `published_before` as strict `<`.
  Replay `--published-before <coverage.next.published_before>` as-is; never add
  `1` and never combine with `before_entry_id`. On `--max-windows > 1`, `--pool`
  stays per-window, `--mode server` never converts later windows to scans, and
  later-window failures after retries exit `1`.
- **Fallback behavior**: `auto` tries server recall first for every script
  (including CJK/mixed). On fallback it merges a filter-only window scan by
  entry ID and reranks. `--mode server` never scans.
- **Quotes and exclusions**: Paired quotes (`"..."`, `“...”`, `「...」`) act as
  hard phrase filters locally; quote characters are stripped before server
  `search=`. `--exclude` filters locally only: single Latin/technical terms
  match token boundaries (`ai` keeps `email`/`train`), while CJK/multi-word
  terms match as a normalized contiguous phrase.
- **Tokens and indexing**: Composite technical tokens (`C++`, `C#`, `.NET`,
  `Node.js`, `HTTP/2`, `gpt-4o`, `tls-1.3`, `utf-8`, `sha-256`) are preserved
  (URL path/query fragments are excluded) and prefix-matched by shorter roots.
  Indexed fields: `title`, `tags`, `feed_title`, `author`, normalized `url`
  (hostname without `www.` + decoded pathname), and `content` (falls back to
  `original_content` only when plain-text `content` is empty). Long content
  indexes whole up to 131,072 chars or head 65,536 + tail 65,536 beyond that;
  snippets always use the full plain text.
- **Deduplication (`--dedupe-by`)**: `url` normalizes protocol/host case,
  default ports, fragments, trailing slashes (except root), strips tracking
  params (`utm_*`, `fbclid`, `gclid`, `mc_cid`, `mc_eid`), and sorts remaining
  query params; invalid/empty URLs never merge. `title` normalizes whitespace.
  `hash` uses non-empty `entry.hash` only and never falls back to `url`.
- **Time filters**: `--after`, `--before`, `--published-after`,
  `--published-before`, `--changed-after`, `--changed-before` accept
  non-negative Unix seconds or RFC3339 timestamps with an explicit timezone
  (`Z` or `±HH:MM`). Date-only or timezone-less values exit `2`.
