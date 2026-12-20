# miniflux-cli

[English](./README.md) | [Español](./README.es.md) | [Français](./README.fr.md) | [简体中文](./README.zh-CN.md) | [繁體中文](./README.zh-TW.md)

[![CI](https://github.com/unclemicdo/miniflux-cli-ts/actions/workflows/ci.yml/badge.svg)](https://github.com/unclemicdo/miniflux-cli-ts/actions/workflows/ci.yml)
[![npm version](https://img.shields.io/npm/v/@unclemicdo/miniflux-cli.svg)](https://www.npmjs.com/package/@unclemicdo/miniflux-cli)
[![Node.js LTS](https://img.shields.io/badge/node-22%20%7C%2024%20%7C%2026%20LTS-339933)](package.json)
[![License: Apache-2.0](https://img.shields.io/badge/license-Apache--2.0-blue.svg)](./LICENSE)

**Donnez à vos agents un JSON classé et économe en tokens sur votre archive Miniflux.**

CLI JSON-first pour [Miniflux](https://miniflux.app) auto-hébergé, API
officielle `/v1` : un processus, pas de serveur MCP, pas d’index local, pas
d’état de session.

## Pourquoi ce CLI

Miniflux stocke déjà vos flux. Ce CLI rend cette archive interrogeable sans
déployer une autre pile :

| Au lieu de… | Vous obtenez… |
| --- | --- |
| `curl` brut / HTML du plus récent d’abord | `entries search` : BM25+ sur tokens CJK, latins et techniques, avec extraits, dédoublonnage et `coverage.truncated` |
| Un serveur MCP ou une seconde base | Le Miniflux que vous faites déjà tourner. Processus sans état, API live, rien à indexer en local |
| Dump des articles complets | Markdown par défaut, `feed` réduit à `{id, title}`, plus `--fields` / `--compact` / `--ndjson` |
| Scripts d’écriture ad hoc | Couverture `/v1` complète (flux, catégories, OPML, compteurs, utilisateurs, clés API) avec masquage des secrets, refus des redirections et `--force` sur les suppressions JSON |
| Apprendre l’API au modèle | Un [skill Agent](skills/miniflux-cli/SKILL.md) livré dans le paquet npm, codes de sortie stables et erreurs JSON sur stdout |

## Démarrage rapide

Il faut **Node.js 22+** et un serveur Miniflux joignable. Créez une clé API
dans *Settings → API keys* (ou HTTP Basic Auth s’il n’y a pas de clé).

```sh
npm install -g @unclemicdo/miniflux-cli
export MINIFLUX_URL="https://miniflux.example.com"
export MINIFLUX_API_KEY="<api-key>"

miniflux-cli --json health
miniflux-cli --json entries search "query" --limit 10 --dedupe-by url
miniflux-cli --json entries list --status unread --limit 10 --fields id,title,url
```

Depuis un checkout des sources (le tarball npm ne contient que `dist`,
`README.md`, `CHANGELOG.md`, `LICENSE` et `skills`) :

```sh
npm ci && npm pack && npm install -g ./unclemicdo-miniflux-cli-*.tgz
```

## Pour les agents de coding

Installez le **répertoire entier** du skill (`SKILL.md` +
`references/search.md`), pas `SKILL.md` tout seul. Préférez un symlink pour
que `npm update` rafraîchisse le skill :

```sh
# after npm install -g (symlink stays current on npm updates)
mkdir -p ~/.agents/skills
ln -sfn "$(npm root -g)/@unclemicdo/miniflux-cli/skills/miniflux-cli" ~/.agents/skills/miniflux-cli
# Cursor project: mkdir -p .cursor/skills && ln -sfn "$(npm root -g)/@unclemicdo/miniflux-cli/skills/miniflux-cli" .cursor/skills/miniflux-cli

# from a source checkout
mkdir -p ~/.agents/skills
ln -sfn "$(pwd)/skills/miniflux-cli" ~/.agents/skills/miniflux-cli
```

Quatre règles couvrent l’essentiel des flux :

1. **Recherche par défaut :** `miniflux-cli --json entries search "query" --limit 10 --dedupe-by url`.
2. **Classez d’après l’envelope**, pas d’après la date (`score`, `matched_terms`, `matched_fields`, `snippets`). Le corps se lit avec `entries get <id>` ; ne commencez pas par `--with-content`.
3. **Continuez si c’est tronqué :** `coverage.truncated: true` signifie qu’une seule fenêtre de candidats a été parcourue, **même si `results` n’est pas vide**. Passez `--max-windows 3` ou rejouez `--published-before <coverage.next.published_before>`.
4. **`entries list --search` sert aux timelines**, pas à la pertinence. Ce flag est le FTS officiel Miniflux, ordonné dans le temps, sans scores, extraits ni coverage.

Une page tronquée ressemble à ceci (envelope complet dans
[`skills/miniflux-cli/references/search.md`](skills/miniflux-cli/references/search.md)) :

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

L’URL et la clé API se résolvent indépendamment, dans cet ordre :

1. Flags CLI (`--url`, `--api-key`, `--api-key-file`)
2. Variables d’environnement (`MINIFLUX_URL`, `MINIFLUX_API_KEY`)
3. Fichier de config (`--config <path>`, `MINIFLUX_CONFIG`, ou le chemin par plateforme ci-dessous)
4. Valeurs par défaut (`http://localhost:8080`, clé API vide)

Le repli Basic Auth utilise `--basic-username` + `--basic-password`/`--basic-password-file`
(ou `MINIFLUX_USERNAME` / `MINIFLUX_PASSWORD`). Les identifiants Basic ne sont
jamais enregistrés.

| Plateforme | Chemin de config par défaut |
| --- | --- |
| Linux | `$XDG_CONFIG_HOME/miniflux-cli/config.json` ou `~/.config/miniflux-cli/config.json` |
| macOS | `~/Library/Application Support/miniflux-cli/config.json` |
| Windows | `%APPDATA%\miniflux-cli\config.json` |

`config save <file>` n’écrit que `url`, mode `0600` (là où le système le
permet), crée les répertoires parents manquants et prend l’URL depuis `--url`
ou `MINIFLUX_URL`. Un champ hérité `api_key` est encore accepté à la lecture ;
`config set` n’existe pas. `config show` indique l’URL effective, la présence
d’une clé, le mode JSON et le fichier de config chargé.

## Commandes

`miniflux-cli <command> --help` affiche les options et les valeurs par défaut.

| Groupe | Sous-commandes |
| --- | --- |
| Serveur | `health`, `version`, `me`, `counters`, `integrations`, `icons <icon_id>` |
| Flux | `feeds list`, `get`, `add`, `update`, `refresh` (`--all`, `--force`), `delete`, `mark-read`, `icon`, `import-entry` |
| Articles | `entries search` (BM25+ par pertinence), `list` (filtres officiels et `--all`), `get` (`--fetch-content` / `--update-content`), `ids`, `mark`, `star`, `update`, `save`, `share` / `unshare` |
| Catégories | `categories list` (`--counts`), `create`, `rename`, `update`, `delete`, `refresh`, `mark-read` |
| Utilisateurs | `users list`, `get`, `create`, `update`, `delete`, `mark-read` |
| Pièces jointes | `enclosures get <id>`, `enclosures update <id> --media-progression <s>` |
| OPML et maintenance | `discover <url>`, `export` (`-o <file>`), `import <file\|->`, `flush-history` |
| Clés API et config | `api-keys list`, `create --description <text>` (`--token-file`), `delete` ; `config show`, `save` |

## Recherche classée (`entries search`)

`entries search` relance un rerank BM25+ côté client sur une fenêtre bornée
de candidats issue de l’API live `/v1/entries` :

- Tokenisation multilingue (CJK, latin, et tokens techniques composés du type `C++`, `Node.js`, `HTTP/2`, `gpt-4o`)
- Phrases entre guillemets (`"..."`) et exclusions locales par frontière de token ou de phrase (`--exclude`)
- Fusion RRF avec `-q` répétable et extraits KWIC
- Optionnel : `--dedupe-by <url|title|hash>`, `--max-windows <1-10>` et `--recency-half-life <days>`
- Métadonnées `coverage` explicites (`truncated`, `next`, `fallback_reason`, `stop_reason`) et `hints` en l’absence de résultats. Les tableaux texte et `--ndjson` signalent aussi une fenêtre tronquée

```sh
miniflux-cli --json entries search "检索增强" --pool 200 --max-windows 3
miniflux-cli --json entries search -q "MCP" -q "Model Context Protocol" --status unread
miniflux-cli --json entries search '"MCP 协议"' --exclude ai --dedupe-by url
```

Le schéma complet de l’envelope, les codes d’enum et les règles de matching /
dédoublonnage sont dans
[`skills/miniflux-cli/references/search.md`](skills/miniflux-cli/references/search.md).

## Sortie, entrées et scripting

- **Options globales** valables avant ou après la commande : `--json`,
  `--compact`, `--ndjson`, `--timeout <seconds>` (30 par défaut), `--retry <n>`
  (0 par défaut ; backoff `GET` uniquement, réseau / timeout / 408 / 429 / 5xx),
  `--config <path>`, flags d’auth et `--version`.
- **Format des articles** : `entries list`/`get`/`update` convertissent le HTML
  en Markdown et réduisent `feed` à `{id, title}` par défaut. Surcharge avec
  `--raw`, `--no-markdown`, `--full-feed` ou `--fields <csv>` (sur
  `entries list`, `--fields` et `--with-total` impliquent `--json` ;
  `--fields` est incompatible avec `--metadata-only`). Paginer avec
  `entries list --all --max-items <n>` (plafond par défaut 1000).
- **Fichiers et stdin (`-`)** : les entrées texte (`--content-file`,
  `--ids-file`, `import`) sont lues en UTF-8 telles quelles ; les secrets
  (`--api-key-file`, `--basic-password-file`, `--password-file`,
  `--cookie-file`) perdent une nouvelle ligne finale. Stdin n’est consommé
  qu’une fois par invocation et ne se combine pas avec son option en ligne.
  Un fichier manquant ou illisible échoue sans en afficher le contenu.
- **Filtres temporels** (`--after`, `--before`, `--published-after`,
  `--published-before`, `--changed-after`, `--changed-before`) acceptent des
  secondes Unix non négatives ou des timestamps RFC3339 avec fuseau explicite.
  `feeds import-entry --published-at` n’accepte que des secondes Unix.
- **Erreurs JSON et codes de sortie** : `--compact` et `--ndjson` impliquent
  `--json`. Les erreurs JSON vont sur **stdout** sous
  `{"error_message":"..."}` ; les autres sur stderr ; les invites toujours
  sur stderr. Codes : `0` succès, `1` erreur API / runtime, `2` usage /
  validation (avant toute requête).

## Sécurité

- **Masquage des secrets** : toute sortie structurée et tout message d’erreur
  masquent récursivement (insensible à la casse) `password`, `api_key`,
  `token`, `cookie`, `apprise_service_urls`, `webhook_url` et les clés qui
  finissent par `_token`, en `[REDACTED]`. Les objets feed masquent aussi le
  `username` de fetch et le userinfo de `proxy_url` ; le `username` de compte
  Miniflux reste visible. Les secrets lus depuis un fichier ou stdin restent
  enregistrés pour le reste de l’invocation. Les clés API ne sont jamais
  écrites dans les fichiers de config.
- **Transport** : les redirections HTTP sont refusées et les variables de
  proxy (`HTTP_PROXY`, etc.) ignorées.
- **Écritures prudentes** : `entries get --fetch-content` envoie
  `update_content=false` (ajoutez `--update-content` pour persister).
  `api-keys create --token-file <path>` écrit le token dans un nouveau fichier
  `0600` sans l’afficher (refuse d’écraser ; le supprime en cas d’échec).
- **Commandes destructrices** : `feeds delete`, `categories delete`,
  `users delete`, `api-keys delete` et `flush-history` demandent confirmation.
  En mode `--json` il n’y a pas d’invite, donc `--force` est obligatoire
  (sortie `2` sinon).
- Préférez `MINIFLUX_API_KEY` ou `--api-key-file` (ainsi que
  `--password-file`, `--cookie-file`, `--content-file` ou stdin `-`) aux
  flags qui exposent le secret sur la ligne de commande.

## Compatibilité API Miniflux

| Commande / option | Miniflux minimal |
| --- | --- |
| `counters` (`/v1/feeds/counters`) | 2.0.37 |
| `icons` (`/v1/icons/{id}`) | 2.0.49 |
| `integrations` (`/v1/integrations/status`) | 2.2.2 |
| `entries ids` (`/v1/entries/ids`) | 2.3.2 |
| `feeds refresh <id> --force` | 2.3.5 |

Les listes d’articles interrogent toujours `GET /v1/entries` avec les
paramètres de filtre officiels (`feed_id` et `category_id` ensemble y
compris).

## Développement

```sh
npm ci
npm run build
npm test
```

`npm run test:e2e` ne vise qu’une instance Miniflux 2.3.x **jetable** (jamais
la production), avec `MINIFLUX_E2E_URL` et `MINIFLUX_E2E_API_KEY` ; renseignez
`MINIFLUX_E2E_FEED_URL_HOST` si Miniflux joint l’hôte de fixtures sous une
autre adresse, ou `MINIFLUX_E2E_BIN` pour tester un binaire installé. Les
contributeurs suivent [`AGENTS.md`](AGENTS.md) ; les agents qui appellent le
CLI installé suivent
[`skills/miniflux-cli/SKILL.md`](skills/miniflux-cli/SKILL.md).

## Plateformes

Les tests unitaires, les tests CLI contre un mock et le smoke d’installation
du paquet sont vérifiés en CI sur Linux, macOS et Windows, Node.js 22, 24 et
26. L’E2E sur instance réelle est vérifié sous Linux. Sous Windows, les
invites TTY interactives ne sont pas couvertes par le CI headless, et le mode
POSIX `0600` n’applique pas les ACL NTFS.

## Licence

[Apache License 2.0](LICENSE)
