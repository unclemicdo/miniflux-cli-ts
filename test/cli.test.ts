/**
 * End-to-end CLI tests: spawn the compiled bin as a subprocess against a local
 * mock Miniflux and assert exit codes, stdout/stderr contract, request paths,
 * bodies, headers and redaction. Legacy regression coverage.
 */
import assert from "node:assert/strict";
import type { ServerResponse } from "node:http";
import { access, mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { test, type TestContext } from "node:test";
import path from "node:path";

import { defaultConfigPath } from "../src/config.js";
import { VERSION } from "../src/version.js";
import {
  API_KEY,
  cliEnv,
  jsonOut,
  runCli,
  startMockMiniflux,
  tempDirs,
  type CliRun,
  type MockMiniflux,
  type RecordedRequest,
  type Responder,
  type TempDirs,
} from "./helpers.js";

interface Setup {
  mock: MockMiniflux;
  dirs: TempDirs;
  env: Record<string, string | undefined>;
}

async function setup(t: TestContext, respond?: Responder): Promise<Setup> {
  const mock = await startMockMiniflux(respond);
  const dirs = await tempDirs();
  t.after(() => Promise.all([mock.close(), dirs.cleanup()]));
  return { mock, dirs, env: cliEnv(mock.url, dirs) };
}

function json(req: RecordedRequest): Record<string, unknown> {
  return req.json as Record<string, unknown>;
}

function expectJsonError(run: CliRun, code: number, messageIncludes: string): void {
  assert.equal(run.code, code);
  assert.equal(run.stderr, "");
  const parsed = jsonOut(run) as Record<string, unknown>;
  assert.equal(typeof parsed.error_message, "string");
  assert.ok((parsed.error_message as string).includes(messageIncludes));
}

function expectTextError(run: CliRun, code: number, messageIncludes: string): void {
  assert.equal(run.code, code);
  assert.ok(run.stderr.startsWith("Error: "));
  assert.ok(run.stderr.includes(messageIncludes));
}

const OPML = "<?xml version='1.0'?><opml version='2.0'><body/></opml>";

// ---------------------------------------------------------------- basics

test("--help exits 0 and lists the main commands", async t => {
  const { env } = await setup(t);
  const run = await runCli(["--help"], env);
  assert.equal(run.code, 0);
  for (const command of [
    "feeds",
    "entries",
    "categories",
    "users",
    "discover",
    "export",
    "import",
    "counters",
    "config",
    "api-keys",
    "flush-history",
    "health",
    "integrations",
    "icons",
  ]) {
    assert.ok(run.stdout.includes(command), `help should mention ${command}`);
  }
  assert.ok(run.stdout.includes("default 30"));
  assert.ok(run.stdout.includes("default 0"));
});

test("no arguments prints help and exits 0", async t => {
  const { env } = await setup(t);
  const run = await runCli([], env);
  assert.equal(run.code, 0);
  assert.ok(run.stdout.includes("feeds"));
  assert.ok(run.stdout.includes("entries"));
});

test("--version prints the CLI version", async t => {
  const { env } = await setup(t);
  const run = await runCli(["--version"], env);
  assert.equal(run.code, 0);
  assert.ok(run.stdout.includes(VERSION));
});

test("repl is not available", async t => {
  const { env } = await setup(t);
  const plain = await runCli(["repl"], env);
  assert.equal(plain.code, 2);
  assert.ok(plain.stderr.startsWith("Error: "));

  const asJson = await runCli(["--json", "repl"], env);
  expectJsonError(asJson, 2, "repl");
});

test("--json is accepted before and after the command", async t => {
  const { env, mock } = await setup(t, (req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end("[]");
  });
  const before = await runCli(["--json", "feeds", "list"], env);
  assert.equal(before.code, 0);
  assert.deepEqual(jsonOut(before), []);

  const after = await runCli(["feeds", "list", "--json"], env);
  assert.equal(after.code, 0);
  assert.deepEqual(jsonOut(after), []);
  assert.equal(mock.to("/v1/feeds").length, 2);
});

// ---------------------------------------------------------------- health

test("health: healthy reports exit 0 in both modes", async t => {
  const { env } = await setup(t, (req, res) => {
    if (req.path === "/healthcheck") {
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("OK");
    }
  });
  const plain = await runCli(["health"], env);
  assert.equal(plain.code, 0);
  assert.ok(plain.stdout.includes("✓ Miniflux is healthy"));

  const asJson = await runCli(["--json", "health"], env);
  const parsed = jsonOut(asJson) as Record<string, unknown>;
  assert.equal(parsed.status, "healthy");

  const noAuthNeeded = await runCli(
    ["health", "--json"],
    { ...env, MINIFLUX_API_KEY: undefined, MINIFLUX_PASSWORD: "orphaned-password" },
  );
  assert.equal(noAuthNeeded.code, 0);
});

test("health: unhealthy exits 1 without an extra error line", async t => {
  const { env } = await setup(t, (req, res) => {
    if (req.path === "/healthcheck") {
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("nope");
    }
  });
  const plain = await runCli(["health"], env);
  assert.equal(plain.code, 1);
  assert.ok(plain.stdout.includes("✗ Miniflux is not responding"));
  assert.ok(plain.stdout.includes("unhealthy"));
  assert.equal(plain.stderr, "");

  const asJson = await runCli(["--json", "health"], env);
  const parsed = jsonOut(asJson) as Record<string, unknown>;
  assert.equal(parsed.status, "unhealthy");
  assert.equal(parsed.reason, "unexpected healthcheck body");
  assert.equal(asJson.code, 1);
  assert.equal(asJson.stderr, "");
});

test("health: HTTP failures include a reason", async t => {
  const { env } = await setup(t, (req, res) => {
    if (req.path === "/healthcheck") {
      res.writeHead(503, { "content-type": "text/plain" });
      res.end("no");
    }
  });
  const asJson = await runCli(["--json", "health"], env);
  assert.equal(asJson.code, 1);
  const parsed = jsonOut(asJson) as Record<string, unknown>;
  assert.equal(parsed.status, "unhealthy");
  assert.equal(parsed.reason, "HTTP 503");
});

// ---------------------------------------------------------------- JSON lists

test("feeds list --json emits raw untruncated fields and redacts secrets", async t => {
  const { env } = await setup(t, (req, res) => {
    if (req.path === "/v1/feeds") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify([
          {
            id: 1,
            title: "T".repeat(200),
            site_url: "http://s",
            checked_at: "2026-01-02T03:04:05.000Z",
            parsing_error_count: 0,
            feed_url: "https://example.com/feed.xml",
            username: "feed-user",
            proxy_url: "http://proxy-user:proxy-pass@127.0.0.1:8080",
            token: "tok-secret-value",
            gotify_token: "gotify-secret-value",
            webhook_url: "https://hooks.example/secret-value",
          },
        ]),
      );
    }
  });
  const run = await runCli(["feeds", "list", "--json"], env);
  assert.equal(run.code, 0);
  const feeds = jsonOut(run) as Array<Record<string, unknown>>;
  assert.equal(feeds.length, 1);
  assert.equal(feeds[0].title, "T".repeat(200));
  assert.equal(feeds[0].token, "[REDACTED]");
  assert.equal(feeds[0].gotify_token, "[REDACTED]");
  assert.equal(feeds[0].webhook_url, "[REDACTED]");
  assert.equal(feeds[0].username, "[REDACTED]");
  assert.equal(typeof feeds[0].proxy_url, "string");
  assert.ok(String(feeds[0].proxy_url).includes("REDACTED"));
  assert.ok(!run.stdout.includes("feed-user"));
  assert.ok(!run.stdout.includes("proxy-user"));
  assert.ok(!run.stdout.includes("proxy-pass"));
  assert.ok(!run.stdout.includes("tok-secret-value"));
  assert.ok(!run.stdout.includes("gotify-secret-value"));
  assert.ok(!run.stdout.includes("hooks.example/secret-value"));
});

test("feeds get hides nested secrets even in non-JSON mode", async t => {
  const { env } = await setup(t, (req, res) => {
    if (req.path === "/v1/feeds/1") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          id: 1,
          title: "F",
          credentials: { password: "hunter2-pass" },
          token: "tok-tok-999",
        }),
      );
    }
  });
  const run = await runCli(["feeds", "get", "1"], env);
  assert.equal(run.code, 0);
  assert.ok(run.stdout.includes("[REDACTED]"));
  assert.ok(!run.stdout.includes("hunter2-pass"));
  assert.ok(!run.stdout.includes("tok-tok-999"));
});

test("categories, users and me emit raw JSON objects/arrays", async t => {
  const { env } = await setup(t, (req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    if (req.path === "/v1/categories") res.end(JSON.stringify([{ id: 1, title: "All" }]));
    else if (req.path === "/v1/users") res.end(JSON.stringify([{ id: 1, username: "admin", is_admin: true }]));
    else if (req.path === "/v1/me") res.end(JSON.stringify({ id: 1, username: "admin" }));
    else res.end("[]");
  });

  const cats = await runCli(["categories", "list", "--json"], env);
  assert.deepEqual(jsonOut(cats), [{ id: 1, title: "All" }]);

  const users = await runCli(["users", "list", "--json"], env);
  assert.deepEqual(jsonOut(users), [{ id: 1, username: "admin", is_admin: true }]);

  const me = await runCli(["me", "--json"], env);
  assert.deepEqual(jsonOut(me), { id: 1, username: "admin" });
});

// ---------------------------------------------------------------- entries list

function entriesResponse(): string {
  const entry = {
    id: 1,
    feed_id: 1,
    language: "en",
    title: "Entry One",
    url: "http://e/1",
    author: "auth",
    published_at: "2026-01-02T03:04:05Z",
    created_at: "2026-01-02T03:04:05Z",
    status: "unread",
    starred: false,
    reading_time: 5,
    content: "<h1>Hello</h1><p>World</p>",
    original_content: "<b>orig body</b>",
    enclosures: [{ id: 1 }],
    feed: { id: 1, title: "Feed Title", site_url: "http://s", token: "feed-tok-9" },
  };
  const noFeed = {
    id: 2,
    feed_id: 2,
    title: "Entry Two",
    url: "http://e/2",
    author: null,
    published_at: "2026-01-03T03:04:05Z",
    created_at: "2026-01-03T03:04:05Z",
    status: "read",
    starred: true,
    reading_time: 2,
    content: "<p>two body</p>",
    feed: null,
  };
  return JSON.stringify({ total: 2, entries: [entry, noFeed] });
}

test("entries list --json defaults to an array with markdown content and slim feeds", async t => {
  const { env, mock } = await setup(t, (req, res) => {
    if (req.path === "/v1/entries") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(entriesResponse());
    }
  });
  const run = await runCli(["entries", "list", "--json"], env);
  assert.equal(run.code, 0);
  const entries = jsonOut(run) as Array<Record<string, unknown>>;
  assert.equal(entries.length, 2);
  assert.ok(entries[0].content === "# Hello\n\nWorld");
  assert.ok(!String(entries[0].content).includes("<h1"));
  assert.ok(String(entries[0].original_content).includes("orig body"));
  assert.ok(!String(entries[0].original_content).includes("<b>"));
  assert.deepEqual(entries[0].feed, { id: 1, title: "Feed Title" });

  const req = mock.to("/v1/entries")[0];
  assert.equal(req.query.get("limit"), "50");
  assert.equal(req.query.get("offset"), "0");
  assert.equal(req.query.get("order"), "published_at");
  assert.equal(req.query.get("direction"), "desc");
});

test("entries list --with-total emits the object shape", async t => {
  const { env } = await setup(t, (req, res) => {
    if (req.path === "/v1/entries") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(entriesResponse());
    }
  });
  const run = await runCli(["entries", "list", "--json", "--with-total", "--limit", "10"], env);
  assert.equal(run.code, 0);
  const parsed = jsonOut(run) as Record<string, unknown>;
  assert.equal(parsed.total, 2);
  assert.equal(parsed.limit, 10);
  assert.equal(parsed.offset, 0);
  assert.equal((parsed.entries as unknown[]).length, 2);
});

test("entries list --metadata-only restricts fields and slims/nulls feed", async t => {
  const { env } = await setup(t, (req, res) => {
    if (req.path === "/v1/entries") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(entriesResponse());
    }
  });
  const run = await runCli(["entries", "list", "--json", "--metadata-only"], env);
  assert.equal(run.code, 0);
  const entries = jsonOut(run) as Array<Record<string, unknown>>;
  assert.deepEqual(
    Object.keys(entries[0]).sort(),
    ["author", "created_at", "feed", "feed_id", "id", "published_at", "reading_time", "starred", "status", "title", "url"],
  );
  assert.ok(!("content" in entries[0]));
  assert.ok(!("original_content" in entries[0]));
  assert.ok(!("enclosures" in entries[0]));
  assert.deepEqual(entries[0].feed, { id: 1, title: "Feed Title" });
  assert.equal(entries[1].feed, null);
});

test("entries list forwards filters to the server", async t => {
  const { env, mock } = await setup(t, (req, res) => {
    if (req.path === "/v1/entries") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ total: 0, entries: [] }));
    }
  });
  const run = await runCli(
    [
      "entries", "list", "--json",
      "--feed", "3",
      "--category", "2",
      "--status", "read",
      "--status", "unread",
      "--starred",
      "--search", "query",
      "--limit", "5",
      "--offset", "7",
      "--published-after", "10",
      "--published-before", "20",
      "--after-entry-id", "1",
      "--before-entry-id", "9",
      "--order", "id",
      "--direction", "asc",
    ],
    env,
  );
  assert.equal(run.code, 0);
  const req = mock.to("/v1/entries")[0];
  assert.deepEqual(req.query.getAll("status"), ["read", "unread"]);
  assert.equal(req.query.get("feed_id"), "3");
  assert.equal(req.query.get("category_id"), "2");
  assert.equal(req.query.get("starred"), "true");
  assert.equal(req.query.get("search"), "query");
  assert.equal(req.query.get("limit"), "5");
  assert.equal(req.query.get("offset"), "7");
  assert.equal(req.query.get("published_after"), "10");
  assert.equal(req.query.get("published_before"), "20");
  assert.equal(req.query.get("after_entry_id"), "1");
  assert.equal(req.query.get("before_entry_id"), "9");
  assert.equal(req.query.get("order"), "id");
  assert.equal(req.query.get("direction"), "asc");
  assert.equal(mock.to("/v1/feeds/3/entries").length, 0);
});

test("entries list validates ranges and bound order before any request", async t => {
  const { env, mock } = await setup(t);
  const cases: string[][] = [
    ["entries", "list", "--limit", "0"],
    ["entries", "list", "--offset", "-1"],
    ["entries", "list", "--published-after", "-1"],
    ["entries", "list", "--published-before", "-5"],
    ["entries", "list", "--after-entry-id", "-2"],
    ["entries", "list", "--published-after", "100", "--published-before", "100"],
    ["entries", "list", "--after-entry-id", "9", "--before-entry-id", "9"],
  ];
  for (const args of cases) {
    const run = await runCli([...args, "--json"], env);
    expectJsonError(run, 2, "");
    const text = await runCli([...args], env);
    assert.equal(text.code, 2);
    assert.ok(text.stderr.startsWith("Error: "));
  }
  assert.equal(mock.requests.length, 0);
});

test("entries list table mode renders the legacy table", async t => {
  const { env } = await setup(t, (req, res) => {
    if (req.path === "/v1/entries") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(entriesResponse());
    }
  });
  const run = await runCli(["entries", "list"], env);
  assert.equal(run.code, 0);
  assert.ok(run.stdout.includes("Entries (2 total"));
  assert.ok(run.stdout.includes("Title"));
  assert.ok(run.stdout.includes("Entry One"));
});

// ---------------------------------------------------------------- deletion policy

test("JSON deletions require --force and otherwise make no request", async t => {
  const { env, mock } = await setup(t);
  const feeds = await runCli(["feeds", "delete", "1", "--json"], env);
  expectJsonError(feeds, 2, "Deletion requires --force after confirming the target");
  const cats = await runCli(["categories", "delete", "1", "--json"], env);
  expectJsonError(cats, 2, "Deletion requires --force after confirming the target");
  const users = await runCli(["users", "delete", "1", "--json"], env);
  expectJsonError(users, 2, "Deletion requires --force after confirming the target");
  const keys = await runCli(["api-keys", "delete", "4", "--json"], env);
  expectJsonError(keys, 2, "Deletion requires --force after confirming the target");
  const flush = await runCli(["flush-history", "--json"], env);
  expectJsonError(flush, 2, "Flushing history requires --force after confirming the scope");
  assert.equal(mock.requests.length, 0);
});

test("JSON deletions with --force execute", async t => {
  const { env, mock } = await setup(t);
  const feeds = await runCli(["feeds", "delete", "1", "--json", "--force"], env);
  assert.equal(feeds.code, 0);
  assert.deepEqual(jsonOut(feeds), {});
  const cats = await runCli(["categories", "delete", "2", "--json", "--force"], env);
  assert.equal(cats.code, 0);
  const users = await runCli(["users", "delete", "3", "--json", "--force"], env);
  assert.equal(users.code, 0);
  assert.deepEqual(jsonOut(users), { status: "success" });
  const keys = await runCli(["api-keys", "delete", "4", "--json", "--force"], env);
  assert.equal(keys.code, 0);
  const flush = await runCli(["flush-history", "--json", "--force"], env);
  assert.equal(flush.code, 0);
  assert.deepEqual(jsonOut(flush), {});
  assert.deepEqual(mock.to("/v1/feeds/1")[0].method, "DELETE");
  assert.deepEqual(mock.to("/v1/categories/2")[0].method, "DELETE");
  assert.deepEqual(mock.to("/v1/users/3")[0].method, "DELETE");
  assert.deepEqual(mock.to("/v1/api-keys/4")[0].method, "DELETE");
  assert.deepEqual(mock.to("/v1/flush-history")[0].method, "PUT");
});

test("non-JSON deletions prompt: abort makes no request, yes executes", async t => {
  const { env, mock } = await setup(t);
  const aborted = await runCli(["feeds", "delete", "1"], env, { input: "n\n" });
  assert.equal(aborted.code, 1);
  assert.ok(aborted.stderr.includes("Aborted"));
  assert.ok(!aborted.stdout.includes("✓"));

  const confirmed = await runCli(["feeds", "delete", "1"], env, { input: "yes\n" });
  assert.equal(confirmed.code, 0);
  assert.ok(confirmed.stdout.includes("✓ Deleted feed 1"));

  const userAbort = await runCli(["users", "delete", "1"], env, { input: "n\n" });
  assert.equal(userAbort.code, 1);
  const userConfirm = await runCli(["users", "delete", "1"], env, { input: "y\n" });
  assert.equal(userConfirm.code, 0);
  assert.ok(userConfirm.stdout.includes("✓ Deleted user 1"));

  const flushAbort = await runCli(["flush-history"], env, { input: "N\n" });
  assert.equal(flushAbort.code, 1);
  const flushConfirm = await runCli(["flush-history"], env, { input: "y\n" });
  assert.equal(flushConfirm.code, 0);

  const catAbort = await runCli(["categories", "delete", "2"], env, { input: "n\n" });
  assert.equal(catAbort.code, 1);

  const keyAbort = await runCli(["api-keys", "delete", "4"], env, { input: "n\n" });
  assert.equal(keyAbort.code, 1);
  const keyConfirm = await runCli(["api-keys", "delete", "4"], env, { input: "y\n" });
  assert.equal(keyConfirm.code, 0);

  assert.deepEqual(mock.to("/v1/feeds/1")[0].method, "DELETE");
  assert.deepEqual(mock.to("/v1/users/1")[0].method, "DELETE");
  assert.deepEqual(mock.to("/v1/categories/2").length, 0);
  assert.deepEqual(mock.to("/v1/api-keys/4")[0].method, "DELETE");
  assert.deepEqual(mock.to("/v1/flush-history")[0].method, "PUT");
});

