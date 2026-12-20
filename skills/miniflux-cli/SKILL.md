---
name: miniflux-cli
description: >
  Operate a self-hosted Miniflux RSS/Atom reader with the public miniflux-cli
  command. Use whenever the user mentions Miniflux, RSS or Atom subscriptions,
  unread/read/starred articles, feed or category management, OPML
  import/export, feed refresh, counters, share links, or searching items
  already in Miniflux. Default ranked retrieval is `miniflux-cli --json
  entries search "query" --limit 10 --dedupe-by url`. Do not use
  `entries list --search` for relevance ranking. Prefer this over raw curl
  or a Miniflux MCP when the items are already in Miniflux. Talks only to
  the live Miniflux /v1 API; keeps no local search index.
---

# Miniflux CLI

Stateless client for the official Miniflux `/v1` API — not an MCP server,
not a local corpus or vector index. Configure `MINIFLUX_URL` and
`MINIFLUX_API_KEY` (prefer `--api-key-file` over `--api-key`). Use `--json`
on every scripted call.

If `miniflux-cli` is missing from `PATH` (Node.js 22+):

```sh
npm install -g @unclemicdo/miniflux-cli
```

```sh
miniflux-cli --help
miniflux-cli --json health
```

This tool manages **subscriptions and reading state** and does **ranked
search over the live API**. Keep `references/search.md` beside this file.

## Ranked search (default)

Do **not** use `entries list --search` to find relevant articles. That option
is official time-ordered full-text search: no `score`, snippets, or coverage.

```sh
miniflux-cli --json entries search "query" --limit 10 --dedupe-by url
```

- Rank from `score`, `matched_terms`, `matched_fields`, and `snippets`.
- Read a body with `miniflux-cli --json entries get <id>`. Do not start with
  `--with-content`.
- Synonyms or bilingual terms: repeat `-q`, for example
  `-q "MCP" -q "Model Context Protocol"`.

## Continue when the window is truncated

`coverage.truncated: true` means this response may be only the newest
candidate window, **even when `results` is non-empty**. A full `--limit`
page is not complete coverage. Continue:

```sh
miniflux-cli --json entries search "query" --limit 10 --dedupe-by url --max-windows 3
```

or replay the cursor as `--published-before <coverage.next.published_before>`.
Never add 1 to that timestamp and never mix `before_entry_id` with this
`published_at` cursor. Stop when `coverage.truncated` is `false` or
`coverage.next` is absent. Zero-result `hints` are extra; they are omitted
when any result is returned.

## Listing, subscriptions, and writes

`entries list` is for timelines and filters (`--status unread`, `--feed`,
`--category`, `--metadata-only`, `--with-total`), not relevance.

Subscriptions and state (only when the user asked):

```sh
miniflux-cli --json feeds list
miniflux-cli --json categories list --counts
miniflux-cli --json entries mark <id> --status read
miniflux-cli export -o subscriptions.opml
```

Query and summarize without marking read, starring, refreshing feeds, or
deleting unless the user authorized that write. Destructive commands in
JSON mode (`feeds delete`, `categories delete`, `users delete`,
`api-keys delete`, `flush-history`) require `--force`.

For the full `entries search` envelope schema, enum codes, and matching/dedupe
edge cases, read [`references/search.md`](references/search.md) before
continuing a truncated window or changing `--mode` / `--dedupe-by` / `--fields`.
