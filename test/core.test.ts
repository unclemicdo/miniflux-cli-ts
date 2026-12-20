/**
 * Unit tests for shared core modules: redact, markdown, output, and the
 * Miniflux HTTP client. All client tests run against a local 127.0.0.1 mock.
 */
import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { test, type TestContext } from "node:test";

import { MinifluxClient } from "../src/client.js";
import { MinifluxAPIError } from "../src/errors.js";
import { htmlToMarkdown, optimizeEntry, slimFeed } from "../src/markdown.js";
import { emit, emitTable, setJsonOutputFormat } from "../src/output.js";
import { REDACTED, redactSecrets, redactText } from "../src/redact.js";
import { API_KEY, setResponder, startMockMiniflux, type MockMiniflux } from "./helpers.js";

async function makeMock(t: TestContext, respond?: Parameters<typeof startMockMiniflux>[0]): Promise<MockMiniflux> {
  const mock = await startMockMiniflux(respond);
  t.after(() => mock.close());
  return mock;
}

function makeClient(mock: MockMiniflux): MinifluxClient {
  return new MinifluxClient({ url: mock.url, apiKey: API_KEY });
}

async function captureStdout(fn: () => unknown): Promise<string> {
  const chunks: string[] = [];
  const original = process.stdout.write;
  const fake = ((chunk: unknown, enc?: unknown, cb?: unknown): boolean => {
    chunks.push(typeof chunk === "string" ? chunk : String(chunk));
    if (typeof enc === "function") (enc as () => void)();
    else if (typeof cb === "function") (cb as () => void)();
    return true;
  }) as typeof process.stdout.write;
  const patchable = process.stdout as { write: typeof process.stdout.write };
  patchable.write = fake;
  try {
    await fn();
  } finally {
    patchable.write = original;
  }
  return chunks.join("");
}

// ---------------------------------------------------------------- redact

test("redactSecrets replaces secret keys recursively, case-insensitively", () => {
  const input = {
    Password: "p1",
    API_KEY: "k1",
    token: "t1",
    COOKIE: "c1",
    apprise_service_urls: "u1",
    webhook_url: "w1",
    gotify_token: "g1",
    token_file: "/tmp/token",
    keep: "kept",
    nested: { TOKEN: "t2", ok: 1 },
    list: [{ password: "p2" }, "plain", 42, null],
  };
  const output = redactSecrets(input) as Record<string, unknown>;
  assert.equal(output.Password, REDACTED);
  assert.equal(output.API_KEY, REDACTED);
  assert.equal(output.token, REDACTED);
  assert.equal(output.COOKIE, REDACTED);
  assert.equal(output.apprise_service_urls, REDACTED);
  assert.equal(output.webhook_url, REDACTED);
  assert.equal(output.gotify_token, REDACTED);
  assert.equal(output.token_file, "/tmp/token");
  assert.equal(output.keep, "kept");
  assert.equal((output.nested as Record<string, unknown>).TOKEN, REDACTED);
  assert.equal((output.nested as Record<string, unknown>).ok, 1);
  const list = output.list as unknown[];
  assert.deepEqual(list[0], { password: REDACTED });
  assert.deepEqual(list.slice(1), ["plain", 42, null]);
});

test("redactSecrets hides feed fetch credentials but keeps account usernames", () => {
  const feed = redactSecrets({
    id: 1,
    title: "News",
    feed_url: "https://example.com/feed.xml",
    site_url: "https://example.com",
    username: "feed-user",
    password: "feed-pass",
    cookie: "sid=1",
    proxy_url: "socks5://proxy-user:proxy-pass@127.0.0.1:1080",
  }) as Record<string, unknown>;
  assert.equal(feed.username, REDACTED);
  assert.equal(feed.password, REDACTED);
  assert.equal(feed.cookie, REDACTED);
  assert.equal(feed.title, "News");
  assert.equal(typeof feed.proxy_url, "string");
  assert.ok(String(feed.proxy_url).includes("REDACTED"));
  assert.ok(!String(feed.proxy_url).includes("proxy-user"));
  assert.ok(!String(feed.proxy_url).includes("proxy-pass"));

  const user = redactSecrets({ id: 1, username: "admin", is_admin: true }) as Record<string, unknown>;
  assert.equal(user.username, "admin");
});

test("redactSecrets does not mutate its input and passes scalars through", () => {
  const input = { token: "t" };
  redactSecrets(input);
  assert.equal(input.token, "t");
  assert.equal(redactSecrets("raw"), "raw");
  assert.equal(redactSecrets(7), 7);
  assert.equal(redactSecrets(null), null);
});

test("redactText replaces every secret, tolerating null/undefined entries", () => {
  const out = redactText("a=secret1 b=secret2 c=none", ["secret1", null, "secret2", undefined]);
  assert.ok(!out.includes("secret1"));
  assert.ok(!out.includes("secret2"));
  assert.ok(out.includes(REDACTED));
  assert.ok(out.includes("c=none"));
});