// ---------------------------------------------------------------- error contract

test("API 400 errors surface error_message redacted, JSON to stdout / text to stderr", async t => {
  const { env } = await setup(t, (req, res) => {
    res.writeHead(400, { "content-type": "application/json" });
    res.end(JSON.stringify({ error_message: `boom ${API_KEY} done` }));
  });
  const asJson = await runCli(["feeds", "list", "--json"], env);
  assert.equal(asJson.code, 1);
  assert.equal(asJson.stderr, "");
  const parsed = jsonOut(asJson) as Record<string, string>;
  assert.ok(parsed.error_message.includes("Miniflux API HTTP 400: boom"));
  assert.ok(parsed.error_message.includes("[REDACTED]"));
  assert.ok(!parsed.error_message.includes(API_KEY));

  const text = await runCli(["feeds", "list"], env);
  assert.equal(text.code, 1);
  assert.ok(text.stderr.startsWith("Error: Miniflux API HTTP 400: "));
  assert.ok(text.stderr.includes("[REDACTED]"));
  assert.ok(!text.stderr.includes(API_KEY));
  assert.equal(text.stdout, "");
});

test("--api-key argument value is redacted from errors", async t => {
  const { env } = await setup(t, (req, res) => {
    res.writeHead(403, { "content-type": "application/json" });
    res.end(JSON.stringify({ error_message: "denied cli-secret-key-777" }));
  });
  const run = await runCli(["feeds", "list", "--json", "--api-key", "cli-secret-key-777"], env);
  assert.equal(run.code, 1);
  const parsed = jsonOut(run) as Record<string, string>;
  assert.ok(parsed.error_message.includes("denied [REDACTED]"));
  assert.ok(!run.stdout.includes("cli-secret-key-777"));
});

test("commander usage errors follow the error contract with exit 2", async t => {
  const { env } = await setup(t);
  const badInt = await runCli(["entries", "get", "notanint", "--json"], env);
  expectJsonError(badInt, 2, "");

  const badIntText = await runCli(["entries", "get", "notanint"], env);
  assert.equal(badIntText.code, 2);
  assert.ok(badIntText.stderr.startsWith("Error: "));

  const unknownOption = await runCli(["feeds", "list", "--bogus"], env);
  assert.equal(unknownOption.code, 2);
});

// ---------------------------------------------------------------- config commands

test("config show exposes shape without leaking the key", async t => {
  const { env, mock } = await setup(t);
  const run = await runCli(["config", "show", "--json"], env);
  assert.equal(run.code, 0);
  const parsed = jsonOut(run) as Record<string, unknown>;
  assert.equal(parsed.url, mock.url);
  assert.equal(parsed.api_key_set, true);
  assert.equal(parsed.json_output, true);
  assert.equal(parsed.config_file, null);
  assert.ok(!run.stdout.includes(API_KEY));
});

test("config save writes url-only 0600 file and rejects --api-key", async t => {
  const { env, dirs } = await setup(t);
  const file = path.join(dirs.xdg, "saved.json");

  const rejected = await runCli(["config", "save", file, "--url", "http://x", "--api-key", "k", "--json"], env);
  expectJsonError(rejected, 2, "MINIFLUX_API_KEY");
  await assert.rejects(() => access(file), Error);

  const saved = await runCli(["config", "save", file, "--url", "http://x", "--json"], env);
  assert.equal(saved.code, 0);
  const parsed = jsonOut(saved) as Record<string, unknown>;
  assert.equal(parsed.path, file);
  const text = await readFile(file, "utf8");
  assert.equal(text, `${JSON.stringify({ url: "http://x" }, null, 2)}\n`);
  assert.ok(!text.includes("api_key"));
  if (process.platform !== "win32") {
    const st = await stat(file);
    assert.equal(st.mode & 0o777, 0o600);
  }

  const missingUrl = await runCli(
    ["config", "save", path.join(dirs.xdg, "n2.json"), "--json"],
    { ...env, MINIFLUX_URL: undefined },
  );
  expectJsonError(missingUrl, 2, "config save requires --url or MINIFLUX_URL");

  const fromEnv = path.join(dirs.xdg, "from-env", "config.json");
  const savedEnv = await runCli(["config", "save", fromEnv, "--json"], {
    ...env,
    MINIFLUX_URL: "https://miniflux.example.com/",
  });
  assert.equal(savedEnv.code, 0, savedEnv.stderr);
  assert.deepEqual(JSON.parse(await readFile(fromEnv, "utf8")), {
    url: "https://miniflux.example.com",
  });

  const nested = path.join(dirs.xdg, "nested", "dir", "config.json");
  const savedNested = await runCli(
    ["config", "save", nested, "--url", "http://nested-url", "--json"],
    env,
  );
  assert.equal(savedNested.code, 0, savedNested.stderr);
  assert.deepEqual(JSON.parse(await readFile(nested, "utf8")), { url: "http://nested-url" });

  const plain = await runCli(["config", "save", file, "--url", "http://plain"], env);
  assert.equal(plain.code, 0);
  assert.ok(plain.stdout.includes("✓ Configuration saved to"));
});

test("config set is always rejected as standalone", async t => {
  const { env } = await setup(t);
  const bare = await runCli(["config", "set", "--json"], env);
  expectJsonError(bare, 2, "REPL");
  const withArgs = await runCli(["config", "set", "--url", "http://x", "--api-key", "k"], env);
  assert.equal(withArgs.code, 2);
  assert.ok(withArgs.stderr.startsWith("Error: "));
});

test("env overrides file values; file legacy api_key readable when env key absent", async t => {
  const { env, mock, dirs } = await setup(t);
  const file = defaultConfigPath(
    process.platform,
    { XDG_CONFIG_HOME: dirs.xdg, APPDATA: dirs.appdata },
    dirs.home,
  );
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(
    file,
    JSON.stringify({ url: "http://file-host:9/", api_key: "file-key-999" }),
    "utf8",
  );

  const overridden = await runCli(["config", "show", "--json"], env);
  const a = jsonOut(overridden) as Record<string, unknown>;
  assert.equal(a.url, mock.url);
  assert.equal(a.api_key_set, true);
  assert.equal(a.config_file, file);

  const fromFile = await runCli(
    ["config", "show", "--json"],
    cliEnv(mock.url, dirs, { MINIFLUX_URL: undefined, MINIFLUX_API_KEY: undefined }),
  );
  const b = jsonOut(fromFile) as Record<string, unknown>;
  assert.equal(b.url, "http://file-host:9");
  assert.equal(b.api_key_set, true);
  assert.ok(!fromFile.stdout.includes("file-key-999"));
  assert.equal(b.config_file, file);
});

test("config show reflects an explicit --config file", async t => {
  const { env, dirs } = await setup(t);
  const file = path.join(dirs.root, "explicit.json");
  await writeFile(file, JSON.stringify({ url: "http://explicit-host:7" }), "utf8");
  const explicit = await runCli(
    ["config", "show", "--json", "--config", file],
    cliEnv("http://unused", dirs, { MINIFLUX_URL: undefined, MINIFLUX_API_KEY: undefined }),
  );
  const parsed = jsonOut(explicit) as Record<string, unknown>;
  assert.equal(parsed.url, "http://explicit-host:7");
  assert.equal(parsed.config_file, file);
  assert.equal(parsed.api_key_set, false);
});

// ---------------------------------------------------------------- discover

test("discover JSON keeps complete URLs; table truncates display only", async t => {
  const longUrl = `http://example.com/${"p".repeat(120)}`;
  const { env } = await setup(t, (req, res) => {
    if (req.path === "/v1/discover") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify([{ title: "Discovered", url: longUrl, type: "rss" }]));
    }
  });
  const asJson = await runCli(["discover", "http://blog.example", "--json"], env);
  assert.ok(asJson.stdout.includes(longUrl));
  const req = jsonOut(asJson) as Array<Record<string, unknown>>;
  assert.equal(req[0].url, longUrl);
  assert.equal((req[0].url as string).length, longUrl.length);

  const table = await runCli(["discover", "http://blog.example"], env);
  assert.ok(table.stdout.includes(longUrl.slice(0, 50)));
  assert.ok(!table.stdout.includes(longUrl.slice(0, 51)));
});

// ---------------------------------------------------------------- entries commands

test("entries get --fetch-content pulls original content and converts it", async t => {
  const { env, mock } = await setup(t, (req, res) => {
    if (req.path === "/v1/entries/9") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ id: 9, title: "E", content: "<p>stored body</p>" }));
    } else if (req.path === "/v1/entries/9/fetch-content") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ content: "<b>fetched bold</b>" }));
    }
  });
  const run = await runCli(["entries", "get", "9", "--fetch-content", "--json"], env);
  assert.equal(run.code, 0);
  const entry = jsonOut(run) as Record<string, unknown>;
  assert.equal(entry.original_content, "**fetched bold**");
  assert.equal(entry.content, "stored body");
  assert.equal(mock.to("/v1/entries/9/fetch-content").length, 1);

  const without = await runCli(["entries", "get", "9", "--json"], env);
  const plain = jsonOut(without) as Record<string, unknown>;
  assert.ok(!("original_content" in plain));
  assert.equal(mock.to("/v1/entries/9/fetch-content").length, 1);
});

test("entries mark/star/save/update/update-empty/update-none", async t => {
  const { env, mock } = await setup(t, (req, res) => {
    if (req.path.startsWith("/v1/entries")) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ status: "success" }));
    }
  });

  const mark = await runCli(["entries", "mark", "1", "2", "--status", "read"], env);
  assert.equal(mark.code, 0);
  assert.ok(mark.stdout.includes("✓ Marked 2 entries as read"));
  let req = mock.to("/v1/entries")[0];
  assert.equal(req.method, "PUT");
  assert.deepEqual(req.json, { entry_ids: [1, 2], status: "read" });

  const star = await runCli(["entries", "star", "5"], env);
  assert.equal(star.code, 0);
  assert.ok(star.stdout.includes("✓ Toggled bookmark for entry 5"));
  req = mock.to("/v1/entries/5/bookmark")[0];
  assert.equal(req.method, "PUT");

  const save = await runCli(["entries", "save", "5"], env);
  assert.equal(save.code, 0);
  assert.ok(save.stdout.includes("✓ Saved entry 5"));
  assert.equal(mock.to("/v1/entries/5/save")[0].method, "POST");

  const update = await runCli(["entries", "update", "5", "--title", "T", "--content", "C"], env);
  assert.equal(update.code, 0);
  req = mock.to("/v1/entries/5")[0];
  assert.equal(req.method, "PUT");
  assert.deepEqual(req.json, { title: "T", content: "C" });

  const updateEmpty = await runCli(["entries", "update", "5", "--title", "", "--content", ""], env);
  assert.equal(updateEmpty.code, 2);
  assert.ok(updateEmpty.stderr.includes("cannot be empty"));

  const updateNone = await runCli(["entries", "update", "5", "--json"], env);
  expectJsonError(updateNone, 2, "Nothing to update: pass --title and/or --content");
  const updateNoneText = await runCli(["entries", "update", "5"], env);
  assert.equal(updateNoneText.code, 2);
  assert.ok(updateNoneText.stderr.includes("Nothing to update"));
  assert.equal(mock.to("/v1/entries/5").length, 1, "no extra request for the failed update");
});

test("entries ids passes status and starred=true only when set", async t => {
  const { env, mock } = await setup(t, (req, res) => {
    if (req.path === "/v1/entries/ids") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify([1, 2]));
    }
  });
  const starred = await runCli(["entries", "ids", "--json", "--status", "read", "--starred", "--limit", "10", "--offset", "2"], env);
  assert.deepEqual(jsonOut(starred), [1, 2]);
  let req = mock.to("/v1/entries/ids")[0];
  assert.equal(req.query.get("status"), "read");
  assert.equal(req.query.get("starred"), "true");
  assert.equal(req.query.get("limit"), "10");
  assert.equal(req.query.get("offset"), "2");

  const plain = await runCli(["entries", "ids", "--json"], env);
  assert.deepEqual(jsonOut(plain), [1, 2]);
  req = mock.to("/v1/entries/ids")[1];
  assert.equal(req.query.has("starred"), false);
  assert.equal(req.query.has("status"), false);
});

// ---------------------------------------------------------------- feeds commands

test("feeds refresh conflicts are usage errors with no request", async t => {
  const { env, mock } = await setup(t);
  const both = await runCli(["feeds", "refresh", "--all", "3"], env);
  assert.equal(both.code, 2);
  assert.ok(both.stderr.includes("--all cannot be combined with a feed_id"));

  const forcedAll = await runCli(["feeds", "refresh", "--all", "--force"], env);
  assert.equal(forcedAll.code, 2);
  assert.ok(forcedAll.stderr.includes("--force is only supported for a single feed refresh"));

  const neither = await runCli(["feeds", "refresh"], env);
  assert.equal(neither.code, 2);
  assert.ok(neither.stderr.includes("Specify feed_id or use --all"));

  assert.equal(mock.requests.length, 0);
});

test("feeds refresh with and without force; --all refreshes everything", async t => {
  const { env, mock } = await setup(t, (req, res) => {
    if (req.path.startsWith("/v1/feeds")) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ status: "success" }));
    }
  });
  const plain = await runCli(["feeds", "refresh", "3"], env);
  assert.equal(plain.code, 0);
  assert.ok(plain.stdout.includes("✓ Refreshed feed 3"));
  assert.equal(mock.to("/v1/feeds/3/refresh")[0].query.has("force"), false);

  const forced = await runCli(["feeds", "refresh", "3", "--force"], env);
  assert.equal(forced.code, 0);
  assert.ok(forced.stdout.includes("(forced)"));
  assert.equal(mock.to("/v1/feeds/3/refresh")[1].query.get("force"), "true");

  const all = await runCli(["feeds", "refresh", "--all"], env);
  assert.equal(all.code, 0);
  assert.ok(all.stdout.includes("✓ Refreshed all feeds"));
  assert.equal(mock.to("/v1/feeds/refresh")[0].method, "PUT");
});

test("feeds add sends feed_url plus options; bare add has only feed_url", async t => {
  const { env, mock } = await setup(t, (req, res) => {
    if (req.path === "/v1/feeds") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ feed_id: 42 }));
    }
  });
  const withOpts = await runCli(
    ["feeds", "add", "http://example.com/feed.xml", "--category", "2", "--crawler", "--user-agent", "UA"], env,
  );
  assert.equal(withOpts.code, 0);
  assert.ok(withOpts.stdout.includes("✓ Created feed: 42"));
  const withOptsReq = mock.to("/v1/feeds")[0];
  assert.equal(withOptsReq.method, "POST");
  assert.deepEqual(withOptsReq.json, {
    feed_url: "http://example.com/feed.xml",
    category_id: 2,
    crawler: true,
    user_agent: "UA",
  });

  const bare = await runCli(["feeds", "add", "http://example.com/f2.xml"], env);
  assert.equal(bare.code, 0);
  const bareReq = mock.to("/v1/feeds")[1];
  assert.deepEqual(bareReq.json, { feed_url: "http://example.com/f2.xml" });
  assert.ok(!("category_id" in json(bareReq)));
});

test("feeds update sends PUT with changed fields only", async t => {
  const { env, mock } = await setup(t, (req, res) => {
    if (req.path === "/v1/feeds/1") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ status: "success" }));
    }
  });
  const run = await runCli(["feeds", "update", "1", "--title", "New Title", "--no-crawler"], env);
  assert.equal(run.code, 0);
  assert.ok(run.stdout.includes("✓ Updated feed 1"));
  const req = mock.to("/v1/feeds/1")[0];
  assert.equal(req.method, "PUT");
  assert.deepEqual(req.json, { title: "New Title", crawler: false });

  const cat = await runCli(["feeds", "update", "1", "--category", "3"], env);
  assert.equal(cat.code, 0);
  assert.deepEqual(json(mock.to("/v1/feeds/1")[1]), { category_id: 3 });
});

test("feeds mark-read and icon", async t => {
  const { env, mock } = await setup(t, (req, res) => {
    if (req.path === "/v1/feeds/1/icon") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ id: 7, mime_type: "image/png" }));
    }
  });
  const mark = await runCli(["feeds", "mark-read", "1"], env);
  assert.equal(mark.code, 0);
  assert.ok(mark.stdout.includes("✓ Marked all entries in feed 1 as read"));
  assert.equal(mock.to("/v1/feeds/1/mark-all-as-read")[0].method, "PUT");

  const icon = await runCli(["feeds", "icon", "1", "--json"], env);
  assert.deepEqual(jsonOut(icon), { id: 7, mime_type: "image/png" });
});

// ---------------------------------------------------------------- categories commands

test("categories CRUD, refresh and mark-read", async t => {
  const { env, mock } = await setup(t, (req, res) => {
    if (req.path === "/v1/categories") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify([{ id: 1, title: "All" }]));
    }
  });

  const list = await runCli(["categories", "list", "--json"], env);
  assert.deepEqual(jsonOut(list), [{ id: 1, title: "All" }]);

  const create = await runCli(["categories", "create", "News"], env);
  assert.equal(create.code, 0);
  assert.ok(create.stdout.includes("✓ Created category: News"));
  assert.deepEqual(json(mock.to("/v1/categories")[1]), { title: "News" });

  const rename = await runCli(["categories", "rename", "2", "Tech"], env);
  assert.equal(rename.code, 0);
  assert.ok(rename.stdout.includes("✓ Renamed category 2 to 'Tech'"));
  const renamed = mock.to("/v1/categories/2")[0];
  assert.equal(renamed.method, "PUT");
  assert.deepEqual(json(renamed), { title: "Tech" });

  const refresh = await runCli(["categories", "refresh", "2"], env);
  assert.equal(refresh.code, 0);
  assert.ok(refresh.stdout.includes("✓ Refreshed feeds in category 2"));
  assert.equal(mock.to("/v1/categories/2/refresh")[0].method, "PUT");

  const mark = await runCli(["categories", "mark-read", "2"], env);
  assert.equal(mark.code, 0);
  assert.ok(mark.stdout.includes("✓ Marked all entries in category 2 as read"));
  assert.equal(mock.to("/v1/categories/2/mark-all-as-read")[0].method, "PUT");
});

// ---------------------------------------------------------------- users commands

test("users create with password argument and --admin", async t => {
  const { env, mock } = await setup(t);
  const run = await runCli(["users", "create", "bob", "s3cret-pw", "--admin"], env);
  assert.equal(run.code, 0);
  assert.ok(run.stdout.includes("✓ Created user: bob"));
  const req = mock.to("/v1/users")[0];
  assert.equal(req.method, "POST");
  assert.deepEqual(json(req), { username: "bob", password: "s3cret-pw", is_admin: true });
});

test("users create prompts for a hidden password twice and retries on mismatch", async t => {
  const { env, mock } = await setup(t);
  const ok = await runCli(["users", "create", "bob"], env, { input: "pw-one\npw-one\n" });
  assert.equal(ok.code, 0);
  assert.deepEqual(json(mock.to("/v1/users")[0]), { username: "bob", password: "pw-one", is_admin: false });

  const mismatch = await runCli(["users", "create", "carl"], env, { input: "a\nb\n" });
  assert.notEqual(mismatch.code, 0);
  assert.equal(mock.to("/v1/users").length, 1, "mismatched confirmation must not create a user");

  const asJson = await runCli(["users", "create", "dave", "--json"], env, { input: "pw-two\npw-two\n" });
  assert.equal(asJson.code, 0);
  assert.deepEqual(jsonOut(asJson), {});
  assert.ok(asJson.stderr.includes("New user password"));
  assert.ok(!asJson.stdout.includes("New user password"));
});

