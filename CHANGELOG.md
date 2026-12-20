# Changelog

## 0.1.2 - 2026-12-20

- Keep localized GitHub READMEs out of the npm tarball (`prepack` stash) so the registry page uses English `README.md`; pack assertions spawn `npm` via a Windows-safe shell and list tarballs without a drive-letter `tar` path.
- Add an npm version badge, a changelog, and a GitHub Release on tag publish.
- `config save` creates missing parent directories and accepts `MINIFLUX_URL` when `--url` is omitted.
- `health` reports a `reason` on failure instead of a bare unhealthy status.
- `api-keys delete` prompts for confirmation and requires `--force` in JSON mode.
- Redact feed fetch `username` and userinfo in `proxy_url`; keep Miniflux account usernames.
- Text and `--ndjson` `entries search` now surface truncated windows (`--published-before` / `--max-windows`).
- Document `feeds import-entry --published-at` (there is no `entries create`) and default `--timeout` / `--retry`.

## 0.1.1 - 2026-12-20

- First public npm release of `@unclemicdo/miniflux-cli`.