test("redactText leaves text without secrets untouched", () => {
  assert.equal(redactText("nothing here", []), "nothing here");
});

// ---------------------------------------------------------------- markdown

test("htmlToMarkdown converts headings, emphasis and paragraphs, trimmed", () => {
  assert.equal(htmlToMarkdown("<h1>Hello</h1>"), "# Hello");
  assert.equal(htmlToMarkdown("  <b>bold</b>  "), "**bold**");
  assert.equal(htmlToMarkdown("<p>para</p>\n"), "para");
});

test("htmlToMarkdown of empty input stays empty", () => {
  assert.equal(htmlToMarkdown(""), "");
});

test("slimFeed keeps only id and title; missing values become null", () => {
  assert.deepEqual(slimFeed({ id: 3, title: "T", site_url: "http://s" }), { id: 3, title: "T" });
  assert.deepEqual(slimFeed({}), { id: null, title: null });
  assert.deepEqual(slimFeed({ id: 0, title: "" }), { id: 0, title: "" });
});

test("optimizeEntry converts truthy string content and slims an object feed", () => {
  const entry = {
    id: 1,
    content: "<h1>Body</h1>",
    original_content: "<b>Orig</b>",
    feed: { id: 5, title: "Feed", site_url: "http://s" },
  };
  const out = optimizeEntry(entry);
  assert.equal(out.content, "# Body");
  assert.equal(out.original_content, "**Orig**");
  assert.deepEqual(out.feed, { id: 5, title: "Feed" });
  assert.equal(out.id, 1);
  assert.notEqual(out, entry);
});

test("optimizeEntry leaves falsy content untouched and drops non-object feed", () => {
  const empty = { content: "", original_content: "", feed: null };
  const out = optimizeEntry(empty) as typeof empty;
  assert.equal(out.content, "");
  assert.equal(out.original_content, "");
  assert.equal(out.feed, null);

  const noFeed = { id: 2, content: "plain" };
  const out2 = optimizeEntry(noFeed);
  assert.equal(out2.content, "plain");
  assert.ok(!("feed" in out2));
});

test("optimizeEntry options preserve HTML and full feed when requested", () => {
  const entry = {
    content: "<h1>Body</h1>",
    original_content: "<b>Orig</b>",
    feed: { id: 5, title: "Feed", site_url: "http://s" },
  };
  const html = optimizeEntry(entry, { markdown: false });
  assert.equal(html.content, "<h1>Body</h1>");
  assert.equal(html.original_content, "<b>Orig</b>");
  assert.deepEqual(html.feed, { id: 5, title: "Feed" });

  const raw = optimizeEntry(entry, { markdown: false, fullFeed: true });
  assert.equal(raw.content, "<h1>Body</h1>");
  assert.deepEqual(raw.feed, { id: 5, title: "Feed", site_url: "http://s" });
});

// ---------------------------------------------------------------- output

test("emit: JSON mode emits pretty JSON plus newline", async () => {
  const out = await captureStdout(() => emit({ a: 1, b: ["x"] }, { json: true }));
  assert.equal(out, `${JSON.stringify({ a: 1, b: ["x"] }, null, 2)}\n`);
});

test("emit: JSON mode ignores message and JSON-encodes strings", async () => {
  const out = await captureStdout(() => emit("raw", { json: true, message: "ignored" }));
  assert.equal(out, `"raw"\n`);
});

test("emit: strings print verbatim, ignoring message", async () => {
  const out = await captureStdout(() => emit("line", { json: false, message: "not printed" }));
  assert.equal(out, "line\n");
});

test("emit: non-JSON message comes before data", async () => {
  const out = await captureStdout(() => emit({ ok: true }, { json: false, message: "done" }));
  assert.equal(out, `done\n${JSON.stringify({ ok: true }, null, 2)}\n`);
});

test("emit: arrays print one item per line, empty prints []", async () => {
  assert.equal(await captureStdout(() => emit([1, "two"], {})), "1\ntwo\n");
  assert.equal(await captureStdout(() => emit([], {})), "[]\n");
  assert.equal(await captureStdout(() => emit([], { json: false, message: "none" })), "none\n[]\n");
  assert.equal(
    await captureStdout(() => emit([{ x: 1 }], {})),
    `${JSON.stringify({ x: 1 }, null, 2)}\n`,
  );
});

test("emit: objects print pretty JSON, scalars print String form", async () => {
  assert.equal(await captureStdout(() => emit({ a: 1 }, {})), `${JSON.stringify({ a: 1 }, null, 2)}\n`);
  assert.equal(await captureStdout(() => emit(42, {})), "42\n");
});