test("entries mark/list reject removed status before calling the API", async t => {
  const { env, mock } = await setup(t);
  const mark = await runCli(["entries", "mark", "1", "--status", "removed", "--json"], env);
  expectJsonError(mark, 2, "invalid choice");
  const list = await runCli(["entries", "list", "--status", "removed", "--json"], env);
  expectJsonError(list, 2, "invalid choice");
  assert.equal(mock.requests.length, 0);
});

test("users get by username, update, no-changes update and mark-read", async t => {
  const { env, mock } = await setup(t, (req, res) => {
    if (req.path === "/v1/users/alice") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ id: 2, username: "alice" }));
    }
  });

  const get = await runCli(["users", "get", "alice", "--json"], env);
  assert.deepEqual(jsonOut(get), { id: 2, username: "alice" });
  assert.equal(mock.to("/v1/users/alice")[0].method, "GET");

  const update = await runCli(["users", "update", "1", "--username", "u2", "--timezone", "UTC"], env);
  assert.equal(update.code, 0);
  assert.ok(update.stdout.includes("✓ Updated user 1"));
  const req = mock.to("/v1/users/1")[0];
  assert.equal(req.method, "PUT");
  assert.deepEqual(json(req), { username: "u2", timezone: "UTC" });

  const none = await runCli(["users", "update", "1", "--json"], env);
  expectJsonError(none, 2, "Nothing to update");
  const noneText = await runCli(["users", "update", "1"], env);
  assert.equal(noneText.code, 2);
  assert.equal(mock.to("/v1/users/1").length, 1);

  const mark = await runCli(["users", "mark-read", "4"], env);
  assert.equal(mark.code, 0);
  assert.ok(mark.stdout.includes("✓ Marked all entries for user 4 as read"));
  assert.equal(mock.to("/v1/users/4/mark-all-as-read")[0].method, "PUT");
});

// ---------------------------------------------------------------- export / import

test("export writes a file with -o and prints raw OPML otherwise", async t => {
  const { env, mock, dirs } = await setup(t, (req, res) => {
    if (req.path === "/v1/export") {
      res.writeHead(200, { "content-type": "text/xml" });
      res.end(OPML);
    }
  });
  const file = path.join(dirs.root, "export.opml");

  const withOut = await runCli(["export", "-o", file, "--json"], env);
  assert.equal(withOut.code, 0);
  const parsed = jsonOut(withOut) as Record<string, unknown>;
  assert.equal(parsed.path, file);
  assert.equal(await readFile(file, "utf8"), OPML);
  assert.equal(mock.to("/v1/export")[0].method, "GET");

  const raw = await runCli(["export"], env);
  assert.equal(raw.stdout, `${OPML}\n`);

  const rawJson = await runCli(["export", "--json"], env);
  assert.equal(rawJson.stdout, `${JSON.stringify(OPML)}\n`);
  assert.equal(jsonOut(rawJson), OPML);
});

test("import posts the file content raw; missing file is a usage error", async t => {
  const { env, mock, dirs } = await setup(t, (req, res) => {
    if (req.path === "/v1/import") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ status: "success" }));
    }
  });
  const file = path.join(dirs.root, "feeds.opml");
  await writeFile(file, OPML, "utf8");

  const run = await runCli(["import", file], env);
  assert.equal(run.code, 0);
  assert.ok(run.stdout.includes(`✓ Imported feeds from ${file}`));
  const req = mock.to("/v1/import")[0];
  assert.equal(req.method, "POST");
  assert.equal(req.body, OPML);
  assert.equal(req.headers["content-type"], "application/xml");

  const missing = await runCli(["import", path.join(dirs.root, "missing.opml")], env);
  assert.equal(missing.code, 2);
});

// ---------------------------------------------------------------- misc commands

test("counters, integrations, icons, version and me", async t => {
  const { env, mock } = await setup(t, (req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    if (req.path === "/v1/feeds/counters") res.end(JSON.stringify({ reads: 5, unread: 7 }));
    else if (req.path === "/v1/integrations/status") res.end(JSON.stringify({ has_integrations: true }));
    else if (req.path === "/v1/icons/7") res.end(JSON.stringify({ id: 7, mime_type: "image/png" }));
    else if (req.path === "/v1/version") res.end(JSON.stringify({ version: "2.3.6" }));
    else if (req.path === "/v1/me") res.end(JSON.stringify({ id: 1, username: "admin" }));
    else res.end("{}");
  });

  const counters = await runCli(["counters", "--json"], env);
  assert.deepEqual(jsonOut(counters), { reads: 5, unread: 7 });

  const integrations = await runCli(["integrations"], env);
  assert.ok(integrations.stdout.includes("✓ Integrations enabled"));

  const icons = await runCli(["icons", "7"], env);
  assert.ok(icons.stdout.includes("✓ Icon 7: image/png"));
  assert.equal(mock.to("/v1/icons/7")[0].method, "GET");

  const version = await runCli(["version", "--json"], env);
  assert.deepEqual(jsonOut(version), { version: "2.3.6" });

  const me = await runCli(["me", "--json"], env);
  assert.deepEqual(jsonOut(me), { id: 1, username: "admin" });
});

test("api-keys create redacts the token; list returns raw objects; delete hits endpoint", async t => {
  const { env, mock } = await setup(t, (req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    if (req.path === "/v1/api-keys" && req.method === "GET") {
      res.end(
        JSON.stringify([
          { id: 1, description: "", created_at: "2026-01-02T03:04:05Z" },
          { id: 2, description: "d".repeat(45), created_at: "2025-12-31T10:00:00Z" },
        ]),
      );
    } else if (req.method === "POST") {
      res.end(JSON.stringify({ id: 9, token: "tok-secret-value-123" }));
    } else {
      res.end("{}");
    }
  });

  const created = await runCli(["api-keys", "create", "--description", "my key", "--json"], env);
  assert.equal(created.code, 0);
  const parsed = jsonOut(created) as Record<string, unknown>;
  assert.equal(parsed.token, "[REDACTED]");
  assert.ok(!created.stdout.includes("tok-secret-value-123"));
  assert.deepEqual(json(mock.to("/v1/api-keys")[0]), { description: "my key" });

  const list = await runCli(["api-keys", "list", "--json"], env);
  assert.deepEqual(jsonOut(list), [
    { id: 1, description: "", created_at: "2026-01-02T03:04:05Z" },
    { id: 2, description: "d".repeat(45), created_at: "2025-12-31T10:00:00Z" },
  ]);

  const deleted = await runCli(["api-keys", "delete", "3", "--force"], env);
  assert.equal(deleted.code, 0);
  assert.ok(deleted.stdout.includes("✓ Deleted API key 3"));
  assert.equal(mock.to("/v1/api-keys/3")[0].method, "DELETE");
});

// ---------------------------------------------------------------- official API coverage

test("entries list supports the full official filter set and validates bounds", async t => {
  const { env, mock } = await setup(t, (req, res) => {
    if (req.path === "/v1/entries") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ total: 0, entries: [] }));
    }
  });

  const run = await runCli(
    [
      "entries", "list", "--json",
      "--status", "read", "--status", "unread",
      "--tags", "news", "--tags", "tech",
      "--globally-visible", "--no-starred",
      "--after", "100", "--before", "200",
      "--changed-after", "10", "--changed-before", "20",
      "--order", "changed_at", "--direction", "asc",
      "--limit", "1000", "--offset", "5",
    ],
    env,
  );
  assert.equal(run.code, 0);
  const req = mock.to("/v1/entries")[0];
  assert.deepEqual(req.query.getAll("status"), ["read", "unread"]);
  assert.deepEqual(req.query.getAll("tags"), ["news", "tech"]);
  assert.equal(req.query.get("globally_visible"), "true");
  assert.equal(req.query.get("starred"), "false");
  assert.equal(req.query.get("published_after"), "100");
  assert.equal(req.query.get("published_before"), "200");
  assert.equal(req.query.get("changed_after"), "10");
  assert.equal(req.query.get("changed_before"), "20");
  assert.equal(req.query.get("order"), "changed_at");
  assert.equal(req.query.get("direction"), "asc");
  assert.equal(req.query.get("limit"), "1000");
  assert.equal(req.query.get("offset"), "5");

  const invalidCases: string[][] = [
    ["entries", "list", "--limit", "1001", "--json"],
    ["entries", "list", "--feed", "0", "--json"],
    ["entries", "list", "--changed-after", "20", "--changed-before", "20", "--json"],
    ["entries", "list", "--after", "100", "--published-after", "100", "--json"],
  ];
  for (const args of invalidCases) {
    const bad = await runCli(args, env);
    assert.equal(bad.code, 2, `expected usage error for ${args.join(" ")}`);
    assert.equal(typeof (jsonOut(bad) as Record<string, unknown>).error_message, "string");
  }
  assert.equal(mock.to("/v1/entries").length, 1);
});

test("entries ids supports the shared filters and enforces API range limits", async t => {
  const { env, mock } = await setup(t, (req, res) => {
    if (req.path === "/v1/entries/ids") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ total: 0, entry_ids: [] }));
    }
  });

  const run = await runCli(
    [
      "entries", "ids", "--json",
      "--status", "read", "--status", "unread",
      "--feed", "3", "--category", "2",
      "--tags", "a", "--tags", "b",
      "--globally-visible", "--no-starred",
      "--after-entry-id", "1", "--before-entry-id", "9",
      "--changed-after", "5", "--changed-before", "9",
      "--order", "id", "--direction", "asc",
      "--limit", "10000", "--offset", "1",
    ],
    env,
  );
  assert.equal(run.code, 0);
  const req = mock.to("/v1/entries/ids")[0];
  assert.deepEqual(req.query.getAll("status"), ["read", "unread"]);
  assert.equal(req.query.get("feed_id"), "3");
  assert.equal(req.query.get("category_id"), "2");
  assert.deepEqual(req.query.getAll("tags"), ["a", "b"]);
  assert.equal(req.query.get("globally_visible"), "true");
  assert.equal(req.query.get("starred"), "false");
  assert.equal(req.query.get("after_entry_id"), "1");
  assert.equal(req.query.get("before_entry_id"), "9");
  assert.equal(req.query.get("changed_after"), "5");
  assert.equal(req.query.get("changed_before"), "9");
  assert.equal(req.query.get("order"), "id");
  assert.equal(req.query.get("direction"), "asc");
  assert.equal(req.query.get("limit"), "10000");
  assert.equal(req.query.get("offset"), "1");

  const bad = await runCli(["entries", "ids", "--limit", "10001", "--json"], env);
  assert.equal(bad.code, 2);
  assert.equal(mock.to("/v1/entries/ids").length, 1);
});

test("entries mark supports explicit starred states and requires a change", async t => {
  const { env, mock } = await setup(t, (req, res) => {
    res.writeHead(204);
    res.end();
  });

  const starred = await runCli(["entries", "mark", "1", "2", "--no-starred", "--json"], env);
  assert.equal(starred.code, 0);
  assert.deepEqual(jsonOut(starred), { status: "success" });
  assert.deepEqual(json(mock.to("/v1/entries")[0]), {
    entry_ids: [1, 2],
    starred: false,
  });

  const both = await runCli(
    ["entries", "mark", "3", "--status", "read", "--starred", "--json"],
    env,
  );
  assert.equal(both.code, 0);
  assert.deepEqual(json(mock.to("/v1/entries")[1]), {
    entry_ids: [3],
    status: "read",
    starred: true,
  });

  const missing = await runCli(["entries", "mark", "1", "--json"], env);
  expectJsonError(missing, 2, "Specify --status");
  const badId = await runCli(["entries", "mark", "0", "--status", "read", "--json"], env);
  expectJsonError(badId, 2, "not a valid entry ID");
  assert.equal(mock.to("/v1/entries").length, 2);
});

test("entries get --update-content persists fetched content and reports reading time", async t => {
  const { env, mock } = await setup(t, (req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    if (req.path === "/v1/entries/9") {
      res.end(JSON.stringify({ id: 9, content: "<p>stored</p>" }));
    } else if (req.path === "/v1/entries/9/fetch-content") {
      res.end(JSON.stringify({ content: "<h1>Fetched</h1>", reading_time: 4 }));
    }
  });

  const run = await runCli(
    ["entries", "get", "9", "--fetch-content", "--update-content", "--json"],
    env,
  );
  assert.equal(run.code, 0);
  const entry = jsonOut(run) as Record<string, unknown>;
  assert.equal(entry.content, "# Fetched");
  assert.equal(entry.original_content, "# Fetched");
  assert.equal(entry.reading_time, 4);
  assert.equal(
    mock.to("/v1/entries/9/fetch-content")[0].query.get("update_content"),
    "true",
  );

  const bad = await runCli(["entries", "get", "9", "--update-content", "--json"], env);
  expectJsonError(bad, 2, "requires --fetch-content");
  assert.equal(mock.to("/v1/entries/9/fetch-content").length, 1);
});

test("entries share and unshare call the share endpoints", async t => {
  const { env, mock } = await setup(t, (req, res) => {
    if (req.method === "POST") {
      res.writeHead(201, { "content-type": "application/json" });
      res.end(JSON.stringify({ share_code: "abc123" }));
    } else {
      res.writeHead(204);
      res.end();
    }
  });

  const shared = await runCli(["entries", "share", "7", "--json"], env);
  assert.equal(shared.code, 0);
  assert.deepEqual(jsonOut(shared), {
    share_code: "abc123",
    share_url: `${mock.url}/share/abc123`,
  });
  assert.equal(mock.to("/v1/entries/7/share")[0].method, "POST");

  const unshared = await runCli(["entries", "unshare", "7", "--json"], env);
  assert.equal(unshared.code, 0);
  assert.equal(mock.to("/v1/entries/7/share")[1].method, "DELETE");
});

test("feeds add/update expose documented fields and import-entry creates entries", async t => {
  const { env, mock } = await setup(t, (req, res) => {
    if (req.path === "/v1/feeds" && req.method === "POST") {
      res.writeHead(201, { "content-type": "application/json" });
      res.end(JSON.stringify({ feed_id: 1 }));
    } else if (req.path === "/v1/feeds/1" && req.method === "PUT") {
      res.writeHead(201, { "content-type": "application/json" });
      res.end(JSON.stringify({ id: 1, title: "T" }));
    } else if (req.path === "/v1/feeds/1/entries/import") {
      res.writeHead(201, { "content-type": "application/json" });
      res.end(JSON.stringify({ id: 99 }));
    } else {
      res.writeHead(200, { "content-type": "application/json" });
      res.end("{}");
    }
  });

  const added = await runCli(
    [
      "feeds", "add", "http://example.com/feed.xml", "--json",
      "--category", "2", "--crawler", "--user-agent", "UA", "--cookie", "C=1",
      "--username", "u", "--password", "p", "--proxy-url", "http://proxy:8",
      "--fetch-via-proxy", "--allow-self-signed-certificates", "--disable-http2",
      "--ignore-http-cache", "--disabled", "--no-media-player", "--hide-globally",
      "--ignore-entry-updates", "--scraper-rules", "S", "--rewrite-rules", "R",
      "--urlrewrite-rules", "U", "--blocklist-rules", "B", "--keeplist-rules", "K",
      "--block-filter-entry-rules", "BF", "--keep-filter-entry-rules", "KF",
    ],
    env,
  );
  assert.equal(added.code, 0);
  assert.deepEqual(json(mock.to("/v1/feeds")[0]), {
    feed_url: "http://example.com/feed.xml",
    category_id: 2,
    crawler: true,
    user_agent: "UA",
    cookie: "C=1",
    username: "u",
    password: "p",
    proxy_url: "http://proxy:8",
    fetch_via_proxy: true,
    allow_self_signed_certificates: true,
    disable_http2: true,
    ignore_http_cache: true,
    disabled: true,
    no_media_player: true,
    hide_globally: true,
    ignore_entry_updates: true,
    scraper_rules: "S",
    rewrite_rules: "R",
    urlrewrite_rules: "U",
    blocklist_rules: "B",
    keeplist_rules: "K",
    block_filter_entry_rules: "BF",
    keep_filter_entry_rules: "KF",
  });

  const updated = await runCli(
    [
      "feeds", "update", "1", "--json",
      "--title", "T", "--feed-url", "http://example.com/f2.xml",
      "--site-url", "http://example.com", "--description", "D",
      "--no-crawler", "--no-hide-globally", "--media-player", "--no-disabled",
    ],
    env,
  );
  assert.equal(updated.code, 0);
  assert.deepEqual(json(mock.to("/v1/feeds/1")[0]), {
    title: "T",
    feed_url: "http://example.com/f2.xml",
    site_url: "http://example.com",
    description: "D",
    crawler: false,
    hide_globally: false,
    no_media_player: false,
    disabled: false,
  });

  const nothing = await runCli(["feeds", "update", "1", "--json"], env);
  expectJsonError(nothing, 2, "Nothing to update");

  const imported = await runCli(
    [
      "feeds", "import-entry", "1", "http://example.com/a", "--json",
      "--title", "Article",
      "--content", "<p>Body</p>", "--author", "Alice",
      "--comments-url", "http://example.com/c", "--published-at", "100",
      "--status", "unread", "--starred", "--tag", "saved", "--tag", "later",
      "--external-id", "ext-1",
    ],
    env,
  );
  assert.equal(imported.code, 0);
  assert.deepEqual(jsonOut(imported), { id: 99 });
  const importReq = mock.to("/v1/feeds/1/entries/import")[0];
  assert.equal(importReq.method, "POST");
  assert.deepEqual(json(importReq), {
    url: "http://example.com/a",
    title: "Article",
    content: "<p>Body</p>",
    author: "Alice",
    comments_url: "http://example.com/c",
    published_at: 100,
    status: "unread",
    starred: true,
    tags: ["saved", "later"],
    external_id: "ext-1",
  });
  assert.equal(mock.to("/v1/feeds/1").length, 1);
});

test("categories counts, hide_globally on create/rename/update", async t => {
  const { env, mock } = await setup(t, (req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    if (req.method === "GET") {
      res.end(JSON.stringify([{ id: 2, title: "News", feed_count: 1, total_unread: 3 }]));
    } else {
      res.end(JSON.stringify({ id: 2, title: "News" }));
    }
  });

  const list = await runCli(["categories", "list", "--counts", "--json"], env);
  assert.equal(list.code, 0);
  assert.equal(mock.to("/v1/categories")[0].query.get("counts"), "true");
  assert.deepEqual(jsonOut(list), [
    { id: 2, title: "News", feed_count: 1, total_unread: 3 },
  ]);

  const created = await runCli(
    ["categories", "create", "News", "--hide-globally", "--json"],
    env,
  );
  assert.equal(created.code, 0);
  assert.deepEqual(json(mock.to("/v1/categories").find((r) => r.method === "POST")!), {
    title: "News",
    hide_globally: true,
  });

  const renamed = await runCli(
    ["categories", "rename", "2", "World", "--no-hide-globally", "--json"],
    env,
  );
  assert.equal(renamed.code, 0);
  assert.deepEqual(json(mock.to("/v1/categories/2")[0]), {
    title: "World",
    hide_globally: false,
  });

  const updated = await runCli(
    ["categories", "update", "2", "--hide-globally", "--json"],
    env,
  );
  assert.equal(updated.code, 0);
  assert.deepEqual(json(mock.to("/v1/categories/2")[1]), { hide_globally: true });

  const none = await runCli(["categories", "update", "2", "--json"], env);
  expectJsonError(none, 2, "Nothing to update");
  assert.equal(mock.to("/v1/categories/2").length, 2);
});

