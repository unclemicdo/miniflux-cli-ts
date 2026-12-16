/**
 * End-to-end CLI tests: spawn the compiled bin as a subprocess against a local
 * mock Miniflux and assert exit codes, stdout/stderr contract, request paths,
 * bodies, headers and redaction. Legacy regression coverage.
 */
import assert from "node:assert/strict";
import { access, mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { test, type TestContext } from "node:test";
import path from "node:path";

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
  assert.ok(run.stdout.includes("0.1.0"));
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
  assert.equal(asJson.code, 1);
  assert.equal(asJson.stderr, "");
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
            token: "tok-secret-value",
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
  assert.ok(!run.stdout.includes("tok-secret-value"));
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
    if (req.path === "/v1/feeds/3/entries") {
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
  const req = mock.to("/v1/feeds/3/entries")[0];
  assert.deepEqual(req.query.getAll("status"), ["read", "unread"]);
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
  assert.equal(req.query.has("feed_id"), false);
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
  const flush = await runCli(["flush-history", "--json", "--force"], env);
  assert.equal(flush.code, 0);
  assert.deepEqual(jsonOut(flush), {});
  assert.deepEqual(mock.to("/v1/feeds/1")[0].method, "DELETE");
  assert.deepEqual(mock.to("/v1/categories/2")[0].method, "DELETE");
  assert.deepEqual(mock.to("/v1/users/3")[0].method, "DELETE");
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

  assert.deepEqual(mock.to("/v1/feeds/1")[0].method, "DELETE");
  assert.deepEqual(mock.to("/v1/users/1")[0].method, "DELETE");
  assert.deepEqual(mock.to("/v1/categories/2").length, 0);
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

  const missingUrl = await runCli(["config", "save", path.join(dirs.xdg, "n2.json")], env);
  assert.equal(missingUrl.code, 2);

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
  const file = path.join(dirs.xdg, "miniflux-cli", "config.json");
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
  assert.equal(updateEmpty.code, 0);
  req = mock.to("/v1/entries/5")[1];
  assert.deepEqual(req.json, { title: "", content: "" });

  const updateNone = await runCli(["entries", "update", "5", "--json"], env);
  expectJsonError(updateNone, 1, "Nothing to update: pass --title and/or --content");
  const updateNoneText = await runCli(["entries", "update", "5"], env);
  assert.equal(updateNoneText.code, 1);
  assert.ok(updateNoneText.stderr.includes("Nothing to update"));
  assert.equal(mock.to("/v1/entries/5").length, 2, "no extra request for the failed update");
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

test("feeds refresh conflicts exit 1 with legacy messages and no request", async t => {
  const { env, mock } = await setup(t);
  const both = await runCli(["feeds", "refresh", "--all", "3"], env);
  assert.equal(both.code, 1);
  assert.ok(both.stderr.includes("--all cannot be combined with a feed_id"));

  const forcedAll = await runCli(["feeds", "refresh", "--all", "--force"], env);
  assert.equal(forcedAll.code, 1);
  assert.ok(forcedAll.stderr.includes("--force is only supported for a single feed refresh"));

  const neither = await runCli(["feeds", "refresh"], env);
  assert.equal(neither.code, 1);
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
  expectJsonError(none, 1, "Nothing to update");
  const noneText = await runCli(["users", "update", "1"], env);
  assert.equal(noneText.code, 1);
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
  assert.equal(rawJson.stdout, `${OPML}\n`);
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

test("api-keys create redacts the token; list uses header-keyed rows; delete hits endpoint", async t => {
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
    { ID: 1, Description: "(none)", Created: "2026-01-02" },
    { ID: 2, Description: "d".repeat(40), Created: "2025-12-31" },
  ]);

  const deleted = await runCli(["api-keys", "delete", "3"], env);
  assert.equal(deleted.code, 0);
  assert.ok(deleted.stdout.includes("✓ Deleted API key 3"));
  assert.equal(mock.to("/v1/api-keys/3")[0].method, "DELETE");
});