test("emit redacts secrets in both modes", async () => {
  const data = { token: "t", nested: { password: "p" } };
  assert.ok((await captureStdout(() => emit(data, { json: true }))).includes(REDACTED));
  assert.ok((await captureStdout(() => emit(data, {}))).includes(REDACTED));
});

test("setJsonOutputFormat toggles compact and NDJSON output", async () => {
  try {
    setJsonOutputFormat({ compact: true });
    assert.equal(
      await captureStdout(() => emit({ a: 1, b: [2] }, { json: true })),
      '{"a":1,"b":[2]}\n',
    );
    setJsonOutputFormat({ ndjson: true });
    assert.equal(
      await captureStdout(() => emit([{ a: 1 }, { b: 2 }], { json: true })),
      '{"a":1}\n{"b":2}\n',
    );
  } finally {
    setJsonOutputFormat({ compact: false, ndjson: false });
  }
});

test("emitTable: JSON mode maps rows onto headers as objects", async () => {
  const out = await captureStdout(() => emitTable(["ID", "Name"], [["1", "a"]], "T", { json: true }));
  assert.equal(out, `${JSON.stringify([{ ID: "1", Name: "a" }], null, 2)}\n`);
});

test("emitTable: empty rows render (no data)", async () => {
  const out = await captureStdout(() => emitTable(["A"], [], "T", { json: false }));
  assert.equal(out, "\nT\n  (no data)\n");
});

test("emitTable: renders header, divider and padded rows", async () => {
  const out = await captureStdout(() => emitTable(["A", "B"], [["x", "y"]], "T", { json: false }));
  assert.equal(out, "\nT\n\n  A │ B\n  ──┼──\n  x │ y\n\n");
});

test("emitTable: no title omits title block", async () => {
  const out = await captureStdout(() => emitTable(["A"], [["x"]], "", { json: false }));
  assert.equal(out, "\n  A\n  ─\n  x\n\n");
});

test("emitTable: column width capped at 50 codepoints", async () => {
  const long = "x".repeat(60);
  const out = await captureStdout(() => emitTable(["H"], [[long]], "", { json: false }));
  assert.ok(out.includes(long.slice(0, 50)));
  assert.ok(!out.includes(long.slice(0, 51)));
});

test("emitTable: padding counts codepoints, not UTF-16 units", async () => {
  const astral = "𠀋"; // 1 codepoint, 2 UTF-16 units
  const out = await captureStdout(() => emitTable(["H"], [[astral]], "", { json: false }));
  assert.ok(out.includes(`${astral}\n`));
  assert.ok(!out.includes(`${astral} `));
});

// ---------------------------------------------------------------- client

test("client sends X-Auth-Token and parses JSON responses", async t => {
  const mock = await makeMock(t, (req, res) => {
    if (req.path === "/v1/feeds") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify([{ id: 1, title: "F" }]));
    }
  });
  const client = makeClient(mock);
  assert.equal(client.baseUrl, mock.url);
  const feeds = await client.getFeeds();
  assert.deepEqual(feeds, [{ id: 1, title: "F" }]);
  const req = mock.to("/v1/feeds")[0];
  assert.equal(req.method, "GET");
  assert.equal(req.headers["x-auth-token"], API_KEY);
});

test("client prefers API key over Basic auth and redacts basic password errors", async t => {
  const mock = await makeMock(t, (_req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ id: 1 }));
  });

  const keyClient = new MinifluxClient({
    url: mock.url,
    apiKey: API_KEY,
    username: "alice",
    password: "basic-secret",
  });
  assert.deepEqual(await keyClient.me(), { id: 1 });
  let req = mock.to("/v1/me")[0];
  assert.equal(req.headers["x-auth-token"], API_KEY);
  assert.equal(req.headers.authorization, undefined);

  const basicClient = new MinifluxClient({
    url: mock.url,
    apiKey: "",
    username: "alice",
    password: "basic-secret",
  });
  assert.deepEqual(await basicClient.me(), { id: 1 });
  req = mock.to("/v1/me")[1];
  assert.equal(
    req.headers.authorization,
    `Basic ${Buffer.from("alice:basic-secret").toString("base64")}`,
  );
  assert.equal(req.headers["x-auth-token"], undefined);

  const errorMock = await makeMock(t, (_request, res) => {
    res.writeHead(400, { "content-type": "application/json" });
    res.end(JSON.stringify({ error_message: "bad password basic-secret" }));
  });
  const rejected = new MinifluxClient({
    url: errorMock.url,
    apiKey: "",
    username: "alice",
    password: "basic-secret",
  });
  await assert.rejects(
    () => rejected.me(),
    (e: unknown) => {
      assert.ok(e instanceof MinifluxAPIError);
      assert.ok(e.message.includes(REDACTED));
      assert.ok(!e.message.includes("basic-secret"));
      return true;
    },
  );
});