test("users update exposes documented settings and validates options", async t => {
  const { env, mock } = await setup(t, (req, res) => {
    res.writeHead(201, { "content-type": "application/json" });
    res.end(JSON.stringify({ id: 1, username: "admin" }));
  });

  const run = await runCli(
    [
      "users", "update", "1", "--json",
      "--admin", "--theme", "dark_serif", "--language", "en_US", "--timezone", "UTC",
      "--entry-sorting-direction", "desc", "--entry-sorting-order", "created_at",
      "--entries-per-page", "50", "--categories-sorting-order", "alphabetical",
      "--default-home-page", "unread", "--display-mode", "standalone",
      "--gesture-nav", "tap", "--default-reading-speed", "250", "--cjk-reading-speed", "500",
      "--media-playback-rate", "1.5", "--external-font-hosts", "fonts.example.com",
      "--block-filter-entry-rules", "block", "--keep-filter-entry-rules", "keep",
      "--stylesheet", "body{}", "--custom-js", "void 0",
      "--mark-read-on-view", "--no-mark-read-on-media-player-completion",
      "--always-open-external-links", "--no-open-external-links-in-new-tab",
      "--keyboard-shortcuts", "--show-reading-time", "--no-entry-swipe",
    ],
    env,
  );
  assert.equal(run.code, 0);
  assert.deepEqual(json(mock.to("/v1/users/1")[0]), {
    is_admin: true,
    theme: "dark_serif",
    language: "en_US",
    timezone: "UTC",
    entry_sorting_direction: "desc",
    entry_sorting_order: "created_at",
    entries_per_page: 50,
    categories_sorting_order: "alphabetical",
    default_home_page: "unread",
    display_mode: "standalone",
    gesture_nav: "tap",
    default_reading_speed: 250,
    cjk_reading_speed: 500,
    media_playback_rate: 1.5,
    external_font_hosts: "fonts.example.com",
    block_filter_entry_rules: "block",
    keep_filter_entry_rules: "keep",
    stylesheet: "body{}",
    custom_js: "void 0",
    mark_read_on_view: true,
    mark_read_on_media_player_completion: false,
    always_open_external_links: true,
    open_external_links_in_new_tab: false,
    keyboard_shortcuts: true,
    show_reading_time: true,
    entry_swipe: false,
  });

  for (const args of [
    ["users", "update", "1", "--json", "--theme", "bogus"],
    ["users", "update", "1", "--json", "--entries-per-page", "0"],
    ["users", "update", "1", "--json", "--media-playback-rate", "5"],
  ]) {
    const bad = await runCli(args, env);
    assert.equal(bad.code, 2, `expected usage error for ${args.join(" ")}`);
  }
  assert.equal(mock.to("/v1/users/1").length, 1);
});

test("users create accepts external identity fields", async t => {
  const { env, mock } = await setup(t, (req, res) => {
    res.writeHead(201, { "content-type": "application/json" });
    res.end(JSON.stringify({ id: 5, username: "bob" }));
  });
  const run = await runCli(
    [
      "users", "create", "bob", "pw-123", "--json",
      "--admin", "--google-id", "g-1", "--openid-connect-id", "o-1",
    ],
    env,
  );
  assert.equal(run.code, 0);
  assert.deepEqual(json(mock.to("/v1/users")[0]), {
    username: "bob",
    password: "pw-123",
    is_admin: true,
    google_id: "g-1",
    openid_connect_id: "o-1",
  });
});

test("discover forwards documented fetch options", async t => {
  const { env, mock } = await setup(t, (req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end("[]");
  });
  const run = await runCli(
    [
      "discover", "http://site.example", "--json",
      "--user-agent", "UA", "--cookie", "C=1", "--username", "u", "--password", "p",
      "--proxy-url", "http://proxy:8", "--no-fetch-via-proxy",
      "--allow-self-signed-certificates", "--disable-http2",
    ],
    env,
  );
  assert.equal(run.code, 0);
  assert.deepEqual(json(mock.to("/v1/discover")[0]), {
    url: "http://site.example",
    user_agent: "UA",
    cookie: "C=1",
    username: "u",
    password: "p",
    proxy_url: "http://proxy:8",
    fetch_via_proxy: false,
    allow_self_signed_certificates: true,
    disable_http2: true,
  });
});

test("api-keys create requires a non-empty description", async t => {
  const { env, mock } = await setup(t);
  const missing = await runCli(["api-keys", "create", "--json"], env);
  expectJsonError(missing, 2, "--description");
  const empty = await runCli(["api-keys", "create", "--description", "   ", "--json"], env);
  expectJsonError(empty, 2, "must not be empty");
  assert.equal(mock.requests.length, 0);
});

test("enclosures get and update validate media_progression", async t => {
  const { env, mock } = await setup(t, (req, res) => {
    if (req.method === "PUT") {
      res.writeHead(204);
      res.end();
    } else {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ id: 7, media_progression: 5 }));
    }
  });

  const get = await runCli(["enclosures", "get", "7", "--json"], env);
  assert.equal(get.code, 0);
  assert.deepEqual(jsonOut(get), { id: 7, media_progression: 5 });

  const update = await runCli(
    ["enclosures", "update", "7", "--media-progression", "0", "--json"],
    env,
  );
  assert.equal(update.code, 0);
  assert.equal(mock.to("/v1/enclosures/7")[1].method, "PUT");
  assert.deepEqual(json(mock.to("/v1/enclosures/7")[1]), { media_progression: 0 });

  const negative = await runCli(
    ["enclosures", "update", "7", "--media-progression", "-1", "--json"],
    env,
  );
  expectJsonError(negative, 2, ">= 0");
  assert.equal(mock.to("/v1/enclosures/7").length, 2);
});

// ---------------------------------------------------------------- file/stdin input

const ENTRY_HTML = '<p>Line 1\n"quoted" & <b>bold</b>\n</p>\n';

test("entries update and feeds import-entry read exact content from files and stdin", async t => {
  const { env, mock, dirs } = await setup(t, (req, res) => {
    if (req.path === "/v1/entries/5") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ id: 5, content: "<p>saved</p>" }));
    } else if (req.path === "/v1/feeds/1/entries/import") {
      res.writeHead(201, { "content-type": "application/json" });
      res.end(JSON.stringify({ id: 9 }));
    }
  });
  const file = path.join(dirs.root, "entry.html");
  await writeFile(file, ENTRY_HTML, "utf8");
  const emptyFile = path.join(dirs.root, "empty.html");
  await writeFile(emptyFile, "", "utf8");

  const fromFile = await runCli(["entries", "update", "5", "--content-file", file, "--json"], env);
  assert.equal(fromFile.code, 0);
  assert.deepEqual(json(mock.to("/v1/entries/5")[0]), { content: ENTRY_HTML });

  const fromStdin = await runCli(
    ["entries", "update", "5", "--content-file", "-", "--json"],
    env,
    { input: "<p>from stdin</p>" },
  );
  assert.equal(fromStdin.code, 0);
  assert.deepEqual(json(mock.to("/v1/entries/5")[1]), { content: "<p>from stdin</p>" });

  const conflict = await runCli(
    ["entries", "update", "5", "--content", "x", "--content-file", file, "--json"],
    env,
  );
  expectJsonError(conflict, 2, "not both");
  const empty = await runCli(["entries", "update", "5", "--content-file", emptyFile, "--json"], env);
  expectJsonError(empty, 2, "cannot be empty");
  const missing = await runCli(
    ["entries", "update", "5", "--content-file", path.join(dirs.root, "missing.html"), "--json"],
    env,
  );
  expectJsonError(missing, 2, "Cannot read entry content");
  assert.equal(mock.to("/v1/entries/5").length, 2);

  const imported = await runCli(
    ["feeds", "import-entry", "1", "http://example.com/a", "--content-file", file, "--json"],
    env,
  );
  assert.equal(imported.code, 0);
  assert.deepEqual(jsonOut(imported), { id: 9 });
  assert.deepEqual(json(mock.to("/v1/feeds/1/entries/import")[0]), {
    url: "http://example.com/a",
    content: ENTRY_HTML,
  });

  const importConflict = await runCli(
    [
      "feeds", "import-entry", "1", "http://example.com/b",
      "--content", "x", "--content-file", file, "--json",
    ],
    env,
  );
  expectJsonError(importConflict, 2, "not both");
  assert.equal(mock.to("/v1/feeds/1/entries/import").length, 1);
});

test("password and cookie files strip one trailing newline and reject conflicting inputs", async t => {
  const { env, mock, dirs } = await setup(t, (req, res) => {
    res.writeHead(req.method === "POST" ? 201 : 200, { "content-type": "application/json" });
    res.end("{}");
  });
  const passwordFile = path.join(dirs.root, "password.txt");
  const cookieFile = path.join(dirs.root, "cookie.txt");
  await writeFile(passwordFile, "super-secret-pw\n", "utf8");
  await writeFile(cookieFile, "session=abc\r\n", "utf8");

  const created = await runCli(
    ["users", "create", "alice", "--password-file", passwordFile, "--json"],
    env,
  );
  assert.equal(created.code, 0);
  assert.deepEqual(json(mock.to("/v1/users")[0]), {
    username: "alice",
    password: "super-secret-pw",
    is_admin: false,
  });

  const createConflict = await runCli(
    ["users", "create", "bob", "inline-pw", "--password-file", passwordFile, "--json"],
    env,
  );
  expectJsonError(createConflict, 2, "not both");

  const createdStdin = await runCli(
    ["users", "create", "carol", "--password-file", "-", "--json"],
    env,
    { input: "stdin-pw\n" },
  );
  assert.equal(createdStdin.code, 0);
  assert.deepEqual(json(mock.to("/v1/users")[1]), {
    username: "carol",
    password: "stdin-pw",
    is_admin: false,
  });

  const updated = await runCli(
    ["users", "update", "1", "--password-file", passwordFile, "--json"],
    env,
  );
  assert.equal(updated.code, 0);
  assert.deepEqual(json(mock.to("/v1/users/1")[0]), { password: "super-secret-pw" });
  const updateConflict = await runCli(
    ["users", "update", "1", "--password", "x", "--password-file", passwordFile, "--json"],
    env,
  );
  expectJsonError(updateConflict, 2, "not both");

  const added = await runCli(
    [
      "feeds", "add", "http://example.com/f.xml",
      "--cookie-file", cookieFile, "--password-file", passwordFile, "--json",
    ],
    env,
  );
  assert.equal(added.code, 0);
  assert.deepEqual(json(mock.to("/v1/feeds")[0]), {
    feed_url: "http://example.com/f.xml",
    cookie: "session=abc",
    password: "super-secret-pw",
  });
  const addConflict = await runCli(
    ["feeds", "add", "http://example.com/f.xml", "--cookie", "manual", "--cookie-file", cookieFile, "--json"],
    env,
  );
  expectJsonError(addConflict, 2, "not both");

  const feedUpdated = await runCli(
    ["feeds", "update", "1", "--cookie-file", "-", "--password-file", passwordFile, "--json"],
    env,
    { input: "new=1\n" },
  );
  assert.equal(feedUpdated.code, 0);
  assert.deepEqual(json(mock.to("/v1/feeds/1")[0]), {
    password: "super-secret-pw",
    cookie: "new=1",
  });

  const discovered = await runCli(
    [
      "discover", "http://site.example",
      "--cookie-file", cookieFile, "--password-file", passwordFile, "--json",
    ],
    env,
  );
  assert.equal(discovered.code, 0);
  assert.deepEqual(json(mock.to("/v1/discover")[0]), {
    url: "http://site.example",
    cookie: "session=abc",
    password: "super-secret-pw",
  });
  const discoverConflict = await runCli(
    ["discover", "http://site.example", "--password", "x", "--password-file", passwordFile, "--json"],
    env,
  );
  expectJsonError(discoverConflict, 2, "not both");

  const twoStdin = await runCli(
    ["feeds", "add", "http://example.com/f.xml", "--cookie-file", "-", "--password-file", "-", "--json"],
    env,
    { input: "x" },
  );
  expectJsonError(twoStdin, 2, "Only one option can read from stdin");
  assert.equal(mock.to("/v1/users").length, 2);
  assert.equal(mock.to("/v1/feeds").length, 1);
});

test("global --api-key-file works from file and stdin, rejects empty/conflict, and redacts secrets", async t => {
  const { env, mock, dirs } = await setup(t, (req, res) => {
    res.writeHead(req.path === "/v1/feeds" ? 400 : 200, { "content-type": "application/json" });
    if (req.path === "/v1/feeds") {
      res.end(JSON.stringify({
        error_message: "bad password super-secret-pw cookie session=abc",
      }));
    } else {
      res.end(JSON.stringify({ version: "2.3.6" }));
    }
  });
  const noKeyEnv = { ...env, MINIFLUX_API_KEY: undefined };
  const keyFile = path.join(dirs.root, "api-key.txt");
  const passwordFile = path.join(dirs.root, "password.txt");
  const cookieFile = path.join(dirs.root, "cookie.txt");
  const emptyKeyFile = path.join(dirs.root, "empty-key.txt");
  await writeFile(keyFile, "file-key-987\r\n", "utf8");
  await writeFile(passwordFile, "super-secret-pw\n", "utf8");
  await writeFile(cookieFile, "session=abc\n", "utf8");
  await writeFile(emptyKeyFile, "\n", "utf8");

  const fromFile = await runCli(["version", "--json", "--api-key-file", keyFile], noKeyEnv);
  assert.equal(fromFile.code, 0);
  assert.equal(mock.to("/v1/version")[0].headers["x-auth-token"], "file-key-987");

  const fromStdin = await runCli(
    ["version", "--json", "--api-key-file", "-"],
    noKeyEnv,
    { input: "stdin-key-555\n" },
  );
  assert.equal(fromStdin.code, 0);
  assert.equal(mock.to("/v1/version")[1].headers["x-auth-token"], "stdin-key-555");

  const conflict = await runCli(
    ["version", "--json", "--api-key", "direct", "--api-key-file", keyFile],
    noKeyEnv,
  );
  expectJsonError(conflict, 2, "not both");
  const empty = await runCli(["version", "--json", "--api-key-file", emptyKeyFile], noKeyEnv);
  expectJsonError(empty, 2, "API key file is empty");
  const missing = await runCli(
    ["version", "--json", "--api-key-file", path.join(dirs.root, "no-such-key.txt")],
    noKeyEnv,
  );
  expectJsonError(missing, 2, "Cannot read API key");
  assert.equal(mock.to("/v1/version").length, 2);

  const redacted = await runCli(
    [
      "feeds", "add", "http://example.com/f.xml",
      "--password-file", passwordFile, "--cookie-file", cookieFile, "--json",
    ],
    env,
  );
  assert.equal(redacted.code, 1);
  const errorText = redacted.stdout;
  assert.ok(errorText.includes("[REDACTED]"));
  assert.ok(!errorText.includes("super-secret-pw"));
  assert.ok(!errorText.includes("session=abc"));

  const saveFile = path.join(dirs.root, "saved.json");
  const saveRejected = await runCli(
    ["config", "save", saveFile, "--url", "http://x", "--api-key-file", keyFile, "--json"],
    noKeyEnv,
  );
  expectJsonError(saveRejected, 2, "MINIFLUX_API_KEY");
  await assert.rejects(() => access(saveFile), Error);
});

test("import reads OPML from stdin and the same stdin cannot feed two inputs", async t => {
  const { env, mock } = await setup(t, (req, res) => {
    if (req.path === "/v1/import") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ status: "success" }));
    }
  });
  const stdinOpml = `${OPML}\n`;
  const imported = await runCli(["import", "-", "--json"], env, { input: stdinOpml });
  assert.equal(imported.code, 0);
  assert.deepEqual(jsonOut(imported), { status: "success" });
  const req = mock.to("/v1/import")[0];
  assert.equal(req.method, "POST");
  assert.equal(req.body, stdinOpml);

  const doubled = await runCli(
    ["entries", "update", "5", "--content-file", "-", "--api-key-file", "-", "--json"],
    env,
    { input: "<p>x</p>" },
  );
  expectJsonError(doubled, 2, "Only one option can read from stdin");
  assert.equal(mock.to("/v1/entries/5").length, 0);
});

// ---------------------------------------------------------------- priority features

test("entries output modes: raw, no-markdown, full-feed, fields, compact and ndjson", async t => {
  const { env, mock } = await setup(t, (req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
      if (req.path === "/v1/entries") {
        res.end(entriesResponse());
      } else if (req.path === "/v1/entries/1") {
        const parsed: unknown = JSON.parse(entriesResponse());
        if (
          parsed !== null &&
          typeof parsed === "object" &&
          "entries" in parsed &&
          Array.isArray(parsed.entries)
        ) {
          res.end(JSON.stringify(parsed.entries[0]));
        }
      }
  });

  const raw = await runCli(["entries", "list", "--json", "--raw"], env);
  assert.equal(raw.code, 0);
  const rawEntry = (jsonOut(raw) as Record<string, unknown>[])[0] as Record<string, unknown>;
  assert.equal(rawEntry.content, "<h1>Hello</h1><p>World</p>");
  assert.equal(rawEntry.original_content, "<b>orig body</b>");
  const rawFeed = rawEntry.feed as Record<string, unknown>;
  assert.equal(rawFeed.site_url, "http://s");
  assert.equal(rawFeed.token, "[REDACTED]");

  const htmlOnly = await runCli(
    ["entries", "list", "--json", "--no-markdown", "--full-feed"],
    env,
  );
  assert.equal(htmlOnly.code, 0);
  const htmlEntry = (jsonOut(htmlOnly) as Record<string, unknown>[])[0] as Record<string, unknown>;
  assert.equal(htmlEntry.content, "<h1>Hello</h1><p>World</p>");
  assert.equal((htmlEntry.feed as Record<string, unknown>).site_url, "http://s");

  const fields = await runCli(
    ["entries", "list", "--json", "--raw", "--fields", "id,title,content"],
    env,
  );
  assert.equal(fields.code, 0);
  const fieldEntry = (jsonOut(fields) as Record<string, unknown>[])[0] as Record<string, unknown>;
  assert.deepEqual(Object.keys(fieldEntry).sort(), ["content", "id", "title"]);
  assert.equal(fieldEntry.content, "<h1>Hello</h1><p>World</p>");

  const language = await runCli(
    ["entries", "list", "--json", "--fields", "id,language"],
    env,
  );
  assert.equal(language.code, 0);
  assert.deepEqual(jsonOut(language), [{ id: 1, language: "en" }, { id: 2 }]);

  const fieldsImplyJson = await runCli(
    ["entries", "list", "--fields", "id,title"],
    env,
  );
  assert.equal(fieldsImplyJson.code, 0);
  assert.deepEqual(jsonOut(fieldsImplyJson), [
    { id: 1, title: "Entry One" },
    { id: 2, title: "Entry Two" },
  ]);

  const get = await runCli(
    ["entries", "get", "1", "--json", "--raw", "--fields", "id,content"],
    env,
  );
  assert.equal(get.code, 0);
  assert.deepEqual(jsonOut(get), { id: 1, content: "<h1>Hello</h1><p>World</p>" });

  const beforeInvalid = mock.to("/v1/entries").length;
  const invalid = await runCli(["entries", "list", "--json", "--fields", "id,nope"], env);
  expectJsonError(invalid, 2, "Unknown entry field");
  const conflict = await runCli(
    ["entries", "list", "--json", "--metadata-only", "--fields", "id"],
    env,
  );
  expectJsonError(conflict, 2, "not both");
  assert.equal(mock.to("/v1/entries").length, beforeInvalid);

  const compact = await runCli(["entries", "list", "--compact"], env);
  assert.equal(compact.code, 0);
  assert.equal(compact.stdout.trimEnd().split("\n").length, 1);
  assert.equal((JSON.parse(compact.stdout) as unknown[]).length, 2);

  const ndjson = await runCli(["entries", "list", "--ndjson"], env);
  assert.equal(ndjson.code, 0);
  const lines = ndjson.stdout.trimEnd().split("\n");
  assert.equal(lines.length, 2);
  assert.equal((JSON.parse(lines[0] as string) as Record<string, unknown>).content, "# Hello\n\nWorld");
});

