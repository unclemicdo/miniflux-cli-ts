/**
 * Shared test helpers: local mock Miniflux server, temp dirs, CLI subprocess runner.
 * All network traffic stays on 127.0.0.1 ephemeral ports.
 */
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { createServer, type IncomingHttpHeaders, type Server, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

/** Synthetic API key used across tests; must never leak into outputs. */
export const API_KEY = "test-key-12345";

/** Resolves to .test-dist/src/bin.js after tests are compiled with tsconfig.test.json. */
export const BIN_PATH = fileURLToPath(new URL("../src/bin.js", import.meta.url));

/** Env vars that must never leak from the outer session into CLI subprocess runs. */
const STRIPPED_ENV: Record<string, true> = {
  MINIFLUX_URL: true,
  MINIFLUX_API_KEY: true,
  MINIFLUX_CONFIG: true,
  MINIFLUX_USERNAME: true,
  MINIFLUX_PASSWORD: true,
  HTTP_PROXY: true,
  HTTPS_PROXY: true,
  ALL_PROXY: true,
  NO_PROXY: true,
  http_proxy: true,
  https_proxy: true,
  all_proxy: true,
  no_proxy: true,
};

export interface RecordedRequest {
  method: string;
  rawUrl: string;
  path: string;
  query: URLSearchParams;
  headers: IncomingHttpHeaders;
  body: string;
  json: unknown;
}

export type Responder = (req: RecordedRequest, res: ServerResponse, index: number) => void | boolean;

export interface MockMiniflux {
  url: string;
  port: number;
  requests: RecordedRequest[];
  /** Swap the responder after startup (e.g. when the response needs mock.url). */
  respond: Responder;
  /** All recorded requests whose pathname equals the given one. */
  to(pathname: string): RecordedRequest[];
  close(): Promise<void>;
}

function tryParseJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

function defaultRespond(_req: RecordedRequest, res: ServerResponse): void {
  res.writeHead(200, { "content-type": "application/json" });
  res.end("{}");
}

/** Start a local mock Miniflux on 127.0.0.1 with an ephemeral port. */
export async function startMockMiniflux(respond: Responder = defaultRespond): Promise<MockMiniflux> {
  const requests: RecordedRequest[] = [];
  let currentRespond: Responder = respond;
  let closed = false;
  const server: Server = createServer((raw, res) => {
    const chunks: Buffer[] = [];
    raw.on("data", (chunk: Buffer) => chunks.push(chunk));
    raw.on("error", () => {});
    raw.on("end", () => {
      const body = Buffer.concat(chunks).toString("utf8");
      const url = new URL(raw.url ?? "/", "http://127.0.0.1");
      const req: RecordedRequest = {
        method: raw.method ?? "GET",
        rawUrl: raw.url ?? "/",
        path: url.pathname,
        query: url.searchParams,
        headers: raw.headers,
        body,
        json: body.length > 0 ? tryParseJson(body) : undefined,
      };
      requests.push(req);
      let ownsResponse = false;
      try {
        ownsResponse = currentRespond(req, res, requests.length - 1) === false;
      } finally {
        // Safety net so a forgotten write never hangs the client.
        if (!ownsResponse && !res.writableEnded) {
          res.writeHead(200, { "content-type": "application/json" });
          res.end("{}");
        }
      }
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const addr = server.address();
  const port = typeof addr === "object" && addr !== null ? addr.port : 0;
  return {
    url: `http://127.0.0.1:${port}`,
    port,
    requests,
    get respond() {
      return currentRespond;
    },
    set respond(value: Responder) {
      currentRespond = value;
    },
    to: (pathname: string) => requests.filter(r => r.path === pathname),
    close: () => {
      if (closed) return Promise.resolve();
      closed = true;
      return new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
    },
  };
}

/** Assign a responder that needs mock.url. */
export function setResponder(mock: MockMiniflux, respond: Responder): void {
  mock.respond = respond;
}

export interface TempDirs {
  root: string;
  home: string;
  xdg: string;
  appdata: string;
  cleanup(): Promise<void>;
}

/** Isolated HOME/XDG_CONFIG_HOME/APPDATA scaffolding, fully removable. */
export async function tempDirs(): Promise<TempDirs> {
  const root = await mkdtemp(path.join(tmpdir(), "miniflux-cli-test-"));
  const home = path.join(root, "home");
  const xdg = path.join(root, "xdg-config");
  const appdata = path.join(root, "appdata");
  await mkdir(home, { recursive: true });
  await mkdir(xdg, { recursive: true });
  await mkdir(appdata, { recursive: true });
  return {
    root,
    home,
    xdg,
    appdata,
    cleanup: () => rm(root, { recursive: true, force: true }),
  };
}

export interface CliRun {
  code: number;
  stdout: string;
  stderr: string;
}

/**
 * Run the compiled CLI binary as a subprocess.
 * Environment is inherited except for the MINIFLUX and proxy vars, then overridden by `env`
 * (an `undefined` value deletes the variable).
 */
export async function runCli(
  args: string[],
  env: Record<string, string | undefined> = {},
  opts: { input?: string } = {},
): Promise<CliRun> {
  {
    const childEnv: Record<string, string> = {};
    for (const [key, value] of Object.entries(process.env)) {
      if (value !== undefined && !(key in STRIPPED_ENV)) childEnv[key] = value;
    }
    for (const [key, value] of Object.entries(env)) {
      if (value === undefined) delete childEnv[key];
      else childEnv[key] = value;
    }
    const child = spawn(process.execPath, [BIN_PATH, ...args], {
      env: childEnv,
      signal: AbortSignal.timeout(60_000),
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.stdin.end(opts.input ?? "");
    const [code] = (await once(child, "close")) as [number | null];
    return { code: code ?? -1, stdout, stderr };
  }
}

/** Standard CLI environment pointing at the mock server with isolated config dirs. */
export function cliEnv(
  url: string,
  dirs: TempDirs,
  extra: Record<string, string | undefined> = {},
): Record<string, string | undefined> {
  return {
    MINIFLUX_URL: url,
    MINIFLUX_API_KEY: API_KEY,
    HOME: dirs.home,
    XDG_CONFIG_HOME: dirs.xdg,
    APPDATA: dirs.appdata,
    ...extra,
  };
}

/** Parse stdout as JSON (works for compact and indented JSON alike). */
export function jsonOut(run: CliRun): unknown {
  return JSON.parse(run.stdout) as unknown;
}
