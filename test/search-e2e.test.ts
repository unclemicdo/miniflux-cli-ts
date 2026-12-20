/** Real-instance E2E acceptance for `entries search` (9 scenarios).
 *
 * Requires a disposable Miniflux 2.3.x instance:
 *   MINIFLUX_E2E_URL, MINIFLUX_E2E_API_KEY
 * Never point this at production. The test creates and deletes its own
 * categories/feeds/entries.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { promises as fs } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const E2E_URL = process.env.MINIFLUX_E2E_URL;
const E2E_API_KEY = process.env.MINIFLUX_E2E_API_KEY;
const SKIP =
  !E2E_URL || !E2E_API_KEY
    ? "Set MINIFLUX_E2E_URL and MINIFLUX_E2E_API_KEY to run real-instance E2E acceptance"
    : false;

const REPO_ROOT = path.resolve(fileURLToPath(new URL("../..", import.meta.url)));
const DEFAULT_BIN = path.join(REPO_ROOT, "dist", "bin.js");
const E2E_BIN = process.env.MINIFLUX_E2E_BIN;
const FEED_LISTEN_HOST = process.env.MINIFLUX_E2E_FEED_LISTEN_HOST ?? "127.0.0.1";
const FEED_URL_HOST = process.env.MINIFLUX_E2E_FEED_URL_HOST ?? FEED_LISTEN_HOST;

interface RunOptions {
  input?: string;
  env?: Record<string, string | undefined>;
  timeoutMs?: number;
}

interface RunResult {
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
}

interface Fixture {
  server: Server;
  port: number;
  baseUrl: string;
}

function xmlEscape(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function rssDocument(origin: string, title: string): string {
  return (
    `<?xml version="1.0" encoding="UTF-8"?>` +
    `<rss version="2.0"><channel>` +
    `<title>${xmlEscape(title)}</title>` +
    `<link>${origin}/site</link>` +
    `<description>${xmlEscape(title)} description</description>` +
    `<item><title>Neutral Baseline Entry</title>` +
    `<link>${origin}/article/neutral</link>` +
    `<guid isPermaLink="false">neutral-baseline</guid>` +
    `<pubDate>${new Date(Date.now() - 90 * 86_400_000).toUTCString()}</pubDate>` +
    `<description><![CDATA[<p>Nothing relevant to the search test corpus.</p>]]></description>` +
    `</item>` +
    `</channel></rss>`
  );
}

async function startFixture(): Promise<Fixture> {
  let port = 0;
  const png = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
    "base64",
  );
  const server = createServer((req, res) => {
    const host = req.headers.host ?? `${FEED_URL_HOST}:${port}`;
    const origin = `http://${host}`;
    const pathname = new URL(req.url ?? "/", origin).pathname;
    if (pathname === "/search-feed.xml" || pathname === "/search-feed2.xml") {
      res.writeHead(200, { "content-type": "application/rss+xml; charset=utf-8" });
      res.end(rssDocument(origin, "E2E Search Feed"));
      return;
    }
    if (pathname.startsWith("/article/")) {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(
        `<html><head><title>Article</title></head><body><article>` +
          `<h1>Original article</h1><p>Original article body.</p></article></body></html>`,
      );
      return;
    }
    if (pathname === "/favicon.ico") {
      res.writeHead(200, { "content-type": "image/png" });
      res.end(png);
      return;
    }
    res.writeHead(404, { "content-type": "text/plain" });
    res.end("not found");
  });
  server.listen(0, FEED_LISTEN_HOST);
  await once(server, "listening");
  const address = server.address() as AddressInfo;
  port = address.port;
  return { server, port, baseUrl: `http://${FEED_URL_HOST}:${port}` };
}

function spawnCli(
  baseEnv: Record<string, string>,
  args: string[],
  opts: RunOptions = {},
): Promise<RunResult> {
  const env: Record<string, string> = { ...baseEnv };
  for (const [key, value] of Object.entries(opts.env ?? {})) {
    if (value === undefined) delete env[key];
    else env[key] = value;
  }
  const command = E2E_BIN ?? process.execPath;
  const commandArgs = E2E_BIN ? args : [DEFAULT_BIN, ...args];
  return new Promise((resolve, reject) => {
    const child = spawn(command, commandArgs, {
      cwd: REPO_ROOT,
      env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let settled = false;
    const timeoutMs = opts.timeoutMs ?? 45_000;
    const timer = setTimeout(() => {
      if (!settled) child.kill("SIGKILL");
    }, timeoutMs);
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => (stdout += chunk));
    child.stderr.on("data", (chunk: string) => (stderr += chunk));
    child.on("error", (error) => {
      clearTimeout(timer);
      if (!settled) {
        settled = true;
        reject(error);
      }
    });
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      if (settled) return;
      settled = true;
      resolve({ code, signal, stdout, stderr });
    });
    child.stdin.end(opts.input ?? "");
  });
}

function describeResult(result: RunResult, label: string): string {
  return `${label}\nexit=${String(result.code)} signal=${String(result.signal)}\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`;
}

function parseJson<T>(result: RunResult, label: string): T {
  try {
    return JSON.parse(result.stdout) as T;
  } catch {
    assert.fail(`expected JSON output for ${label}: ${describeResult(result, label)}`);
  }
}

interface SearchEnvelope {
  queries: string[];
  mode: string;
  strategy: string;
  total_hits: number;
  coverage: {
    scanned_entries: number;
    pool_limit: number;
    server_total: number;
    server_total_scope: "query" | "window" | "mixed";
    truncated: boolean;
    oldest_published_at: string | null;
    oldest_published_ts: number | null;
    newest_published_at: string | null;
    newest_published_ts: number | null;
    next?: { published_before: number };
    fallback_reason?: string;
  };
  returned: number;
  results: Array<Record<string, unknown>>;
}

test("entries search real-instance 9-scenario E2E", { skip: SKIP }, async (t) => {
  assert.ok(E2E_URL);
  assert.ok(E2E_API_KEY);

  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "miniflux-search-e2e-"));
  const fixture = await startFixture();
  const runId = `${Date.now().toString(36)}-${Math.floor(Math.random() * 1e6).toString(36)}`;

  const baseEnv: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined) baseEnv[key] = value;
  }
  for (const key of [
    "MINIFLUX_CONFIG",
    "HTTP_PROXY",
    "HTTPS_PROXY",
    "ALL_PROXY",
    "NO_PROXY",
    "http_proxy",
    "https_proxy",
    "all_proxy",
    "no_proxy",
  ]) {
    delete baseEnv[key];
  }
  baseEnv.MINIFLUX_URL = E2E_URL;
  baseEnv.MINIFLUX_API_KEY = E2E_API_KEY;
  baseEnv.HOME = tmpRoot;
  baseEnv.USERPROFILE = tmpRoot;
  baseEnv.XDG_CONFIG_HOME = path.join(tmpRoot, "config");
  baseEnv.APPDATA = path.join(tmpRoot, "appdata");
  baseEnv.NO_COLOR = "1";

  const createdFeedIds: number[] = [];
  const createdCategoryIds: number[] = [];

  async function cli(args: string[], opts: RunOptions = {}): Promise<RunResult> {
    return spawnCli(baseEnv, args, opts);
  }

  async function ok(args: string[], opts: RunOptions = {}): Promise<RunResult> {
    const result = await cli(args, opts);
    assert.equal(result.code, 0, describeResult(result, `expected exit 0: ${args.join(" ")}`));
    return result;
  }

  async function json<T = unknown>(args: string[], opts: RunOptions = {}): Promise<T> {
    const result = await ok(args, opts);
    return parseJson<T>(result, args.join(" "));
  }

  async function jsonError(args: string[], expectedCode: number): Promise<string> {
    const result = await cli(args);
    assert.equal(
      result.code,
      expectedCode,
      describeResult(result, `expected exit ${expectedCode}: ${args.join(" ")}`),
    );
    assert.equal(result.stderr, "");
    const parsed = parseJson<Record<string, unknown>>(result, args.join(" "));
    assert.equal(typeof parsed.error_message, "string");
    return String(parsed.error_message);
  }

  function assertNoSecrets(text: string, label: string): void {
    assert.ok(!text.includes(E2E_API_KEY!), `${label} must not contain the API key`);
  }

  t.after(async () => {
    const cleanup = async (args: string[]): Promise<void> => {
      try {
        await cli(args, { timeoutMs: 10_000 });
      } catch {
        // Best-effort cleanup against the disposable test instance.
      }
    };
    for (const id of createdFeedIds) {
      await cleanup(["feeds", "delete", String(id), "--force", "--json"]);
    }
    for (const id of createdCategoryIds) {
      await cleanup(["categories", "delete", String(id), "--force", "--json"]);
    }
    fixture.server.closeAllConnections?.();
    await new Promise<void>((resolve) => fixture.server.close(() => resolve()));
    await fs.rm(tmpRoot, { recursive: true, force: true });
  });

  // Setup: two categories and two feeds.
  const catA = await json<{ id: number }>(["categories", "create", `Search Cat A ${runId}`, "--json"]);
  createdCategoryIds.push(catA.id);
  const catB = await json<{ id: number }>(["categories", "create", `Search Cat B ${runId}`, "--json"]);
  createdCategoryIds.push(catB.id);

  await ok([
    "feeds",
    "add",
    `${fixture.baseUrl}/search-feed.xml`,
    "--category",
    String(catA.id),
    "--json",
  ]);
  await ok([
    "feeds",
    "add",
    `${fixture.baseUrl}/search-feed2.xml`,
    "--category",
    String(catB.id),
    "--json",
  ]);

  async function feedIdForCategory(categoryId: number): Promise<number> {
    const feeds = await json<Array<{ id: number }>>([
      "feeds",
      "list",
      "--category",
      String(categoryId),
      "--json",
    ]);
    assert.ok(feeds.length > 0, `expected a feed in category ${categoryId}`);
    return feeds[0]!.id;
  }
  const feedA = await feedIdForCategory(catA.id);
  const feedB = await feedIdForCategory(catB.id);
  createdFeedIds.push(feedA, feedB);

  const nowSec = Math.floor(Date.now() / 1000);
  const day = 86_400;

  async function importEntry(
    feedId: number,
    slug: string,
    entryData: {
      title: string;
      content: string;
      publishedSec: number;
      tags?: string[];
      status?: "read" | "unread";
      starred?: boolean;
    },
  ): Promise<number> {
    const args = [
      "feeds",
      "import-entry",
      String(feedId),
      `${fixture.baseUrl}/article/${slug}-${runId}`,
      "--title",
      entryData.title,
      "--content-file",
      "-",
      "--published-at",
      String(entryData.publishedSec),
      "--status",
      entryData.status ?? "unread",
      "--external-id",
      `${slug}-${runId}`,
      "--json",
    ];
    if (entryData.starred) args.push("--starred");
    else args.push("--no-starred");
    for (const tag of entryData.tags ?? []) args.push("--tag", tag);
    const result = await json<Record<string, unknown>>(args, { input: entryData.content });
    if (typeof result.id === "number") return result.id;
    const entries = await json<Array<Record<string, unknown>>>([
      "entries",
      "list",
      "--feed",
      String(feedId),
      "--limit",
      "500",
      "--json",
    ]);
    const found = entries.find(
      (entry) => entry.title === entryData.title || String(entry.url ?? "").includes(`${slug}-${runId}`),
    );
    assert.ok(found && typeof found.id === "number", `could not resolve imported entry ${slug}`);
    return found.id as number;
  }

  async function search(
    args: string[],
    opts: RunOptions = {},
  ): Promise<SearchEnvelope> {
    const result = await ok(["--json", "entries", "search", ...args], opts);
    assertNoSecrets(result.stdout, "search output");
    return parseJson<SearchEnvelope>(result, args.join(" "));
  }

  // Scenario 1 — English relevance rerank vs official time order.
  const coreId = await importEntry(feedA, "core-postgres", {
    title: "PostgreSQL Indexing Deep Dive",
    content:
      "<h1>PostgreSQL Indexing Deep Dive</h1><p>" +
      "PostgreSQL indexing strategy and optimization details. ".repeat(30) +
      "</p>",
    publishedSec: nowSec - 60 * day,
    tags: ["db", "postgres"],
  });
  const noiseId = await importEntry(feedA, "noise-weekly", {
    title: "Weekly News Roundup",
    content:
      "<p>" +
      "General commentary about many unrelated topics. ".repeat(120) +
      "At the very end we mention postgresql indexing once.</p>",
    publishedSec: nowSec - day,
    tags: ["news"],
  });

  const rerank = await search(["postgresql indexing", "--pool", "100"]);
  const rerankTop = rerank.results[0]!;
  assert.equal(rerankTop.id, coreId, "older core article should outrank newer incidental mention");
  assert.ok((rerankTop.matched_fields as string[]).includes("title"));
  assert.ok((rerankTop.matched_fields as string[]).includes("content"));
  const officialList = await json<Array<Record<string, unknown>>>([
    "entries",
    "list",
    "--search",
    "postgresql indexing",
    "--feed",
    String(feedA),
    "--limit",
    "20",
    "--json",
  ]);
  const officialIds = officialList.map((entry) => entry.id);
  if (officialIds.includes(coreId) && officialIds.includes(noiseId)) {
    assert.ok(
      officialIds.indexOf(noiseId) < officialIds.indexOf(coreId),
      "official list should expose the time-ordered noise article before the core article",
    );
  }
  t.diagnostic(`scenario 1 ok: top=${String(rerankTop.id)} strategy=${rerank.strategy}`);

  // Scenario 2 — CJK subword recall without Postgres extensions.
  const cnSimpleId = await importEntry(feedA, "zh-simple", {
    title: "面向大语言模型的检索增强生成系统优化实践",
    content:
      "<p>面向大语言模型的检索增强生成系统优化实践：本文讨论检索增强生成、向量检索与知识库架构优化。</p>",
    publishedSec: nowSec - 20 * day,
    tags: ["zh"],
  });
  const cnTradId = await importEntry(feedA, "zh-traditional", {
    title: "繁體中文檢索架構",
    content: "<p>繁體中文檢索架構設計與全文檢索應用。</p>",
    publishedSec: nowSec - 19 * day,
    tags: ["zh"],
  });
  const officialZh = await json<Array<Record<string, unknown>>>([
    "entries",
    "list",
    "--search",
    "检索增强",
    "--feed",
    String(feedA),
    "--limit",
    "20",
    "--json",
  ]);
  assert.ok(
    !officialZh.some((entry) => entry.id === cnSimpleId),
    "official Postgres search is expected to miss the CJK subword on a stock instance",
  );
  const zhSimple = await search(["检索增强", "--pool", "150"]);
  assert.equal(zhSimple.strategy, "server+fallback-scan");
  assert.equal(zhSimple.coverage.server_total_scope, "mixed");
  assert.equal(zhSimple.results[0]!.id, cnSimpleId);
  assert.ok(zhSimple.total_hits >= 1);
  const zhSnippet = (zhSimple.results[0]!.snippets as string[])[0] ?? "";
  assert.ok(zhSnippet.includes("检索增强") || zhSnippet.includes("检索"));
  assert.ok(!zhSnippet.includes("<"));
  const zhTrad = await search(["繁體中文檢索", "--pool", "150"]);
  assert.ok(zhTrad.results.some((entry) => entry.id === cnTradId));
  t.diagnostic(`scenario 2 ok: strategy=${zhSimple.strategy}`);

  // Scenario 3 — Japanese and Korean CJK search.
  const jaId = await importEntry(feedA, "ja-search", {
    title: "分散システムと全文検索",
    content: "<p>分散システムにおける全文検索エンジンの設計と実装について。</p>",
    publishedSec: nowSec - 18 * day,
    tags: ["ja"],
  });
  const koId = await importEntry(feedA, "ko-search", {
    title: "자연어 처리와 검색 엔진",
    content: "<p>자연어 처리와 검색 엔진을 이용한 한국어 검색 시스템.</p>",
    publishedSec: nowSec - 17 * day,
    tags: ["ko"],
  });
  const ja = await search(["全文検索", "--pool", "150"]);
  assert.equal(ja.results[0]!.id, jaId);
  const jaSnippet = (ja.results[0]!.snippets as string[])[0] ?? "";
  assert.ok(jaSnippet.includes("全文検索") || jaSnippet.includes("検索"));
  assert.ok(!jaSnippet.includes("\uFFFD"));
  const ko = await search(["자연어", "--pool", "150"]);
  assert.equal(ko.results[0]!.id, koId);
  const koSnippet = (ko.results[0]!.snippets as string[])[0] ?? "";
  assert.ok(koSnippet.includes("자연어"));
  assert.ok(!koSnippet.includes("\uFFFD"));
  t.diagnostic("scenario 3 ok: ja/ko snippets clean");

  // Scenario 4 — Western diacritics, prefixes and mild typo tolerance.
  const frId = await importEntry(feedA, "fr-cafe", {
    title: "Café résumé",
    content: "<p>Un café à Paris avec un résumé complet.</p>",
    publishedSec: nowSec - 16 * day,
    tags: ["fr"],
  });
  const deId = await importEntry(feedA, "de-strasse", {
    title: "Über die Straße",
    content: "<p>Ein Weg über die Straße und über die Brücke.</p>",
    publishedSec: nowSec - 15 * day,
    tags: ["de"],
  });
  const esId = await importEntry(feedA, "es-espana", {
    title: "Análisis de España",
    content: "<p>Estudio sobre España y análisis de datos.</p>",
    publishedSec: nowSec - 14 * day,
    tags: ["es"],
  });
  for (const [query, expectedId] of [
    ["cafe", frId],
    ["strasse", deId],
    ["espana", esId],
    ["analisis", esId],
    ["analis", esId],
    ["postgrsql", coreId],
  ] as Array<[string, number]>) {
    const result = await search([query, "--pool", "150"]);
    assert.ok(
      result.results.length > 0,
      `expected results for Western query ${query}`,
    );
    assert.equal(
      result.results[0]!.id,
      expectedId,
      `Western query ${query} should rank expected entry first`,
    );
  }
  t.diagnostic("scenario 4 ok: diacritics/prefix/fuzzy recalled");

  // Scenario 5 — Mixed Chinese/English code-switching.
  const mixRagId = await importEntry(feedA, "mix-rag", {
    title: "RAG检索优化",
    content: "<p>RAG检索优化实战与向量召回。</p>",
    publishedSec: nowSec - 13 * day,
    tags: ["mix"],
  });
  const mixMcpId = await importEntry(feedA, "mix-mcp", {
    title: "MCP协议实战",
    content: "<p>MCP协议实战：工具调用与上下文协议。</p>",
    publishedSec: nowSec - 12 * day,
    tags: ["mix"],
  });
  const mixClaudeId = await importEntry(feedA, "mix-claude", {
    title: "Claude3.5工具调用",
    content: "<p>Claude3.5工具调用与多步推理。</p>",
    publishedSec: nowSec - 11 * day,
    tags: ["mix"],
  });
  for (const [query, expectedId] of [
    ["MCP协议", mixMcpId],
    ["RAG 检索", mixRagId],
    ["MCP", mixMcpId],
    ["Claude3.5工具调用", mixClaudeId],
  ] as Array<[string, number]>) {
    const result = await search([query, "--pool", "150"]);
    assert.ok(
      result.results.some((entry) => entry.id === expectedId),
      `mixed query ${query} should hit entry ${expectedId}`,
    );
    assert.equal(
      result.results[0]!.id,
      expectedId,
      `mixed query ${query} should rank expected entry first`,
    );
  }
  t.diagnostic("scenario 5 ok: code-switching queries hit");

  // Scenario 6 — Multi-query RRF fusion.
  const rrfBothId = await importEntry(feedA, "rrf-both", {
    title: "MCP and Model Context Protocol",
    content: "<p>Combining MCP with Model Context Protocol workflows.</p>",
    publishedSec: nowSec - 10 * day,
    tags: ["rrf"],
  });
  const rrfMcpId = await importEntry(feedA, "rrf-mcp", {
    title: "MCP Server Notes",
    content: "<p>MCP server tips only.</p>",
    publishedSec: nowSec - 9 * day,
    tags: ["rrf"],
  });
  const rrfProtocolId = await importEntry(feedA, "rrf-protocol", {
    title: "Model Context Protocol Guide",
    content: "<p>Model Context Protocol details only.</p>",
    publishedSec: nowSec - 8 * day,
    tags: ["rrf"],
  });
  const fused = await search(
    ["-q", "MCP", "-q", "Model Context Protocol", "--pool", "150"],
  );
  const fusedIds = fused.results.map((entry) => entry.id);
  assert.equal(new Set(fusedIds).size, fusedIds.length, "results must not contain duplicate IDs");
  assert.equal(fused.results[0]!.id, rrfBothId);
  assert.ok(fusedIds.includes(rrfMcpId) && fusedIds.includes(rrfProtocolId));
  t.diagnostic("scenario 6 ok: RRF fusion deduped and boosted dual-hit");

  // Scenario 7 — Composite filters and transparent coverage truncation.
  const filterIds: Record<string, number> = {};
  filterIds["f1"] = await importEntry(feedB, "filter-alpha", {
    title: "Filtered Topic Alpha",
    content: "<p>filteredtopic alpha starred content</p>",
    publishedSec: nowSec - 2 * day,
    tags: ["filtertag"],
    starred: true,
  });
  filterIds["f2"] = await importEntry(feedB, "filter-beta", {
    title: "Filtered Topic Beta",
    content: "<p>filteredtopic beta starred content</p>",
    publishedSec: nowSec - 5 * day,
    tags: ["filtertag"],
    starred: true,
  });
  filterIds["f3"] = await importEntry(feedB, "filter-gamma", {
    title: "Filtered Topic Gamma",
    content: "<p>filteredtopic gamma starred content</p>",
    publishedSec: nowSec - day,
    tags: ["filtertag"],
    starred: true,
  });
  filterIds["unstar"] = await importEntry(feedB, "filter-unstarred", {
    title: "Filtered Topic Unstarred",
    content: "<p>filteredtopic unstarred content</p>",
    publishedSec: nowSec - 3 * day,
    tags: ["filtertag"],
    starred: false,
  });
  filterIds["read"] = await importEntry(feedB, "filter-read", {
    title: "Filtered Topic Read",
    content: "<p>filteredtopic read content</p>",
    publishedSec: nowSec - 3 * day,
    tags: ["filtertag"],
    status: "read",
    starred: true,
  });
  filterIds["old"] = await importEntry(feedB, "filter-old", {
    title: "Filtered Topic Old",
    content: "<p>filteredtopic old content</p>",
    publishedSec: nowSec - 30 * day,
    tags: ["filtertag"],
    starred: true,
  });
  filterIds["notag"] = await importEntry(feedB, "filter-notag", {
    title: "Filtered Topic NoTag",
    content: "<p>filteredtopic no tag content</p>",
    publishedSec: nowSec - 3 * day,
    tags: ["othertag"],
    starred: true,
  });
  filterIds["otherfeed"] = await importEntry(feedA, "filter-otherfeed", {
    title: "Filtered Topic OtherFeed",
    content: "<p>filteredtopic other feed content</p>",
    publishedSec: nowSec - 3 * day,
    tags: ["filtertag"],
    starred: true,
  });

  const filterArgs = [
    "filteredtopic",
    "--feed",
    String(feedB),
    "--category",
    String(catB.id),
    "--status",
    "unread",
    "--starred",
    "--tags",
    "filtertag",
    "--published-after",
    String(nowSec - 10 * day),
    "--pool",
    "10",
  ];
  const filteredAll = await search(filterArgs);
  const filteredAllIds = filteredAll.results.map((entry) => entry.id).sort((a, b) => Number(a) - Number(b));
  const expectedFilteredIds = [filterIds["f1"]!, filterIds["f2"]!, filterIds["f3"]!].sort(
    (a, b) => a - b,
  );
  assert.deepEqual(filteredAllIds, expectedFilteredIds, "filters must exclude non-matching entries");
  assert.equal(filteredAll.coverage.truncated, false);

  const truncated = await search([
    "filteredtopic",
    "--feed",
    String(feedB),
    "--category",
    String(catB.id),
    "--status",
    "unread",
    "--starred",
    "--tags",
    "filtertag",
    "--published-after",
    String(nowSec - 10 * day),
    "--pool",
    "2",
  ]);
  assert.equal(truncated.coverage.pool_limit, 2);
  assert.equal(truncated.coverage.scanned_entries, 2);
  assert.equal(truncated.coverage.truncated, true);
  const oldestMs = Date.parse(truncated.coverage.oldest_published_at ?? "");
  const newestMs = Date.parse(truncated.coverage.newest_published_at ?? "");
  assert.equal(oldestMs, (nowSec - 2 * day) * 1000);
  assert.equal(newestMs, (nowSec - day) * 1000);
  assert.equal(truncated.coverage.oldest_published_ts, Math.floor(oldestMs / 1000));
  assert.equal(truncated.coverage.newest_published_ts, Math.floor(newestMs / 1000));
  assert.deepEqual(truncated.coverage.next, {
    published_before: Math.floor(oldestMs / 1000),
  });
  t.diagnostic(
    `scenario 7 ok: scanned=${truncated.coverage.scanned_entries}/${truncated.coverage.server_total} truncated=${String(truncated.coverage.truncated)}`,
  );

  // Scenario 8 — Agent search -> read loop and output forms.
  const compactResult = await cli([
    "--json",
    "--compact",
    "entries",
    "search",
    "filteredtopic",
    "--mode",
    "scan",
    "--pool",
    "50",
    "--limit",
    "5",
  ]);
  assert.equal(compactResult.code, 0, describeResult(compactResult, "search compact"));
  assertNoSecrets(compactResult.stdout, "compact output");
  assert.equal(compactResult.stdout.trim().split("\n").length, 1);
  const compact = parseJson<SearchEnvelope>(compactResult, "compact");
  for (const result of compact.results) {
    assert.equal("content" in result, false, "default search result must omit content");
    const snippetText = (result.snippets as string[]).join(" ");
    assert.ok(!snippetText.includes("<"));
    assert.ok(!snippetText.includes("http://") && !snippetText.includes("https://"));
  }
  const allEntriesJson = await ok([
    "--json",
    "entries",
    "list",
    "--feed",
    String(feedB),
    "--limit",
    "100",
  ]);
  assert.ok(
    compactResult.stdout.length < allEntriesJson.stdout.length,
    "compact search response should be smaller than full entries list",
  );

  const ndjsonResult = await ok([
    "entries",
    "search",
    "filteredtopic",
    "--mode",
    "scan",
    "--ndjson",
  ]);
  assertNoSecrets(ndjsonResult.stdout, "ndjson output");
  const ndjsonLines = ndjsonResult.stdout.trim().split("\n").filter(Boolean);
  assert.ok(ndjsonLines.length > 0);
  for (const line of ndjsonLines) {
    const lineObj = parseJson<Record<string, unknown>>(
      { code: 0, signal: null, stdout: line, stderr: "" },
      "ndjson line",
    );
    assert.equal(typeof lineObj.id, "number");
  }

  const withContent = await search([
    "filteredtopic",
    "--mode",
    "scan",
    "--limit",
    "1",
    "--with-content",
  ]);
  assert.equal(withContent.results.length, 1);
  const contentText = String(withContent.results[0]!.content ?? "");
  assert.ok(contentText.length > 0);
  assert.ok(!contentText.includes("<p>"), "with-content should convert HTML to Markdown");

  const firstId = withContent.results[0]!.id;
  const detail = await json<Record<string, unknown>>([
    "entries",
    "get",
    String(firstId),
    "--json",
  ]);
  assert.equal(detail.id, firstId);
  assert.equal(typeof detail.title, "string");
  assert.equal(typeof detail.content, "string");
  t.diagnostic(`scenario 8 ok: compact<list (${compactResult.stdout.length}<${allEntriesJson.stdout.length})`);

  // Scenario 9 — Error validation and read-only smoke safety.
  for (const badArgs of [
    ["--json", "entries", "search"],
    ["--json", "entries", "search", "test", "--mode", "bogus"],
    ["--json", "entries", "search", "test", "--pool", "0"],
    ["--json", "entries", "search", "test", "--fields", "unknown_col"],
  ]) {
    const message = await jsonError(badArgs, 2);
    assert.ok(message.length > 0);
  }
  const beforeSmoke = await json<{ total: number }>([
    "entries",
    "list",
    "--limit",
    "1",
    "--with-total",
    "--json",
  ]);
  const smoke = await ok([
    "--json",
    "entries",
    "search",
    "filteredtopic",
    "--mode",
    "scan",
    "--pool",
    "5",
    "--limit",
    "2",
  ]);
  assertNoSecrets(smoke.stdout, "read-only smoke output");
  const smokeParsed = parseJson<SearchEnvelope>(smoke, "read-only smoke");
  assert.ok(smokeParsed.results.length > 0);
  const afterSmoke = await json<{ total: number }>([
    "entries",
    "list",
    "--limit",
    "1",
    "--with-total",
    "--json",
  ]);
  assert.equal(afterSmoke.total, beforeSmoke.total, "entries search must not mutate entries");
  t.diagnostic("scenario 9 ok: validation exit 2 and read-only smoke clean");

  // Scenario 10 — Same-second entries and strict published_before continuation.
  const sameBase = nowSec - 40 * day;
  const sameOldId = await importEntry(feedB, "samesec-old", {
    title: "samesec older",
    content: "<p>samesec older content</p>",
    publishedSec: sameBase - 1,
    tags: ["samesec"],
  });
  const sameOneId = await importEntry(feedB, "samesec-one", {
    title: "samesec one",
    content: "<p>samesec one content</p>",
    publishedSec: sameBase,
    tags: ["samesec"],
  });
  const sameTwoId = await importEntry(feedB, "samesec-two", {
    title: "samesec two",
    content: "<p>samesec two content</p>",
    publishedSec: sameBase,
    tags: ["samesec"],
  });
  const sameNewId = await importEntry(feedB, "samesec-new", {
    title: "samesec newer",
    content: "<p>samesec newer content</p>",
    publishedSec: sameBase + 1,
    tags: ["samesec"],
  });
  const sameFirst = await search([
    "samesec",
    "--tags",
    "samesec",
    "--pool",
    "3",
    "--limit",
    "10",
  ]);
  const firstIds = sameFirst.results.map((entry) => Number(entry.id));
  assert.equal(sameFirst.coverage.truncated, true);
  assert.equal(sameFirst.coverage.oldest_published_ts, sameBase);
  assert.equal(sameFirst.coverage.newest_published_ts, sameBase + 1);
  assert.ok(firstIds.includes(sameOneId) && firstIds.includes(sameTwoId), "same-second entries must both be present in the window");
  assert.ok(firstIds.includes(sameNewId));
  assert.deepEqual(sameFirst.coverage.next, { published_before: sameBase });
  const sameSecond = await search([
    "samesec",
    "--tags",
    "samesec",
    "--pool",
    "10",
    "--limit",
    "10",
    "--published-before",
    String(sameFirst.coverage.next!.published_before),
  ]);
  const secondIds = sameSecond.results.map((entry) => Number(entry.id));
  assert.deepEqual(secondIds, [sameOldId], "published_before is strict '<' on Miniflux 2.3.x");
  const union = new Set([...firstIds, ...secondIds]);
  assert.deepEqual(union, new Set([sameOldId, sameOneId, sameTwoId, sameNewId]));
  t.diagnostic("scenario 10 ok: same-second window and strict published_before continuation");
});
