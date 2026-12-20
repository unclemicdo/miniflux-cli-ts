/** Output helpers: JSON/legacy text emission, tables, interactive prompts. */

import { AbortError } from "./errors.js";
import { redactSecrets } from "./redact.js";

let outputFormat: { compact: boolean; ndjson: boolean } = {
  compact: false,
  ndjson: false,
};

export function setJsonOutputFormat(opts: { compact?: boolean; ndjson?: boolean }): void {
  outputFormat = { compact: Boolean(opts.compact), ndjson: Boolean(opts.ndjson) };
}

export function jsonText(data: unknown, compact = false): string {
  return JSON.stringify(data, null, compact ? undefined : 2);
}

interface EmitOptions {
  json?: boolean;
  message?: string;
}

function write(s: string): void {
  process.stdout.write(s);
}

function writeLine(s: string): void {
  process.stdout.write(`${s}\n`);
}

function writePrompt(s: string): void {
  process.stderr.write(s);
}

export function emit(data: unknown, opts: EmitOptions = {}): void {
  const redacted = redactSecrets(data);
  if (opts.json) {
    if (outputFormat.ndjson) {
      if (Array.isArray(redacted)) {
        for (const item of redacted) {
          writeLine(JSON.stringify(item));
        }
      } else {
        writeLine(JSON.stringify(redacted));
      }
      return;
    }
    writeLine(jsonText(redacted, outputFormat.compact));
    return;
  }
  if (typeof redacted === "string") {
    writeLine(redacted);
    return;
  }
  if (opts.message) {
    writeLine(opts.message);
  }
  if (Array.isArray(redacted)) {
    if (redacted.length === 0) {
      writeLine("[]");
      return;
    }
    for (const item of redacted) {
      if (item !== null && typeof item === "object") {
        writeLine(jsonText(item));
      } else {
        writeLine(String(item));
      }
    }
    return;
  }
  if (redacted !== null && typeof redacted === "object") {
    writeLine(jsonText(redacted));
    return;
  }
  writeLine(String(redacted));
}

interface TableOptions {
  json?: boolean;
}

const MAX_COLUMN_WIDTH = 50;

function sanitizeCell(value: unknown): string {
  return String(value ?? "").replace(/[\r\n\t]+/g, " ");
}

function codepointLength(s: string): number {
  return [...s].length;
}

function truncateCodepoints(s: string, n: number): string {
  return [...s].slice(0, n).join("");
}

function padCodepoints(s: string, n: number): string {
  const padding = n - codepointLength(s);
  return padding > 0 ? s + " ".repeat(padding) : s;
}

export function emitTable(
  headers: readonly unknown[],
  rows: readonly unknown[][],
  title: string,
  opts: TableOptions = {},
): void {
  if (opts.json) {
    const result = rows.map((row) =>
      Object.fromEntries(
        headers.map((header, i) => [String(header), row[i]]),
      ),
    );
    emit(result, { json: true });
    return;
  }

  let out = "";
  if (title) {
    out += `\n${title}\n`;
  }

  if (rows.length === 0) {
    out += "  (no data)\n";
    write(out);
    return;
  }

  const widths = headers.map((_header, i) => {
    let width = 0;
    for (const row of [headers as unknown[], ...rows]) {
      width = Math.max(width, codepointLength(sanitizeCell(row[i])));
    }
    return Math.min(width, MAX_COLUMN_WIDTH);
  });

  const renderRow = (row: readonly unknown[]): string =>
    widths
      .map((w, i) => padCodepoints(truncateCodepoints(sanitizeCell(row[i]), w), w))
      .join(" │ ");

  out += `\n  ${renderRow(headers)}\n`;
  out += `  ${widths.map((w) => "─".repeat(w)).join("─┼─")}\n`;
  for (const row of rows) {
    out += `  ${renderRow(row)}\n`;
  }
  out += "\n";
  write(out);
}