test("entries list --all pages through results up to --max-items", async t => {
  const { env, mock } = await setup(t, (req, res) => {
    if (req.path === "/v1/entries") {
      const offset = Number(req.query.get("offset") ?? "0");
      const limit = Number(req.query.get("limit") ?? "0");
      const all = [1, 2, 3, 4, 5].map((id) => ({ id, title: `E${id}` }));
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ total: all.length, entries: all.slice(offset, offset + limit) }));
    }
  });

  const run = await runCli(
    [
      "entries", "list", "--json", "--all",
      "--limit", "2", "--max-items", "3", "--with-total", "--fields", "id",
    ],
    env,
  );
  assert.equal(run.code, 0);
  assert.deepEqual(jsonOut(run), {
    total: 5,
    limit: 2,
    offset: 0,
    entries: [{ id: 1 }, { id: 2 }, { id: 3 }],
  });
  const reqs = mock.to("/v1/entries");
  assert.deepEqual(reqs.map((r) => r.query.get("offset")), ["0", "2"]);
  assert.deepEqual(reqs.map((r) => r.query.get("limit")), ["2", "1"]);

  const invalid = await runCli(["entries", "list", "--json", "--max-items", "3"], env);
  expectJsonError(invalid, 2, "--all");
  assert.equal(mock.to("/v1/entries").length, 2);
});

test("entries ids defaults to an ID array and supports --with-total", async t => {
  const { env } = await setup(t, (req, res) => {
    if (req.path === "/v1/entries/ids") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ total: 7, entry_ids: [1, 2] }));
    }
  });
  const plain = await runCli(["entries", "ids", "--json"], env);
  assert.equal(plain.code, 0);
  assert.deepEqual(jsonOut(plain), [1, 2]);
  const withTotal = await runCli(["entries", "ids", "--json", "--with-total"], env);
  assert.equal(withTotal.code, 0);
  assert.deepEqual(jsonOut(withTotal), { total: 7, entry_ids: [1, 2] });
});

test("HTTP Basic auth is used only when no API key is configured", async t => {
  const { env, mock, dirs } = await setup(t, (req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end("[]");
  });
  const noKeyEnv = { ...env, MINIFLUX_API_KEY: undefined };
  const basic = (value: string): string => `Basic ${Buffer.from(value).toString("base64")}`;

  const inline = await runCli(
    ["feeds", "list", "--json", "--basic-username", "alice", "--basic-password", "s3cret"],
    noKeyEnv,
  );
  assert.equal(inline.code, 0);
  let req = mock.to("/v1/feeds")[0];
  assert.equal(req.headers.authorization, basic("alice:s3cret"));
  assert.equal(req.headers["x-auth-token"], undefined);

  const pwFile = path.join(dirs.root, "basic-pw.txt");
  await writeFile(pwFile, "file-pw\n", "utf8");
  const fromFile = await runCli(
    ["feeds", "list", "--json", "--basic-username", "alice", "--basic-password-file", pwFile],
    noKeyEnv,
  );
  assert.equal(fromFile.code, 0);
  req = mock.to("/v1/feeds")[1];
  assert.equal(req.headers.authorization, basic("alice:file-pw"));

  const fromEnv = await runCli(
    ["feeds", "list", "--json"],
    { ...noKeyEnv, MINIFLUX_USERNAME: "envuser", MINIFLUX_PASSWORD: "envpass" },
  );
  assert.equal(fromEnv.code, 0);
  req = mock.to("/v1/feeds")[2];
  assert.equal(req.headers.authorization, basic("envuser:envpass"));

  const conflict = await runCli(
    [
      "feeds", "list", "--json",
      "--basic-username", "alice", "--basic-password", "x", "--basic-password-file", pwFile,
    ],
    noKeyEnv,
  );
  expectJsonError(conflict, 2, "not both");
  const missing = await runCli(
    ["feeds", "list", "--json", "--basic-username", "alice"],
    noKeyEnv,
  );
  expectJsonError(missing, 2, "requires both");
  assert.equal(mock.to("/v1/feeds").length, 3);

  const keyWins = await runCli(
    ["feeds", "list", "--json", "--basic-username", "alice", "--basic-password", "x"],
    env,
  );
  assert.equal(keyWins.code, 0);
  req = mock.to("/v1/feeds")[3];
  assert.equal(req.headers["x-auth-token"], API_KEY);
  assert.equal(req.headers.authorization, undefined);
});

test("global --timeout and --retry apply to GET requests only", async t => {
  const { env, mock } = await setup(t, (req, res, index) => {
    if (req.path === "/v1/version") {
      if (index === 0) {
        res.writeHead(503, { "content-type": "application/json" });
        res.end(JSON.stringify({ error_message: "temporary" }));
      } else {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ version: "2.3.6" }));
      }
    } else if (req.path === "/v1/feeds") {
      res.writeHead(503, { "content-type": "application/json" });
      res.end(JSON.stringify({ error_message: "down" }));
    }
  });

  const badTimeout = await runCli(["version", "--json", "--timeout", "0"], env);
  expectJsonError(badTimeout, 2, ">= 1");
  const badRetry = await runCli(["version", "--json", "--retry", "11"], env);
  expectJsonError(badRetry, 2, "<= 10");
  assert.equal(mock.requests.length, 0);

  const retried = await runCli(["version", "--json", "--retry", "1"], env);
  assert.equal(retried.code, 0);
  assert.deepEqual(jsonOut(retried), { version: "2.3.6" });
  assert.equal(mock.to("/v1/version").length, 2);

  const post = await runCli(
    ["feeds", "add", "http://example.com/f.xml", "--json", "--retry", "2"],
    env,
  );
  assert.equal(post.code, 1);
  assert.equal(mock.to("/v1/feeds").length, 1, "POST must not be retried");
});

test("global --timeout aborts slow API requests", async t => {
  const { env } = await setup(t, (_req, res) => {
    // Integration test against the real request timeout: deterministic fake timers cannot cross the CLI process boundary.
    const timer = setTimeout(() => {
      if (!res.writableEnded && !res.destroyed) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ version: "slow" }));
      }
    }, 1200);
    res.on("close", () => clearTimeout(timer));
    return false;
  });
  const run = await runCli(["version", "--json", "--timeout", "1"], env);
  assert.equal(run.code, 1);
  const parsed = jsonOut(run) as Record<string, unknown>;
  assert.ok(String(parsed.error_message).includes("timed out after 1 seconds"));
});

test("api-keys create --token-file writes a private token file without printing it", async t => {
  const { env, mock, dirs } = await setup(t, (req, res) => {
    if (req.path === "/v1/api-keys" && req.method === "POST") {
      const description = (req.json as Record<string, unknown>).description;
      const status = description === "fail" ? 500 : 201;
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify({
        id: 9,
        description,
        token: status === 201 ? "tok-secret-value-123" : undefined,
        error_message: status === 500 ? "boom" : undefined,
      }));
    }
  });
  const file = path.join(dirs.root, "created-key.txt");
  const run = await runCli(
    ["api-keys", "create", "--description", "file key", "--token-file", file, "--json"],
    env,
  );
  assert.equal(run.code, 0);
  const parsed = jsonOut(run) as Record<string, unknown>;
  assert.equal(parsed.id, 9);
  assert.equal(parsed.token, "[REDACTED]");
  assert.equal(parsed.token_file, file);
  assert.ok(!run.stdout.includes("tok-secret-value-123"));
  assert.equal(await readFile(file, "utf8"), "tok-secret-value-123\n");
  if (process.platform !== "win32") {
    assert.equal((await stat(file)).mode & 0o777, 0o600);
  }

  const again = await runCli(
    ["api-keys", "create", "--description", "file key", "--token-file", file, "--json"],
    env,
  );
  expectJsonError(again, 2, "already exists");
  assert.equal(mock.to("/v1/api-keys").length, 1);
  assert.equal(await readFile(file, "utf8"), "tok-secret-value-123\n");

  const failFile = path.join(dirs.root, "failed-key.txt");
  const failed = await runCli(
    ["api-keys", "create", "--description", "fail", "--token-file", failFile, "--json"],
    env,
  );
  assert.equal(failed.code, 1);
  await assert.rejects(() => access(failFile), Error);
  assert.equal(mock.to("/v1/api-keys").length, 2);
});

test("bare subcommand groups print their own help and root help has one Commands section", async t => {
  const { env } = await setup(t);
  const rootHelp = await runCli(["--help"], env);
  assert.equal(rootHelp.code, 0);
  assert.equal(rootHelp.stdout.match(/^Commands:/gm)?.length, 1);

  const feedsHelp = await runCli(["feeds"], env);
  assert.equal(feedsHelp.code, 0);
  assert.ok(feedsHelp.stdout.includes("Usage: miniflux-cli feeds"));
  assert.ok(feedsHelp.stdout.includes("import-entry"));

  const entriesHelp = await runCli(["entries"], env);
  assert.equal(entriesHelp.code, 0);
  assert.ok(entriesHelp.stdout.includes("Usage: miniflux-cli entries"));
  assert.ok(entriesHelp.stdout.includes("mark"));
  assert.ok(entriesHelp.stdout.includes("search"));
  assert.ok(
    entriesHelp.stdout.includes("ranked retrieval"),
    "entries help should route relevance search to entries search",
  );
});

test("entries list --search help points to entries search; search help documents continuation", async t => {
  const { env } = await setup(t);
  const listHelp = await runCli(["entries", "list", "--help"], env);
  assert.equal(listHelp.code, 0);
  assert.ok(listHelp.stdout.includes("entries search"));
  assert.ok(listHelp.stdout.includes("time-ordered") || listHelp.stdout.includes("time order"));

  const searchHelp = await runCli(["entries", "search", "--help"], env);
  assert.equal(searchHelp.code, 0);
  assert.ok(searchHelp.stdout.includes("--json"));
  assert.ok(searchHelp.stdout.includes("truncated"));
  assert.ok(searchHelp.stdout.includes("non-empty"));
  assert.ok(searchHelp.stdout.includes("agent default"));
});

test("entries list --with-total implies JSON and --all stops cleanly with non-zero offset", async t => {
  const { env, mock } = await setup(t, (req, res) => {
    if (req.path === "/v1/entries") {
      const offset = Number(req.query.get("offset") ?? "0");
      const limit = Number(req.query.get("limit") ?? "0");
      const all = [1, 2, 3, 4].map((id) => ({ id, title: `E${id}` }));
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ total: all.length, entries: all.slice(offset, offset + limit) }));
    }
  });

  const withTotal = await runCli(["entries", "list", "--with-total", "--limit", "2"], env);
  assert.equal(withTotal.code, 0);
  const parsed = jsonOut(withTotal) as Record<string, unknown>;
  assert.equal(parsed.total, 4);
  assert.equal((parsed.entries as unknown[]).length, 2);

  const pagedOffset = await runCli(
    ["entries", "list", "--all", "--offset", "2", "--limit", "2", "--fields", "id"],
    env,
  );
  assert.equal(pagedOffset.code, 0);
  assert.deepEqual(jsonOut(pagedOffset), [{ id: 3 }, { id: 4 }]);
  assert.equal(mock.to("/v1/entries").length, 2, "must not issue an extra request past total");
});

test("entries mark --ids-file accepts text, JSON array, and entries ids --with-total objects", async t => {
  const { env, mock, dirs } = await setup(t, (_req, res) => {
    res.writeHead(204);
    res.end();
  });

  const idsFile = path.join(dirs.root, "ids.txt");
  await writeFile(idsFile, "10, 11\n12\n", "utf8");

  const fromFile = await runCli(["entries", "mark", "--status", "read", "--ids-file", idsFile, "--json"], env);
  assert.equal(fromFile.code, 0);
  assert.deepEqual(json(mock.to("/v1/entries")[0]), { entry_ids: [10, 11, 12], status: "read" });

  const fromJsonArray = await runCli(
    ["entries", "mark", "--starred", "--ids-file", "-", "--json"],
    env,
    { input: "[21, 22]\n" },
  );
  assert.equal(fromJsonArray.code, 0);
  assert.deepEqual(json(mock.to("/v1/entries")[1]), { entry_ids: [21, 22], starred: true });

  const fromWithTotal = await runCli(
    ["entries", "mark", "--no-starred", "--ids-file", "-", "--json"],
    env,
    { input: JSON.stringify({ total: 2, entry_ids: [31, 32] }) },
  );
  assert.equal(fromWithTotal.code, 0);
  assert.deepEqual(json(mock.to("/v1/entries")[2]), { entry_ids: [31, 32], starred: false });

  const conflict = await runCli(
    ["entries", "mark", "1", "--status", "read", "--ids-file", idsFile, "--json"],
    env,
  );
  expectJsonError(conflict, 2, "not both");

  const missingIds = await runCli(["entries", "mark", "--status", "read", "--json"], env);
  expectJsonError(missingIds, 2, "Specify at least one entry ID");

  const emptyStdin = await runCli(
    ["entries", "mark", "--status", "read", "--ids-file", "-", "--json"],
    env,
    { input: "[]\n" },
  );
  expectJsonError(emptyStdin, 2, "No entry IDs provided");
  assert.equal(mock.to("/v1/entries").length, 3);
});

test("validation rejects empty required strings, unsafe integers, and lists valid --fields", async t => {
  const { env, mock } = await setup(t, (req, res) => {
    if (req.path === "/v1/feeds/1/entries/import") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ id: 9 }));
    } else if (req.path === "/v1/export") {
      res.writeHead(200, { "content-type": "text/xml" });
      res.end(`${OPML}\n`);
    }
  });

  const unstarredImport = await runCli(
    ["feeds", "import-entry", "1", "http://example.com/a", "--no-starred", "--json"],
    env,
  );
  assert.equal(unstarredImport.code, 0);
  assert.deepEqual(json(mock.to("/v1/feeds/1/entries/import")[0]), {
    url: "http://example.com/a",
    starred: false,
  });

  const exportWithNewline = await runCli(["export"], env);
  assert.equal(exportWithNewline.code, 0);
  assert.equal(exportWithNewline.stdout, `${OPML}\n`);

  const beforeInvalid = mock.requests.length;
  const invalidField = await runCli(["entries", "list", "--json", "--fields", "id,bogus"], env);
  expectJsonError(invalidField, 2, "Valid fields:");

  const cases: string[][] = [
    ["feeds", "add", "   ", "--json"],
    ["feeds", "update", "1", "--title", "", "--json"],
    ["feeds", "update", "1", "--feed-url", "", "--json"],
    ["feeds", "update", "1", "--site-url", " ", "--json"],
    ["feeds", "import-entry", "1", "", "--json"],
    ["categories", "create", "  ", "--json"],
    ["categories", "rename", "1", "", "--json"],
    ["categories", "update", "1", "--title", "", "--json"],
    ["users", "get", "///", "--json"],
    ["discover", "", "--json"],
    ["entries", "get", "99999999999999999999", "--json"],
    ["entries", "mark", "99999999999999999999", "--status", "read", "--json"],
  ];
  for (const args of cases) {
    const res = await runCli(args, env);
    expectJsonError(res, 2, "");
  }
  assert.equal(mock.requests.length, beforeInvalid, "invalid inputs must not send HTTP requests");
});

// ---------------------------------------------------------------- entries search

function searchEntry(
  id: number,
  title: string,
  content: string,
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    id,
    title,
    url: `https://example.com/${id}`,
    author: "Author",
    published_at: "2026-12-01T00:00:00Z",
    status: "unread",
    starred: false,
    reading_time: 2,
    tags: [],
    feed: { id: 1, title: "Feed", site_url: "https://example.com" },
    content,
    ...extra,
  };
}

test("entries search auto CJK reranks server recall when quality hits suffice", async t => {
  const entries = [
    searchEntry(1, "普通文章", "<p>没有相关词。</p>"),
    searchEntry(
      2,
      "面向大语言模型的检索增强生成系统优化实践",
      "<p>这是关于检索增强生成与知识库检索的中文长文。</p>",
      { tags: ["ai"], feed: { id: 2, title: "中文源", site_url: "https://feed.example" } },
    ),
    searchEntry(3, "检索增强实战", "<p>本文讲解检索增强与知识库。</p>"),
    searchEntry(4, "检索增强案例", "<p>检索增强应用案例。</p>"),
  ];
  const { env, mock } = await setup(t, (req, res) => {
    if (req.path === "/v1/entries") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ total: entries.length, entries }));
    }
  });

  const run = await runCli(
    ["--json", "entries", "search", "检索增强", "--pool", "10", "--snippet-chars", "60"],
    env,
  );
  assert.equal(run.code, 0, run.stderr);
  const parsed = jsonOut(run) as Record<string, unknown>;
  assert.equal(parsed.mode, "auto");
  assert.equal(parsed.strategy, "server+rerank");
  assert.deepEqual(parsed.queries, ["检索增强"]);
  assert.equal(parsed.total_hits, 3);
  assert.equal(parsed.returned, 3);
  const coverage = parsed.coverage as Record<string, unknown>;
  assert.equal(coverage.scanned_entries, 4);
  assert.equal(coverage.pool_limit, 10);
  assert.equal(coverage.server_total, 4);
  assert.equal(coverage.server_total_scope, "query");
  assert.equal(coverage.truncated, false);
  assert.ok(typeof coverage.oldest_published_at === "string");
  assert.ok(typeof coverage.oldest_published_ts === "number");
  assert.equal("next" in coverage, false);
  const results = parsed.results as Record<string, unknown>[];
  assert.equal(results.length, 3);
  assert.ok(results.some((result) => result.id === 2));
  assert.ok(!results.some((result) => result.id === 1));
  assert.equal("content" in results[0]!, false);
  assert.ok(Array.isArray(results[0]!.matched_terms));
  assert.ok((results[0]!.matched_fields as string[]).includes("title"));
  const snippets = results[0]!.snippets as string[];
  assert.ok(snippets.length > 0);
  assert.ok(snippets[0]!.includes("检索"));
  assert.ok(!snippets[0]!.includes("<p>"));
  const chineseResult = results.find((result) => result.id === 2)!;
  assert.deepEqual(chineseResult.feed, { id: 2, title: "中文源" });

  assert.equal(mock.requests.length, 1);
  const req = mock.requests[0]!;
  assert.equal(req.query.get("search"), "检索增强");
  assert.equal(req.query.get("order"), "published_at");
  assert.equal(req.query.get("direction"), "desc");
  assert.equal(req.query.get("limit"), "10");
  assert.equal(req.query.get("offset"), "0");
});

