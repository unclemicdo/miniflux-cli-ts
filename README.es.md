# miniflux-cli

[English](./README.md) | [Español](./README.es.md) | [Français](./README.fr.md) | [简体中文](./README.zh-CN.md) | [繁體中文](./README.zh-TW.md)

[![CI](https://github.com/unclemicdo/miniflux-cli-ts/actions/workflows/ci.yml/badge.svg)](https://github.com/unclemicdo/miniflux-cli-ts/actions/workflows/ci.yml)
[![npm version](https://img.shields.io/npm/v/@unclemicdo/miniflux-cli.svg)](https://www.npmjs.com/package/@unclemicdo/miniflux-cli)
[![Node.js LTS](https://img.shields.io/badge/node-22%20%7C%2024%20%7C%2026%20LTS-339933)](package.json)
[![License: Apache-2.0](https://img.shields.io/badge/license-Apache--2.0-blue.svg)](./LICENSE)

**Da a tus agentes de código JSON ordenado por relevancia y económico en tokens sobre tu archivo Miniflux.**

CLI JSON-first para [Miniflux](https://miniflux.app) autoalojado sobre la API
oficial `/v1`: un proceso, sin servidor MCP, sin índice local y sin estado de
sesión.

## Por qué este CLI

Miniflux ya guarda tus fuentes. Este CLI hace consultable ese archivo sin
montar otra pila:

| En lugar de… | Obtienes… |
| --- | --- |
| `curl` crudo / HTML del más reciente primero | `entries search`: BM25+ sobre tokens CJK, latinos y técnicos, con snippets, deduplicación y `coverage.truncated` |
| Un servidor MCP u otra base de datos | El Miniflux que ya ejecutas. Proceso sin estado, API en vivo, nada que indexar en local |
| Volcar entradas completas | Markdown por defecto, `feed` reducido a `{id, title}`, más `--fields` / `--compact` / `--ndjson` |
| Scripts de escritura ad hoc | Cobertura completa de `/v1` (fuentes, categorías, OPML, contadores, usuarios, claves API) con redacción de secretos, rechazo de redirecciones y `--force` en borrados JSON |
| Enseñar la API al modelo | Un [skill de Agent](skills/miniflux-cli/SKILL.md) incluido en el paquete npm, códigos de salida estables y errores JSON en stdout |

## Inicio rápido

Hace falta **Node.js 22+** y un servidor Miniflux accesible. Crea una clave API
en *Settings → API keys* (o HTTP Basic Auth si no hay clave).

```sh
npm install -g @unclemicdo/miniflux-cli
export MINIFLUX_URL="https://miniflux.example.com"
export MINIFLUX_API_KEY="<api-key>"

miniflux-cli --json health
miniflux-cli --json entries search "query" --limit 10 --dedupe-by url
miniflux-cli --json entries list --status unread --limit 10 --fields id,title,url
```

Desde un checkout del código (el tarball de npm solo incluye `dist`,
`README.md`, `CHANGELOG.md`, `LICENSE` y `skills`):

```sh
npm ci && npm pack && npm install -g ./unclemicdo-miniflux-cli-*.tgz
```

## Para agentes de código

Instala el **directorio completo** del skill (`SKILL.md` +
`references/search.md`), no solo `SKILL.md`. Mejor un symlink para que `npm
update` refresque el skill:

```sh
# after npm install -g (symlink stays current on npm updates)
mkdir -p ~/.agents/skills
ln -sfn "$(npm root -g)/@unclemicdo/miniflux-cli/skills/miniflux-cli" ~/.agents/skills/miniflux-cli
# Cursor project: mkdir -p .cursor/skills && ln -sfn "$(npm root -g)/@unclemicdo/miniflux-cli/skills/miniflux-cli" .cursor/skills/miniflux-cli

# from a source checkout
mkdir -p ~/.agents/skills
ln -sfn "$(pwd)/skills/miniflux-cli" ~/.agents/skills/miniflux-cli
```

Cuatro reglas cubren casi todos los flujos:

1. **Búsqueda por defecto:** `miniflux-cli --json entries search "query" --limit 10 --dedupe-by url`.
2. **Ordena por el envelope**, no por fecha (`score`, `matched_terms`, `matched_fields`, `snippets`). El cuerpo se pide con `entries get <id>`; no empieces con `--with-content`.
3. **Continúa si está truncado:** `coverage.truncated: true` significa que solo se recorrió una ventana de candidatos, **aunque `results` no esté vacío**. Pasa `--max-windows 3` o reenvía `--published-before <coverage.next.published_before>`.
4. **`entries list --search` es para líneas de tiempo**, no para relevancia. Ese flag es el FTS oficial de Miniflux, ordenado por tiempo, sin scores, snippets ni coverage.

Una página truncada se ve así (envelope completo en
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

## Configuración

La URL y la clave API se resuelven por separado, en este orden:

1. Flags del CLI (`--url`, `--api-key`, `--api-key-file`)
2. Variables de entorno (`MINIFLUX_URL`, `MINIFLUX_API_KEY`)
3. Archivo de config (`--config <path>`, `MINIFLUX_CONFIG`, o la ruta por plataforma de abajo)
4. Valores por defecto (`http://localhost:8080`, clave API vacía)

El fallback de Basic Auth usa `--basic-username` + `--basic-password`/`--basic-password-file`
(o `MINIFLUX_USERNAME` / `MINIFLUX_PASSWORD`). Las credenciales Basic no se guardan.

| Plataforma | Ruta de config por defecto |
| --- | --- |
| Linux | `$XDG_CONFIG_HOME/miniflux-cli/config.json` o `~/.config/miniflux-cli/config.json` |
| macOS | `~/Library/Application Support/miniflux-cli/config.json` |
| Windows | `%APPDATA%\miniflux-cli\config.json` |

`config save <file>` escribe solo `url` con modo `0600` (donde el sistema lo
permite), crea directorios padre que falten y toma la URL de `--url` o
`MINIFLUX_URL`. Al leer se acepta un campo legado `api_key`; `config set` no
existe. `config show` informa la URL efectiva, si hay clave, el modo JSON y
la ruta de config cargada.

## Comandos

`miniflux-cli <command> --help` lista opciones y valores por defecto.

| Grupo | Subcomandos |
| --- | --- |
| Servidor | `health`, `version`, `me`, `counters`, `integrations`, `icons <icon_id>` |
| Fuentes | `feeds list`, `get`, `add`, `update`, `refresh` (`--all`, `--force`), `delete`, `mark-read`, `icon`, `import-entry` |
| Entradas | `entries search` (BM25+ por relevancia), `list` (filtros oficiales y `--all`), `get` (`--fetch-content` / `--update-content`), `ids`, `mark`, `star`, `update`, `save`, `share` / `unshare` |
| Categorías | `categories list` (`--counts`), `create`, `rename`, `update`, `delete`, `refresh`, `mark-read` |
| Usuarios | `users list`, `get`, `create`, `update`, `delete`, `mark-read` |
| Adjuntos | `enclosures get <id>`, `enclosures update <id> --media-progression <s>` |
| OPML y mantenimiento | `discover <url>`, `export` (`-o <file>`), `import <file\|->`, `flush-history` |
| Claves API y config | `api-keys list`, `create --description <text>` (`--token-file`), `delete`; `config show`, `save` |

## Búsqueda por relevancia (`entries search`)

`entries search` hace reranking BM25+ en el cliente sobre una ventana acotada
de candidatos de la API `/v1/entries` en vivo:

- Tokenización multilingüe (CJK, latín y tokens técnicos compuestos como `C++`, `Node.js`, `HTTP/2`, `gpt-4o`)
- Frases entre comillas (`"..."`) y exclusiones locales por frontera de token o frase (`--exclude`)
- Fusión RRF con `-q` repetible y snippets KWIC
- Opcional: `--dedupe-by <url|title|hash>`, `--max-windows <1-10>` y `--recency-half-life <days>`
- Metadatos explícitos de `coverage` (`truncated`, `next`, `fallback_reason`, `stop_reason`) y `hints` si no hay resultados. Las tablas de texto y `--ndjson` también avisan si la ventana está truncada

```sh
miniflux-cli --json entries search "检索增强" --pool 200 --max-windows 3
miniflux-cli --json entries search -q "MCP" -q "Model Context Protocol" --status unread
miniflux-cli --json entries search '"MCP 协议"' --exclude ai --dedupe-by url
```

El esquema completo del envelope, los códigos de enum y las reglas de matching
y deduplicación están en
[`skills/miniflux-cli/references/search.md`](skills/miniflux-cli/references/search.md).

## Salida, entradas y scripting

- **Opciones globales** valen antes o después del comando: `--json`, `--compact`,
  `--ndjson`, `--timeout <seconds>` (30 por defecto), `--retry <n>` (0 por
  defecto; backoff solo en `GET` ante red/timeout/408/429/5xx), `--config <path>`,
  flags de autenticación y `--version`.
- **Formato de entradas**: `entries list`/`get`/`update` convierten HTML a
  Markdown y reducen `feed` a `{id, title}` por defecto. Se anula con `--raw`,
  `--no-markdown`, `--full-feed` o `--fields <csv>` (en `entries list`,
  `--fields` y `--with-total` implican `--json`; `--fields` choca con
  `--metadata-only`). Pagina con `entries list --all --max-items <n>` (tope
  por defecto 1000).
- **Archivos y stdin (`-`)**: las entradas de texto (`--content-file`,
  `--ids-file`, `import`) se leen en UTF-8 tal cual; las secretas
  (`--api-key-file`, `--basic-password-file`, `--password-file`,
  `--cookie-file`) quitan un salto de línea final. Stdin solo se consume una
  vez por invocación y no se combina con su opción en línea. Un archivo
  inexistente o ilegible falla sin volcar el contenido.
- **Filtros de tiempo** (`--after`, `--before`, `--published-after`,
  `--published-before`, `--changed-after`, `--changed-before`) aceptan
  segundos Unix no negativos o timestamps RFC3339 con zona horaria explícita.
  `feeds import-entry --published-at` solo acepta segundos Unix.
- **Errores JSON y códigos de salida**: `--compact` y `--ndjson` implican
  `--json`. Los errores JSON van a **stdout** como `{"error_message":"..."}`;
  los demás, a stderr; los prompts siempre a stderr. Códigos: `0` ok, `1`
  error de API/runtime, `2` uso/validación (se valida antes de cualquier
  petición).

## Seguridad

- **Redacción de secretos**: toda salida estructurada y todo mensaje de error
  ocultan de forma recursiva (sin distinguir mayúsculas) `password`,
  `api_key`, `token`, `cookie`, `apprise_service_urls`, `webhook_url` y las
  claves que terminan en `_token`, como `[REDACTED]`. En objetos de feed
  también se ocultan el `username` de fetch y el userinfo de `proxy_url`; el
  `username` de cuenta Miniflux sigue visible. Los secretos leídos de archivo
  o stdin quedan registrados para el resto de la invocación. Las claves API
  nunca se escriben en archivos de config.
- **Transporte**: se rechazan las redirecciones HTTP y se ignoran las
  variables de proxy (`HTTP_PROXY`, etc.).
- **Escrituras conservadoras**: `entries get --fetch-content` envía
  `update_content=false` (añade `--update-content` para persistir).
  `api-keys create --token-file <path>` escribe el token en un archivo nuevo
  `0600` sin imprimirlo (no sobrescribe; lo borra si falla).
- **Comandos destructivos**: `feeds delete`, `categories delete`,
  `users delete`, `api-keys delete` y `flush-history` piden confirmación. En
  modo `--json` no hay prompt, así que hace falta `--force` (salida `2` si
  falta).
- Prefiere `MINIFLUX_API_KEY` o `--api-key-file` (y `--password-file`,
  `--cookie-file`, `--content-file` o stdin `-`) a flags con el secreto en
  la línea de comandos.

## Compatibilidad con la API de Miniflux

| Comando / opción | Miniflux mínimo |
| --- | --- |
| `counters` (`/v1/feeds/counters`) | 2.0.37 |
| `icons` (`/v1/icons/{id}`) | 2.0.49 |
| `integrations` (`/v1/integrations/status`) | 2.2.2 |
| `entries ids` (`/v1/entries/ids`) | 2.3.2 |
| `feeds refresh <id> --force` | 2.3.5 |

Los listados de entradas siempre consultan `GET /v1/entries` con los
parámetros de filtro oficiales (incluidos `feed_id` y `category_id` a la
vez).

## Desarrollo

```sh
npm ci
npm run build
npm test
```

`npm run test:e2e` apunta solo a una instancia Miniflux 2.3.x **desechable**
(nunca a producción), con `MINIFLUX_E2E_URL` y `MINIFLUX_E2E_API_KEY`; usa
`MINIFLUX_E2E_FEED_URL_HOST` si Miniflux alcanza el host de fixtures por otra
dirección, o `MINIFLUX_E2E_BIN` para probar un binario instalado. Quien
contribuya al código sigue [`AGENTS.md`](AGENTS.md); los agentes que llaman
al CLI instalado siguen
[`skills/miniflux-cli/SKILL.md`](skills/miniflux-cli/SKILL.md).

## Plataformas

Los tests unitarios, los tests CLI contra mock server y el smoke de instalación
del paquete se verifican en CI en Linux, macOS y Windows con Node.js 22, 24 y
26. El E2E contra una instancia real se verifica en Linux. En Windows, los
prompts TTY interactivos no entran en el CI headless, y el modo POSIX `0600`
no aplica ACL de NTFS.

## Licencia

[Apache License 2.0](LICENSE)
