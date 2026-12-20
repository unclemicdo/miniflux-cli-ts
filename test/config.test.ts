/** Unit tests for src/config.ts: URL normalization, platform paths, precedence, save. */
import assert from "node:assert/strict";
import { mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { test, type TestContext } from "node:test";
import path from "node:path";

import { defaultConfigPath, normalizeUrl, resolveConfig, saveConfig } from "../src/config.js";
import { tempDirs, type TempDirs } from "./helpers.js";

async function withDirs(t: TestContext): Promise<TempDirs> {
  const dirs = await tempDirs();
  t.after(() => dirs.cleanup());
  return dirs;
}

const EMPTY_ENV: Record<string, string> = {};

function envOf(values: Record<string, string>): Record<string, string> {
  return { ...values };
}

test("normalizeUrl strips trailing slashes", () => {
  assert.equal(normalizeUrl("http://host:8080/"), "http://host:8080");
  assert.equal(normalizeUrl("http://host:8080///"), "http://host:8080");
  assert.equal(normalizeUrl("http://host:8080"), "http://host:8080");
});

test("defaultConfigPath: win32 uses APPDATA then homedir/AppData/Roaming", () => {
  const withAppData = defaultConfigPath(
    "win32",
    envOf({ APPDATA: "C:\\Users\\u\\AppData\\Roaming" }),
    "C:\\Users\\u",
  );
  assert.ok(withAppData.includes("miniflux-cli"));
  assert.ok(withAppData.endsWith("config.json"));
  assert.ok(withAppData.startsWith("C:\\Users\\u\\AppData\\Roaming"));

  const withoutAppData = defaultConfigPath("win32", envOf({}), "C:\\Users\\u");
  assert.ok(withoutAppData.includes("miniflux-cli"));
  assert.ok(withoutAppData.startsWith("C:\\Users\\u"));
  assert.match(withoutAppData, /AppData[\\/]Roaming/);
});

test("defaultConfigPath: darwin uses ~/Library/Application Support", () => {
  const p = defaultConfigPath("darwin", envOf({}), "/Users/u");
  assert.ok(p.startsWith("/Users/u"));
  assert.match(p, /Library[\\/]Application Support[\\/]miniflux-cli[\\/]config\.json$/);
});

test("defaultConfigPath: linux prefers XDG_CONFIG_HOME then ~/.config", () => {
  const withXdg = defaultConfigPath("linux", envOf({ XDG_CONFIG_HOME: "/xdg" }), "/home/u");
  assert.equal(withXdg, "/xdg/miniflux-cli/config.json");

  const withoutXdg = defaultConfigPath("linux", envOf({}), "/home/u");
  assert.equal(withoutXdg, "/home/u/.config/miniflux-cli/config.json");
});

test("resolveConfig: CLI options win over env and file", async t => {
  const dirs = await withDirs(t);
  const file = path.join(dirs.xdg, "config.json");
  await writeFile(file, JSON.stringify({ url: "http://file-url/", api_key: "file-key" }), "utf8");

  const resolved = await resolveConfig({
    configFile: file,
    url: "http://cli-url",
    apiKey: "cli-key",
    env: envOf({ MINIFLUX_URL: "http://env-url", MINIFLUX_API_KEY: "env-key" }),
    platform: "linux",
    homedir: dirs.home,
  });
  assert.equal(resolved.url, "http://cli-url");
  assert.equal(resolved.apiKey, "cli-key");
  assert.equal(resolved.configFile, file);
});

test("resolveConfig: non-empty CLI option required; empty strings fall through", async t => {
  const dirs = await withDirs(t);
  const resolved = await resolveConfig({
    url: "",
    apiKey: "",
    env: envOf({ MINIFLUX_URL: "http://env-url/", MINIFLUX_API_KEY: "env-key" }),
    platform: "linux",
    homedir: dirs.home,
  });
  assert.equal(resolved.url, "http://env-url");
  assert.equal(resolved.apiKey, "env-key");
  assert.equal(resolved.configFile, null);
});

test("resolveConfig: env overrides file values but file stays selected", async t => {
  const dirs = await withDirs(t);
  const file = path.join(dirs.xdg, "config.json");
  await writeFile(file, JSON.stringify({ url: "http://file-url///", api_key: "file-key" }), "utf8");

  const resolved = await resolveConfig({
    configFile: file,
    env: envOf({ MINIFLUX_URL: "http://env-url", MINIFLUX_API_KEY: "env-key" }),
    platform: "linux",
    homedir: dirs.home,
  });
  assert.equal(resolved.url, "http://env-url");
  assert.equal(resolved.apiKey, "env-key");
  assert.equal(resolved.configFile, file);
});

test("resolveConfig: file used when env fields absent (legacy api_key)", async t => {
  const dirs = await withDirs(t);
  const file = path.join(dirs.xdg, "config.json");
  await writeFile(file, JSON.stringify({ url: "http://file-url/", api_key: "file-key" }), "utf8");

  const resolved = await resolveConfig({
    configFile: file,
    env: envOf({}),
    platform: "linux",
    homedir: dirs.home,
  });
  assert.equal(resolved.url, "http://file-url");
  assert.equal(resolved.apiKey, "file-key");
  assert.equal(resolved.configFile, file);
});

test("resolveConfig: file without api_key leaves key empty", async t => {
  const dirs = await withDirs(t);
  const file = path.join(dirs.xdg, "config.json");
  await writeFile(file, JSON.stringify({ url: "http://file-url" }), "utf8");
  const resolved = await resolveConfig({
    configFile: file,
    env: envOf({}),
    platform: "linux",
    homedir: dirs.home,
  });
  assert.equal(resolved.apiKey, "");
});

test("resolveConfig: defaults when nothing configured", async t => {
  const dirs = await withDirs(t);
  const resolved = await resolveConfig({ env: EMPTY_ENV, platform: "linux", homedir: dirs.home });
  assert.equal(resolved.url, "http://localhost:8080");
  assert.equal(resolved.apiKey, "");
  assert.equal(resolved.configFile, null);
});

test("resolveConfig: explicit config file must exist", async t => {
  const dirs = await withDirs(t);
  const missing = path.join(dirs.xdg, "missing.json");
  await assert.rejects(
    () => resolveConfig({ configFile: missing, env: EMPTY_ENV, platform: "linux", homedir: dirs.home }),
    /config/i,
  );
});

test("resolveConfig: explicit config file must parse to an object with a string url", async t => {
  const dirs = await withDirs(t);
  const badJson = path.join(dirs.xdg, "bad.json");
  await writeFile(badJson, "{not json", "utf8");

  const array = path.join(dirs.xdg, "array.json");
  await writeFile(array, "[]", "utf8");

  const noUrl = path.join(dirs.xdg, "no-url.json");
  await writeFile(noUrl, JSON.stringify({ apiKey: "x" }), "utf8");

  const nonStringUrl = path.join(dirs.xdg, "num-url.json");
  await writeFile(nonStringUrl, JSON.stringify({ url: 42 }), "utf8");

  for (const file of [badJson, array, noUrl, nonStringUrl]) {
    await assert.rejects(
      () => resolveConfig({ configFile: file, env: EMPTY_ENV, platform: "linux", homedir: dirs.home }),
      Error,
    );
  }
});

test("resolveConfig: non-string legacy api_key in the file is ignored", async t => {
  const dirs = await withDirs(t);
  const file = path.join(dirs.xdg, "num-key.json");
  await writeFile(file, JSON.stringify({ url: "http://x", api_key: 7 }), "utf8");
  const resolved = await resolveConfig({
    configFile: file,
    env: EMPTY_ENV,
    platform: "linux",
    homedir: dirs.home,
  });
  assert.equal(resolved.url, "http://x");
  assert.equal(resolved.apiKey, "");
});

test("resolveConfig: MINIFLUX_CONFIG env selects the file, must exist", async t => {
  const dirs = await withDirs(t);
  const file = path.join(dirs.xdg, "config.json");
  await writeFile(file, JSON.stringify({ url: "http://file-url" }), "utf8");

  const viaEnv = await resolveConfig({
    env: envOf({ MINIFLUX_CONFIG: file }),
    platform: "linux",
    homedir: dirs.home,
  });
  assert.equal(viaEnv.url, "http://file-url");
  assert.equal(viaEnv.configFile, file);

  await assert.rejects(
    () =>
      resolveConfig({
        env: envOf({ MINIFLUX_CONFIG: path.join(dirs.xdg, "missing.json") }),
        platform: "linux",
        homedir: dirs.home,
      }),
    Error,
  );
});

test("resolveConfig: default path is loaded silently when present", async t => {
  const dirs = await withDirs(t);
  const env = envOf({ XDG_CONFIG_HOME: dirs.xdg, APPDATA: dirs.appdata });
  const defaultPath = defaultConfigPath(process.platform, env, dirs.home);
  await mkdir(path.dirname(defaultPath), { recursive: true });
  await writeFile(defaultPath, JSON.stringify({ url: "http://default-url", api_key: "default-key" }), "utf8");

  const resolved = await resolveConfig({
    env,
    platform: process.platform,
    homedir: dirs.home,
  });
  assert.equal(resolved.url, "http://default-url");
  assert.equal(resolved.apiKey, "default-key");
  assert.equal(resolved.configFile, defaultPath);
});

test("resolveConfig: absent default path is silently skipped", async t => {
  const dirs = await withDirs(t);
  const resolved = await resolveConfig({ env: EMPTY_ENV, platform: "linux", homedir: dirs.home });
  assert.equal(resolved.url, "http://localhost:8080");
  assert.equal(resolved.configFile, null);
});

test("saveConfig writes url-only JSON, 0600, newline; never api_key", async t => {
  const dirs = await withDirs(t);
  const file = path.join(dirs.xdg, "saved.json");
  await saveConfig(file, "http://saved-url");
  const text = await readFile(file, "utf8");
  assert.equal(text, `${JSON.stringify({ url: "http://saved-url" }, null, 2)}\n`);
  assert.ok(!text.includes("api_key"));
  if (process.platform !== "win32") {
    const st = await stat(file);
    assert.equal(st.mode & 0o777, 0o600);
  }
});

test("saveConfig overwrites an existing file in place", async t => {
  const dirs = await withDirs(t);
  const file = path.join(dirs.xdg, "existing.json");
  await writeFile(file, JSON.stringify({ url: "http://old", api_key: "leaked-key" }), "utf8");
  await saveConfig(file, "http://new");
  const text = await readFile(file, "utf8");
  assert.ok(!text.includes("leaked-key"));
  assert.deepEqual(JSON.parse(text), { url: "http://new" });
});

test("saveConfig creates missing parent directories and normalizes the URL", async t => {
  const dirs = await withDirs(t);
  const file = path.join(dirs.xdg, "no", "such", "dir", "config.json");
  await saveConfig(file, "http://x/");
  const text = await readFile(file, "utf8");
  assert.deepEqual(JSON.parse(text), { url: "http://x" });
  if (process.platform !== "win32") {
    const st = await stat(file);
    assert.equal(st.mode & 0o777, 0o600);
  }
});

test("saveConfig is idempotent and byte-stable", async t => {
  const dirs = await withDirs(t);
  const file = path.join(dirs.xdg, "stable.json");
  await saveConfig(file, "http://x/");
  const first = await readFile(file, "utf8");
  await saveConfig(file, "http://x/");
  assert.equal(await readFile(file, "utf8"), first);
  await rm(file);
});