test("entries search auto CJK falls back and merges scan candidates with server recall", async t => {
  const oldMcp = searchEntry(
    100,
    "MCP 协议历史",
    "<p>Old article about MCP 协议 and tool calls.</p>",
    { published_at: "2025-01-01T00:00:00Z" },
  );
  const recentProtocol = searchEntry(
    2,
    "MCP 协议实战",
    "<p>正文讲解MCP协议与工具调用。</p>",
    { published_at: "2026-12-10T00:00:00Z" },
  );
  const unrelatedRecent = searchEntry(
    3,
    "周报",
    "<p>本周无相关内容。</p>",
    { published_at: "2026-12-11T00:00:00Z" },
  );
  const { env, mock } = await setup(t, (req, res) => {
    if (req.path !== "/v1/entries") return;
    const search = req.query.get("search");
    let list: Record<string, unknown>[];
    if (search === "MCP") list = [oldMcp];
    else if (search === "MCP 协议") list = [];
    else list = [unrelatedRecent, recentProtocol];
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ total: list.length, entries: list }));
  });

  const run = await runCli(
    ["--json", "entries", "search", "MCP", "-q", "MCP 协议"],
    env,
  );
  assert.equal(run.code, 0, run.stderr);
  const parsed = jsonOut(run) as Record<string, unknown>;
  assert.equal(parsed.strategy, "server+fallback-scan");
  assert.equal(parsed.total_hits, 2);
  const coverage = parsed.coverage as Record<string, unknown>;
  assert.equal(coverage.scanned_entries, 3);
  assert.equal(coverage.server_total, 2);
  assert.equal(coverage.server_total_scope, "mixed");
  assert.equal(coverage.fallback_reason, "cjk_zero_server_recall");
  assert.equal(coverage.truncated, false);
  const results = parsed.results as Record<string, unknown>[];
  const ids = results.map((result) => result.id);
  assert.ok(ids.includes(100), "scan fallback must retain server-recalled older entries");
  assert.ok(ids.includes(2), "scan fallback must include newly scanned entries");
  assert.ok(!ids.includes(3));

  assert.equal(mock.requests.length, 3);
  const searchValues = mock.requests
    .map((req) => req.query.get("search"))
    .filter((value): value is string => value !== null)
    .sort();
  assert.deepEqual(searchValues, ["MCP", "MCP 协议"].sort());
  assert.equal(mock.requests.filter((req) => !req.query.has("search")).length, 1);
});

test("entries search auto CJK single query zero server recall records zero_local_hits", async t => {
  const entries = [
    searchEntry(1, "检索增强实践", "<p>检索增强生成与知识库。</p>"),
    searchEntry(2, "普通文章", "<p>没有相关词。</p>"),
  ];
  const { env, mock } = await setup(t, (req, res) => {
    if (req.path !== "/v1/entries") return;
    const search = req.query.get("search");
    const list = search === "检索增强" ? [] : entries;
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ total: list.length, entries: list }));
  });
  const run = await runCli(["--json", "entries", "search", "检索增强"], env);
  assert.equal(run.code, 0, run.stderr);
  const parsed = jsonOut(run) as Record<string, unknown>;
  assert.equal(parsed.strategy, "server+fallback-scan");
  const coverage = parsed.coverage as Record<string, unknown>;
  assert.equal(coverage.fallback_reason, "zero_local_hits");
  assert.equal(mock.requests.length, 2);
  assert.equal(mock.requests[0]!.query.get("search"), "检索增强");
  assert.equal(mock.requests[1]!.query.has("search"), false);
});

test("entries search auto CJK falls back on a single partial server hit", async t => {
  const partial = searchEntry(10, "增强方法总结", "<p>只讨论增强方法。</p>");
  const full = searchEntry(11, "检索增强实践", "<p>检索增强生成与知识库。</p>");
  const { env } = await setup(t, (req, res) => {
    if (req.path !== "/v1/entries") return;
    const search = req.query.get("search");
    const list = search === "检索增强" ? [partial] : [partial, full];
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ total: list.length, entries: list }));
  });

  const run = await runCli(
    ["--json", "entries", "search", "检索增强", "--limit", "5"],
    env,
  );
  assert.equal(run.code, 0, run.stderr);
  const parsed = jsonOut(run) as Record<string, unknown>;
  assert.equal(parsed.strategy, "server+fallback-scan");
  const coverage = parsed.coverage as Record<string, unknown>;
  assert.equal(coverage.server_total_scope, "mixed");
  assert.equal(coverage.server_total, 2);
  assert.equal(coverage.scanned_entries, 2);
  const results = parsed.results as Record<string, unknown>[];
  assert.equal(results[0]!.id, 11);
  assert.ok(results.some((result) => result.id === 10));
});

test("entries search mode scan reports window-scoped coverage", async t => {
  const entries = [searchEntry(2, "中文检索", "<p>检索 内容</p>")];
  const { env, mock } = await setup(t, (req, res) => {
    if (req.path === "/v1/entries") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ total: entries.length, entries }));
    }
  });
  const run = await runCli(["--json", "entries", "search", "检索", "--mode", "scan"], env);
  assert.equal(run.code, 0, run.stderr);
  const parsed = jsonOut(run) as Record<string, unknown>;
  assert.equal(parsed.strategy, "window-scan");
  assert.equal(parsed.total_hits, 1);
  const coverage = parsed.coverage as Record<string, unknown>;
  assert.equal(coverage.server_total_scope, "window");
  assert.equal(coverage.server_total, 1);
  assert.equal(mock.requests.length, 1);
  assert.equal(mock.requests[0]!.query.has("search"), false);
});

test("entries search auto English reranks server recall and falls back to scan on zero hits", async t => {
  const core = searchEntry(
    1,
    "PostgreSQL Indexing Deep Dive",
    `<p>${"postgresql indexing ".repeat(12)}</p>`,
    { published_at: "2026-01-01T00:00:00Z" },
  );
  const recent = searchEntry(
    2,
    "Weekly news",
    "<p>We mention indexing once near the end.</p>",
    { published_at: "2026-12-15T00:00:00Z" },
  );
  let serverHasHits = true;
  const { env, mock } = await setup(t, (req, res) => {
    if (req.path !== "/v1/entries") return;
    const hasSearch = req.query.has("search");
    const list = hasSearch ? (serverHasHits ? [recent, core] : []) : [recent, core];
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ total: list.length, entries: list }));
  });

  const rerank = await runCli(
    ["--json", "entries", "search", "postgresql indexing", "--pool", "2"],
    env,
  );
  assert.equal(rerank.code, 0, rerank.stderr);
  const rerankParsed = jsonOut(rerank) as Record<string, unknown>;
  assert.equal(rerankParsed.strategy, "server+rerank");
  assert.equal(rerankParsed.total_hits, 2);
  const rerankCoverage = rerankParsed.coverage as Record<string, unknown>;
  assert.equal(rerankCoverage.server_total_scope, "query");
  assert.equal(rerankCoverage.fallback_reason, "skipped_pool_saturated");
  const rerankResults = rerankParsed.results as Record<string, unknown>[];
  assert.equal(rerankResults[0]!.id, 1);
  assert.ok(!(rerankResults[0]!.matched_fields as string[]).includes("author"));
  assert.equal(mock.requests.length, 1);
  assert.equal(mock.requests[0]!.query.get("search"), "postgresql indexing");

  serverHasHits = false;
  const beforeFallback = mock.requests.length;
  const fallback = await runCli(["--json", "entries", "search", "postgresql indexing"], env);
  assert.equal(fallback.code, 0, fallback.stderr);
  const fallbackParsed = jsonOut(fallback) as Record<string, unknown>;
  assert.equal(fallbackParsed.strategy, "server+fallback-scan");
  assert.equal((fallbackParsed.coverage as Record<string, unknown>).fallback_reason, "zero_local_hits");
  assert.equal((fallbackParsed.coverage as Record<string, unknown>).server_total_scope, "mixed");
  const fallbackResults = fallbackParsed.results as Record<string, unknown>[];
  assert.equal(fallbackResults[0]!.id, 1);
  const fallbackRequests = mock.requests.slice(beforeFallback);
  assert.equal(fallbackRequests.length, 2);
  assert.equal(fallbackRequests[0]!.query.get("search"), "postgresql indexing");
  assert.equal(fallbackRequests[1]!.query.has("search"), false);

  serverHasHits = false;
  const beforeServer = mock.requests.length;
  const serverOnly = await runCli(
    ["--json", "entries", "search", "postgresql indexing", "--mode", "server"],
    env,
  );
  assert.equal(serverOnly.code, 0, serverOnly.stderr);
  const serverParsed = jsonOut(serverOnly) as Record<string, unknown>;
  assert.equal(serverParsed.strategy, "server+rerank");
  assert.deepEqual(serverParsed.results, []);
  assert.equal("fallback_reason" in (serverParsed.coverage as Record<string, unknown>), false);
  assert.equal(mock.requests.length - beforeServer, 1);
});

test("entries search auto non-CJK weak hits fall back when pool is not saturated", async t => {
  const strong = searchEntry(
    10,
    "PostgreSQL indexing internals",
    "<p>postgresql indexing internals</p>",
    { published_at: "2026-12-10T00:00:00Z" },
  );
  const weak = searchEntry(
    11,
    "Weekly notes",
    "<p>Only indexing is mentioned once.</p>",
    { published_at: "2026-12-12T00:00:00Z" },
  );
  const older = searchEntry(
    12,
    "PostgreSQL indexing history",
    "<p>Old postgresql indexing article with both terms.</p>",
    { published_at: "2025-01-01T00:00:00Z" },
  );
  const { env, mock } = await setup(t, (req, res) => {
    if (req.path !== "/v1/entries") return;
    const hasSearch = req.query.has("search");
    const list = hasSearch ? [weak, strong] : [weak, strong, older];
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ total: list.length, entries: list }));
  });
  const run = await runCli(
    ["--json", "entries", "search", "postgresql indexing", "--limit", "5", "--pool", "10"],
    env,
  );
  assert.equal(run.code, 0, run.stderr);
  const parsed = jsonOut(run) as Record<string, unknown>;
  assert.equal(parsed.strategy, "server+fallback-scan");
  const coverage = parsed.coverage as Record<string, unknown>;
  assert.equal(coverage.fallback_reason, "low_strong_hits");
  assert.equal(coverage.server_total_scope, "mixed");
  assert.equal(mock.requests.length, 2);
  assert.equal(mock.requests[0]!.query.get("search"), "postgresql indexing");
  assert.equal(mock.requests[1]!.query.has("search"), false);
  const ids = (parsed.results as Record<string, unknown>[]).map((result) => result.id);
  assert.ok(ids.includes(12), "fallback scan must recover older strong entry");
});

test("entry time filters accept Unix seconds and RFC3339 timestamps with timezone", async t => {
  const { env, mock } = await setup(t, (req, res) => {
    if (req.path === "/v1/entries") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ total: 0, entries: [] }));
    }
  });
  const afterIso = "2026-12-01T00:00:00Z";
  const beforeIso = "2026-12-10T08:00:00+08:00";
  const changedAfterIso = "2026-12-02T03:04:05.999-05:30";
  const changedBeforeIso = "2026-12-03T00:00:00+00:00";
  const list = await runCli(
    [
      "--json",
      "entries",
      "list",
      "--published-after",
      afterIso,
      "--published-before",
      beforeIso,
      "--changed-after",
      changedAfterIso,
      "--changed-before",
      changedBeforeIso,
    ],
    env,
  );
  assert.equal(list.code, 0, list.stderr);
  const req = mock.requests[0]!;
  assert.equal(req.query.get("published_after"), String(Math.floor(Date.parse(afterIso) / 1000)));
  assert.equal(req.query.get("published_before"), String(Math.floor(Date.parse(beforeIso) / 1000)));
  assert.equal(req.query.get("changed_after"), String(Math.floor(Date.parse(changedAfterIso) / 1000)));
  assert.equal(req.query.get("changed_before"), String(Math.floor(Date.parse(changedBeforeIso) / 1000)));

  const alias = await runCli(
    ["--json", "entries", "list", "--after", afterIso, "--before", beforeIso],
    env,
  );
  assert.equal(alias.code, 0, alias.stderr);
  const aliasReq = mock.requests[1]!;
  assert.equal(aliasReq.query.get("published_after"), String(Math.floor(Date.parse(afterIso) / 1000)));
  assert.equal(aliasReq.query.get("published_before"), String(Math.floor(Date.parse(beforeIso) / 1000)));
  const epochBoundary = "1969-12-31T23:59:59-01:00";
  const boundary = await runCli(
    ["--json", "entries", "list", "--published-before", epochBoundary],
    env,
  );
  assert.equal(boundary.code, 0, boundary.stderr);
  assert.equal(
    mock.requests[2]!.query.get("published_before"),
    String(Math.floor(Date.parse(epochBoundary) / 1000)),
  );
  const before = mock.requests.length;
  for (const bad of [
    "2026-12-09",
    "2026-12-09T00:00:00",
    "2026-02-30T00:00:00Z",
    "2026-12-09T25:00:00Z",
    "not-a-date",
    "-5",
    "1970-01-01T00:00:00+01:00",
  ]) {
    const run = await runCli(["--json", "entries", "list", `--published-before=${bad}`], env);
    expectJsonError(run, 2, "");
  }
  assert.equal(mock.requests.length, before);
});

test("entries search normalizes quoted queries for server recall and supports --exclude", async t => {
  const entries = [
    searchEntry(1, "MCP 协议实战", "<p>MCP 协议 details</p>"),
    searchEntry(2, "MCP and 协议", "<p>MCP then 协议 separated</p>"),
    searchEntry(3, "AI news", "<p>ai news</p>"),
    searchEntry(4, "Email train news", "<p>email train news</p>"),
  ];
  const { env, mock } = await setup(t, (req, res) => {
    if (req.path !== "/v1/entries") return;
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ total: entries.length, entries }));
  });
  const quoted = await runCli(
    ["--json", "entries", "search", '"MCP 协议"', "--mode", "server"],
    env,
  );
  assert.equal(quoted.code, 0, quoted.stderr);
  assert.equal(mock.requests[0]!.query.get("search"), "MCP 协议");
  const quotedResults = (jsonOut(quoted) as Record<string, unknown>).results as Record<string, unknown>[];
  assert.deepEqual(quotedResults.map((result) => result.id), [1]);

  const unmatched = await runCli(
    ["--json", "entries", "search", 'foo "bar', "--mode", "server"],
    env,
  );
  assert.equal(unmatched.code, 0, unmatched.stderr);
  assert.equal(mock.requests[1]!.query.get("search"), "foo bar");

  const excluded = await runCli(
    ["--json", "entries", "search", "news", "--exclude", "ai", "--mode", "server"],
    env,
  );
  assert.equal(excluded.code, 0, excluded.stderr);
  const excludedResults = (jsonOut(excluded) as Record<string, unknown>).results as Record<string, unknown>[];
  assert.deepEqual(excludedResults.map((result) => result.id), [4]);
  assert.equal(mock.requests.length, 3);
  assert.equal(mock.requests[2]!.query.get("search"), "news");

  const before = mock.requests.length;
  for (const args of [
    ["--json", "entries", "search", "news", "--exclude", "   "],
    ["--json", "entries", "search", "news", "--exclude", "-ai"],
    ["--json", "entries", "search", "news", "--exclude", "ai", "--exclude", ""],
  ]) {
    const run = await runCli(args, env);
    expectJsonError(run, 2, "");
  }
  assert.equal(mock.requests.length, before);
});

test("entries search multi-query RRF fuses server results without duplicates", async t => {
  const entries = [
    searchEntry(1, "MCP and Model Context Protocol", "<p>Both MCP and Model Context Protocol appear.</p>"),
    searchEntry(2, "MCP only", "<p>MCP mention only.</p>"),
    searchEntry(3, "Model Context Protocol only", "<p>Model Context Protocol mention only.</p>"),
  ];
  const { env, mock } = await setup(t, (req, res) => {
    if (req.path !== "/v1/entries") return;
    const query = req.query.get("search") ?? "";
    const list =
      query === "MCP"
        ? [entries[1]!, entries[0]!]
        : query === "Model Context Protocol"
          ? [entries[2]!, entries[0]!]
          : [];
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ total: list.length, entries: list }));
  });

  const run = await runCli(
    ["--json", "entries", "search", "MCP", "-q", "Model Context Protocol", "-q", " MCP "],
    env,
  );
  assert.equal(run.code, 0, run.stderr);
  const parsed = jsonOut(run) as Record<string, unknown>;
  assert.deepEqual(parsed.queries, ["MCP", "Model Context Protocol"]);
  const results = parsed.results as Record<string, unknown>[];
  const ids = results.map((result) => result.id);
  assert.equal(new Set(ids).size, ids.length);
  assert.equal(ids[0], 1);
  assert.ok(ids.includes(2) && ids.includes(3));
  assert.equal(mock.requests.length, 2);
  assert.deepEqual(
    mock.requests.map((req) => req.query.get("search")).sort(),
    ["MCP", "Model Context Protocol"].sort(),
  );
});

test("entries search server recall uses bounded multi-query concurrency", async t => {
  const queries = ["alpha", "beta", "gamma", "delta", "epsilon"];
  const pending: ServerResponse[] = [];
  let inFlight = 0;
  let maxInFlight = 0;
  const finish = (res: ServerResponse): void => {
    inFlight -= 1;
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ total: 0, entries: [] }));
  };
  const { env, mock } = await setup(t, (req, res, index) => {
    if (req.path !== "/v1/entries") return;
    inFlight += 1;
    maxInFlight = Math.max(maxInFlight, inFlight);
    pending.push(res);
    // Release a full concurrency wave once 4 requests overlap, plus the tail request.
    if (pending.length === 4 || index === queries.length - 1) {
      for (const held of pending.splice(0)) finish(held);
    }
    return false;
  });
  const run = await runCli(
    [
      "--timeout",
      "1",
      "--retry",
      "0",
      "--json",
      "entries",
      "search",
      "--mode",
      "server",
      ...queries.flatMap((query) => ["-q", query]),
    ],
    env,
  );
  assert.equal(run.code, 0, run.stderr);
  const parsed = jsonOut(run) as Record<string, unknown>;
  assert.equal(parsed.strategy, "server+rerank");
  assert.deepEqual(parsed.queries, queries);
  assert.equal(mock.requests.length, queries.length);
  assert.equal(maxInFlight, 4);
  assert.deepEqual(
    mock.requests.map((req) => req.query.get("search")).sort(),
    [...queries].sort(),
  );
});