test("client retries transient GET failures but never retries mutations", async () => {
  // Retry backoff uses real timers; a single 100ms backoff exercises the real retry path.
  let getCalls = 0;
  const getClient = new MinifluxClient(
    { url: "http://example.invalid", apiKey: API_KEY, retries: 2 },
    {
      fetch: async () => {
        getCalls += 1;
        if (getCalls === 1) return new Response("temporary", { status: 503 });
        return new Response(JSON.stringify({ version: "2.3.6" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      },
    },
  );
  assert.deepEqual(await getClient.getVersion(), { version: "2.3.6" });
  assert.equal(getCalls, 2);

  let postCalls = 0;
  const postClient = new MinifluxClient(
    { url: "http://example.invalid", apiKey: API_KEY, retries: 2 },
    {
      fetch: async () => {
        postCalls += 1;
        return new Response(JSON.stringify({ error_message: "down" }), { status: 503 });
      },
    },
  );
  await assert.rejects(() => postClient.createFeed("http://example.com/f"), /HTTP 503/);
  assert.equal(postCalls, 1);
});

test("client timeout is configurable", async () => {
  const client = new MinifluxClient(
    { url: "http://example.invalid", apiKey: API_KEY, timeoutMs: 20 },
    {
      fetch: async (_input, init) => {
        await delay(1000, undefined, { signal: init?.signal ?? undefined });
        return new Response("{}", { status: 200 });
      },
    },
  );
  await assert.rejects(() => client.getVersion(), /timed out after 0.02 seconds/);
});

test("client counters hits /v1/feeds/counters", async t => {
  const mock = await makeMock(t, (req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ reads: 5, unread: 7 }));
  });
  assert.deepEqual(await makeClient(mock).getCounters(), { reads: 5, unread: 7 });
  assert.equal(mock.to("/v1/feeds/counters").length, 1);
});

test("healthcheck true only for 200 with text OK and no auth header", async t => {
  const mock = await makeMock(t, (req, res) => {
    res.writeHead(200, { "content-type": "text/plain" });
    res.end("OK\n");
  });
  const client = makeClient(mock);
  assert.deepEqual(await client.healthcheck(), { ok: true, statusCode: 200, reason: "ok" });
  const req = mock.to("/healthcheck")[0];
  assert.ok(!("x-auth-token" in req.headers));
});

test("healthcheck false on wrong text, wrong status, and connection failure", async t => {
  const badText = await makeMock(t, (req, res) => {
    res.writeHead(200, { "content-type": "text/plain" });
    res.end("NOT OK");
  });
  assert.deepEqual(await makeClient(badText).healthcheck(), {
    ok: false,
    statusCode: 200,
    reason: "unexpected healthcheck body",
  });

  const badStatus = await makeMock(t, (req, res) => {
    res.writeHead(500, { "content-type": "text/plain" });
    res.end("OK");
  });
  assert.deepEqual(await makeClient(badStatus).healthcheck(), {
    ok: false,
    statusCode: 500,
    reason: "HTTP 500",
  });

  const dead = await makeMock(t);
  const deadUrl = dead.url;
  await dead.close();
  const deadResult = await new MinifluxClient({ url: deadUrl, apiKey: API_KEY }).healthcheck();
  assert.equal(deadResult.ok, false);
  assert.ok(deadResult.reason.length > 0);
});

test("redirects are refused without following them", async t => {
  const mock = await makeMock(t);
  setResponder(mock, (req, res) => {
    res.writeHead(302, { location: `${mock.url}/v1/elsewhere` });
    res.end();
  });
  await assert.rejects(() => makeClient(mock).getFeeds(), MinifluxAPIError);
  const req = mock.requests[0];
  assert.equal(req.path, "/v1/feeds");
  assert.equal(mock.requests.length, 1, "must not follow the redirect");
});

test("export refuses redirects too", async t => {
  const mock = await makeMock(t);
  setResponder(mock, (req, res) => {
    res.writeHead(301, { location: `${mock.url}/v1/elsewhere` });
    res.end();
  });
  await assert.rejects(() => makeClient(mock).exportOpml(), MinifluxAPIError);
  assert.equal(mock.requests.length, 1);
});

