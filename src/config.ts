/** Configuration resolution and persistence. */

import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir as osHomedir } from "node:os";
import { dirname as pathDirname, posix as pathPosix, win32 as pathWin32 } from "node:path";

export interface ResolvedConfig {
  url: string;
  apiKey: string;
  configFile: string | null;
}

export function normalizeUrl(u: string): string {
  return u.replace(/\/+$/, "");
}

export type EnvMap = Record<string, string | undefined>;

export function defaultConfigPath(
  platform: string = process.platform,
  env: EnvMap = process.env,
  homedir: string = osHomedir(),
): string {
  if (platform === "win32") {
    const base = env.APPDATA || pathWin32.join(homedir, "AppData", "Roaming");
    return pathWin32.join(base, "miniflux-cli", "config.json");
  }
  if (platform === "darwin") {
    return pathPosix.join(homedir, "Library", "Application Support", "miniflux-cli", "config.json");
  }
  const base = env.XDG_CONFIG_HOME || pathPosix.join(homedir, ".config");
  return pathPosix.join(base, "miniflux-cli", "config.json");
}

export interface ResolveConfigOptions {
  configFile?: string | null;
  url?: string | null;
  apiKey?: string | null;
  env?: EnvMap;
  platform?: string;
  homedir?: string;
}

interface LoadedFile {
  url: string;
  apiKey: string;
}

/**
 * Read and parse a config file. Returns null when the file does not exist;
 * other read errors and malformed content throw.
 */
async function readConfigFile(path: string): Promise<LoadedFile | null> {
  let raw: string;
  try {
    raw = await readFile(path, "utf8");
  } catch (e) {
    if (
      typeof e === "object" &&
      e !== null &&
      (e as NodeJS.ErrnoException).code === "ENOENT"
    ) {
      return null;
    }
    throw e;
  }

  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    throw new Error(`Invalid config file ${path}: expected JSON object`);
  }
  if (data === null || typeof data !== "object" || Array.isArray(data)) {
    throw new Error(`Invalid config file ${path}: expected JSON object`);
  }
  const record = data as Record<string, unknown>;
  if (typeof record.url !== "string") {
    throw new Error(`Invalid config file ${path}: "url" must be a string`);
  }
  return {
    url: record.url,
    apiKey: typeof record.api_key === "string" ? record.api_key : "",
  };
}

export async function resolveConfig(
  opts?: ResolveConfigOptions,
): Promise<ResolvedConfig> {
  const env = opts?.env ?? process.env;
  const platform = opts?.platform ?? process.platform;
  const home = opts?.homedir ?? osHomedir();

  const explicit = opts?.configFile || null;
  const envFile = env.MINIFLUX_CONFIG || null;
  const candidate = explicit ?? envFile ?? defaultConfigPath(platform, env, home);

  let loadedFile: string | null = null;
  let fileUrl: string | null = null;
  let fileApiKey: string | null = null;

  const loaded = await readConfigFile(candidate);
  if (loaded) {
    loadedFile = candidate;
    fileUrl = loaded.url;
    fileApiKey = loaded.apiKey;
  } else if (explicit || envFile) {
    // Explicit --config and $MINIFLUX_CONFIG must exist.
    throw new Error(`Config file not found: ${candidate}`);
  }
  // Default path is optional: silently skipped when absent.

  const url =
    opts?.url || env.MINIFLUX_URL || fileUrl || "http://localhost:8080";
  const apiKey = opts?.apiKey || env.MINIFLUX_API_KEY || fileApiKey || "";

  return {
    url: normalizeUrl(url),
    apiKey,
    configFile: loadedFile,
  };
}

/**
 * Write a URL-only config file (never the API key), 0600 permissions.
 * Missing parent directories are created.
 */
export async function saveConfig(file: string, url: string): Promise<void> {
  await mkdir(pathDirname(file), { recursive: true });
  await writeFile(file, `${JSON.stringify({ url: normalizeUrl(url) }, null, 2)}\n`, {
    encoding: "utf8",
    mode: 0o600,
  });
  try {
    await chmod(file, 0o600);
  } catch (e) {
    if (process.platform === "win32" && (e as NodeJS.ErrnoException).code === "EPERM") {
      return;
    }
    throw e;
  }
}
