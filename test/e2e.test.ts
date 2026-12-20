/** Full end-to-end acceptance test against a real, disposable Miniflux instance.
 *
 * Required environment:
 *   MINIFLUX_E2E_URL       Miniflux base URL
 *   MINIFLUX_E2E_API_KEY   Admin API key
 *
 * The test also starts a local HTTP fixture and expects the Miniflux server
 * to be able to reach MINIFLUX_E2E_FEED_URL_HOST (defaults to FEED_LISTEN_HOST)
 * on the fixture port. For the bundled Docker stack, set both host variables
 * to the Docker network gateway IP and enable FETCHER_ALLOW_PRIVATE_NETWORKS=1.
 *
 * Optional:
 *   MINIFLUX_E2E_FEED_LISTEN_HOST   interface the fixture server binds to (default 127.0.0.1)
 *   MINIFLUX_E2E_FEED_URL_HOST      host Miniflux uses to reach the fixture (default LISTEN_HOST)
 *   MINIFLUX_E2E_BIN                installed CLI executable (default node dist/bin.js)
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

function rssDocument(origin: string, title: string, items: Array<{ slug: string; title: string; minutesAgo: number }>): string {
  const itemXml = items
    .map((item) => {
      const pubDate = new Date(Date.now() - item.minutesAgo * 60_000).toUTCString();
      return (
        `<item>` +
        `<title>${xmlEscape(item.title)}</title>` +
        `<link>${origin}/article/${item.slug}</link>` +
        `<guid isPermaLink="false">${xmlEscape(item.slug)}-${item.minutesAgo}</guid>` +
        `<pubDate>${pubDate}</pubDate>` +
        `<description><![CDATA[<p>Body for ${xmlEscape(item.title)} <strong>bold</strong></p>]]></description>` +
        `</item>`
      );
    })
    .join("");
  return (
    `<?xml version="1.0" encoding="UTF-8"?>` +
    `<rss version="2.0"><channel>` +
    `<title>${xmlEscape(title)}</title>` +
    `<link>${origin}/site</link>` +
    `<description>${xmlEscape(title)} description</description>` +
    `<image><url>${origin}/favicon.ico</url><title>${xmlEscape(title)}</title><link>${origin}/site</link></image>` +
    itemXml +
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
    const parsed = new URL(req.url ?? "/", origin);
    const pathname = parsed.pathname;

    if (pathname === "/feed.xml") {
      res.writeHead(200, { "content-type": "application/rss+xml; charset=utf-8" });
      res.end(
        rssDocument(origin, "E2E Feed", [
          { slug: "one", title: "First E2E Entry", minutesAgo: 0 },
          { slug: "two", title: "Second E2E Entry", minutesAgo: 2 },
          { slug: "three", title: "Third E2E Entry", minutesAgo: 4 },
        ]),
      );
      return;
    }
    if (pathname === "/feed2.xml") {
      res.writeHead(200, { "content-type": "application/rss+xml; charset=utf-8" });
      res.end(
        rssDocument(origin, "E2E Imported Feed", [
          { slug: "imported-one", title: "Imported E2E Entry", minutesAgo: 1 },
        ]),
      );
      return;
    }
    if (pathname === "/discover") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(
        `<html><head><title>E2E Discover Site</title>` +
          `<link rel="alternate" type="application/rss+xml" title="E2E Feed" href="${origin}/feed.xml">` +
          `</head><body><p>fixture</p></body></html>`,
      );
      return;
    }
    if (pathname.startsWith("/article/")) {
      const slug = pathname.slice("/article/".length);
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(
        `<html><head><title>Article ${xmlEscape(slug)}</title></head>` +
          `<body><article><h1>Original article ${xmlEscape(slug)}</h1>` +
          `<p>Original article body for ${xmlEscape(slug)}.</p></article></body></html>`,
      );
      return;
    }
    if (pathname === "/favicon.ico") {
      res.writeHead(200, { "content-type": "image/png" });
      res.end(png);
      return;
    }
    if (pathname.startsWith("/redirect")) {
      res.writeHead(302, { location: `${origin}/feed.xml` });
      res.end();
      return;
    }
    res.writeHead(404, { "content-type": "text/plain" });
    res.end("not found");
  });
  server.listen(0, FEED_LISTEN_HOST);
  await once(server, "listening");
  const address = server.address() as AddressInfo;
  port = address.port;
  return {
    server,
    port,
    baseUrl: `http://${FEED_URL_HOST}:${port}`,
  };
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

test("Miniflux CLI real-instance E2E acceptance", { skip: SKIP }, async (t) => {
  assert.ok(E2E_URL);
  assert.ok(E2E_API_KEY);

  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "miniflux-e2e-"));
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

  const feedUrl = `${fixture.baseUrl}/feed.xml`;
  const feed2Url = `${fixture.baseUrl}/feed2.xml`;
  const discoverUrl = `${fixture.baseUrl}/discover`;

  let feedId = 0;
  let importedFeedId = 0;
  let categoryId = 0;
  let generatedKeyId = 0;
  let generatedUserId = 0;
  let promptUserId = 0;
  const createdFeedIds: number[] = [];
  const createdUserIds: number[] = [];
  const createdKeyIds: number[] = [];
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

  async function jsonError(
    args: string[],
    expectedCode: number,
    opts: RunOptions = {},
  ): Promise<string> {
    const result = await cli(args, opts);
    assert.equal(
      result.code,
      expectedCode,
      describeResult(result, `expected exit ${expectedCode}: ${args.join(" ")}`),
    );
    const parsed = parseJson<Record<string, unknown>>(result, args.join(" "));
    assert.equal(typeof parsed.error_message, "string");
    return String(parsed.error_message);
  }

  function assertNoSecrets(value: unknown, secrets: string[], label: string): void {
    const text = typeof value === "string" ? value : JSON.stringify(value);
    for (const secret of secrets) {
      assert.ok(!text.includes(secret), `${label} must not contain secret material`);
    }
  }

  async function waitForFeedEntries(id: number): Promise<Record<string, unknown>[]> {
    for (let attempt = 0; attempt < 30; attempt++) {
      const entries = await json<Record<string, unknown>[]>([
        "entries",
        "list",
        "--feed",
        String(id),
        "--limit",
        "20",
        "--json",
      ]);
      if (entries.length > 0) return entries;
      if (attempt === 0 || attempt === 5) {
        await ok(["feeds", "refresh", String(id), "--force", "--json"]);
      }
      // Real Miniflux may fetch asynchronously; poll the observable API state.
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    assert.fail(`no entries appeared for feed ${id}`);
  }

  t.after(async () => {
    const cleanupId = async (args: string[]): Promise<void> => {
      try {
        await cli(args, { timeoutMs: 10_000 });
      } catch {
        // Best-effort cleanup against the disposable test instance.
      }
    };
    for (const id of createdKeyIds) await cleanupId(["api-keys", "delete", String(id), "--force", "--json"]);
    for (const id of createdUserIds) await cleanupId(["users", "delete", String(id), "--force", "--json"]);
    for (const id of createdFeedIds) await cleanupId(["feeds", "delete", String(id), "--force", "--json"]);
    for (const id of createdCategoryIds) await cleanupId(["categories", "delete", String(id), "--force", "--json"]);
    fixture.server.closeAllConnections?.();
    await new Promise<void>((resolve) => fixture.server.close(() => resolve()));
    await fs.rm(tmpRoot, { recursive: true, force: true });
  });

  // 1. Help, health, version, me, integrations

  const help = await ok(["--help"]);
  assert.match(help.stdout, /Usage:/);
  assert.match(help.stdout, /feeds/);
  assert.match(help.stdout, /entries/);
  const cliVersion = await ok(["--version"]);
  assert.match(cliVersion.stdout, /0\.1\.0/);

  const health = await json<{ status: string; url: string }>(["health", "--json"]);
  assert.equal(health.status, "healthy");
  assert.equal(health.url, E2E_URL);

  const version = await json<Record<string, unknown>>(["version", "--json"]);
  assert.equal(typeof version.version, "string");
  assert.match(String(version.version), /^\d+\.\d+\.\d+/);

  const me = await json<Record<string, unknown>>(["me", "--json"]);
  assert.equal(typeof me.id, "number");
  assert.equal(me.username, "admin");
  assert.ok(!("password" in me) || me.password === "[REDACTED]");

  const integrations = await json<Record<string, unknown>>(["integrations", "--json"]);
  assert.equal(typeof integrations, "object");
  assert.ok(integrations !== null);
  t.diagnostic("basic info and health passed");

  // 2. Config resolution, save, legacy file compatibility

  const savedConfigPath = path.join(tmpRoot, "saved-config.json");
  const saved = await json<{ path: string }>([
    "config",
    "save",
    savedConfigPath,
    "--url",
    E2E_URL,
    "--json",
  ]);
  assert.equal(saved.path, savedConfigPath);
  const savedText = await fs.readFile(savedConfigPath, "utf8");
  assert.deepEqual(JSON.parse(savedText), { url: E2E_URL });
  assert.ok(!savedText.includes(E2E_API_KEY));
  if (process.platform !== "win32") {
    const stat = await fs.stat(savedConfigPath);
    assert.equal(stat.mode & 0o777, 0o600);
  }

  const showEnv = await json<Record<string, unknown>>(["config", "show", "--json"]);
  assert.equal(showEnv.url, E2E_URL);
  assert.equal(showEnv.api_key_set, true);
  assert.equal(showEnv.json_output, true);
  assert.equal(showEnv.config_file, null);

  const showFile = await json<Record<string, unknown>>([
    "config",
    "show",
    "--json",
    "--config",
    savedConfigPath,
  ], { env: { MINIFLUX_URL: undefined, MINIFLUX_API_KEY: undefined } });
  assert.equal(showFile.url, E2E_URL);
  assert.equal(showFile.api_key_set, false);
  assert.equal(showFile.config_file, savedConfigPath);

  const legacyConfigPath = path.join(tmpRoot, "legacy-config.json");
  await fs.writeFile(
    legacyConfigPath,
    JSON.stringify({ url: E2E_URL, api_key: E2E_API_KEY }),
    { mode: 0o600 },
  );
  const legacyMe = await json<Record<string, unknown>>([
    "--config",
    legacyConfigPath,
    "--json",
    "me",
  ], { env: { MINIFLUX_URL: undefined, MINIFLUX_API_KEY: undefined } });
  assert.equal(legacyMe.username, "admin");

  const rejectedSavePath = path.join(tmpRoot, "rejected-config.json");
  const saveErr = await jsonError(
    ["config", "save", rejectedSavePath, "--url", E2E_URL, "--api-key", "should-not-write", "--json"],
    2,
  );
  assert.match(saveErr, /MINIFLUX_API_KEY/);
  await assert.rejects(fs.access(rejectedSavePath));
  t.diagnostic("configuration and legacy config file passed");

  // 3. Categories

  const categoryTitle = `E2E Category ${runId}`;
  const createdCategory = await json<Record<string, unknown>>([
    "categories",
    "create",
    categoryTitle,
    "--json",
  ]);
  categoryId = Number(createdCategory.id);
  assert.ok(Number.isInteger(categoryId) && categoryId > 0);
  createdCategoryIds.push(categoryId);

  const categories = await json<Record<string, unknown>[]>(["categories", "list", "--json"]);
  assert.ok(categories.some((category) => category.id === categoryId));

  const renamedTitle = `${categoryTitle} Renamed`;
  const renamedCategory = await json<Record<string, unknown>>([
    "categories",
    "rename",
    String(categoryId),
    renamedTitle,
    "--json",
  ]);
  assert.equal(renamedCategory.title, renamedTitle);
  const categoriesAfterRename = await json<Record<string, unknown>[]>(["categories", "list", "--json"]);
  assert.ok(categoriesAfterRename.some((category) => category.id === categoryId && category.title === renamedTitle));
  t.diagnostic("categories create/list/rename passed");

  // 4. Feeds: add, refresh, get, list, update, refresh all

  const createdFeed = await json<Record<string, unknown>>(["feeds", "add", feedUrl, "--json"]);
  feedId = Number(createdFeed.feed_id);
  assert.ok(Number.isInteger(feedId) && feedId > 0);
  createdFeedIds.push(feedId);

  const feedAfterAdd = await json<Record<string, unknown>>(["feeds", "get", String(feedId), "--json"]);
  assert.equal(feedAfterAdd.title, "E2E Feed");
  assert.equal(feedAfterAdd.feed_url, feedUrl);

  const forcedRefresh = await json<Record<string, unknown>>([
    "feeds",
    "refresh",
    String(feedId),
    "--force",
    "--json",
  ]);
  assert.equal(typeof forcedRefresh, "object");

  const initialEntries = await waitForFeedEntries(feedId);
  assert.ok(initialEntries.length >= 3, `expected >=3 entries, got ${initialEntries.length}`);
  const entryByTitle = new Map<string, Record<string, unknown>>();
  for (const entry of initialEntries) entryByTitle.set(String(entry.title), entry);
  const firstEntry = entryByTitle.get("First E2E Entry");
  const secondEntry = entryByTitle.get("Second E2E Entry");
  const thirdEntry = entryByTitle.get("Third E2E Entry");
  assert.ok(firstEntry && secondEntry && thirdEntry, "expected fixture entries");
  const firstEntryId = Number(firstEntry.id);
  const secondEntryId = Number(secondEntry.id);
  const thirdEntryId = Number(thirdEntry.id);
  assert.ok([firstEntryId, secondEntryId, thirdEntryId].every((id) => Number.isInteger(id) && id > 0));

  const updatedFeed = await json<Record<string, unknown>>([
    "feeds",
    "update",
    String(feedId),
    "--title",
    "E2E Feed Renamed",
    "--category",
    String(categoryId),
    "--crawler",
    "--json",
  ]);
  assert.equal(typeof updatedFeed, "object");
  const feedAfterUpdate = await json<Record<string, unknown>>(["feeds", "get", String(feedId), "--json"]);
  assert.equal(feedAfterUpdate.title, "E2E Feed Renamed");
  assert.equal(feedAfterUpdate.crawler, true);
  const updatedCategory = feedAfterUpdate.category as Record<string, unknown> | null;
  assert.equal(updatedCategory?.id, categoryId);

  await ok(["feeds", "update", String(feedId), "--title", "E2E Feed Final", "--no-crawler", "--json"]);
  const feedAfterDisableCrawler = await json<Record<string, unknown>>(["feeds", "get", String(feedId), "--json"]);
  assert.equal(feedAfterDisableCrawler.title, "E2E Feed Final");
  assert.equal(feedAfterDisableCrawler.crawler, false);

  const feeds = await json<Record<string, unknown>[]>(["feeds", "list", "--json"]);
  assert.ok(feeds.some((feed) => feed.id === feedId));
  const categoryFeeds = await json<Record<string, unknown>[]>([
    "feeds",
    "list",
    "--category",
    String(categoryId),
    "--json",
  ]);
  assert.ok(categoryFeeds.some((feed) => feed.id === feedId));

  await ok(["categories", "refresh", String(categoryId), "--json"]);
  const refreshAll = await json<Record<string, unknown>>(["feeds", "refresh", "--all", "--json"]);
  assert.equal(typeof refreshAll, "object");
  t.diagnostic("feeds lifecycle, list filters, category refresh, refresh all passed");

  // 5. Entries: list, filters, ids, get, fetch-content, star, mark, update, save

  const metadataList = await json<Record<string, unknown>>([
    "entries",
    "list",
    "--feed",
    String(feedId),
    "--limit",
    "2",
    "--offset",
    "0",
    "--metadata-only",
    "--with-total",
    "--order",
    "id",
    "--direction",
    "asc",
    "--json",
  ]);
  assert.ok(Number(metadataList.total) >= 3);
  assert.equal(metadataList.limit, 2);
  assert.equal(metadataList.offset, 0);
  const metadataEntries = metadataList.entries as Record<string, unknown>[];
  assert.equal(metadataEntries.length, 2);
  for (const entry of metadataEntries) {
    assert.ok(!("content" in entry), "metadata-only must omit content");
    assert.ok(!("attachments" in entry), "metadata-only must omit attachments");
    const feed = entry.feed as Record<string, unknown>;
    assert.deepEqual(Object.keys(feed).sort(), ["id", "title"]);
  }

  const fullList = await json<Record<string, unknown>[]>([
    "entries",
    "list",
    "--feed",
    String(feedId),
    "--limit",
    "20",
    "--order",
    "id",
    "--direction",
    "asc",
    "--json",
  ]);
  const sortedIds = fullList.map((entry) => Number(entry.id));
  assert.deepEqual(sortedIds, [...sortedIds].sort((a, b) => a - b));
  const descList = await json<Record<string, unknown>[]>([
    "entries",
    "list",
    "--feed",
    String(feedId),
    "--limit",
    "20",
    "--order",
    "id",
    "--direction",
    "desc",
    "--json",
  ]);
  const descIds = descList.map((entry) => Number(entry.id));
  assert.deepEqual(descIds, [...descIds].sort((a, b) => b - a));

  const paged = await json<Record<string, unknown>>([
    "entries",
    "list",
    "--feed",
    String(feedId),
    "--limit",
    "1",
    "--offset",
    "1",
    "--order",
    "id",
    "--direction",
    "asc",
    "--with-total",
    "--json",
  ]);
  assert.equal((paged.entries as unknown[]).length, 1);
  assert.equal(Number((paged.entries as Record<string, unknown>[])[0]?.id), sortedIds[1]);

  const unreadList = await json<Record<string, unknown>[]>([
    "entries",
    "list",
    "--feed",
    String(feedId),
    "--status",
    "unread",
    "--limit",
    "20",
    "--json",
  ]);
  assert.ok(unreadList.length >= 3);
  assert.ok(unreadList.every((entry) => entry.status === "unread"));

  const multiStatusList = await json<Record<string, unknown>[]>([
    "entries",
    "list",
    "--feed",
    String(feedId),
    "--status",
    "unread",
    "--status",
    "read",
    "--limit",
    "20",
    "--json",
  ]);
  assert.ok(multiStatusList.length >= 3);

  const afterBoundary = sortedIds[0] as number;
  const afterList = await json<Record<string, unknown>[]>([
    "entries",
    "list",
    "--feed",
    String(feedId),
    "--after-entry-id",
    String(afterBoundary),
    "--limit",
    "20",
    "--json",
  ]);
  assert.ok(afterList.length > 0);
  assert.ok(afterList.every((entry) => Number(entry.id) > afterBoundary));

  const beforeBoundary = sortedIds[sortedIds.length - 1] as number;
  const beforeList = await json<Record<string, unknown>[]>([
    "entries",
    "list",
    "--feed",
    String(feedId),
    "--before-entry-id",
    String(beforeBoundary),
    "--limit",
    "20",
    "--json",
  ]);
  assert.ok(beforeList.length > 0);
  assert.ok(beforeList.every((entry) => Number(entry.id) < beforeBoundary));

  const nowSec = Math.floor(Date.now() / 1000);
  const publishedList = await json<Record<string, unknown>[]>([
    "entries",
    "list",
    "--feed",
    String(feedId),
    "--published-after",
    String(nowSec - 86_400),
    "--published-before",
    String(nowSec + 86_400),
    "--limit",
    "20",
    "--json",
  ]);
  assert.ok(publishedList.length >= 3);
  const futureList = await json<Record<string, unknown>[]>([
    "entries",
    "list",
    "--feed",
    String(feedId),
    "--published-after",
    String(nowSec + 86_400),
    "--limit",
    "20",
    "--json",
  ]);
  assert.equal(futureList.length, 0);

  const searchList = await json<Record<string, unknown>[]>([
    "entries",
    "list",
    "--feed",
    String(feedId),
    "--search",
    "First",
    "--limit",
    "20",
    "--json",
  ]);
  assert.ok(searchList.some((entry) => Number(entry.id) === firstEntryId));

  const entryIdsResult = await json<unknown>([
    "entries",
    "ids",
    "--status",
    "unread",
    "--limit",
    "100",
    "--json",
  ]);
  const extractedIds = Array.isArray(entryIdsResult)
    ? entryIdsResult.map(Number)
    : Array.isArray((entryIdsResult as Record<string, unknown>)?.entry_ids)
      ? ((entryIdsResult as Record<string, unknown>).entry_ids as unknown[]).map(Number)
      : [];
  assert.ok(extractedIds.includes(firstEntryId), "entries ids must include known unread entry");

  const singleEntry = await json<Record<string, unknown>>(["entries", "get", String(firstEntryId), "--json"]);
  assert.equal(Number(singleEntry.id), firstEntryId);
  assert.equal(singleEntry.title, "First E2E Entry");

  const fetchedEntry = await json<Record<string, unknown>>([
    "entries",
    "get",
    String(firstEntryId),
    "--fetch-content",
    "--json",
  ]);
  assert.match(String(fetchedEntry.original_content ?? ""), /Original article body for one/);

  await ok(["entries", "star", String(firstEntryId), "--json"]);
  const starredList = await json<Record<string, unknown>[]>([
    "entries",
    "list",
    "--feed",
    String(feedId),
    "--starred",
    "--limit",
    "20",
    "--json",
  ]);
  assert.ok(starredList.some((entry) => Number(entry.id) === firstEntryId));
  const starredIdsResult = await json<unknown>(["entries", "ids", "--starred", "--json"]);
  const starredIds = Array.isArray(starredIdsResult)
    ? starredIdsResult.map(Number)
    : Array.isArray((starredIdsResult as Record<string, unknown>)?.entry_ids)
      ? ((starredIdsResult as Record<string, unknown>).entry_ids as unknown[]).map(Number)
      : [];
  assert.ok(starredIds.includes(firstEntryId));
  await ok(["entries", "star", String(firstEntryId), "--json"]);

  const markRead = await json<Record<string, unknown>>([
    "entries",
    "mark",
    String(secondEntryId),
    String(thirdEntryId),
    "--status",
    "read",
    "--json",
  ]);
  assert.equal(typeof markRead, "object");
  const readList = await json<Record<string, unknown>[]>([
    "entries",
    "list",
    "--feed",
    String(feedId),
    "--status",
    "read",
    "--limit",
    "20",
    "--json",
  ]);
  assert.ok(readList.some((entry) => Number(entry.id) === secondEntryId));
  assert.ok(readList.some((entry) => Number(entry.id) === thirdEntryId));

  await ok([
    "entries",
    "mark",
    String(secondEntryId),
    String(thirdEntryId),
    "--status",
    "unread",
    "--json",
  ]);

  const updatedEntry = await json<Record<string, unknown>>([
    "entries",
    "update",
    String(thirdEntryId),
    "--title",
    "Updated E2E Title",
    "--content",
    "<p>Updated E2E content</p>",
    "--json",
  ]);
  assert.equal(typeof updatedEntry, "object");
  const updatedEntryGet = await json<Record<string, unknown>>([
    "entries",
    "get",
    String(thirdEntryId),
    "--json",
  ]);
  assert.equal(updatedEntryGet.title, "Updated E2E Title");
  assert.match(String(updatedEntryGet.content ?? ""), /Updated E2E content/);

  const saveResult = await cli(["entries", "save", String(firstEntryId), "--json"]);
  assert.ok(saveResult.code === 0 || saveResult.code === 1);
  const savePayload = parseJson<Record<string, unknown>>(saveResult, "entries save");
  if (saveResult.code === 1) {
    assert.equal(typeof savePayload.error_message, "string");
    assert.match(String(savePayload.error_message), /integration|not configured|no integration/i);
  }

  const removedErr = await jsonError(
    ["entries", "mark", String(thirdEntryId), "--status", "removed", "--json"],
    2,
  );
  assert.match(removedErr, /invalid choice/i);
  t.diagnostic("entries list/filter/ids/get/fetch-content/star/mark/update/save passed");

  // 6. Feed mark-read and category mark-read

  await ok(["entries", "mark", String(firstEntryId), String(secondEntryId), "--status", "unread", "--json"]);
  await ok(["feeds", "mark-read", String(feedId), "--json"]);
  const unreadAfterFeedMark = await json<Record<string, unknown>[]>([
    "entries",
    "list",
    "--feed",
    String(feedId),
    "--status",
    "unread",
    "--limit",
    "20",
    "--json",
  ]);
  assert.equal(unreadAfterFeedMark.length, 0);

  await ok(["entries", "mark", String(firstEntryId), String(secondEntryId), "--status", "unread", "--json"]);
  await ok(["categories", "mark-read", String(categoryId), "--json"]);
  const unreadAfterCategoryMark = await json<Record<string, unknown>[]>([
    "entries",
    "list",
    "--feed",
    String(feedId),
    "--status",
    "unread",
    "--limit",
    "20",
    "--json",
  ]);
  assert.equal(unreadAfterCategoryMark.length, 0);
  await ok(["entries", "mark", String(firstEntryId), String(secondEntryId), "--status", "unread", "--json"]);
  t.diagnostic("feed/category mark-read passed");

  // 7. Feed icon / icons (icon is fetched from local fixture favicon)

  const feedIcon = await json<Record<string, unknown>>(["feeds", "icon", String(feedId), "--json"]);
  assert.equal(typeof feedIcon, "object");
  assert.ok(feedIcon !== null);
  const iconId = feedIcon.id ?? feedIcon.icon_id;
  if (iconId !== undefined && iconId !== null) {
    const icon = await json<Record<string, unknown>>(["icons", String(iconId), "--json"]);
    assert.equal(typeof icon, "object");
  }
  t.diagnostic("feed icon endpoints passed");

  // 8. Discover

  const discovered = await json<Record<string, unknown>[]>(["discover", discoverUrl, "--json"]);
  assert.ok(Array.isArray(discovered));
  assert.ok(discovered.length > 0, "discover should find a feed");
  const discoveredText = JSON.stringify(discovered);
  assert.ok(discoveredText.includes("feed.xml"), "discover result should reference fixture feed");
  t.diagnostic("discover passed");

  // 9. Users

  const users = await json<Record<string, unknown>[]>(["users", "list", "--json"]);
  assert.ok(users.some((user) => user.username === "admin"));
  for (const user of users) {
    assert.ok(!("password" in user) || user.password === "[REDACTED]");
  }

  const userName = `e2e-user-${runId}`;
  const createdUser = await json<Record<string, unknown>>([
    "users",
    "create",
    userName,
    "E2E-password-123!",
    "--json",
  ]);
  generatedUserId = Number(createdUser.id);
  assert.ok(Number.isInteger(generatedUserId) && generatedUserId > 0);
  createdUserIds.push(generatedUserId);

  const userByName = await json<Record<string, unknown>>(["users", "get", userName, "--json"]);
  assert.equal(userByName.username, userName);
  const userById = await json<Record<string, unknown>>(["users", "get", String(generatedUserId), "--json"]);
  assert.equal(Number(userById.id), generatedUserId);

  const renamedUserName = `${userName}-renamed`;
  const updatedUser = await json<Record<string, unknown>>([
    "users",
    "update",
    String(generatedUserId),
    "--username",
    renamedUserName,
    "--timezone",
    "UTC",
    "--language",
    "en_US",
    "--theme",
    "light_serif",
    "--json",
  ]);
  assert.equal(updatedUser.username, renamedUserName);
  assert.equal(updatedUser.timezone, "UTC");
  assert.equal(updatedUser.language, "en_US");
  assert.equal(updatedUser.theme, "light_serif");
  assert.ok(!("password" in updatedUser) || updatedUser.password === "[REDACTED]");

  const otherUserMark = await cli(["users", "mark-read", String(generatedUserId), "--json"]);
  if (otherUserMark.code !== 0) {
    assert.equal(otherUserMark.code, 1, describeResult(otherUserMark, "mark other user read"));
    const markErr = parseJson<Record<string, unknown>>(otherUserMark, "mark other user read");
    assert.match(String(markErr.error_message), /HTTP 403/);
  }
  const selfMark = await json<Record<string, unknown>>(["users", "mark-read", String(me.id), "--json"]);
  assert.equal(typeof selfMark, "object");

  const deleteUserNoForce = await jsonError(["users", "delete", String(generatedUserId), "--json"], 2);
  assert.match(deleteUserNoForce, /--force/);
  const deleteUserNo = await cli(["users", "delete", String(generatedUserId)], { input: "n\n" });
  assert.equal(deleteUserNo.code, 1, describeResult(deleteUserNo, "declined user delete"));
  const stillThere = await json<Record<string, unknown>>(["users", "get", String(generatedUserId), "--json"]);
  assert.equal(Number(stillThere.id), generatedUserId);
  const deleteUserYes = await cli(["users", "delete", String(generatedUserId)], { input: "y\n" });
  assert.equal(deleteUserYes.code, 0, describeResult(deleteUserYes, "confirmed user delete"));
  createdUserIds.splice(createdUserIds.indexOf(generatedUserId), 1);
  const goneUser = await cli(["users", "get", String(generatedUserId), "--json"]);
  assert.equal(goneUser.code, 1);

  const promptUserName = `e2e-prompt-user-${runId}`;
  const prompted = await cli(["users", "create", promptUserName, "--json"], {
    input: "PromptPassword-123!\nPromptPassword-123!\n",
  });
  assert.equal(prompted.code, 0, describeResult(prompted, "interactive user create"));
  const promptedJson = parseJson<Record<string, unknown>>(prompted, "users create prompt");
  promptUserId = Number(promptedJson.id);
  createdUserIds.push(promptUserId);
  const mismatch = await cli(["users", "create", `${promptUserName}-mismatch`, "--json"], {
    input: "one-password\ntwo-password\n",
  });
  assert.equal(mismatch.code, 1, describeResult(mismatch, "mismatched interactive password"));
  const mismatchJson = parseJson<Record<string, unknown>>(mismatch, "mismatched prompt error");
  assert.equal(typeof mismatchJson.error_message, "string");
  t.diagnostic("users CRUD, mark-read, interactive prompts passed");

  // 10. API keys create/list/delete and secret redaction

  const keyDescription = `e2e-key-${runId}`;
  const createdKey = await json<Record<string, unknown>>([
    "api-keys",
    "create",
    "--description",
    keyDescription,
    "--json",
  ]);
  generatedKeyId = Number(createdKey.id);
  assert.ok(Number.isInteger(generatedKeyId) && generatedKeyId > 0);
  createdKeyIds.push(generatedKeyId);
  assert.equal(createdKey.token, "[REDACTED]");
  assertNoSecrets(createdKey, [E2E_API_KEY], "api-keys create");

  const keys = await json<Record<string, unknown>[]>(["api-keys", "list", "--json"]);
  assert.ok(keys.some((row) => Number(row.id) === generatedKeyId && row.description === keyDescription));
  assertNoSecrets(keys, [E2E_API_KEY], "api-keys list");

  const deletedKey = await json<Record<string, unknown>>([
    "api-keys",
    "delete",
    String(generatedKeyId),
    "--force",
    "--json",
  ]);
  assert.equal(typeof deletedKey, "object");
  createdKeyIds.splice(createdKeyIds.indexOf(generatedKeyId), 1);
  const keysAfterDelete = await json<Record<string, unknown>[]>(["api-keys", "list", "--json"]);
  assert.ok(!keysAfterDelete.some((row) => Number(row.id) === generatedKeyId));
  t.diagnostic("api-keys create/list/delete and redaction passed");

  // 11. Export / import OPML, counters

  const exportRaw = await ok(["export", "--json"]);
  assert.match(exportRaw.stdout, /<opml/i);
  assert.ok(exportRaw.stdout.includes("E2E Feed Final"));

  const exportPath = path.join(tmpRoot, "subscriptions.opml");
  const exportFile = await json<{ path: string }>(["export", "-o", exportPath, "--json"]);
  assert.equal(exportFile.path, exportPath);
  const exportedText = await fs.readFile(exportPath, "utf8");
  assert.match(exportedText, /<opml/i);
  assert.ok(exportedText.includes("E2E Feed Final"));

  const importPath = path.join(tmpRoot, "import.opml");
  const importOpml =
    `<?xml version="1.0" encoding="UTF-8"?>` +
    `<opml version="2.0"><head><title>E2E Import</title></head><body>` +
    `<outline text="E2E Imported Feed" title="E2E Imported Feed" type="rss" ` +
    `xmlUrl="${xmlEscape(feed2Url)}" htmlUrl="${xmlEscape(`${fixture.baseUrl}/site`)}"/>` +
    `</body></opml>`;
  await fs.writeFile(importPath, importOpml, "utf8");
  const imported = await json<Record<string, unknown>>(["import", importPath, "--json"]);
  assert.equal(typeof imported, "object");
  const feedsAfterImport = await json<Record<string, unknown>[]>(["feeds", "list", "--json"]);
  const importedFeed = feedsAfterImport.find((feed) => feed.feed_url === feed2Url);
  assert.ok(importedFeed, "import must create the OPML feed");
  importedFeedId = Number(importedFeed.id);
  createdFeedIds.push(importedFeedId);

  const counters = await json<Record<string, unknown>>(["counters", "--json"]);
  assert.equal(typeof counters, "object");
  const countersText = JSON.stringify(counters);
  assert.ok(countersText.includes(String(feedId)), "counters should include fixture feed");
  t.diagnostic("export/import OPML and counters passed");

  // 12. Error paths, redirect refusal, proxy-ignore, secret redaction

  const redirectErr = await jsonError(
    ["--url", `${fixture.baseUrl}/redirect`, "--json", "me"],
    1,
  );
  assert.match(redirectErr, /redirect/i);

  const invalidKey = "invalid-e2e-api-key-should-not-leak";
  const unauthorized = await jsonError(
    ["--api-key", invalidKey, "--json", "me"],
    1,
    { env: { MINIFLUX_API_KEY: undefined } },
  );
  assert.match(unauthorized, /HTTP 401/);
  assert.ok(!unauthorized.includes(invalidKey));

  const proxied = await json<Record<string, unknown>>(["me", "--json"], {
    env: {
      HTTP_PROXY: "http://127.0.0.1:9",
      HTTPS_PROXY: "http://127.0.0.1:9",
      ALL_PROXY: "http://127.0.0.1:9",
      http_proxy: "http://127.0.0.1:9",
      https_proxy: "http://127.0.0.1:9",
      all_proxy: "http://127.0.0.1:9",
    },
  });
  assert.equal(proxied.username, "admin");

  const missingErr = await jsonError(
    ["--config", path.join(tmpRoot, "missing.json"), "--json", "config", "show"],
    1,
    { env: { MINIFLUX_URL: undefined, MINIFLUX_API_KEY: undefined } },
  );
  assert.match(missingErr, /Config file not found/);

  const usageErr = await jsonError(["entries", "list", "--limit", "0", "--json"], 2);
  assert.match(usageErr, />= 1/);

  const unhealthy = await cli(["--url", `${fixture.baseUrl}/missing`, "--json", "health"]);
  assert.equal(unhealthy.code, 1, describeResult(unhealthy, "unhealthy server"));
  const unhealthyJson = parseJson<Record<string, unknown>>(unhealthy, "unhealthy health");
  assert.equal(unhealthyJson.status, "unhealthy");
  assert.equal(typeof unhealthyJson.reason, "string");
  assert.ok(String(unhealthyJson.reason).length > 0);
  t.diagnostic("error paths, redirect refusal, proxy-ignore, redaction passed");

  // 13. Destructive commands: force policy, interactive confirmation, flush history

  const deleteFeedNoForce = await jsonError(["feeds", "delete", String(feedId), "--json"], 2);
  assert.match(deleteFeedNoForce, /--force/);
  const deleteCatNoForce = await jsonError(["categories", "delete", String(categoryId), "--json"], 2);
  assert.match(deleteCatNoForce, /--force/);
  const deleteKeyNoForce = await jsonError(["api-keys", "delete", "1", "--json"], 2);
  assert.match(deleteKeyNoForce, /--force/);
  const flushNoForce = await jsonError(["flush-history", "--json"], 2);
  assert.match(flushNoForce, /--force/);

  const flush = await json<Record<string, unknown>>(["flush-history", "--force", "--json"]);
  assert.equal(typeof flush, "object");

  if (importedFeedId > 0) {
    const decline = await cli(["feeds", "delete", String(importedFeedId)], { input: "n\n" });
    assert.equal(decline.code, 1, describeResult(decline, "declined feed delete"));
    const stillFeed = await json<Record<string, unknown>>(["feeds", "get", String(importedFeedId), "--json"]);
    assert.equal(Number(stillFeed.id), importedFeedId);
    const confirm = await cli(["feeds", "delete", String(importedFeedId)], { input: "y\n" });
    assert.equal(confirm.code, 0, describeResult(confirm, "confirmed feed delete"));
    createdFeedIds.splice(createdFeedIds.indexOf(importedFeedId), 1);
  }

  const deletedFeed = await json<Record<string, unknown>>([
    "feeds",
    "delete",
    String(feedId),
    "--force",
    "--json",
  ]);
  assert.equal(typeof deletedFeed, "object");
  createdFeedIds.splice(createdFeedIds.indexOf(feedId), 1);
  const feedGone = await cli(["feeds", "get", String(feedId), "--json"]);
  assert.equal(feedGone.code, 1);

  const deletedCategory = await json<Record<string, unknown>>([
    "categories",
    "delete",
    String(categoryId),
    "--force",
    "--json",
  ]);
  assert.equal(typeof deletedCategory, "object");
  createdCategoryIds.splice(createdCategoryIds.indexOf(categoryId), 1);
  t.diagnostic("destructive policies, interactive confirmations, flush-history passed");
});