test("HTTP errors parse error_message, redact the API key and truncate to 300", async t => {
  const longMessage = "x".repeat(600);
  const mock = await makeMock(t);
  setResponder(mock, (_req, res, index) => {
    res.writeHead(400, { "content-type": "application/json" });
    if (index === 1) res.end("plain oops");
    else if (index === 2) res.end();
    else if (index === 3) res.end(JSON.stringify({ other: 1 }));
    else if (index === 4) res.end(JSON.stringify({ error_message: `boom ${API_KEY}` }));
    else res.end(JSON.stringify({ error_message: longMessage }));
  });
  const client = makeClient(mock);

  await assert.rejects(
    () => client.getFeeds(),
    (e: unknown) => {
      assert.ok(e instanceof MinifluxAPIError);
      assert.equal(e.message, `Miniflux API HTTP 400: ${"x".repeat(300)}`);
      assert.ok(e.message.length < 330);
      return true;
    },
  );

  const textErr = (await client.getFeeds().catch((e: Error) => e.message)) as string;
  assert.equal(textErr, "Miniflux API HTTP 400: plain oops");

  const emptyErr = (await client.getFeeds().catch((e: Error) => e.message)) as string;
  assert.equal(emptyErr, "Miniflux API HTTP 400: HTTP 400");

  const noMsgErr = (await client.getFeeds().catch((e: Error) => e.message)) as string;
  assert.ok(noMsgErr.includes('{"other":1}'));

  const secretErr = (await client.getFeeds().catch((e: Error) => e.message)) as string;
  assert.ok(secretErr.includes(REDACTED));
  assert.ok(!secretErr.includes(API_KEY));
});

test("204 responses become {status:'success'}", async t => {
  const mock = await makeMock(t, (req, res) => {
    res.writeHead(204);
    res.end();
  });
  assert.deepEqual(await makeClient(mock).deleteFeed(1), { status: "success" });
});

test("empty 200 body becomes {}; non-empty JSON is parsed", async t => {
  const mock = await makeMock(t);
  setResponder(mock, (req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    if (req.path === "/v1/feeds/2") res.end(JSON.stringify({ id: 2 }));
    else res.end();
  });
  const client = makeClient(mock);
  assert.deepEqual(await client.getFeed(1), {});
  assert.deepEqual(await client.getFeed(2), { id: 2 });
});

test("non-JSON success responses fail with a redacted MinifluxAPIError", async t => {
  const mock = await makeMock(t, (req, res) => {
    res.writeHead(200, { "content-type": "text/html" });
    res.end(`<html>proxy error ${API_KEY}</html>`);
  });
  await assert.rejects(
    () => makeClient(mock).getFeeds(),
    (e: unknown) => {
      assert.ok(e instanceof MinifluxAPIError);
      assert.match(e.message, /invalid JSON \(HTTP 200\)/);
      assert.ok(e.message.includes(REDACTED));
      assert.ok(!e.message.includes(API_KEY));
      return true;
    },
  );
});

test("client exposes share, unshare, feed entry import and scoped entry lookups", async t => {
  const mock = await makeMock(t, (req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
  });
  const client = makeClient(mock);
  await client.shareEntry(5);
  await client.unshareEntry(5);
  await client.importFeedEntry(3, { url: "http://example.com/a", tags: ["x"] });
  await client.getCategoryEntry(2, 5);
  assert.equal(mock.to("/v1/entries/5/share")[0].method, "POST");
  assert.equal(mock.to("/v1/entries/5/share")[1].method, "DELETE");
  const imported = mock.to("/v1/feeds/3/entries/import")[0];
  assert.equal(imported.method, "POST");
  assert.deepEqual(imported.json, { url: "http://example.com/a", tags: ["x"] });
  assert.equal(mock.to("/v1/categories/2/entries/5")[0].method, "GET");
});

test("query params: arrays repeated, booleans lowercase, numbers string, null/undefined/empty arrays dropped", async t => {
  const mock = await makeMock(t);
  await makeClient(mock).getEntries({
    tags: ["a", "b"],
    none: [],
    flag: false,
    flag2: true,
    num: 3,
    nil: null,
    undef: undefined,
  } as never);
  const req = mock.to("/v1/entries")[0];
  assert.deepEqual(req.query.getAll("tags"), ["a", "b"]);
  assert.equal(req.query.get("flag"), "false");
  assert.equal(req.query.get("flag2"), "true");
  assert.equal(req.query.get("num"), "3");
  assert.equal(req.query.has("none"), false);
  assert.equal(req.query.has("nil"), false);
  assert.equal(req.query.has("undef"), false);
});

test("getEntries sends all filters to the unified /v1/entries endpoint", async t => {
  const mock = await makeMock(t);
  const client = makeClient(mock);

  await client.getEntries({ status: "unread", limit: 5 } as never);
  let req = mock.to("/v1/entries")[0];
  assert.equal(req.query.get("status"), "unread");
  assert.equal(req.query.get("limit"), "5");

  await client.getEntries({ feed_id: 7, category_id: 3, limit: 5 } as never);
  req = mock.to("/v1/entries")[1];
  assert.equal(req.query.get("feed_id"), "7");
  assert.equal(req.query.get("category_id"), "3");
  assert.equal(req.query.get("limit"), "5");
  assert.equal(mock.to("/v1/feeds/7/entries").length, 0);
  assert.equal(mock.to("/v1/categories/3/entries").length, 0);
});