let stdinAttached = false;
let stdinEnded = false;
let stdinBuffer = "";
const pendingLines: string[] = [];
const lineWaiters: Array<(line: string | null) => void> = [];

function deliverLine(raw: string): void {
  const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
  const waiter = lineWaiters.shift();
  if (waiter) waiter(line);
  else pendingLines.push(line);
}

function attachStdin(): void {
  if (stdinAttached) return;
  stdinAttached = true;
  if (process.stdin.readableEnded) {
    stdinEnded = true;
    return;
  }
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk: string) => {
    stdinBuffer += chunk;
    let newline = stdinBuffer.indexOf("\n");
    while (newline !== -1) {
      const raw = stdinBuffer.slice(0, newline);
      stdinBuffer = stdinBuffer.slice(newline + 1);
      deliverLine(raw);
      newline = stdinBuffer.indexOf("\n");
    }
  });
  const finish = (): void => {
    if (stdinEnded) return;
    stdinEnded = true;
    if (stdinBuffer.length > 0) {
      const raw = stdinBuffer;
      stdinBuffer = "";
      deliverLine(raw);
    }
    while (lineWaiters.length > 0) lineWaiters.shift()!(null);
  };
  process.stdin.on("end", finish);
  process.stdin.on("close", finish);
  process.stdin.resume();
}

async function readLine(): Promise<string> {
  if (pendingLines.length > 0) return pendingLines.shift()!;
  if (stdinEnded) throw new AbortError("Aborted");
  attachStdin();
  if (process.stdin.readableEnded) {
    stdinEnded = true;
    throw new AbortError("Aborted");
  }
  const line = await new Promise<string | null>((resolve) => {
    lineWaiters.push(resolve);
  });
  if (line === null) throw new AbortError("Aborted");
  return line;
}

export async function confirmOrAbort(question: string): Promise<void> {
  writePrompt(`${question} [y/N]: `);
  let answer = "";
  try {
    answer = (await readLine()).trim().toLowerCase();
  } catch {
    throw new AbortError("Aborted");
  }
  if (answer !== "y" && answer !== "yes") {
    throw new AbortError("Aborted");
  }
}

function promptHiddenTTY(question: string): Promise<string> {
  const stdin = process.stdin;
  const output = process.stderr;
  let resolvePromise!: (value: string) => void;
  let rejectPromise!: (reason: unknown) => void;
  const promise = new Promise<string>((res, rej) => {
    resolvePromise = res;
    rejectPromise = rej;
  });
  output.write(`${question}: `);
  const wasRaw = stdin.isRaw === true;
  stdin.setRawMode(true);
  stdin.resume();
  let value = "";
  let done = false;

  const restore = (): void => {
    stdin.setRawMode(wasRaw);
    stdin.pause();
  };

  const cleanup = (): void => {
    stdin.removeListener("data", onData);
    stdin.removeListener("error", onError);
    restore();
    output.write("\n");
  };

  const onData = (chunk: Buffer): void => {
    for (const ch of chunk.toString("utf8")) {
      if (ch === "\r" || ch === "\n" || ch === "\u0004") {
        done = true;
        break;
      }
        if (ch === "\u0003") {
          cleanup();
          rejectPromise(new AbortError("Aborted"));
          return;
        }
      if (ch === "\u007f" || ch === "\b") {
        const chars = [...value];
        if (chars.length > 0) {
          value = chars.slice(0, -1).join("");
          output.write("\b \b");
        }
        continue;
      }
      value += ch;
      output.write("*");
    }
    if (done) {
      cleanup();
      resolvePromise(value);
    }
  };

  const onError = (e: Error): void => {
    cleanup();
    rejectPromise(e);
  };

  stdin.on("data", onData);
  stdin.on("error", onError);
  return promise;
}

export async function promptHidden(question: string): Promise<string> {
  if (process.stdin.isTTY) {
    return promptHiddenTTY(question);
  }
  writePrompt(`${question}: `);
  return readLine();
}