test("entries search uses 200-sized first page and bounded concurrent pagination", async t => {
  const total = 2000;
  let expectedTail = 0;
  let tailReceived = 0;
  let tailReleased = 0;
  let tailInFlight = 0;
  let maxTailInFlight = 0;
  let pendingTail: Array<{ res: ServerResponse; offset: number; limit: number }> = [];
  const pageEntries = (offset: number, limit: number): Record<string, unknown>[] => {
    const count = Math.max(0, Math.min(limit, total - offset));
    return Array.from({ length: count }, (_, index) => {
      const id = offset + index + 1;
      return searchEntry(id, `Alpha article ${id}`, "<p>alpha keyword content</p>", {
        published_at: new Date(Date.UTC(2026, 0, 1) - id * 1000).toISOString(),
      });
    });
  };
  const respondPage = (
    res: ServerResponse,
    offset: number,
    limit: number,
  ): void => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ total, entries: pageEntries(offset, limit) }));
  };
  const { env, mock } = await setup(t, (req, res) => {
    if (req.path !== "/v1/entries") return;
    const offset = Number(req.query.get("offset") ?? "0");
    const limit = Number(req.query.get("limit") ?? "0");
    if (offset === 0) {
      respondPage(res, offset, limit);
      return;
    }
    tailInFlight += 1;
    maxTailInFlight = Math.max(maxTailInFlight, tailInFlight);
    tailReceived += 1;
    pendingTail.push({ res, offset, limit });
    const remaining = expectedTail - tailReleased;
    const batchSize = Math.min(4, remaining);
    if (pendingTail.length >= batchSize) {
      const batch = pendingTail;
      pendingTail = [];
      tailInFlight -= batch.length;
      tailReleased += batch.length;
      for (const item of batch) respondPage(item.res, item.offset, item.limit);
    }
    return false;
  });

  const single = await runCli(
    ["--json", "entries", "search", "alpha", "--pool", "200", "--limit", "5"],
    env,
  );
  assert.equal(single.code, 0, single.stderr);
  const singleParsed = jsonOut(single) as Record<string, unknown>;
  assert.equal(singleParsed.total_hits, 200);
  assert.equal(singleParsed.returned, 5);
  const singleCoverage = singleParsed.coverage as Record<string, unknown>;
  assert.equal(singleCoverage.scanned_entries, 200);
  assert.equal(singleCoverage.server_total, total);
  assert.equal(singleCoverage.server_total_scope, "query");
  assert.equal(singleCoverage.truncated, true);
  assert.equal(mock.requests.length, 1);
  assert.equal(mock.requests[0]!.query.get("limit"), "200");
  assert.equal(mock.requests[0]!.query.get("offset"), "0");
  assert.equal(mock.requests[0]!.query.get("search"), "alpha");

  expectedTail = 2;
  tailReceived = 0;
  tailReleased = 0;
  tailInFlight = 0;
  maxTailInFlight = 0;
  pendingTail = [];
  const before600 = mock.requests.length;
  const multi = await runCli(
    ["--json", "entries", "search", "alpha", "--pool", "600", "--limit", "5"],
    env,
  );
  assert.equal(multi.code, 0, multi.stderr);
  const multiParsed = jsonOut(multi) as Record<string, unknown>;
  assert.equal(multiParsed.total_hits, 600);
  const multiCoverage = multiParsed.coverage as Record<string, unknown>;
  assert.equal(multiCoverage.scanned_entries, 600);
  assert.equal(multiCoverage.truncated, true);
  const multiRequests = mock.requests.slice(before600);
  assert.equal(multiRequests.length, 3);
  assert.equal(tailReceived, 2);
  assert.deepEqual(
    multiRequests.map((req) => req.query.get("offset")).sort(),
    ["0", "200", "400"],
  );
  assert.ok(multiRequests.every((req) => req.query.get("limit") === "200"));
  assert.equal(maxTailInFlight, 2, "tail pages should be fetched concurrently");
  const multiResults = multiParsed.results as Record<string, unknown>[];
  assert.equal(multiResults.length, 5);

  expectedTail = 5;
  tailReceived = 0;
  tailReleased = 0;
  tailInFlight = 0;
  maxTailInFlight = 0;
  pendingTail = [];
  const before1200 = mock.requests.length;
  const capped = await runCli(
    ["--json", "entries", "search", "alpha", "--pool", "1200", "--limit", "1"],
    env,
  );
  assert.equal(capped.code, 0, capped.stderr);
  const cappedParsed = jsonOut(capped) as Record<string, unknown>;
  assert.equal((cappedParsed.coverage as Record<string, unknown>).scanned_entries, 1200);
  const cappedRequests = mock.requests.slice(before1200);
  assert.equal(cappedRequests.length, 6);
  assert.equal(tailReceived, 5);
  assert.ok(maxTailInFlight <= 4, `pagination concurrency exceeded 4: ${maxTailInFlight}`);
});

test("entries search forwards filters and reports truncated coverage", async t => {
  const entries = [
    searchEntry(3, "中文检索 最新", "<p>检索 内容</p>", { published_at: "2026-12-10T00:00:00Z" }),
    searchEntry(2, "中文检索 次新", "<p>检索 内容</p>", { published_at: "2026-12-09T00:00:00Z" }),
  ];
  const { env, mock } = await setup(t, (req, res) => {
    if (req.path !== "/v1/entries") return;
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ total: 5, entries }));
  });

  const run = await runCli(
    [
      "--json",
      "entries",
      "search",
      "检索",
      "--pool",
      "2",
      "--feed",
      "7",
      "--category",
      "3",
      "--status",
      "unread",
      "--status",
      "read",
      "--starred",
      "--tags",
      "ai",
      "--tags",
      "search",
      "--globally-visible",
      "--published-after",
      "100",
      "--published-before",
      "200",
      "--after-entry-id",
      "1",
      "--before-entry-id",
      "99",
    ],
    env,
  );
  assert.equal(run.code, 0, run.stderr);
  const parsed = jsonOut(run) as Record<string, unknown>;
  const coverage = parsed.coverage as Record<string, unknown>;
  assert.equal(parsed.strategy, "server+rerank");
  assert.equal(coverage.scanned_entries, 2);
  assert.equal(coverage.pool_limit, 2);
  assert.equal(coverage.server_total, 5);
  assert.equal(coverage.server_total_scope, "query");
  assert.equal(coverage.truncated, true);
  assert.equal(coverage.oldest_published_at, "2026-12-09T00:00:00Z");
  assert.equal(coverage.oldest_published_ts, Math.floor(Date.parse("2026-12-09T00:00:00Z") / 1000));
  assert.equal(coverage.newest_published_at, "2026-12-10T00:00:00Z");
  assert.equal(coverage.newest_published_ts, Math.floor(Date.parse("2026-12-10T00:00:00Z") / 1000));
  assert.deepEqual(coverage.next, {
    published_before: Math.floor(Date.parse("2026-12-09T00:00:00Z") / 1000),
  });

  const req = mock.requests[0]!;
  assert.equal(req.query.get("feed_id"), "7");
  assert.equal(req.query.get("category_id"), "3");
  assert.deepEqual(req.query.getAll("status"), ["unread", "read"]);
  assert.equal(req.query.get("starred"), "true");
  assert.deepEqual(req.query.getAll("tags"), ["ai", "search"]);
  assert.equal(req.query.get("globally_visible"), "true");
  assert.equal(req.query.get("published_after"), "100");
  assert.equal(req.query.get("published_before"), "200");
  assert.equal(req.query.get("after_entry_id"), "1");
  assert.equal(req.query.get("before_entry_id"), "99");
});

test("entries search --max-windows advances sequentially and reranks the merged pool", async t => {
  const ts = (iso: string) => Math.floor(Date.parse(iso) / 1000);
  const t1 = "2026-12-10T00:00:00Z";
  const t2 = "2026-12-09T00:00:00Z";
  const t3 = "2026-12-08T00:00:00Z";
  const t4 = "2026-12-07T00:00:00Z";
  const e1 = searchEntry(1, "targetterm note", "<p>targetterm only</p>", { published_at: t1 });
  const e2 = searchEntry(2, "targetterm old", "<p>targetterm only</p>", { published_at: t2 });
  const e3 = searchEntry(3, "targetterm deep guide", "<p>targetterm deep details</p>", { published_at: t3 });
  const e4 = searchEntry(4, "targetterm deep older", "<p>targetterm deep details</p>", { published_at: t4 });
  const { env, mock } = await setup(t, (req, res) => {
    if (req.path !== "/v1/entries") return;
    const before = req.query.get("published_before");
    const list = before === null ? [e1, e2] : before === String(ts(t2)) ? [e3, e4] : [];
    const total = before === null ? 3 : 4;
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ total, entries: list }));
  });
  const run = await runCli(
    [
      "--json",
      "entries",
      "search",
      "targetterm deep",
      "--mode",
      "scan",
      "--pool",
      "2",
      "--max-windows",
      "2",
      "--limit",
      "10",
    ],
    env,
  );
  assert.equal(run.code, 0, run.stderr);
  const parsed = jsonOut(run) as Record<string, unknown>;
  assert.equal(parsed.strategy, "window-scan");
  assert.equal(parsed.total_hits, 4);
  assert.equal(parsed.returned, 4);
  const coverage = parsed.coverage as Record<string, unknown>;
  assert.equal(coverage.scanned_entries, 4);
  assert.equal(coverage.windows_scanned, 2);
  assert.equal(coverage.stop_reason, "max_windows");
  assert.equal(coverage.truncated, true);
  assert.deepEqual(coverage.next, { published_before: ts(t4) });
  const results = parsed.results as Record<string, unknown>[];
  assert.deepEqual(
    results.map((result) => result.id).sort((a, b) => Number(a) - Number(b)),
    [1, 2, 3, 4],
  );
  assert.ok(results.indexOf(results.find((r) => r.id === 3)!) < results.indexOf(results.find((r) => r.id === 1)!));
  assert.equal(mock.requests.length, 2);
  assert.equal(mock.requests[0]!.query.has("published_before"), false);
  assert.equal(mock.requests[0]!.query.get("limit"), "2");
  assert.equal(mock.requests[1]!.query.get("published_before"), String(ts(t2)));
  assert.equal(mock.requests[1]!.query.get("limit"), "2");
  assert.equal(mock.requests[1]!.query.has("search"), false);

  const extras: string[][] = [[], ["--max-windows", "1"]];
  for (const extra of extras) {
    const beforeCount: number = mock.requests.length;
    const single = await runCli(
      ["--json", "entries", "search", "targetterm deep", "--mode", "scan", "--pool", "2", ...extra],
      env,
    );
    assert.equal(single.code, 0, single.stderr);
    assert.equal(mock.requests.length - beforeCount, 1);
    const singleCoverage = (jsonOut(single) as Record<string, unknown>).coverage as Record<string, unknown>;
    assert.equal("windows_scanned" in singleCoverage, false);
    assert.equal("stop_reason" in singleCoverage, false);
  }
});

test("entries search --max-windows stops on cursor_stalled and no_new_entries", async t => {
  const ts = (iso: string) => Math.floor(Date.parse(iso) / 1000);
  const tSame = "2026-12-09T00:00:00Z";
  const tNew = "2026-12-10T00:00:00Z";
  const tOld = "2026-12-08T00:00:00Z";
  const stalledEntries = [
    searchEntry(1, "alpha one", "<p>alpha</p>", { published_at: tSame }),
    searchEntry(2, "alpha two", "<p>alpha</p>", { published_at: tSame }),
    searchEntry(3, "alpha three", "<p>alpha</p>", { published_at: tSame }),
    searchEntry(4, "alpha four", "<p>alpha</p>", { published_at: tSame }),
  ];
  let stalledPhase = 0;
  const stalled = await setup(t, (req, res) => {
    if (req.path !== "/v1/entries") return;
    const list = req.query.has("published_before")
      ? stalledEntries.slice(2)
      : stalledEntries.slice(0, 2);
    stalledPhase += 1;
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ total: 5, entries: list }));
  });
  const stalledRun = await runCli(
    [
      "--json",
      "entries",
      "search",
      "alpha",
      "--mode",
      "scan",
      "--pool",
      "2",
      "--max-windows",
      "3",
      "--limit",
      "10",
    ],
    stalled.env,
  );
  assert.equal(stalledRun.code, 0, stalledRun.stderr);
  const stalledParsed = jsonOut(stalledRun) as Record<string, unknown>;
  const stalledCoverage = stalledParsed.coverage as Record<string, unknown>;
  assert.equal(stalledCoverage.windows_scanned, 2);
  assert.equal(stalledCoverage.stop_reason, "cursor_stalled");
  assert.equal(stalled.mock.requests.length, 2);
  assert.equal(stalledPhase, 2);

  const firstWindow = [
    searchEntry(10, "alpha fresh", "<p>alpha</p>", { published_at: tNew }),
    searchEntry(11, "alpha boundary", "<p>alpha</p>", { published_at: tOld }),
  ];
  const duplicateOlder = [
    searchEntry(11, "alpha boundary older", "<p>alpha</p>", { published_at: "2026-12-07T00:00:00Z" }),
    searchEntry(10, "alpha fresh older", "<p>alpha</p>", { published_at: "2026-12-06T00:00:00Z" }),
  ];
  const noNew = await setup(t, (req, res) => {
    if (req.path !== "/v1/entries") return;
    const list = req.query.has("published_before") ? duplicateOlder : firstWindow;
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ total: 5, entries: list }));
  });
  const noNewRun = await runCli(
    [
      "--json",
      "entries",
      "search",
      "alpha",
      "--mode",
      "scan",
      "--pool",
      "2",
      "--max-windows",
      "3",
      "--limit",
      "10",
    ],
    noNew.env,
  );
  assert.equal(noNewRun.code, 0, noNewRun.stderr);
  const noNewParsed = jsonOut(noNewRun) as Record<string, unknown>;
  const noNewCoverage = noNewParsed.coverage as Record<string, unknown>;
  assert.equal(noNewCoverage.windows_scanned, 2);
  assert.equal(noNewCoverage.stop_reason, "no_new_entries");
  assert.equal(noNew.mock.requests.length, 2);
  assert.equal(noNewCoverage.truncated, true);
  assert.equal(typeof ts(tNew), "number");
});

test("entries search --max-windows enforces the 4000 candidate budget", async t => {
  const windowT1 = "2026-12-10T00:00:00Z";
  const windowT2 = "2026-12-09T00:00:00Z";
  const makePage = (windowOffset: number, offset: number, limit: number): Record<string, unknown>[] => {
    const count = Math.max(0, Math.min(limit, 2000 - offset));
    return Array.from({ length: count }, (_, index) => {
      const id = windowOffset + offset + index + 1;
      return searchEntry(id, `alpha ${id}`, "<p>alpha</p>", {
        published_at: windowOffset === 0 ? windowT1 : windowT2,
      });
    });
  };
  const { env, mock } = await setup(t, (req, res) => {
    if (req.path !== "/v1/entries") return;
    const offset = Number(req.query.get("offset") ?? "0");
    const limit = Number(req.query.get("limit") ?? "0");
    const windowOffset = req.query.has("published_before") ? 2000 : 0;
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ total: 3000, entries: makePage(windowOffset, offset, limit) }));
  });
  const run = await runCli(
    [
      "--json",
      "entries",
      "search",
      "alpha",
      "--mode",
      "scan",
      "--pool",
      "2000",
      "--max-windows",
      "2",
      "--limit",
      "1",
    ],
    env,
  );
  assert.equal(run.code, 0, run.stderr);
  const parsed = jsonOut(run) as Record<string, unknown>;
  const coverage = parsed.coverage as Record<string, unknown>;
  assert.equal(coverage.windows_scanned, 2);
  assert.equal(coverage.stop_reason, "candidate_budget");
  assert.equal(coverage.scanned_entries, 4000);
  assert.equal(coverage.truncated, true);
  assert.equal(mock.requests.length, 20);
});

test("entries search --max-windows surfaces later-window errors and never scans in server mode", async t => {
  const ts = (iso: string) => Math.floor(Date.parse(iso) / 1000);
  const t1 = "2026-12-10T00:00:00Z";
  const t2 = "2026-12-09T00:00:00Z";
  const first = [
    searchEntry(1, "alpha new", "<p>alpha</p>", { published_at: t1 }),
    searchEntry(2, "alpha old", "<p>alpha</p>", { published_at: t2 }),
  ];
  const second = [
    searchEntry(3, "alpha older", "<p>alpha</p>", { published_at: "2026-12-08T00:00:00Z" }),
    searchEntry(4, "alpha oldest", "<p>alpha</p>", { published_at: "2026-12-07T00:00:00Z" }),
  ];
  const failing = await setup(t, (req, res) => {
    if (req.path !== "/v1/entries") return;
    if (req.query.has("published_before")) {
      res.writeHead(500, { "content-type": "application/json" });
      res.end(JSON.stringify({ error_message: "boom" }));
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ total: 4, entries: first }));
  });
  const failRun = await runCli(
    [
      "--json",
      "--retry",
      "0",
      "entries",
      "search",
      "alpha",
      "--mode",
      "scan",
      "--pool",
      "2",
      "--max-windows",
      "2",
    ],
    failing.env,
  );
  expectJsonError(failRun, 1, "");
  assert.equal(failing.mock.requests.length, 2);

  const serverMode = await setup(t, (req, res) => {
    if (req.path !== "/v1/entries") return;
    const before = req.query.get("published_before");
    const list = before === null ? first : before === String(ts(t2)) ? second : [];
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ total: 5, entries: list }));
  });
  const serverRun = await runCli(
    [
      "--json",
      "entries",
      "search",
      "alpha",
      "--mode",
      "server",
      "--pool",
      "2",
      "--max-windows",
      "2",
      "--limit",
      "10",
    ],
    serverMode.env,
  );
  assert.equal(serverRun.code, 0, serverRun.stderr);
  const serverParsed = jsonOut(serverRun) as Record<string, unknown>;
  const serverCoverage = serverParsed.coverage as Record<string, unknown>;
  assert.equal(serverCoverage.windows_scanned, 2);
  assert.equal(serverCoverage.stop_reason, "max_windows");
  assert.equal(serverMode.mock.requests.length, 2);
  assert.ok(
    serverMode.mock.requests.every((req) => req.query.get("search") === "alpha"),
    "server mode must never issue filter-only scan requests",
  );
});

test("entries search --dedupe-by reduces duplicates before limit and only emits duplicates_removed when enabled", async t => {
  const entries = [
    searchEntry(1, "Alpha guide", "<p>alpha details</p>", {
      url: "https://example.com/a/?utm_source=feed",
      published_at: "2026-12-02T00:00:00Z",
    }),
    searchEntry(2, "Alpha guide copy", "<p>alpha details</p>", {
      url: "https://example.com/a#top",
      published_at: "2026-12-01T00:00:00Z",
    }),
    searchEntry(3, "Alpha unique", "<p>alpha other</p>", {
      url: "https://example.com/b",
      published_at: "2026-12-03T00:00:00Z",
    }),
  ];
  const { env, mock } = await setup(t, (req, res) => {
    if (req.path !== "/v1/entries") return;
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ total: entries.length, entries }));
  });
  const deduped = await runCli(
    ["--json", "entries", "search", "alpha", "--mode", "server", "--dedupe-by", "url", "--limit", "2"],
    env,
  );
  assert.equal(deduped.code, 0, deduped.stderr);
  const parsed = jsonOut(deduped) as Record<string, unknown>;
  assert.equal(parsed.total_hits, 3);
  assert.equal(parsed.duplicates_removed, 1);
  assert.equal(parsed.returned, 2);
  const ids = (parsed.results as Record<string, unknown>[]).map((result) => result.id);
  assert.ok(ids.includes(1) && ids.includes(3));
  assert.equal(mock.requests.length, 1);
  assert.equal(mock.requests[0]!.query.get("search"), "alpha");
  assert.equal(mock.requests[0]!.query.get("limit"), "200");

  const plain = await runCli(
    ["--json", "entries", "search", "alpha", "--mode", "server"],
    env,
  );
  assert.equal(plain.code, 0, plain.stderr);
  assert.equal("duplicates_removed" in (jsonOut(plain) as Record<string, unknown>), false);

  const beforePositional = mock.requests.length;
  const positional = await runCli(
    ["--json", "entries", "search", "--dedupe-by", "title", "alpha", "--mode", "server"],
    env,
  );
  assert.equal(positional.code, 0, positional.stderr);
  assert.equal(mock.requests.length - beforePositional, 1);
  assert.equal(mock.requests[beforePositional]!.query.get("search"), "alpha");

  const beforeInvalid = mock.requests.length;
  const invalid = await runCli(
    ["--json", "entries", "search", "alpha", "--dedupe-by", "foo"],
    env,
  );
  expectJsonError(invalid, 2, "invalid choice");
  assert.equal(mock.requests.length, beforeInvalid);
});