test("getEntryIds serializes starred explicitly, false included", async t => {
  const mock = await makeMock(t);
  const client = makeClient(mock);

  await client.getEntryIds({ status: "unread", starred: true });
  let req = mock.to("/v1/entries/ids")[0];
  assert.equal(req.query.get("starred"), "true");
  assert.equal(req.query.get("status"), "unread");

  await client.getEntryIds({ starred: false });
  req = mock.to("/v1/entries/ids")[1];
  assert.equal(req.query.get("starred"), "false");

  await client.getEntryIds({ limit: 10, offset: 2 });
  req = mock.to("/v1/entries/ids")[2];
  assert.equal(req.query.has("starred"), false);
  assert.equal(req.query.get("limit"), "10");
  assert.equal(req.query.get("offset"), "2");
});

test("fetchEntryContent sends update_content=false", async t => {
  const mock = await makeMock(t, (req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ content: "<b>bold</b>" }));
  });
  assert.deepEqual(await makeClient(mock).fetchEntryContent(42), { content: "<b>bold</b>" });
  const req = mock.to("/v1/entries/42/fetch-content")[0];
  assert.equal(req.query.get("update_content"), "false");
});

test("updateEntry PUTs defined fields; empty strings allowed; nothing defined throws", async t => {
  const mock = await makeMock(t);
  const client = makeClient(mock);

  await client.updateEntry(9, { title: "T", content: "C" });
  let req = mock.to("/v1/entries/9")[0];
  assert.equal(req.method, "PUT");
  assert.deepEqual(req.json, { title: "T", content: "C" });

  await client.updateEntry(9, { title: "", content: "" });
  req = mock.to("/v1/entries/9")[1];
  assert.deepEqual(req.json, { title: "", content: "" });

  await assert.rejects(
    () => client.updateEntry(9, {}),
    /Nothing to update: pass --title and\/or --content/,
  );
  assert.equal(mock.to("/v1/entries/9").length, 2, "rejected call must not hit the network");
});

test("updateEntries PUTs entry_ids and status", async t => {
  const mock = await makeMock(t);
  await makeClient(mock).updateEntries([1, 2], "read");
  const req = mock.to("/v1/entries")[0];
  assert.equal(req.method, "PUT");
  assert.deepEqual(req.json, { entry_ids: [1, 2], status: "read" });
});

test("refresh feed with and without force; refresh all", async t => {
  const mock = await makeMock(t);
  const client = makeClient(mock);

  await client.refreshFeed(3);
  let req = mock.to("/v1/feeds/3/refresh")[0];
  assert.equal(req.method, "PUT");
  assert.equal(req.query.has("force"), false);

  await client.refreshFeed(3, true);
  req = mock.to("/v1/feeds/3/refresh")[1];
  assert.equal(req.query.get("force"), "true");

  await client.refreshAllFeeds();
  req = mock.to("/v1/feeds/refresh")[0];
  assert.equal(req.method, "PUT");
});

test("feed endpoints mirror the legacy client", async t => {
  const mock = await makeMock(t);
  const client = makeClient(mock);

  await client.getFeed(1);
  await client.getFeedIcon(1);
  await client.getIcon(2);
  await client.createFeed("http://example.com/feed.xml", { categoryId: 2, crawler: true, userAgent: "UA" });
  await client.createFeed("http://example.com/f2.xml");
  await client.updateFeed(1, { title: "New", crawler: false });
  await client.deleteFeed(9);
  await client.markFeedEntriesRead(4);
  await client.getCategoryFeeds(2);
  await client.getFeedEntry(1, 9);
  await client.getEntry(9);

  assert.deepEqual(mock.to("/v1/feeds/1")[0].method, "GET");
  assert.deepEqual(mock.to("/v1/feeds/1/icon")[0].method, "GET");
  assert.deepEqual(mock.to("/v1/icons/2")[0].method, "GET");

  const created = mock.to("/v1/feeds")[0];
  assert.equal(created.method, "POST");
  assert.deepEqual(created.json, {
    feed_url: "http://example.com/feed.xml",
    category_id: 2,
    crawler: true,
    user_agent: "UA",
  });
  const bare = mock.to("/v1/feeds")[1];
  assert.deepEqual(bare.json, { feed_url: "http://example.com/f2.xml" });
  assert.ok(!("category_id" in (bare.json as Record<string, unknown>)));

  const updated = mock.to("/v1/feeds/1").find(r => r.method === "PUT");
  assert.ok(updated, "expected a PUT /v1/feeds/1 request");
  assert.equal(updated.method, "PUT");
  assert.deepEqual(updated.json, { title: "New", crawler: false });

  assert.deepEqual(mock.to("/v1/feeds/9")[0].method, "DELETE");
  assert.deepEqual(mock.to("/v1/feeds/4/mark-all-as-read")[0].method, "PUT");
  assert.deepEqual(mock.to("/v1/categories/2/feeds")[0].method, "GET");
  assert.deepEqual(mock.to("/v1/feeds/1/entries/9")[0].method, "GET");
  assert.deepEqual(mock.to("/v1/entries/9")[0].method, "GET");
});

test("category endpoints mirror the legacy client", async t => {
  const mock = await makeMock(t);
  const client = makeClient(mock);

  await client.getCategories();
  await client.createCategory("News");
  await client.updateCategory(2, "Tech");
  await client.deleteCategory(2);
  await client.refreshCategory(2);
  await client.markCategoryEntriesRead(2);

  assert.equal(mock.to("/v1/categories")[0].method, "GET");
  assert.deepEqual(mock.to("/v1/categories")[1].json, { title: "News" });
  assert.deepEqual(mock.to("/v1/categories/2")[0].json, { title: "Tech" });
  assert.equal(mock.to("/v1/categories/2")[0].method, "PUT");
  assert.equal(mock.to("/v1/categories/2")[1].method, "DELETE");
  assert.equal(mock.to("/v1/categories/2/refresh")[0].method, "PUT");
  assert.equal(mock.to("/v1/categories/2/mark-all-as-read")[0].method, "PUT");
});

test("user endpoints mirror the legacy client", async t => {
  const mock = await makeMock(t);
  const client = makeClient(mock);

  await client.getUsers();
  await client.getUser(5);
  await client.getUser("alice");
  await client.getUser("/alice/");
  await client.createUser("bob", "pw", false);
  await client.createUser("root", "pw2", true);
  await client.updateUser(1, { username: "u2", timezone: "UTC" });
  await client.deleteUser(1);
  await client.markUserEntriesRead(1);

  assert.equal(mock.to("/v1/users")[0].method, "GET");
  assert.equal(mock.to("/v1/users/5")[0].method, "GET");
  assert.equal(mock.to("/v1/users/alice").length, 2, "username lookup strips slashes");
  assert.deepEqual(mock.to("/v1/users")[1].json, { username: "bob", password: "pw", is_admin: false });
  assert.deepEqual(mock.to("/v1/users")[2].json, { username: "root", password: "pw2", is_admin: true });
  assert.equal(mock.to("/v1/users/1")[0].method, "PUT");
  assert.deepEqual(mock.to("/v1/users/1")[0].json, { username: "u2", timezone: "UTC" });
  assert.equal(mock.to("/v1/users/1")[1].method, "DELETE");
  assert.equal(mock.to("/v1/users/1/mark-all-as-read")[0].method, "PUT");
});

test("misc endpoints: version, me, integrations, discover, flush, save, bookmark", async t => {
  const mock = await makeMock(t);
  const client = makeClient(mock);

  await client.getVersion();
  await client.me();
  await client.getIntegrationsStatus();
  await client.discover("http://blog.example");
  await client.flushHistory();
  await client.saveEntry(5);
  await client.toggleBookmark(5);

  assert.equal(mock.to("/v1/version")[0].method, "GET");
  assert.equal(mock.to("/v1/me")[0].method, "GET");
  assert.equal(mock.to("/v1/integrations/status")[0].method, "GET");
  const discover = mock.to("/v1/discover")[0];
  assert.equal(discover.method, "POST");
  assert.deepEqual(discover.json, { url: "http://blog.example" });
  assert.equal(mock.to("/v1/flush-history")[0].method, "PUT");
  assert.equal(mock.to("/v1/entries/5/save")[0].method, "POST");
  assert.equal(mock.to("/v1/entries/5/bookmark")[0].method, "PUT");
});

test("enclosures: get, and update sends media_progression including 0", async t => {
  const mock = await makeMock(t);
  const client = makeClient(mock);

  await client.getEnclosure(7);
  assert.equal(mock.to("/v1/enclosures/7")[0].method, "GET");

  await client.updateEnclosure(7, 0);
  let req = mock.to("/v1/enclosures/7")[1];
  assert.equal(req.method, "PUT");
  assert.equal((req.json as Record<string, unknown>).media_progression, 0);

  await client.updateEnclosure(7, 120);
  req = mock.to("/v1/enclosures/7")[2];
  assert.equal((req.json as Record<string, unknown>).media_progression, 120);

  await client.updateEnclosure(7, null);
  req = mock.to("/v1/enclosures/7")[3];
  assert.equal((req.json as Record<string, unknown>).media_progression, undefined);
});

test("exportOpml returns the raw text", async t => {
  const mock = await makeMock(t, (req, res) => {
    res.writeHead(200, { "content-type": "text/xml" });
    res.end("<opml/>");
  });
  assert.equal(await makeClient(mock).exportOpml(), "<opml/>");
  assert.equal(mock.to("/v1/export")[0].method, "GET");
});

test("importOpml posts the raw XML body with application/xml content type", async t => {
  const mock = await makeMock(t);
  const xml = "<?xml version='1.0'?><opml/>";
  await makeClient(mock).importOpml(xml);
  const req = mock.to("/v1/import")[0];
  assert.equal(req.method, "POST");
  assert.equal(req.body, xml);
  assert.equal(req.headers["content-type"], "application/xml");
});