test("entries search validates options before issuing any request", async t => {
  const { env, mock } = await setup(t);
  const cases = [
    ["entries", "search", "--json"],
    ["entries", "search", "   ", "--json"],
    ["entries", "search", "q", "--mode", "bogus", "--json"],
    ["entries", "search", "q", "--pool", "0", "--json"],
    ["entries", "search", "q", "--pool", "2001", "--json"],
    ["entries", "search", "q", "--limit", "0", "--json"],
    ["entries", "search", "q", "--snippet-chars", "10", "--json"],
    ["entries", "search", "q", "--max-snippets", "9", "--json"],
    ["entries", "search", "q", "--recency-half-life", "0", "--json"],
    ["entries", "search", "q", "--fields", "unknown_col", "--json"],
    ["entries", "search", "q", "--fields", "language", "--json"],
    ["entries", "search", "q", "--fields", "content", "--json"],
    ["entries", "search", "q", "--with-content", "--fields", "original_content", "--json"],
    ["entries", "search", "q", "--no-markdown", "--json"],
    ["entries", "search", "q", "--published-after", "200", "--published-before", "100", "--json"],
  ];
  for (const args of cases) {
    const run = await runCli(args, env);
    expectJsonError(run, 2, "");
  }
  assert.equal(mock.requests.length, 0);

  const invalidField = await runCli(
    ["--json", "entries", "search", "q", "--fields", "language"],
    env,
  );
  expectJsonError(invalidField, 2, "Unknown search result field");
  const invalidFieldMessage = (
    jsonOut(invalidField) as Record<string, unknown>
  ).error_message as string;
  assert.ok(invalidFieldMessage.includes("snippets"));
  assert.ok(!invalidFieldMessage.includes("user_id"));

  const textError = await runCli(["entries", "search", "q", "--pool", "0"], env);
  assert.equal(textError.code, 2);
  assert.ok(textError.stderr.startsWith("Error: "));
  assert.equal(textError.stdout, "");
});

test("entries search reports per_query stats and null server_returned in scan mode", async t => {
  const entries = [
    searchEntry(1, "MCP protocol guide", "<p>MCP protocol details</p>"),
    searchEntry(2, "MCP only", "<p>MCP only mention</p>"),
    searchEntry(3, "Protocol only", "<p>Protocol only mention</p>"),
  ];
  const { env, mock } = await setup(t, (req, res) => {
    if (req.path !== "/v1/entries") return;
    const query = req.query.get("search");
    const list =
      query === "MCP protocol"
        ? entries
        : query === "MCP"
          ? [entries[1]!, entries[0]!]
          : entries;
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ total: list.length, entries: list }));
  });
  const server = await runCli(
    ["--json", "entries", "search", "MCP protocol", "-q", "MCP", "--mode", "server"],
    env,
  );
  assert.equal(server.code, 0, server.stderr);
  const serverParsed = jsonOut(server) as Record<string, unknown>;
  assert.deepEqual(serverParsed.per_query, [
    { query: "MCP protocol", server_returned: 3, local_hits: 3, strong_hits: 1 },
    { query: "MCP", server_returned: 2, local_hits: 2, strong_hits: 2 },
  ]);
  assert.equal("hints" in serverParsed, false);

  const scan = await runCli(["--json", "entries", "search", "MCP", "--mode", "scan"], env);
  assert.equal(scan.code, 0, scan.stderr);
  const scanParsed = jsonOut(scan) as Record<string, unknown>;
  assert.deepEqual(scanParsed.per_query, [
    { query: "MCP", server_returned: null, local_hits: 2, strong_hits: 2 },
  ]);
  assert.equal(mock.requests.length, 3);
});

test("entries search per_query reflects the merged fallback pool", async t => {
  const entries = [
    searchEntry(1, "fallbackterm basics", "<p>fallbackterm details</p>", {
      published_at: "2026-12-02T00:00:00Z",
    }),
    searchEntry(2, "fallbackterm guide", "<p>fallbackterm full guide</p>", {
      published_at: "2026-12-01T00:00:00Z",
    }),
  ];
  const { env, mock } = await setup(t, (req, res) => {
    if (req.path !== "/v1/entries") return;
    const list = req.query.has("search") ? [] : entries;
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ total: list.length, entries: list }));
  });
  const run = await runCli(["--json", "entries", "search", "fallbackterm"], env);
  assert.equal(run.code, 0, run.stderr);
  const parsed = jsonOut(run) as Record<string, unknown>;
  assert.equal(parsed.strategy, "server+fallback-scan");
  assert.deepEqual(parsed.per_query, [
    { query: "fallbackterm", server_returned: 0, local_hits: 2, strong_hits: 2 },
  ]);
  assert.equal(mock.requests.length, 2);
});

test("entries search --max-windows keeps per_query and dedupe aligned across windows", async t => {
  const ts = (iso: string) => Math.floor(Date.parse(iso) / 1000);
  const t1 = "2026-12-10T00:00:00Z";
  const t2 = "2026-12-09T00:00:00Z";
  const t3 = "2026-12-08T00:00:00Z";
  const t4 = "2026-12-07T00:00:00Z";
  const entries = [
    searchEntry(1, "targetterm alpha", "<p>targetterm alpha</p>", {
      url: "https://example.com/a?utm_source=feed",
      published_at: t1,
    }),
    searchEntry(2, "targetterm beta", "<p>targetterm beta</p>", {
      url: "https://example.com/a#top",
      published_at: t2,
    }),
    searchEntry(3, "targetterm gamma", "<p>targetterm gamma</p>", {
      url: "https://example.com/b",
      published_at: t3,
    }),
    searchEntry(4, "targetterm delta", "<p>targetterm delta</p>", {
      url: "https://example.com/c",
      published_at: t4,
    }),
  ];
  const { env, mock } = await setup(t, (req, res) => {
    if (req.path !== "/v1/entries") return;
    if (req.query.has("search")) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ total: 0, entries: [] }));
      return;
    }
    const before = req.query.get("published_before");
    const list =
      before === null ? entries.slice(0, 2) : before === String(ts(t2)) ? entries.slice(2, 4) : [];
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ total: 4, entries: list }));
  });

  const fallback = await runCli(
    [
      "--json",
      "entries",
      "search",
      "targetterm",
      "--max-windows",
      "2",
      "--pool",
      "2",
      "--dedupe-by",
      "url",
      "--limit",
      "10",
    ],
    env,
  );
  assert.equal(fallback.code, 0, fallback.stderr);
  const fallbackParsed = jsonOut(fallback) as Record<string, unknown>;
  assert.equal(fallbackParsed.strategy, "server+fallback-scan");
  assert.equal(fallbackParsed.total_hits, 4);
  assert.equal(fallbackParsed.duplicates_removed, 1);
  assert.deepEqual(fallbackParsed.per_query, [
    { query: "targetterm", server_returned: 0, local_hits: 4, strong_hits: 4 },
  ]);
  const fallbackCoverage = fallbackParsed.coverage as Record<string, unknown>;
  assert.equal(fallbackCoverage.windows_scanned, 2);
  assert.equal(fallbackCoverage.stop_reason, "max_windows");
  assert.equal(fallbackCoverage.fallback_reason, "zero_local_hits");
  assert.deepEqual(fallbackCoverage.next, { published_before: ts(t4) });
  const fallbackIds = (fallbackParsed.results as Record<string, unknown>[]).map(
    (result) => result.id,
  );
  assert.equal(fallbackIds.length, 3);
  assert.ok(fallbackIds.includes(1) && !fallbackIds.includes(2));
  assert.equal(mock.requests.length, 3);
  assert.equal(mock.requests[0]!.query.get("search"), "targetterm");
  assert.equal(mock.requests[1]!.query.has("search"), false);
  assert.equal(mock.requests[1]!.query.has("published_before"), false);
  assert.equal(mock.requests[2]!.query.has("search"), false);
  assert.equal(mock.requests[2]!.query.get("published_before"), String(ts(t2)));

  const scan = await runCli(
    [
      "--json",
      "entries",
      "search",
      "targetterm",
      "--mode",
      "scan",
      "--max-windows",
      "2",
      "--pool",
      "2",
      "--dedupe-by",
      "url",
      "--limit",
      "10",
    ],
    env,
  );
  assert.equal(scan.code, 0, scan.stderr);
  const scanParsed = jsonOut(scan) as Record<string, unknown>;
  assert.equal(scanParsed.strategy, "window-scan");
  assert.equal(scanParsed.total_hits, 4);
  assert.equal(scanParsed.duplicates_removed, 1);
  assert.deepEqual(scanParsed.per_query, [
    { query: "targetterm", server_returned: null, local_hits: 4, strong_hits: 4 },
  ]);
  const scanCoverage = scanParsed.coverage as Record<string, unknown>;
  assert.equal(scanCoverage.windows_scanned, 2);
  assert.equal(scanCoverage.stop_reason, "max_windows");
  assert.equal(scanCoverage.server_total_scope, "window");
  assert.equal(mock.requests.length, 5);
  assert.ok(
    mock.requests.slice(3).every((req) => req.query.has("search") === false),
    "scan mode must not send server search parameters",
  );
});

test("entries search --max-windows zero-result hints keep truncation and filter context", async t => {
  const ts = (iso: string) => Math.floor(Date.parse(iso) / 1000);
  const t1 = "2026-12-10T00:00:00Z";
  const t2 = "2026-12-09T00:00:00Z";
  const entries = [
    searchEntry(1, "unrelated one", "<p>nothing relevant</p>", { published_at: t1 }),
    searchEntry(2, "unrelated two", "<p>nothing relevant</p>", { published_at: t2 }),
  ];
  const { env, mock } = await setup(t, (req, res) => {
    if (req.path !== "/v1/entries") return;
    const before = req.query.get("published_before");
    const list =
      before === null
        ? [entries[0]!]
        : before === String(ts(t1))
          ? [entries[1]!]
          : [];
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ total: 3, entries: list }));
  });
  const run = await runCli(
    [
      "--json",
      "entries",
      "search",
      '"zzz phrase"',
      "--mode",
      "scan",
      "--pool",
      "1",
      "--max-windows",
      "2",
      "--exclude",
      "ai",
    ],
    env,
  );
  assert.equal(run.code, 0, run.stderr);
  const parsed = jsonOut(run) as Record<string, unknown>;
  assert.equal(parsed.returned, 0);
  const coverage = parsed.coverage as Record<string, unknown>;
  assert.equal(coverage.windows_scanned, 2);
  assert.equal(coverage.stop_reason, "max_windows");
  assert.equal(coverage.truncated, true);
  assert.deepEqual(coverage.next, { published_before: ts(t2) });
  const hints = parsed.hints as Array<{ code: string; message: string }>;
  assert.deepEqual(
    hints.map((hint) => hint.code),
    ["pool_truncated", "filters_active", "quoted_phrase_strict"],
  );
  assert.ok(hints[0]!.message.includes("coverage.next.published_before"));
  assert.deepEqual(parsed.per_query, [
    { query: '"zzz phrase"', server_returned: null, local_hits: 0, strong_hits: 0 },
  ]);
  assert.equal(mock.requests.length, 2);
  assert.equal(mock.requests[1]!.query.get("published_before"), String(ts(t1)));
});

test("entries search emits stable zero-result hints and omits them on hits", async t => {
  const unrelated = searchEntry(1, "Unrelated article", "<p>nothing relevant here</p>");
  let mockTotal = 1;
  const { env } = await setup(t, (req, res) => {
    if (req.path !== "/v1/entries") return;
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ total: mockTotal, entries: [unrelated] }));
  });
  async function hintCodes(args: string[]): Promise<string[]> {
    const run = await runCli(["--json", "entries", "search", ...args], env);
    assert.equal(run.code, 0, run.stderr);
    const parsed = jsonOut(run) as Record<string, unknown>;
    assert.equal(parsed.returned, 0);
    return ((parsed.hints as Array<{ code: string }>) ?? []).map((hint) => hint.code);
  }
  assert.deepEqual(await hintCodes(["zzz", "--mode", "scan"]), ["broaden_query"]);
  assert.deepEqual(await hintCodes(["zzz", "--mode", "scan", "--limit", "5"]), [
    "broaden_query",
  ]);
  assert.deepEqual(await hintCodes(["zzz", "--mode", "scan", "--tags", "filtered"]), [
    "filters_active",
  ]);
  assert.deepEqual(await hintCodes(["zzz", "--mode", "scan", "--exclude", "ai"]), [
    "filters_active",
  ]);
  assert.deepEqual(await hintCodes(['"zzz phrase"', "--mode", "scan"]), [
    "quoted_phrase_strict",
  ]);
  assert.deepEqual(await hintCodes(["“zzz phrase”", "--mode", "scan"]), [
    "quoted_phrase_strict",
  ]);
  assert.deepEqual(await hintCodes(["「zzz phrase」", "--mode", "scan"]), [
    "quoted_phrase_strict",
  ]);
  assert.deepEqual(await hintCodes(['zzz "unclosed', "--mode", "scan"]), ["broaden_query"]);
  assert.deepEqual(await hintCodes(["zzz", "--mode", "server"]), ["suggest_scan_mode"]);
  mockTotal = 5;
  const truncatedRun = await runCli(
    ["--json", "entries", "search", "zzz", "--mode", "scan", "--pool", "1"],
    env,
  );
  assert.equal(truncatedRun.code, 0, truncatedRun.stderr);
  const truncatedHints = (jsonOut(truncatedRun) as Record<string, unknown>).hints as Array<{
    code: string;
    message: string;
  }>;
  assert.deepEqual(truncatedHints.map((hint) => hint.code), ["pool_truncated"]);
  assert.ok(truncatedHints[0]!.message.includes("coverage.next.published_before"));
  mockTotal = 1;
  const hit = await runCli(["--json", "entries", "search", "unrelated", "--mode", "scan"], env);
  assert.equal(hit.code, 0, hit.stderr);
  assert.equal("hints" in (jsonOut(hit) as Record<string, unknown>), false);
});

test("entries search output forms: compact, ndjson, fields, content/raw, table and redaction", async t => {
  const entries = [
    searchEntry(
      1,
      "Alpha beta",
      '<p>Alpha <strong>beta</strong> <a href="https://noise.example/x">link</a></p>',
      {
        tags: ["ai"],
        original_content: "<p>Alpha original</p>",
        feed: { id: 1, title: "Feed", site_url: "https://site.example", api_key: "feed-secret" },
      },
    ),
    searchEntry(2, "Alpha only", "<p>Alpha only mention</p>"),
  ];
  const { env } = await setup(t, (req, res) => {
    if (req.path !== "/v1/entries") return;
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ total: entries.length, entries }));
  });

  const compact = await runCli(["entries", "search", "alpha", "--compact"], env);
  assert.equal(compact.code, 0, compact.stderr);
  assert.equal(compact.stdout.trim().split("\n").length, 1);
  const compactParsed = JSON.parse(compact.stdout) as Record<string, unknown>;
  assert.equal(compactParsed.returned, 2);
  const defaultResults = compactParsed.results as Record<string, unknown>[];
  assert.equal("content" in defaultResults[0]!, false);
  assert.ok(!String(defaultResults[0]!.snippets).includes("<strong>"));
  assert.ok(!String(defaultResults[0]!.snippets).includes("noise.example"));

  const ndjson = await runCli(["entries", "search", "alpha", "--ndjson"], env);
  assert.equal(ndjson.code, 0, ndjson.stderr);
  const lines = ndjson.stdout.trim().split("\n");
  assert.equal(lines.length, 2);
  for (const line of lines) {
    const parsed = JSON.parse(line) as Record<string, unknown>;
    assert.equal(typeof parsed.id, "number");
    assert.ok("score" in parsed);
  }

  const fields = await runCli(
    ["entries", "search", "alpha", "--fields", "id,title,score"],
    env,
  );
  assert.equal(fields.code, 0, fields.stderr);
  const fieldsParsed = jsonOut(fields) as Record<string, unknown>;
  const fieldResults = fieldsParsed.results as Record<string, unknown>[];
  assert.deepEqual(Object.keys(fieldResults[0]!).sort(), ["id", "score", "title"]);

  const withContentFields = await runCli(
    ["entries", "search", "alpha", "--with-content", "--fields", "id,content"],
    env,
  );
  assert.equal(withContentFields.code, 0, withContentFields.stderr);
  const withContentFieldsParsed = jsonOut(withContentFields) as Record<string, unknown>;
  const projectedContent = (
    withContentFieldsParsed.results as Record<string, unknown>[]
  )[0]!;
  assert.deepEqual(Object.keys(projectedContent).sort(), ["content", "id"]);
  assert.equal(typeof projectedContent.content, "string");

  const rawFields = await runCli(
    ["entries", "search", "alpha", "--raw", "--fields", "id,original_content"],
    env,
  );
  assert.equal(rawFields.code, 0, rawFields.stderr);
  const rawFieldsParsed = jsonOut(rawFields) as Record<string, unknown>;
  const projectedOriginal = (
    rawFieldsParsed.results as Record<string, unknown>[]
  )[0]!;
  assert.deepEqual(Object.keys(projectedOriginal).sort(), ["id", "original_content"]);
  assert.equal(typeof projectedOriginal.original_content, "string");

  const withContent = await runCli(
    ["entries", "search", "alpha", "--with-content", "--json"],
    env,
  );
  assert.equal(withContent.code, 0, withContent.stderr);
  const withContentParsed = jsonOut(withContent) as Record<string, unknown>;
  const contentResults = withContentParsed.results as Record<string, unknown>[];
  assert.equal(typeof contentResults[0]!.content, "string");
  assert.ok(!String(contentResults[0]!.content).includes("<strong>"));
  assert.ok(String(contentResults[0]!.content).includes("**beta**"));

  const raw = await runCli(["entries", "search", "alpha", "--raw", "--json"], env);
  assert.equal(raw.code, 0, raw.stderr);
  assert.ok(raw.stdout.includes("[REDACTED]"));
  assert.ok(!raw.stdout.includes("feed-secret"));
  const rawParsed = jsonOut(raw) as Record<string, unknown>;
  const rawResults = rawParsed.results as Record<string, unknown>[];
  assert.ok(String(rawResults[0]!.content).includes("<strong>beta</strong>"));
  assert.equal((rawResults[0]!.feed as Record<string, unknown>).site_url, "https://site.example");

  const noMarkdown = await runCli(
    ["entries", "search", "alpha", "--with-content", "--no-markdown", "--json"],
    env,
  );
  assert.equal(noMarkdown.code, 0, noMarkdown.stderr);
  const noMarkdownParsed = jsonOut(noMarkdown) as Record<string, unknown>;
  const noMarkdownResults = noMarkdownParsed.results as Record<string, unknown>[];
  assert.ok(String(noMarkdownResults[0]!.content).includes("<strong>beta</strong>"));

  const table = await runCli(["entries", "search", "alpha"], env);
  assert.equal(table.code, 0, table.stderr);
  assert.ok(table.stdout.includes("Search results (2 shown / 2 scanned, strategy:"));
  assert.ok(table.stdout.includes("ID"));
  assert.ok(table.stdout.includes("Snippet"));
});

test("entries search text and ndjson surface truncated continuation", async t => {
  const entries = [
    searchEntry(2, "alpha new", "<p>alpha</p>", { published_at: "2026-12-10T00:00:00Z" }),
    searchEntry(1, "alpha old", "<p>alpha</p>", { published_at: "2026-12-09T00:00:00Z" }),
  ];
  const { env } = await setup(t, (req, res) => {
    if (req.path !== "/v1/entries") return;
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ total: 5, entries }));
  });
  const hint = "continue with --published-before";

  const table = await runCli(["entries", "search", "alpha", "--pool", "2"], env);
  assert.equal(table.code, 0, table.stderr);
  assert.ok(table.stdout.includes("Search results (2 shown / 2 scanned, strategy:"));
  assert.ok(table.stdout.includes(hint));
  assert.ok(table.stdout.includes(String(Math.floor(Date.parse("2026-12-09T00:00:00Z") / 1000))));

  const ndjson = await runCli(
    ["entries", "search", "alpha", "--pool", "2", "--ndjson"],
    env,
  );
  assert.equal(ndjson.code, 0, ndjson.stderr);
  const lines = ndjson.stdout.trim().split("\n");
  assert.equal(lines.length, 2);
  for (const line of lines) {
    assert.equal(typeof JSON.parse(line).id, "number");
  }
  assert.ok(ndjson.stderr.includes(hint));
  assert.ok(!ndjson.stdout.includes("truncated"));
});