test("api-keys: list, create with description, delete", async t => {
  const mock = await makeMock(t);
  const client = makeClient(mock);

  await client.getApiKeys();
  await client.createApiKey("my key");
  await client.createApiKey();
  await client.deleteApiKey(3);

  assert.equal(mock.to("/v1/api-keys")[0].method, "GET");
  assert.deepEqual(mock.to("/v1/api-keys")[1].json, { description: "my key" });
  assert.deepEqual(mock.to("/v1/api-keys")[2].json, { description: "" });
  assert.equal(mock.to("/v1/api-keys/3")[0].method, "DELETE");
});

test("client ignores proxy environment variables", async t => {
  const previous: Record<string, string | undefined> = {};
  const proxyNames = ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy"];
  for (const name of proxyNames) previous[name] = process.env[name];
  for (const name of proxyNames) process.env[name] = "http://127.0.0.1:1";
  delete process.env.NO_PROXY;
  delete process.env.no_proxy;

  const mock = await makeMock(t, (req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
  });
  try {
    const feeds = await makeClient(mock).getFeeds();
    assert.deepEqual(feeds, { ok: true });
  } finally {
    for (const name of proxyNames) {
      if (previous[name] === undefined) delete process.env[name];
      else process.env[name] = previous[name];
    }
  }
});

test("client accepts an injected fetch implementation", async t => {
  const mock = await makeMock(t);
  let calls = 0;
  const fetchMock = async (): Promise<Response> => {
    calls += 1;
    return new Response(JSON.stringify({ via: "custom" }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };
  const client = new MinifluxClient({ url: mock.url, apiKey: API_KEY }, {
    fetch: fetchMock as unknown as never,
  });
  assert.deepEqual(await client.getFeeds(), { via: "custom" });
  assert.equal(calls, 1);
  assert.equal(mock.requests.length, 0, "custom fetch must bypass the mock server");
});

test("emitTable sanitizes control whitespace in text mode only", async () => {
  const text = await captureStdout(() =>
    emitTable(["Title"], [["Line 1\nLine 2\tTab"]], "", { json: false }),
  );
  assert.ok(text.includes("Line 1 Line 2 Tab"));
  assert.ok(!text.includes("Line 1\nLine 2"));

  const asJson = await captureStdout(() =>
    emitTable(["Title"], [["Line 1\nLine 2"]], "", { json: true }),
  );
  assert.deepEqual(JSON.parse(asJson), [{ Title: "Line 1\nLine 2" }]);
});

test("client.getUser encodes unsafe path characters and rejects empty lookup", async t => {
  const mock = await makeMock(t);
  const client = makeClient(mock);

  await assert.rejects(() => client.getUser(""), /must not be empty/);
  await assert.rejects(() => client.getUser("///"), /must not be empty/);
  assert.equal(mock.requests.length, 0);

  await client.getUser("../feeds");
  assert.equal(mock.requests.length, 1);
  assert.equal(mock.requests[0].rawUrl, "/v1/users/..%2Ffeeds");
});

test("client.fetchEntryContent does not retry when updateContent=true", async () => {
  let readCalls = 0;
  const readClient = new MinifluxClient(
    { url: "http://example.invalid", apiKey: API_KEY, retries: 1 },
    {
      fetch: async () => {
        readCalls += 1;
        if (readCalls === 1) return new Response("temp", { status: 503 });
        return new Response(JSON.stringify({ content: "<p>ok</p>" }), { status: 200 });
      },
    },
  );
  assert.deepEqual(await readClient.fetchEntryContent(1, false), { content: "<p>ok</p>" });
  assert.equal(readCalls, 2);

  let mutateCalls = 0;
  const mutateClient = new MinifluxClient(
    { url: "http://example.invalid", apiKey: API_KEY, retries: 2 },
    {
      fetch: async () => {
        mutateCalls += 1;
        return new Response(JSON.stringify({ error_message: "down" }), { status: 503 });
      },
    },
  );
  await assert.rejects(() => mutateClient.fetchEntryContent(1, true), /HTTP 503/);
  assert.equal(mutateCalls, 1);
});

test("client includes network error cause details and redacts secrets", async () => {
  const client = new MinifluxClient(
    { url: "http://example.invalid", apiKey: API_KEY },
    {
      fetch: async () => {
        throw new TypeError("fetch failed", {
          cause: new Error(`connect ECONNREFUSED ${API_KEY}`),
        });
      },
    },
  );
  await assert.rejects(
    () => client.getVersion(),
    (err: unknown) => {
      assert.ok(err instanceof Error);
      assert.ok(err.message.includes("fetch failed: connect ECONNREFUSED"));
      assert.ok(err.message.includes(REDACTED));
      assert.ok(!err.message.includes(API_KEY));
      return true;
    },
  );
});
