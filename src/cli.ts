import { promises as fs } from "node:fs";
import type { FileHandle } from "node:fs/promises";
import { Command, InvalidArgumentError, Option } from "commander";
import { ExitError, UsageError } from "./errors.js";
import { redactText } from "./redact.js";
import { optimizeEntry } from "./markdown.js";
import {
  containsCjk,
  normalizeSearchQueryForServer,
  queryHasQuotedPhrases,
  searchEntries,
  type SearchEntriesResult,
} from "./search.js";
import { resolveConfig, saveConfig, type ResolvedConfig } from "./config.js";
import { MinifluxClient, type MinifluxClientConfig } from "./client.js";
import {
  confirmOrAbort,
  emit,
  emitTable,
  jsonText,
  promptHidden,
  setJsonOutputFormat,
} from "./output.js";
import { VERSION } from "./version.js";

interface RootOpts {
  json?: boolean;
  compact?: boolean;
  ndjson?: boolean;
  url?: string;
  apiKey?: string;
  apiKeyFile?: string;
  basicUsername?: string;
  basicPassword?: string;
  basicPasswordFile?: string;
  timeout?: number;
  retry?: number;
  config?: string;
}

const ENTRY_ORDER_CHOICES = [
  "id",
  "status",
  "changed_at",
  "published_at",
  "created_at",
  "category_title",
  "category_id",
  "title",
  "author",
];

const USER_THEME_CHOICES = [
  "light_serif",
  "light_sans_serif",
  "dark_serif",
  "dark_sans_serif",
  "system_serif",
  "system_sans_serif",
];

const ENTRY_METADATA_FIELDS: Record<string, true> = {
  id: true,
  feed_id: true,
  title: true,
  url: true,
  author: true,
  published_at: true,
  created_at: true,
  status: true,
  starred: true,
  reading_time: true,
  feed: true,
};

const ENTRY_OUTPUT_FIELDS: Record<string, true> = {
  id: true,
  user_id: true,
  feed_id: true,
  status: true,
  hash: true,
  title: true,
  url: true,
  comments_url: true,
  published_at: true,
  created_at: true,
  changed_at: true,
  content: true,
  author: true,
  share_code: true,
  starred: true,
  reading_time: true,
  enclosures: true,
  feed: true,
  tags: true,
  language: true,
  original_content: true,
  external_id: true,
};

const SEARCH_OUTPUT_FIELDS: Record<string, true> = {
  id: true,
  title: true,
  url: true,
  author: true,
  published_at: true,
  status: true,
  starred: true,
  reading_time: true,
  tags: true,
  feed: true,
  score: true,
  matched_terms: true,
  matched_fields: true,
  snippets: true,
  content: true,
  original_content: true,
};

const SERVER_RECALL_CONCURRENCY = 4;
const SEARCH_PAGE_SIZE = 200;
const SEARCH_MAX_TOTAL_CANDIDATES = 4000;

interface EntryFormatOptions {
  raw?: boolean;
  markdown?: boolean;
  fullFeed?: boolean;
}

function formatEntry(
  entry: Record<string, unknown>,
  opts: EntryFormatOptions,
): Record<string, unknown> {
  return optimizeEntry(entry, {
    markdown: !opts.raw && opts.markdown !== false,
    fullFeed: Boolean(opts.raw || opts.fullFeed),
  });
}

function parseEntryFields(value: string): string[] {
  const fields = value.split(",").map((field) => field.trim()).filter(Boolean);
  if (fields.length === 0) {
    throw new UsageError("--fields requires at least one field name");
  }
  const unknown = fields.filter((field) => !ENTRY_OUTPUT_FIELDS[field]);
  if (unknown.length > 0) {
    throw new UsageError(
      `Unknown entry field(s): ${unknown.join(", ")}. Valid fields: ${Object.keys(ENTRY_OUTPUT_FIELDS).join(", ")}`,
    );
  }
  return [...new Set(fields)];
}

function parseSearchFields(value: string): string[] {
  const fields = value.split(",").map((field) => field.trim()).filter(Boolean);
  if (fields.length === 0) {
    throw new UsageError("--fields requires at least one field name");
  }
  const unknown = fields.filter((field) => !SEARCH_OUTPUT_FIELDS[field]);
  if (unknown.length > 0) {
    throw new UsageError(
      `Unknown search result field(s): ${unknown.join(", ")}. Valid fields: ${Object.keys(SEARCH_OUTPUT_FIELDS).join(", ")}`,
    );
  }
  return [...new Set(fields)];
}

function positiveFloatParser(value: string): number {
  const parsed = Number(value);
  if (value.trim() === "" || !Number.isFinite(parsed) || parsed <= 0) {
    throw new InvalidArgumentError(`'${value}' must be a positive number`);
  }
  return parsed;
}

function projectEntryFields(
  entry: Record<string, unknown>,
  fields: string[],
): Record<string, unknown> {
  const projected: Record<string, unknown> = {};
  for (const field of fields) {
    if (Object.prototype.hasOwnProperty.call(entry, field)) {
      projected[field] = entry[field];
    }
  }
  return projected;
}

function intParser(min?: number, max?: number): (value: string) => number {
  return (value: string): number => {
    if (!/^-?\d+$/.test(value)) {
      throw new InvalidArgumentError(`'${value}' is not a valid integer`);
    }
    const parsed = Number(value);
    if (!Number.isSafeInteger(parsed)) {
      throw new InvalidArgumentError(`'${value}' is outside the safe integer range`);
    }
    if (min !== undefined && parsed < min) {
      throw new InvalidArgumentError(`'${value}' must be >= ${min}`);
    }
    if (max !== undefined && parsed > max) {
      throw new InvalidArgumentError(`'${value}' must be <= ${max}`);
    }
    return parsed;
  };
}

const idParser = intParser(1);

const ISO_TIMESTAMP_RE =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d+))?)?(Z|[+-]\d{2}:\d{2})$/i;

function timestampParser(value: string): number {
  if (/^\d+$/.test(value)) {
    const parsed = Number(value);
    if (!Number.isSafeInteger(parsed)) {
      throw new InvalidArgumentError(`'${value}' is outside the safe integer range`);
    }
    return parsed;
  }
  const fail = (): never => {
    throw new InvalidArgumentError(
      `'${value}' must be a non-negative Unix timestamp in seconds or an RFC3339 timestamp with timezone`,
    );
  };
  const match = ISO_TIMESTAMP_RE.exec(value);
  if (!match) return fail();
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = match[6] !== undefined ? Number(match[6]) : 0;
  const fraction = match[7] !== undefined ? Number(`0.${match[7]}`) : 0;
  const timezone = match[8]!;
  if (month < 1 || month > 12) return fail();
  const leap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
  const monthDays = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  if (day < 1 || day > monthDays[month - 1]!) return fail();
  if (hour > 23 || minute > 59 || second > 59) return fail();
  let offsetMinutes = 0;
  if (timezone.toUpperCase() !== "Z") {
    const sign = timezone[0] === "-" ? -1 : 1;
    const offsetHours = Number(timezone.slice(1, 3));
    const offsetMins = Number(timezone.slice(4, 6));
    if (offsetHours > 23 || offsetMins > 59) return fail();
    offsetMinutes = sign * (offsetHours * 60 + offsetMins);
  }
  const base = new Date(0);
  base.setUTCFullYear(year, month - 1, day);
  base.setUTCHours(hour, minute, second, 0);
  const ms = base.getTime() + fraction * 1000 - offsetMinutes * 60_000;
  const seconds = Math.floor(ms / 1000);
  if (!Number.isFinite(seconds) || seconds < 0) return fail();
  return seconds;
}

function parseEntryId(value: string): number {
  if (!/^\d+$/.test(value)) {
    throw new UsageError(`'${value}' is not a valid entry ID`);
  }
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    throw new UsageError(`'${value}' is not a valid entry ID`);
  }
  return parsed;
}

function parseEntryIdsText(raw: string): number[] {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new UsageError("No entry IDs provided");
  }
  if (trimmed.startsWith("[") || trimmed.startsWith("{")) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      throw new UsageError("Invalid JSON in entry IDs input");
    }
    const items = Array.isArray(parsed)
      ? parsed
      : parsed !== null &&
          typeof parsed === "object" &&
          Array.isArray((parsed as Record<string, unknown>).entry_ids)
        ? ((parsed as Record<string, unknown>).entry_ids as unknown[])
        : null;
    if (items === null) {
      throw new UsageError("Expected a JSON array of entry IDs or an object with entry_ids");
    }
    if (items.length === 0) {
      throw new UsageError("No entry IDs provided");
    }
    return items.map((item) => {
      if (typeof item === "number") {
        if (!Number.isSafeInteger(item) || item <= 0) {
          throw new UsageError(`'${String(item)}' is not a valid entry ID`);
        }
        return item;
      }
      if (typeof item === "string") return parseEntryId(item.trim());
      throw new UsageError(`'${String(item)}' is not a valid entry ID`);
    });
  }
  const tokens = trimmed.split(/[\s,]+/).filter(Boolean);
  if (tokens.length === 0) {
    throw new UsageError("No entry IDs provided");
  }
  return tokens.map(parseEntryId);
}

function floatParser(min: number, max: number): (value: string) => number {
  return (value: string): number => {
    const parsed = Number(value);
    if (value.trim() === "" || !Number.isFinite(parsed)) {
      throw new InvalidArgumentError(`'${value}' is not a valid number`);
    }
    if (parsed < min || parsed > max) {
      throw new InvalidArgumentError(`'${value}' must be between ${min} and ${max}`);
    }
    return parsed;
  };
}

function choiceParser(choices: string[]): (value: string) => string {
  return (value: string): string => {
    if (!choices.includes(value)) {
      const list = choices.map((c) => `'${c}'`).join(", ");
      throw new InvalidArgumentError(`invalid choice: '${value}' (choose from ${list})`);
    }
    return value;
  };
}

function collectChoice(choices: string[]): (value: string, previous: string[]) => string[] {
  const parse = choiceParser(choices);
  return (value: string, previous: string[] = []): string[] => [...previous, parse(value)];
}

function collectText(value: string, previous: string[] = []): string[] {
  return [...previous, value];
}

function trunc(value: unknown, max: number): string {
  if (value === null || value === undefined) return "";
  const chars = [...String(value)];
  return chars.length > max ? chars.slice(0, max).join("") : String(value);
}

function truncatedSearchHint(coverage: {
  next?: { published_before: number };
}): string {
  const publishedBefore = coverage.next?.published_before;
  if (typeof publishedBefore === "number") {
    return `Candidate window truncated; continue with --published-before ${publishedBefore} or --max-windows.`;
  }
  return "Candidate window truncated; raise --pool or pass --max-windows.";
}

function asArray(value: unknown): Record<string, unknown>[] {
  return Array.isArray(value) ? (value as Record<string, unknown>[]) : [];
}

function pickMetadataFields(entry: Record<string, unknown>): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(entry)) {
    if (ENTRY_METADATA_FIELDS[key]) {
      result[key] = value;
    }
  }
  return result;
}

function collectArgvSecrets(argv: string[]): string[] {
  const found: string[] = [];
  const secretFlags = ["--api-key", "--password", "--cookie", "--basic-password"];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] as string;
    for (const flag of secretFlags) {
      if (arg === flag) {
        const value = argv[i + 1];
        if (value) found.push(value);
      } else if (arg.startsWith(`${flag}=`)) {
        const value = arg.slice(flag.length + 1);
        if (value) found.push(value);
      }
    }
  }
  return found;
}

async function promptNewPassword(): Promise<string> {
  for (;;) {
    const first = await promptHidden("New user password");
    const second = await promptHidden("Repeat for confirmation");
    if (first === second) return first;
    process.stderr.write("Error: the two entered values do not match\n");
  }
}

// ---------------------------------------------------------------- shared option groups

interface EntryFilterOpts {
  status?: string[];
  starred?: boolean;
  feed?: number;
  category?: number;
  tags?: string[];
  search?: string;
  globallyVisible?: boolean;
  after?: number;
  before?: number;
  publishedAfter?: number;
  publishedBefore?: number;
  changedAfter?: number;
  changedBefore?: number;
  afterEntryId?: number;
  beforeEntryId?: number;
  order?: string;
  direction?: string;
  limit?: number;
  offset?: number;
}

function addEntryFilterOptions(
  cmd: Command,
  options: { search?: boolean; sorting?: boolean } = {},
): void {
  cmd
    .option(
      "--status <status>",
      "Entry status filter (repeatable; read or unread).",
      collectChoice(["read", "unread"]),
      [],
    )
    .option("--starred", "Only starred entries.")
    .option("--no-starred", "Only unstarred entries.")
    .option("--feed <id>", "Filter by feed ID.", idParser)
    .option("--category <id>", "Filter by category ID.", idParser)
    .option("--tags <tag>", "Only entries with this tag (repeatable).", collectText, [])
    .option("--globally-visible", "Exclude entries hidden from the global unread list.")
    .option("--after <ts>", "Alias for --published-after (Unix seconds or RFC3339 with timezone).", timestampParser)
    .option("--before <ts>", "Alias for --published-before (Unix seconds or RFC3339 with timezone).", timestampParser)
    .option("--published-after <ts>", "Only entries published after this Unix timestamp or RFC3339 timestamp with timezone.", timestampParser)
    .option("--published-before <ts>", "Only entries published before this Unix timestamp or RFC3339 timestamp with timezone.", timestampParser)
    .option("--changed-after <ts>", "Only entries changed after this Unix timestamp or RFC3339 timestamp with timezone.", timestampParser)
    .option("--changed-before <ts>", "Only entries changed before this Unix timestamp or RFC3339 timestamp with timezone.", timestampParser)
    .option("--after-entry-id <id>", "Only entries with an ID greater than this.", idParser)
    .option("--before-entry-id <id>", "Only entries with an ID lower than this.", idParser);
  if (options.search !== false) {
    cmd.option(
      "--search <query>",
      "Official API full-text search (time-ordered). For relevance ranking, snippets, and coverage, use `entries search`.",
    );
  }
  if (options.sorting !== false) {
    cmd
      .addOption(new Option("--order <field>", "Sort field.").choices(ENTRY_ORDER_CHOICES))
      .addOption(new Option("--direction <dir>", "Sort direction.").choices(["asc", "desc"]));
  }
}

function buildEntryFilters(opts: EntryFilterOpts): Record<string, unknown> {
  const filters: Record<string, unknown> = {};
  if (opts.status && opts.status.length > 0) filters.status = opts.status;
  if (opts.starred !== undefined) filters.starred = opts.starred;
  if (opts.feed !== undefined) filters.feed_id = opts.feed;
  if (opts.category !== undefined) filters.category_id = opts.category;
  if (opts.tags && opts.tags.length > 0) filters.tags = opts.tags;
  if (opts.search !== undefined) filters.search = opts.search;
   if (opts.globallyVisible) filters.globally_visible = true;
  if (opts.after !== undefined && opts.publishedAfter !== undefined) {
    throw new UsageError("Use either --after or --published-after, not both");
  }
  if (opts.before !== undefined && opts.publishedBefore !== undefined) {
    throw new UsageError("Use either --before or --published-before, not both");
  }
  if (opts.publishedAfter !== undefined) filters.published_after = opts.publishedAfter;
  else if (opts.after !== undefined) filters.published_after = opts.after;
  if (opts.publishedBefore !== undefined) filters.published_before = opts.publishedBefore;
  else if (opts.before !== undefined) filters.published_before = opts.before;
  if (opts.changedAfter !== undefined) filters.changed_after = opts.changedAfter;
  if (opts.changedBefore !== undefined) filters.changed_before = opts.changedBefore;
  if (opts.afterEntryId !== undefined) filters.after_entry_id = opts.afterEntryId;
  if (opts.beforeEntryId !== undefined) filters.before_entry_id = opts.beforeEntryId;
  if (opts.order !== undefined) filters.order = opts.order;
  if (opts.direction !== undefined) filters.direction = opts.direction;
  if (opts.limit !== undefined) filters.limit = opts.limit;
  if (opts.offset !== undefined) filters.offset = opts.offset;
  return filters;
}

function validateEntryFilterBounds(filters: Record<string, unknown>): void {
  const publishedAfter = filters["published_after"];
  const publishedBefore = filters["published_before"];
  if (
    typeof publishedAfter === "number" &&
    typeof publishedBefore === "number" &&
    publishedAfter >= publishedBefore
  ) {
    throw new UsageError("--published-after must be earlier than --published-before");
  }
  const changedAfter = filters["changed_after"];
  const changedBefore = filters["changed_before"];
  if (
    typeof changedAfter === "number" &&
    typeof changedBefore === "number" &&
    changedAfter >= changedBefore
  ) {
    throw new UsageError("--changed-after must be earlier than --changed-before");
  }
  const afterEntryId = filters["after_entry_id"];
  const beforeEntryId = filters["before_entry_id"];
  if (
    typeof afterEntryId === "number" &&
    typeof beforeEntryId === "number" &&
    afterEntryId >= beforeEntryId
  ) {
    throw new UsageError("--after-entry-id must be below --before-entry-id");
  }
}

interface FeedFieldOpts {
  category?: number;
  crawler?: boolean;
  title?: string;
  feedUrl?: string;
  siteUrl?: string;
  description?: string;
  userAgent?: string;
  cookie?: string;
  cookieFile?: string;
  username?: string;
  password?: string;
  passwordFile?: string;
  proxyUrl?: string;
  fetchViaProxy?: boolean;
  allowSelfSignedCertificates?: boolean;
  disableHttp2?: boolean;
  ignoreHttpCache?: boolean;
  disabled?: boolean;
  mediaPlayer?: boolean;
  hideGlobally?: boolean;
  ignoreEntryUpdates?: boolean;
  scraperRules?: string;
  rewriteRules?: string;
  urlrewriteRules?: string;
  blocklistRules?: string;
  keeplistRules?: string;
  blockFilterEntryRules?: string;
  keepFilterEntryRules?: string;
}

function addFeedFieldOptions(cmd: Command, includeUpdateFields: boolean): void {
  cmd
    .option("--category <id>", "Category ID.", idParser)
    .option("--crawler", "Enable the full-text crawler.")
    .option("--no-crawler", "Disable the full-text crawler.")
    .option("--user-agent <agent>", "User agent sent when fetching the feed.")
    .option("--cookie <cookie>", "Cookie header sent when fetching the feed.")
    .option("--cookie-file <path>", "Read cookie header from a file, or '-' for stdin.")
    .option("--username <username>", "HTTP Basic username for the feed.")
    .option("--password <password>", "HTTP Basic password for the feed.")
    .option("--password-file <path>", "Read HTTP Basic password from a file, or '-' for stdin.")
    .option("--proxy-url <url>", "Proxy URL for this feed (http, https, socks5 or socks5h).")
    .option("--fetch-via-proxy", "Use the global HTTP_CLIENT_PROXY for this feed.")
    .option("--no-fetch-via-proxy", "Do not use the global proxy for this feed.")
    .option("--allow-self-signed-certificates", "Allow self-signed TLS certificates.")
    .option("--no-allow-self-signed-certificates", "Reject self-signed TLS certificates.")
    .option("--disable-http2", "Disable HTTP/2 for this feed.")
    .option("--no-disable-http2", "Enable HTTP/2 for this feed.")
    .option("--ignore-http-cache", "Ignore the HTTP cache when fetching the feed.")
    .option("--no-ignore-http-cache", "Use the HTTP cache when fetching the feed.")
    .option("--disabled", "Disable the feed.")
    .option("--no-disabled", "Enable the feed.")
    .option("--media-player", "Allow the media player (no_media_player=false).")
    .option("--no-media-player", "Disable the media player (no_media_player=true).")
    .option("--hide-globally", "Hide entries from the global unread list.")
    .option("--no-hide-globally", "Show entries in the global unread list.")
    .option("--ignore-entry-updates", "Do not update entries when the feed changes.")
    .option("--no-ignore-entry-updates", "Update entries when the feed changes.")
    .option("--scraper-rules <rules>", "Scraper rules.")
    .option("--rewrite-rules <rules>", "Rewrite rules.")
    .option("--urlrewrite-rules <rules>", "URL rewrite rules.")
    .option("--blocklist-rules <rules>", "Blocklist rules.")
    .option("--keeplist-rules <rules>", "Keeplist rules.")
    .option("--block-filter-entry-rules <rules>", "Block entry filter rules.")
    .option("--keep-filter-entry-rules <rules>", "Keep entry filter rules.");
  if (includeUpdateFields) {
    cmd
      .option("--title <title>", "Feed title.")
      .option("--feed-url <url>", "Feed URL.")
      .option("--site-url <url>", "Website URL.")
      .option("--description <description>", "Feed description.")
  }
}

function buildFeedFields(opts: FeedFieldOpts): Record<string, unknown> {
  const fields: Record<string, unknown> = {};
  if (opts.category !== undefined) fields["category_id"] = opts.category;
  if (opts.crawler !== undefined) fields["crawler"] = opts.crawler;
  if (opts.title !== undefined) fields["title"] = opts.title;
  if (opts.feedUrl !== undefined) fields["feed_url"] = opts.feedUrl;
  if (opts.siteUrl !== undefined) fields["site_url"] = opts.siteUrl;
  if (opts.description !== undefined) fields["description"] = opts.description;
  if (opts.userAgent !== undefined) fields["user_agent"] = opts.userAgent;
  if (opts.cookie !== undefined) fields["cookie"] = opts.cookie;
  if (opts.username !== undefined) fields["username"] = opts.username;
  if (opts.password !== undefined) fields["password"] = opts.password;
  if (opts.proxyUrl !== undefined) fields["proxy_url"] = opts.proxyUrl;
  if (opts.fetchViaProxy !== undefined) fields["fetch_via_proxy"] = opts.fetchViaProxy;
  if (opts.allowSelfSignedCertificates !== undefined) {
    fields["allow_self_signed_certificates"] = opts.allowSelfSignedCertificates;
  }
  if (opts.disableHttp2 !== undefined) fields["disable_http2"] = opts.disableHttp2;
  if (opts.ignoreHttpCache !== undefined) fields["ignore_http_cache"] = opts.ignoreHttpCache;
  if (opts.disabled !== undefined) fields["disabled"] = opts.disabled;
  if (opts.mediaPlayer !== undefined) {
    fields["no_media_player"] = !opts.mediaPlayer;
  }
  if (opts.hideGlobally !== undefined) fields["hide_globally"] = opts.hideGlobally;
  if (opts.ignoreEntryUpdates !== undefined) {
    fields["ignore_entry_updates"] = opts.ignoreEntryUpdates;
  }
  if (opts.scraperRules !== undefined) fields["scraper_rules"] = opts.scraperRules;
  if (opts.rewriteRules !== undefined) fields["rewrite_rules"] = opts.rewriteRules;
  if (opts.urlrewriteRules !== undefined) fields["urlrewrite_rules"] = opts.urlrewriteRules;
  if (opts.blocklistRules !== undefined) fields["blocklist_rules"] = opts.blocklistRules;
  if (opts.keeplistRules !== undefined) fields["keeplist_rules"] = opts.keeplistRules;
  if (opts.blockFilterEntryRules !== undefined) {
    fields["block_filter_entry_rules"] = opts.blockFilterEntryRules;
  }
  if (opts.keepFilterEntryRules !== undefined) {
    fields["keep_filter_entry_rules"] = opts.keepFilterEntryRules;
  }
  return fields;
}

interface UserUpdateOpts {
  username?: string;
  password?: string;
  admin?: boolean;
  theme?: string;
  language?: string;
  timezone?: string;
  entrySortingDirection?: string;
  entrySortingOrder?: string;
  entriesPerPage?: number;
  categoriesSortingOrder?: string;
  defaultHomePage?: string;
  displayMode?: string;
  gestureNav?: string;
  defaultReadingSpeed?: number;
  cjkReadingSpeed?: number;
  mediaPlaybackRate?: number;
  externalFontHosts?: string;
  blockFilterEntryRules?: string;
  keepFilterEntryRules?: string;
  stylesheet?: string;
  customJs?: string;
  markReadOnView?: boolean;
  markReadOnMediaPlayerCompletion?: boolean;
  alwaysOpenExternalLinks?: boolean;
  openExternalLinksInNewTab?: boolean;
  keyboardShortcuts?: boolean;
   showReadingTime?: boolean;
   entrySwipe?: boolean;
   passwordFile?: string;
 }

function addUserUpdateOptions(cmd: Command): void {
  cmd
    .option("--username <username>", "New username.")
    .option("--password <password>", "New password.")
    .option("--password-file <path>", "Read new password from a file, or '-' for stdin.")
    .option("--admin", "Grant administrator rights (is_admin=true).")
    .option("--no-admin", "Revoke administrator rights (is_admin=false).")
    .addOption(new Option("--theme <theme>", "UI theme.").choices(USER_THEME_CHOICES))
    .option("--language <lang>", "Locale code, e.g. en_US or fr_FR.")
    .option("--timezone <tz>", "IANA timezone name, e.g. Europe/Paris.")
    .addOption(
      new Option("--entry-sorting-direction <dir>", "Entry sorting direction.").choices(["asc", "desc"]),
    )
    .addOption(
      new Option("--entry-sorting-order <order>", "Entry sorting order.").choices([
        "published_at",
        "created_at",
      ]),
    )
    .option("--entries-per-page <n>", "Entries per page (1-1000).", intParser(1, 1000))
    .addOption(
      new Option("--categories-sorting-order <order>", "Categories sorting order.").choices([
        "alphabetical",
        "unread_count",
      ]),
    )
    .addOption(
      new Option("--default-home-page <page>", "Default home page.").choices([
        "unread",
        "starred",
        "history",
        "feeds",
        "categories",
      ]),
    )
    .addOption(
      new Option("--display-mode <mode>", "Display mode.").choices([
        "fullscreen",
        "standalone",
        "minimal-ui",
        "browser",
      ]),
    )
    .addOption(
      new Option("--gesture-nav <nav>", "Gesture navigation.").choices(["none", "tap", "swipe"]),
    )
    .option("--default-reading-speed <wpm>", "Default reading speed in words per minute.", intParser(1))
    .option("--cjk-reading-speed <wpm>", "CJK reading speed in words per minute.", intParser(1))
    .option("--media-playback-rate <rate>", "Media playback rate (0.25-4).", floatParser(0.25, 4))
    .option("--external-font-hosts <hosts>", "Space-separated external font hosts.")
    .option("--block-filter-entry-rules <rules>", "Block entry filter rules.")
    .option("--keep-filter-entry-rules <rules>", "Keep entry filter rules.")
    .option("--stylesheet <css>", "Custom stylesheet.")
    .option("--custom-js <js>", "Custom JavaScript.")
    .option("--mark-read-on-view", "Mark entries read when viewed.")
    .option("--no-mark-read-on-view", "Do not mark entries read when viewed.")
    .option(
      "--mark-read-on-media-player-completion",
      "Mark entries read when the media player finishes.",
    )
    .option(
      "--no-mark-read-on-media-player-completion",
      "Do not mark entries read when the media player finishes.",
    )
    .option("--always-open-external-links", "Always open external links.")
    .option("--no-always-open-external-links", "Do not always open external links.")
    .option("--open-external-links-in-new-tab", "Open external links in a new tab.")
    .option("--no-open-external-links-in-new-tab", "Open external links in the same tab.")
    .option("--keyboard-shortcuts", "Enable keyboard shortcuts.")
    .option("--no-keyboard-shortcuts", "Disable keyboard shortcuts.")
    .option("--show-reading-time", "Show reading time.")
    .option("--no-show-reading-time", "Hide reading time.")
    .option("--entry-swipe", "Enable entry swipe.")
    .option("--no-entry-swipe", "Disable entry swipe.");
}

function buildUserFields(opts: UserUpdateOpts): Record<string, unknown> {
  const candidates: Record<string, unknown> = {
    username: opts.username,
    password: opts.password,
    is_admin: opts.admin,
    theme: opts.theme,
    language: opts.language,
    timezone: opts.timezone,
    entry_sorting_direction: opts.entrySortingDirection,
    entry_sorting_order: opts.entrySortingOrder,
    entries_per_page: opts.entriesPerPage,
    categories_sorting_order: opts.categoriesSortingOrder,
    default_home_page: opts.defaultHomePage,
    display_mode: opts.displayMode,
    gesture_nav: opts.gestureNav,
    default_reading_speed: opts.defaultReadingSpeed,
    cjk_reading_speed: opts.cjkReadingSpeed,
    media_playback_rate: opts.mediaPlaybackRate,
    external_font_hosts: opts.externalFontHosts,
    block_filter_entry_rules: opts.blockFilterEntryRules,
    keep_filter_entry_rules: opts.keepFilterEntryRules,
    stylesheet: opts.stylesheet,
    custom_js: opts.customJs,
    mark_read_on_view: opts.markReadOnView,
    mark_read_on_media_player_completion: opts.markReadOnMediaPlayerCompletion,
    always_open_external_links: opts.alwaysOpenExternalLinks,
    open_external_links_in_new_tab: opts.openExternalLinksInNewTab,
    keyboard_shortcuts: opts.keyboardShortcuts,
    show_reading_time: opts.showReadingTime,
    entry_swipe: opts.entrySwipe,
  };
  const fields: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(candidates)) {
    if (value !== undefined) fields[key] = value;
  }
  return fields;
}

export async function runCli(argv: string[]): Promise<number> {
  const doubleDash = argv.indexOf("--");
  const optionArgs = doubleDash === -1 ? argv : argv.slice(0, doubleDash);
  const compactMode = optionArgs.includes("--compact") || optionArgs.includes("--ndjson");
  const jsonMode = optionArgs.includes("--json") || compactMode;
  setJsonOutputFormat({ compact: false, ndjson: false });
  const secrets = collectArgvSecrets(argv);
  const envKey = process.env.MINIFLUX_API_KEY;
  if (envKey) secrets.push(envKey);
  const envPassword = process.env.MINIFLUX_PASSWORD;
  if (envPassword) secrets.push(envPassword);

  let cachedConfig: ResolvedConfig | null = null;
  let cachedClient: MinifluxClient | null = null;
  let cachedBasicAuth: { username: string; password: string } | null = null;
  let basicAuthResolved = false;

  function reportError(message: string, isUsage: boolean): number {
    const redacted = redactText(message, secrets);
    if (jsonMode) {
      console.log(jsonText({ error_message: redacted }, compactMode));
    } else {
      console.error(`Error: ${redacted}`);
    }
    return isUsage ? 2 : 1;
  }

  function jsonOut(): boolean {
    const opts = program.opts() as RootOpts;
    return Boolean(opts.json || opts.compact || opts.ndjson);
  }

  let stdinConsumed = false;

  async function readTextInput(source: string, label: string): Promise<string> {
    try {
      if (source === "-") {
        if (stdinConsumed) {
          throw new UsageError("Only one option can read from stdin ('-')");
        }
        stdinConsumed = true;
        const chunks: Buffer[] = [];
        for await (const chunk of process.stdin) {
          chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
        }
        return Buffer.concat(chunks).toString("utf8");
      }
      return await fs.readFile(source, "utf8");
    } catch (err) {
      if (err instanceof UsageError) throw err;
      const detail = err instanceof Error ? err.message : String(err);
      throw new UsageError(`Cannot read ${label} from '${source}': ${detail}`);
    }
  }

  async function readSecretInput(source: string, label: string): Promise<string> {
    const value = (await readTextInput(source, label)).replace(/\r?\n$/, "");
    if (value) secrets.push(value);
    return value;
  }

  async function getConfig(): Promise<ResolvedConfig> {
    if (cachedConfig) return cachedConfig;
    const opts = program.opts() as RootOpts;
    if (opts.apiKey !== undefined && opts.apiKeyFile !== undefined) {
      throw new UsageError("Use either --api-key or --api-key-file, not both");
    }
    let apiKey = opts.apiKey ?? undefined;
    if (opts.apiKeyFile !== undefined) {
      apiKey = await readSecretInput(opts.apiKeyFile, "API key");
      if (apiKey === "") throw new UsageError("API key file is empty");
    }
    cachedConfig = await resolveConfig({
      configFile: opts.config ?? undefined,
      url: opts.url ?? undefined,
      apiKey,
    });
    if (cachedConfig.apiKey) secrets.push(cachedConfig.apiKey);
    return cachedConfig;
  }

  async function resolveFeedFields(opts: FeedFieldOpts): Promise<Record<string, unknown>> {
    if (opts.password !== undefined && opts.passwordFile !== undefined) {
      throw new UsageError("Use either --password or --password-file, not both");
    }
    if (opts.cookie !== undefined && opts.cookieFile !== undefined) {
      throw new UsageError("Use either --cookie or --cookie-file, not both");
    }
    if (opts.passwordFile === "-" && opts.cookieFile === "-") {
      throw new UsageError("Only one option can read from stdin ('-')");
    }
    const fields = buildFeedFields(opts);
    if (opts.passwordFile !== undefined) {
      fields["password"] = await readSecretInput(opts.passwordFile, "password");
    }
    if (opts.cookieFile !== undefined) {
      fields["cookie"] = await readSecretInput(opts.cookieFile, "cookie");
    }
    return fields;
  }

  async function getBasicAuth(): Promise<{ username: string; password: string } | null> {
    if (basicAuthResolved) return cachedBasicAuth;
    basicAuthResolved = true;
    const opts = program.opts() as RootOpts;
    if (opts.basicPassword !== undefined && opts.basicPasswordFile !== undefined) {
      throw new UsageError("Use either --basic-password or --basic-password-file, not both");
    }
    let password = opts.basicPassword;
    if (opts.basicPasswordFile !== undefined) {
      password = await readSecretInput(opts.basicPasswordFile, "basic auth password");
    }
    if (password === undefined) password = process.env.MINIFLUX_PASSWORD;
    const username = opts.basicUsername ?? process.env.MINIFLUX_USERNAME;
    if (username === undefined && password === undefined) return null;
    if (!username || !password) {
      throw new UsageError("HTTP Basic Auth requires both username and password");
    }
    cachedBasicAuth = { username, password };
    return cachedBasicAuth;
  }

  async function getClient(authenticate = true): Promise<MinifluxClient> {
    if (!cachedClient) {
      const config = await getConfig();
      const opts = program.opts() as RootOpts;
      const clientConfig: MinifluxClientConfig = {
        url: config.url,
        apiKey: config.apiKey,
      };
      if (opts.timeout !== undefined) clientConfig.timeoutMs = opts.timeout * 1000;
      if (opts.retry !== undefined) clientConfig.retries = opts.retry;
      if (authenticate && !config.apiKey) {
        const basic = await getBasicAuth();
        if (basic) {
          clientConfig.username = basic.username;
          clientConfig.password = basic.password;
        }
      }
      cachedClient = new MinifluxClient(clientConfig);
    }
    return cachedClient;
  }

  const program = new Command();
  program
    .name("miniflux-cli")
    .description(
      "Command-line client for the Miniflux RSS reader (/v1 REST API).\n" +
        "Use --json, --compact, or --ndjson for machine-readable output.",
    )
    .version(VERSION, "--version", "Output the CLI version number.")
    .option("--json", "Output in JSON format.")
    .option("--compact", "Compact single-line JSON output (implies --json).")
    .option("--ndjson", "Newline-delimited JSON output for arrays (implies --json).")
    .option("--url <url>", "Miniflux server URL.")
    .option("--api-key <key>", "Miniflux API key.")
    .option("--api-key-file <path>", "Read the Miniflux API key from a file, or '-' for stdin.")
    .option(
      "--basic-username <user>",
      "HTTP Basic Auth username (used when no API key is configured).",
    )
    .option(
      "--basic-password <password>",
      "HTTP Basic Auth password (used when no API key is configured).",
    )
    .option(
      "--basic-password-file <path>",
      "Read HTTP Basic Auth password from a file, or '-' for stdin.",
    )
    .option("--timeout <seconds>", "Request timeout in seconds (default 30).", intParser(1))
    .option("--retry <n>", "Retry transient GET failures up to N times (default 0).", intParser(0, 10))
    .option("--config <path>", "Config file path.");

  program.configureOutput({ writeErr: () => "" });
  program.hook("preAction", () => {
    const opts = program.opts() as RootOpts;
    setJsonOutputFormat({
      compact: Boolean(opts.compact || opts.ndjson),
      ndjson: Boolean(opts.ndjson),
    });
  });

  function attachExitOverride(cmd: Command): void {
    cmd.exitOverride((err) => {
      if (err.code === "commander.helpDisplayed" || err.code === "commander.version") {
        throw new ExitError(0);
      }
      if (err.code === "commander.help") {
        // No subcommand was given: print this command's help to stdout and exit 0.
        process.stdout.write(cmd.helpInformation());
        throw new ExitError(0);
      }
      throw new UsageError(err.message.replace(/^error:\s*/, ""));
    });
    for (const sub of cmd.commands) {
      attachExitOverride(sub);
    }
  }

  // ========== Health & Info ==========

  program
    .command("health")
    .description("Check Miniflux server health.")
    .action(async () => {
      const client = await getClient(false);
      const health = await client.healthcheck();
      if (health.ok) {
        emit({ status: "healthy", url: client.config.url }, { json: jsonOut(), message: "✓ Miniflux is healthy" });
      } else {
        emit(
          { status: "unhealthy", url: client.config.url, reason: health.reason },
          { json: jsonOut(), message: `✗ Miniflux is not responding: ${health.reason}` },
        );
        throw new ExitError(1);
      }
    });

  program
    .command("version")
    .description("Get Miniflux server version.")
    .action(async () => {
      const client = await getClient();
      emit(await client.getVersion(), { json: jsonOut() });
    });

  program
    .command("me")
    .description("Get current user info.")
    .action(async () => {
      const client = await getClient();
      emit(await client.me(), { json: jsonOut() });
    });

  // ========== Feeds ==========

  const feeds = program.command("feeds").description("Manage RSS feed subscriptions.");

  feeds
    .command("list")
    .description("List all feeds.")
    .option("--category <id>", "Filter by category ID.", idParser)
    .action(async (opts: { category?: number }) => {
      const json = jsonOut();
      const client = await getClient();
      const list = asArray(
        opts.category !== undefined ? await client.getCategoryFeeds(opts.category) : await client.getFeeds(),
      );
      if (json) {
        emit(list, { json });
        return;
      }
      const rows = list.map((f) => [
        f.id ?? "",
        trunc(f.title, 30),
        trunc(f.site_url, 40),
        f.checked_at ? trunc(f.checked_at, 19) : "",
        f.parsing_error_count ?? 0,
      ]);
      emitTable(["ID", "Title", "Site URL", "Last Check", "Errors"], rows, `Feeds (${list.length})`, { json });
    });

  feeds
    .command("get")
    .description("Get feed details.")
    .argument("<feed_id>", "Feed ID.", idParser)
    .action(async (feedId: number) => {
      const client = await getClient();
      emit(await client.getFeed(feedId), { json: jsonOut() });
    });

  const feedAdd = feeds.command("add").description("Subscribe to a new feed.")
    .argument("<url>", "Feed URL.");
  addFeedFieldOptions(feedAdd, false);
  feedAdd.action(async (url: string, opts: FeedFieldOpts) => {
    if (url.trim() === "") {
      throw new UsageError("Feed URL must not be empty");
    }
    const fields = await resolveFeedFields(opts);
    const client = await getClient();
    const result = await client.createFeed(url, fields);
    const feedId = (result as Record<string, unknown> | null | undefined)?.feed_id;
    emit(result, {
      json: jsonOut(),
      message: `✓ Created feed: ${feedId === undefined || feedId === null ? "unknown" : String(feedId)}`,
    });
  });

  const feedUpdate = feeds.command("update").description("Update feed settings.")
    .argument("<feed_id>", "Feed ID.", idParser);
  addFeedFieldOptions(feedUpdate, true);
  feedUpdate.action(async (feedId: number, opts: FeedFieldOpts) => {
    if (opts.title !== undefined && opts.title.trim() === "") {
      throw new UsageError("--title must not be empty");
    }
    if (opts.feedUrl !== undefined && opts.feedUrl.trim() === "") {
      throw new UsageError("--feed-url must not be empty");
    }
    if (opts.siteUrl !== undefined && opts.siteUrl.trim() === "") {
      throw new UsageError("--site-url must not be empty");
    }
    const fields = await resolveFeedFields(opts);
    if (Object.keys(fields).length === 0) {
      throw new UsageError("Nothing to update: pass at least one feed field option");
    }
    const client = await getClient();
    const result = await client.updateFeed(feedId, fields);
    emit(result, { json: jsonOut(), message: `✓ Updated feed ${feedId}` });
  });

  feeds
    .command("refresh")
    .description("Refresh feed(s).")
    .argument("[feed_id]", "Feed ID (optional).", idParser)
    .option("--all", "Refresh all feeds.")
    .option("--force", "Bypass HTTP cache and reprocess stored entries (Miniflux >= 2.3.5).")
    .action(async (feedId: number | undefined, opts: { all?: boolean; force?: boolean }) => {
      if (opts.all) {
        if (feedId !== undefined) throw new UsageError("--all cannot be combined with a feed_id");
        if (opts.force) throw new UsageError("--force is only supported for a single feed refresh");
        const client = await getClient();
        const result = await client.refreshAllFeeds();
        emit(result, { json: jsonOut(), message: "✓ Refreshed all feeds" });
      } else if (feedId !== undefined) {
        const client = await getClient();
        const result = await client.refreshFeed(feedId, Boolean(opts.force));
        emit(result, {
          json: jsonOut(),
          message: `✓ Refreshed feed ${feedId}` + (opts.force ? " (forced)" : ""),
        });
      } else {
        throw new UsageError("Specify feed_id or use --all");
      }
    });

  feeds
    .command("delete")
    .description("Delete a feed.")
    .argument("<feed_id>", "Feed ID.", idParser)
    .option("--force", "Force delete without confirmation.")
    .action(async (feedId: number, opts: { force?: boolean }) => {
      if (!opts.force && jsonOut()) {
        throw new UsageError("Deletion requires --force after confirming the target");
      }
      if (!opts.force) await confirmOrAbort(`Delete feed ${feedId}?`);
      const client = await getClient();
      const result = await client.deleteFeed(feedId);
      emit(result, { json: jsonOut(), message: `✓ Deleted feed ${feedId}` });
    });

  feeds
    .command("mark-read")
    .description("Mark all entries in feed as read.")
    .argument("<feed_id>", "Feed ID.", idParser)
    .action(async (feedId: number) => {
      const client = await getClient();
      const result = await client.markFeedEntriesRead(feedId);
      emit(result, { json: jsonOut(), message: `✓ Marked all entries in feed ${feedId} as read` });
    });

  feeds
    .command("icon")
    .description("Get feed icon.")
    .argument("<feed_id>", "Feed ID.", idParser)
    .action(async (feedId: number) => {
      const client = await getClient();
      emit(await client.getFeedIcon(feedId), { json: jsonOut() });
    });

  feeds
    .command("import-entry")
    .description("Import an external URL as an entry of an existing feed.")
    .argument("<feed_id>", "Feed ID.", idParser)
    .argument("<url>", "Entry URL.")
    .option("--title <title>", "Entry title (defaults to the URL).")
    .option("--content <html>", "Entry content as HTML.")
    .option("--content-file <path>", "Read entry content as HTML from a file, or '-' for stdin.")
    .option("--author <author>", "Entry author.")
    .option("--comments-url <url>", "Comments URL.")
    .option("--published-at <ts>", "Publication Unix timestamp in seconds.", intParser(0))
    .option("--status <status>", "Entry status (read or unread).", choiceParser(["read", "unread"]))
    .option("--starred", "Mark the imported entry as starred.")
    .option("--no-starred", "Mark the imported entry as unstarred.")
    .option("--tag <tag>", "Entry tag (repeatable).", collectText, [])
    .option("--external-id <id>", "Deduplication key (defaults to the URL).")
    .action(
      async (
        feedId: number,
        url: string,
        opts: {
          title?: string;
          content?: string;
          contentFile?: string;
          author?: string;
          commentsUrl?: string;
          publishedAt?: number;
          status?: string;
          starred?: boolean;
          tag: string[];
          externalId?: string;
        },
      ) => {
        if (url.trim() === "") {
          throw new UsageError("Entry URL must not be empty");
        }
        if (opts.content !== undefined && opts.contentFile !== undefined) {
          throw new UsageError("Use either --content or --content-file, not both");
        }
        const content =
          opts.contentFile !== undefined
            ? await readTextInput(opts.contentFile, "entry content")
            : opts.content;
        const fields: Record<string, unknown> = { url };
        if (opts.title !== undefined) fields["title"] = opts.title;
        if (content !== undefined) fields["content"] = content;
        if (opts.author !== undefined) fields["author"] = opts.author;
        if (opts.commentsUrl !== undefined) fields["comments_url"] = opts.commentsUrl;
        if (opts.publishedAt !== undefined) fields["published_at"] = opts.publishedAt;
        if (opts.status !== undefined) fields["status"] = opts.status;
        if (opts.starred !== undefined) fields["starred"] = opts.starred;
        if (opts.tag.length > 0) fields["tags"] = opts.tag;
        if (opts.externalId !== undefined) fields["external_id"] = opts.externalId;
        const client = await getClient();
        const result = await client.importFeedEntry(feedId, fields);
        const entryId = (result as Record<string, unknown> | null | undefined)?.id;
        emit(result, {
          json: jsonOut(),
          message: `✓ Imported entry${entryId === undefined ? "" : `: ${String(entryId)}`}`,
        });
      },
    );

  // ========== Entries ==========

  const entries = program
    .command("entries")
    .description(
      "Read and manage articles. Use `entries search` for ranked retrieval; `entries list --search` is official time-ordered search.",
    );

  const entriesList = entries
    .command("list")
    .description(
      "List entries with filters (defaults: limit 50, published_at desc). `--search` is official time order; use `entries search` for ranked retrieval.",
    );
  addEntryFilterOptions(entriesList);
  entriesList
    .option("--limit <n>", "Max results per page (1-1000, default 50).", intParser(1, 1000))
    .option("--offset <n>", "Offset for pagination.", intParser(0))
    .option("--all", "Fetch all matching entries by paging (bounded by --max-items).")
    .option("--max-items <n>", "Maximum entries to collect with --all (default 1000).", intParser(1))
    .option("--with-total", "JSON object with total, limit, offset and entries (implies --json).")
    .option("--metadata-only", "Omit article body and attachments.")
    .option("--fields <fields>", "Comma-separated client-side entry fields to include (implies --json).")
    .option("--raw", "Output raw API entries (no Markdown conversion, full feed).")
    .option("--no-markdown", "Keep HTML content instead of converting it to Markdown.")
    .option("--full-feed", "Keep the full nested feed object.")
    .action(
      async (
        opts: EntryFilterOpts & {
          withTotal?: boolean;
          metadataOnly?: boolean;
          fields?: string;
          all?: boolean;
          maxItems?: number;
          raw?: boolean;
          markdown?: boolean;
          fullFeed?: boolean;
        },
      ) => {
        if (opts.metadataOnly && opts.fields !== undefined) {
          throw new UsageError("Use either --metadata-only or --fields, not both");
        }
        if (opts.maxItems !== undefined && !opts.all) {
          throw new UsageError("--max-items requires --all");
        }
        const projectFields =
          opts.fields !== undefined ? parseEntryFields(opts.fields) : null;
        const limit = opts.limit ?? 50;
        const offset = opts.offset ?? 0;
        const filters = buildEntryFilters({
          ...opts,
          limit,
          offset,
          order: opts.order ?? "published_at",
          direction: opts.direction ?? "desc",
        });
        validateEntryFilterBounds(filters);
        const json = jsonOut() || opts.fields !== undefined || Boolean(opts.withTotal);
        const client = await getClient();
        let rawEntries: Record<string, unknown>[] = [];
        let total = 0;
        if (opts.all) {
          const maxItems = opts.maxItems ?? 1000;
          let currentOffset = offset;
          while (rawEntries.length < maxItems) {
            const pageSize = Math.min(limit, maxItems - rawEntries.length);
            const result = (await client.getEntries({
              ...filters,
              limit: pageSize,
              offset: currentOffset,
            })) as Record<string, unknown>;
            const entries = asArray(result?.entries);
            const pageTotal = Number(result?.total ?? 0);
            if (Number.isFinite(pageTotal)) total = pageTotal;
            rawEntries.push(...entries);
            currentOffset += entries.length;
            if (
              entries.length === 0 ||
              entries.length < pageSize ||
              (total > 0 && currentOffset >= total)
            ) {
              break;
            }
          }
        } else {
          const result = (await client.getEntries(filters)) as Record<string, unknown>;
          rawEntries = asArray(result?.entries);
          const pageTotal = Number(result?.total ?? 0);
          if (Number.isFinite(pageTotal)) total = pageTotal;
        }

        if (json) {
          let list = rawEntries;
          if (opts.metadataOnly) list = rawEntries.map(pickMetadataFields);
          if (projectFields !== null) {
            list = list.map((entry) => projectEntryFields(entry, projectFields));
          }
          const optimized = list.map((entry) => formatEntry(entry, opts));
          emit(
            opts.withTotal ? { total, limit, offset, entries: optimized } : optimized,
            { json },
          );
          return;
        }
        const rows = rawEntries.map((e) => [
          e.id ?? "",
          trunc(e.title, 35),
          e.status ?? "",
          e.starred ? "★" : "",
          e.reading_time ?? 0,
          e.published_at ? trunc(e.published_at, 10) : "",
        ]);
        emitTable(
          ["ID", "Title", "Status", "★", "Min", "Date"],
          rows,
          `Entries (${total} total, showing ${rawEntries.length})`,
          { json },
        );
      },
    );

  const entriesSearch = entries
    .command("search")
    .description(
      "Ranked multilingual search with BM25+ reranking, snippets, and coverage. Prefer `--json`. Continue when coverage.truncated is true even if results are non-empty.",
    )
    .argument("[query]", "Primary search query.")
    .option("-q, --query <text>", "Additional query (repeatable, fused with RRF).", collectText, [])
    .option(
      "--mode <mode>",
      "Recall mode: auto, server, or scan (default auto).",
      choiceParser(["auto", "server", "scan"]),
    )
    .option(
      "--pool <n>",
      "Candidate pool limit (1-2000, default 200; relay with coverage.next.published_before when coverage.truncated).",
      intParser(1, 2000),
    )
    .option(
      "--max-windows <n>",
      "Maximum sequential candidate windows (1-10, default 1). Use when coverage.truncated is true, including when results are already non-empty.",
      intParser(1, 10),
    )
    .option("--limit <n>", "Maximum results (1-200, default 20).", intParser(1, 200))
    .option("--snippet-chars <n>", "Snippet length in characters (40-500, default 160).", intParser(40, 500))
    .option("--max-snippets <n>", "Maximum snippets per entry (0-5, default 2).", intParser(0, 5))
    .option(
      "--recency-half-life <days>",
      "Optional recency half-life in days (positive number).",
      positiveFloatParser,
    )
    .option("--with-content", "Include formatted content for the top results.")
    .option("--raw", "Include raw HTML content and full feed objects (implies --with-content).")
    .option("--no-markdown", "Keep HTML content instead of converting it to Markdown.")
    .option("--full-feed", "Keep the full nested feed object.")
    .option(
      "--fields <fields>",
      "Comma-separated client-side result fields to include (implies --json).",
    )
    .option(
      "--exclude <term>",
      "Exclude candidates matching this term (repeatable; local filtering only).",
      collectText,
      [],
    )
    .option(
      "--dedupe-by <key>",
      "Deduplicate results after ranking by url, title, or hash (agent default: url).",
      choiceParser(["url", "title", "hash"]),
    );
  addEntryFilterOptions(entriesSearch, { search: false, sorting: false });
  entriesSearch.action(
    async (
      queryArg: string | undefined,
      opts: EntryFilterOpts & {
        query?: string[];
        mode?: string;
        pool?: number;
        limit?: number;
        snippetChars?: number;
        maxSnippets?: number;
        recencyHalfLife?: number;
        withContent?: boolean;
        raw?: boolean;
        markdown?: boolean;
        fullFeed?: boolean;
        fields?: string;
        exclude?: string[];
        maxWindows?: number;
        dedupeBy?: "url" | "title" | "hash";
      },
    ) => {
      const queries: string[] = [];
      const seenQueries = new Set<string>();
      for (const raw of [...(queryArg !== undefined ? [queryArg] : []), ...(opts.query ?? [])]) {
        const trimmed = raw.trim();
        if (!trimmed || seenQueries.has(trimmed)) continue;
        seenQueries.add(trimmed);
        queries.push(trimmed);
      }
      if (queries.length === 0) {
        throw new UsageError("At least one non-empty search query is required");
      }
      const excludeTerms: string[] = [];
      for (const raw of opts.exclude ?? []) {
        const term = raw.trim();
        if (!term) {
          throw new UsageError("--exclude requires a non-empty term");
        }
        if (term.startsWith("-")) {
          throw new UsageError("--exclude does not accept implicit -term syntax");
        }
        if (!excludeTerms.includes(term)) excludeTerms.push(term);
      }
      if (opts.markdown === false && !opts.withContent && !opts.raw) {
        throw new UsageError("--no-markdown requires --with-content (or --raw)");
      }
      const projectFields =
        opts.fields !== undefined ? parseSearchFields(opts.fields) : null;
      const includeContent = Boolean(opts.withContent || opts.raw);
      if (projectFields?.includes("content") && !includeContent) {
        throw new UsageError("--fields content requires --with-content (or --raw)");
      }
      if (projectFields?.includes("original_content") && !opts.raw) {
        throw new UsageError("--fields original_content requires --raw");
      }
      const mode = opts.mode ?? "auto";
      const serverQueries = queries.map((query) => normalizeSearchQueryForServer(query));
      const pool = opts.pool ?? 200;
      const maxWindows = opts.maxWindows ?? 1;
      const limit = opts.limit ?? 20;
      const snippetChars = opts.snippetChars ?? 160;
      const maxSnippets = opts.maxSnippets ?? 2;
      const filters = buildEntryFilters(opts);
      validateEntryFilterBounds(filters);
      const json = jsonOut() || opts.fields !== undefined;
      const rootOpts = program.opts() as RootOpts;
      const ndjson = Boolean(rootOpts.ndjson);
      const client = await getClient();

      const entryKey = (entry: Record<string, unknown>): string | null => {
        const id = entry.id;
        if (typeof id === "number" && Number.isFinite(id)) return `n:${id}`;
        if (typeof id === "string" && id) return `s:${id}`;
        return null;
      };

      interface CandidateWindow {
        entries: Record<string, unknown>[];
        serverTotal: number;
        truncated: boolean;
        perQueryCounts?: number[];
      }

      const fetchWindow = async (
        searchQuery?: string,
        publishedBefore?: number,
      ): Promise<CandidateWindow> => {
        const collected: Record<string, unknown>[] = [];
        const seen = new Set<string>();
        let serverTotal = 0;
        const fetchPage = async (
          offset: number,
          pageSize: number,
        ): Promise<Record<string, unknown>[]> => {
          const params: Record<string, unknown> = {
            ...filters,
            ...(publishedBefore !== undefined ? { published_before: publishedBefore } : {}),
            order: "published_at",
            direction: "desc",
            limit: pageSize,
            offset,
          };
          if (searchQuery !== undefined) params.search = searchQuery;
          const result = (await client.getEntries(params)) as Record<string, unknown>;
          const totalValue = Number(result?.total ?? 0);
          if (Number.isFinite(totalValue) && totalValue > 0) serverTotal = totalValue;
          return asArray(result?.entries);
        };
        const collect = (page: Record<string, unknown>[]): number => {
          let added = 0;
          for (const entry of page) {
            const key = entryKey(entry);
            if (key === null || seen.has(key)) continue;
            seen.add(key);
            collected.push(entry);
            added += 1;
            if (collected.length >= pool) break;
          }
          return added;
        };

        const firstSize = Math.min(SEARCH_PAGE_SIZE, pool);
        const firstPage = await fetchPage(0, firstSize);
        const firstAdded = collect(firstPage);
        let offset = firstPage.length;
        let lastPageFull = firstPage.length === firstSize;

        if (
          firstPage.length > 0 &&
          firstAdded > 0 &&
          lastPageFull &&
          collected.length < pool &&
          (serverTotal === 0 || serverTotal > offset)
        ) {
          if (serverTotal > 0) {
            const target = Math.min(pool, serverTotal);
            const pageSpecs: Array<{ offset: number; pageSize: number }> = [];
            for (let pageOffset = offset; pageOffset < target; ) {
              const pageSize = Math.min(SEARCH_PAGE_SIZE, target - pageOffset);
              pageSpecs.push({ offset: pageOffset, pageSize });
              pageOffset += pageSize;
            }
            if (pageSpecs.length > 0) {
              const pages: Record<string, unknown>[][] = new Array(pageSpecs.length);
              let nextSpec = 0;
              const workerCount = Math.min(SERVER_RECALL_CONCURRENCY, pageSpecs.length);
              await Promise.all(
                Array.from({ length: workerCount }, async () => {
                  for (;;) {
                    const specIndex = nextSpec;
                    if (specIndex >= pageSpecs.length) return;
                    nextSpec += 1;
                    const spec = pageSpecs[specIndex]!;
                    pages[specIndex] = await fetchPage(spec.offset, spec.pageSize);
                  }
                }),
              );
              for (let pageIndex = 0; pageIndex < pageSpecs.length; pageIndex++) {
                const page = pages[pageIndex]!;
                const added = collect(page);
                lastPageFull = page.length === pageSpecs[pageIndex]!.pageSize;
                if (page.length === 0 || added === 0 || !lastPageFull || collected.length >= pool) {
                  break;
                }
              }
            }
          } else {
            while (collected.length < pool) {
              const pageSize = Math.min(SEARCH_PAGE_SIZE, pool - collected.length);
              const page = await fetchPage(offset, pageSize);
              const added = collect(page);
              offset += page.length;
              lastPageFull = page.length === pageSize;
              if (page.length === 0 || added === 0 || !lastPageFull) break;
            }
          }
        }

        const truncated =
          serverTotal > collected.length ||
          (serverTotal === 0 && collected.length >= pool && lastPageFull);
        return { entries: collected, serverTotal, truncated };
      };

      const fetchServerWindow = async (
        queryList: string[],
        publishedBefore?: number,
      ): Promise<CandidateWindow> => {
        const perQuery: Record<string, unknown>[][] = queryList.map(() => []);
        const perQueryCounts = queryList.map(() => 0);
        let serverTotal = 0;
        let anyTruncated = false;
        let nextQuery = 0;
        const concurrency = Math.min(SERVER_RECALL_CONCURRENCY, queryList.length);
        const workers = Array.from({ length: concurrency }, async () => {
          for (;;) {
            const queryIndex = nextQuery;
            if (queryIndex >= queryList.length) return;
            nextQuery += 1;
            const windowResult = await fetchWindow(serverQueries[queryIndex]!, publishedBefore);
            perQuery[queryIndex] = windowResult.entries;
            perQueryCounts[queryIndex] = windowResult.entries.length;
            if (windowResult.serverTotal > serverTotal) serverTotal = windowResult.serverTotal;
            if (windowResult.truncated) anyTruncated = true;
          }
        });
        await Promise.all(workers);
        const pointers = perQuery.map(() => 0);
        const merged: Record<string, unknown>[] = [];
        const seen = new Set<string>();
        let remaining = true;
        while (remaining) {
          remaining = false;
          for (let qi = 0; qi < perQuery.length; qi++) {
            const list = perQuery[qi]!;
            if (pointers[qi]! >= list.length) continue;
            remaining = true;
            const entry = list[pointers[qi]!]!;
            pointers[qi] = pointers[qi]! + 1;
            const key = entryKey(entry);
            if (key === null || seen.has(key)) continue;
            seen.add(key);
            merged.push(entry);
          }
        }
        const capped = merged.slice(0, pool);
        const total = Math.max(serverTotal, merged.length);
        return {
          entries: capped,
          serverTotal: total,
          truncated: anyTruncated || merged.length > pool || total > capped.length,
          perQueryCounts,
        };
      };

      const runSearch = (entries: Record<string, unknown>[]) =>
        searchEntries({
          queries,
          entries,
          maxSnippets,
          snippetChars,
          recencyHalfLifeDays: opts.recencyHalfLife,
          limit,
          excludeTerms,
          dedupeBy: opts.dedupeBy,
        });

      const publishedRange = (
        entries: Record<string, unknown>[],
      ): {
        oldestAt: string | null;
        newestAt: string | null;
        oldestTs: number | null;
        newestTs: number | null;
      } => {
        let oldestAt: string | null = null;
        let newestAt: string | null = null;
        let oldestMs = Number.POSITIVE_INFINITY;
        let newestMs = Number.NEGATIVE_INFINITY;
        for (const entry of entries) {
          const published = entry.published_at;
          if (typeof published !== "string") continue;
          const ms = Date.parse(published);
          if (!Number.isFinite(ms)) continue;
          if (ms < oldestMs) {
            oldestMs = ms;
            oldestAt = published;
          }
          if (ms > newestMs) {
            newestMs = ms;
            newestAt = published;
          }
        }
        return {
          oldestAt,
          newestAt,
          oldestTs: Number.isFinite(oldestMs) ? Math.floor(oldestMs / 1000) : null,
          newestTs: Number.isFinite(newestMs) ? Math.floor(newestMs / 1000) : null,
        };
      };

      let strategy = mode === "scan" ? "window-scan" : "server+rerank";
      let fallbackReason: string | null = null;
      let serverReturnedCounts: number[] | null = null;
      const mergedEntries: Record<string, unknown>[] = [];
      const mergedKeys = new Set<string>();
      let totalServer = 0;
      let windowsScanned = 0;
      let stopReason = "not_truncated";
      let finalTruncated = false;
      let currentCursor: number | null =
        typeof filters.published_before === "number" ? filters.published_before : null;
      let precomputedResult: SearchEntriesResult | null = null;

      for (let windowIndex = 0; windowIndex < maxWindows; windowIndex++) {
        const cursorForRequest = windowIndex === 0 ? undefined : (currentCursor ?? undefined);
        let window: CandidateWindow;
        if (mode === "scan") {
          window = await fetchWindow(undefined, cursorForRequest);
        } else if (mode === "server") {
          window = await fetchServerWindow(queries, cursorForRequest);
          if (windowIndex === 0) serverReturnedCounts = window.perQueryCounts ?? null;
        } else if (windowIndex > 0 && strategy === "server+fallback-scan") {
          window = await fetchWindow(undefined, cursorForRequest);
        } else {
          const serverWindow = await fetchServerWindow(queries, cursorForRequest);
          if (windowIndex === 0) {
            serverReturnedCounts = serverWindow.perQueryCounts ?? null;
            const serverResult = runSearch(serverWindow.entries);
            const cjkQueryIndexes = queries
              .map((query, index) => (containsCjk(query) ? index : -1))
              .filter((index) => index >= 0);
            const perQueryCounts = serverWindow.perQueryCounts ?? [];
            const serverReturnedNothingForCjk = cjkQueryIndexes.some(
              (index) => (perQueryCounts[index] ?? 0) === 0,
            );
            const strongHitCount = serverResult.hits.filter((hit) => hit.strongMatch).length;
            const strongHitThreshold = Math.min(limit, 3);
            const poolSaturated = serverWindow.entries.length >= pool;
            let shouldFallback = false;
            if (serverResult.hits.length === 0) {
              shouldFallback = true;
              fallbackReason = "zero_local_hits";
            } else if (serverReturnedNothingForCjk) {
              shouldFallback = true;
              fallbackReason = "cjk_zero_server_recall";
            } else if (strongHitCount < strongHitThreshold) {
              if (poolSaturated) {
                fallbackReason = "skipped_pool_saturated";
              } else {
                shouldFallback = true;
                fallbackReason = "low_strong_hits";
              }
            }
            if (shouldFallback) {
              const scanWindow = await fetchWindow(undefined, cursorForRequest);
              const mergedWindowEntries = [...serverWindow.entries];
              const seenKeys = new Set<string>();
              for (const entry of mergedWindowEntries) {
                const key = entryKey(entry);
                if (key !== null) seenKeys.add(key);
              }
              for (const entry of scanWindow.entries) {
                const key = entryKey(entry);
                if (key === null || seenKeys.has(key)) continue;
                seenKeys.add(key);
                mergedWindowEntries.push(entry);
              }
              window = {
                entries: mergedWindowEntries,
                serverTotal: scanWindow.serverTotal,
                truncated: scanWindow.truncated || serverWindow.truncated,
              };
              strategy = "server+fallback-scan";
            } else {
              window = serverWindow;
              strategy = "server+rerank";
              precomputedResult = serverResult;
            }
          } else {
            window = serverWindow;
          }
        }

        windowsScanned += 1;
        let newCount = 0;
        let droppedByBudget = false;
        for (const entry of window.entries) {
          const key = entryKey(entry);
          if (key === null || mergedKeys.has(key)) continue;
          if (mergedEntries.length >= SEARCH_MAX_TOTAL_CANDIDATES) {
            droppedByBudget = true;
            break;
          }
          mergedKeys.add(key);
          mergedEntries.push(entry);
          newCount += 1;
        }
        if (window.serverTotal > totalServer) totalServer = window.serverTotal;
        const windowRange = publishedRange(window.entries);
        const nextCursor = windowRange.oldestTs;

        if (droppedByBudget || mergedEntries.length >= SEARCH_MAX_TOTAL_CANDIDATES) {
          stopReason = "candidate_budget";
          finalTruncated = true;
          break;
        }
        if (!window.truncated) {
          stopReason = "not_truncated";
          finalTruncated = false;
          break;
        }
        if (windowsScanned >= maxWindows) {
          stopReason = "max_windows";
          finalTruncated = true;
          break;
        }
        if (nextCursor === null || (currentCursor !== null && nextCursor >= currentCursor)) {
          stopReason = "cursor_stalled";
          finalTruncated = window.truncated;
          break;
        }
        if (newCount === 0) {
          stopReason = "no_new_entries";
          finalTruncated = window.truncated;
          break;
        }
        currentCursor = nextCursor;
      }

      const candidateWindow: CandidateWindow = {
        entries: mergedEntries,
        serverTotal: totalServer,
        truncated: finalTruncated,
      };
      const searchResult =
        precomputedResult !== null && windowsScanned === 1
          ? precomputedResult
          : runSearch(mergedEntries);
      const hits = searchResult.hits;

      const finalRange = publishedRange(candidateWindow.entries);
      const oldestPublishedAt = finalRange.oldestAt;
      const oldestPublishedTs = finalRange.oldestTs;
      const newestPublishedAt = finalRange.newestAt;
      const newestPublishedTs = finalRange.newestTs;

      const fullFeed = Boolean(opts.raw || opts.fullFeed);
      const results = hits.slice(0, limit).map((hit) => {
        const entry = hit.entry;
        const rawFeed = entry.feed;
        let feedOut: unknown = rawFeed ?? null;
        if (
          !fullFeed &&
          rawFeed !== null &&
          typeof rawFeed === "object" &&
          !Array.isArray(rawFeed)
        ) {
          const feedObj = rawFeed as Record<string, unknown>;
          feedOut = { id: feedObj.id ?? null, title: feedObj.title ?? null };
        }
        let result: Record<string, unknown> = {
          id: entry.id ?? null,
          title: entry.title ?? null,
          url: entry.url ?? null,
          author: entry.author ?? null,
          published_at: entry.published_at ?? null,
          status: entry.status ?? null,
          starred: Boolean(entry.starred),
          reading_time: entry.reading_time ?? 0,
          tags: Array.isArray(entry.tags) ? entry.tags : [],
          feed: feedOut,
          score: Number(hit.score.toFixed(6)),
          matched_terms: hit.matchedTerms,
          matched_fields: hit.matchedFields,
          snippets: hit.snippets,
        };
        if (includeContent) {
          const formatted = formatEntry(entry, {
            raw: opts.raw,
            markdown: opts.markdown,
            fullFeed: opts.fullFeed,
          });
          if (typeof formatted.content === "string") result.content = formatted.content;
          else if (typeof entry.content === "string") result.content = entry.content;
          if (opts.raw && typeof formatted.original_content === "string") {
            result.original_content = formatted.original_content;
          }
        }
        if (projectFields !== null) {
          result = projectEntryFields(result, projectFields);
        }
        return result;
      });

      const serverTotalScope =
        mode === "scan" ? "window" : strategy === "server+fallback-scan" ? "mixed" : "query";
      const coverage = {
        scanned_entries: candidateWindow.entries.length,
        pool_limit: pool,
        server_total: candidateWindow.serverTotal,
        server_total_scope: serverTotalScope,
        truncated: candidateWindow.truncated,
        oldest_published_at: oldestPublishedAt,
        oldest_published_ts: oldestPublishedTs,
        newest_published_at: newestPublishedAt,
        newest_published_ts: newestPublishedTs,
        ...(maxWindows > 1
          ? { windows_scanned: windowsScanned, stop_reason: stopReason }
          : {}),
        ...(candidateWindow.truncated && oldestPublishedTs !== null
          ? { next: { published_before: oldestPublishedTs } }
          : {}),
        ...(fallbackReason !== null ? { fallback_reason: fallbackReason } : {}),
      };
      const perQuery = queries.map((query, index) => {
        const stats = searchResult.perQueryStats[index];
        return {
          query,
          server_returned:
            mode === "scan" ? null : (serverReturnedCounts?.[index] ?? 0),
          local_hits: stats?.localHits ?? 0,
          strong_hits: stats?.strongHits ?? 0,
        };
      });
      const hints: Array<{ code: string; message: string }> = [];
      if (results.length === 0) {
        if (coverage.truncated) {
          hints.push({
            code: "pool_truncated",
            message: "Candidate pool truncated; continue with coverage.next.published_before or raise --pool.",
          });
        }
        const nonFilterParams: Record<string, true> = {
          limit: true,
          offset: true,
          order: true,
          direction: true,
        };
        const activeFilters =
          excludeTerms.length > 0 ||
          Object.keys(filters).some((key) => !nonFilterParams[key]);
        if (activeFilters) {
          hints.push({
            code: "filters_active",
            message: "Filters are active; broaden or remove filters to find more results.",
          });
        }
        if (queries.some(queryHasQuotedPhrases)) {
          hints.push({
            code: "quoted_phrase_strict",
            message: "Quoted phrases are strict; remove quotes to allow fuzzy or partial matches.",
          });
        }
        if (mode === "server") {
          hints.push({
            code: "suggest_scan_mode",
            message: "Server recall returned no results; retry with --mode scan.",
          });
        }
        if (hints.length === 0) {
          hints.push({
            code: "broaden_query",
            message: "Try broader or fewer query terms.",
          });
        }
      }
      const envelope = {
        queries,
        mode,
        strategy,
        total_hits: searchResult.totalHits,
        ...(opts.dedupeBy !== undefined
          ? { duplicates_removed: searchResult.duplicatesRemoved ?? 0 }
          : {}),
        per_query: perQuery,
        coverage,
        ...(results.length === 0 ? { hints } : {}),
        returned: results.length,
        results,
      };

      if (ndjson) {
        if (coverage.truncated) {
          process.stderr.write(`${truncatedSearchHint(coverage)}\n`);
        }
        emit(results, { json: true });
        return;
      }
      if (json) {
        emit(envelope, { json: true });
        return;
      }
      const rows = results.map((result) => {
        const feed = result.feed;
        const feedLabel =
          feed !== null && typeof feed === "object" && !Array.isArray(feed)
            ? (feed as Record<string, unknown>).title ?? ""
            : "";
        const snippets = result.snippets;
        const snippet =
          Array.isArray(snippets) && snippets.length > 0 ? String(snippets[0]) : "";
        const score = result.score;
        return [
          result.id ?? "",
          typeof score === "number" ? score.toFixed(2) : String(score ?? ""),
          trunc(result.title, 35),
          trunc(feedLabel, 25),
          result.published_at ? trunc(result.published_at, 10) : "",
          snippet,
        ];
      });
      emitTable(
        ["ID", "Score", "Title", "Feed", "Published", "Snippet"],
        rows,
        `Search results (${results.length} shown / ${coverage.scanned_entries} scanned, strategy: ${strategy})`,
        { json },
      );
      if (coverage.truncated) {
        process.stdout.write(`${truncatedSearchHint(coverage)}\n`);
      }
    },
  );

  entries
    .command("get")
    .description("Get entry details.")
    .argument("<entry_id>", "Entry ID.", idParser)
    .option("--fetch-content", "Fetch original article content.")
    .option("--update-content", "With --fetch-content, save fetched content to the entry.")
    .option("--fields <fields>", "Comma-separated client-side entry fields to include.")
    .option("--raw", "Output the raw API entry (no Markdown conversion, full feed).")
    .option("--no-markdown", "Keep HTML content instead of converting it to Markdown.")
    .option("--full-feed", "Keep the full nested feed object.")
    .action(
      async (
        entryId: number,
        opts: {
          fetchContent?: boolean;
          updateContent?: boolean;
          fields?: string;
          raw?: boolean;
          markdown?: boolean;
          fullFeed?: boolean;
        },
      ) => {
        if (opts.updateContent && !opts.fetchContent) {
          throw new UsageError("--update-content requires --fetch-content");
        }
        const projectFields =
          opts.fields !== undefined ? parseEntryFields(opts.fields) : null;
        const client = await getClient();
        const entry = (await client.getEntry(entryId)) as Record<string, unknown>;
        if (opts.fetchContent) {
          const fetched = (await client.fetchEntryContent(entryId, Boolean(opts.updateContent))) as
            | Record<string, unknown>
            | null;
          const content = typeof fetched?.content === "string" ? fetched.content : "";
          entry.original_content = content;
          if (fetched?.reading_time !== undefined && fetched?.reading_time !== null) {
            entry.reading_time = fetched.reading_time;
          }
          if (opts.updateContent) {
            entry.content = content;
          }
        }
        const selected =
          projectFields !== null ? projectEntryFields(entry, projectFields) : entry;
        emit(formatEntry(selected, opts), { json: jsonOut() });
    });

  const entriesIds = entries.command("ids")
    .description("Get entry IDs matching filters (Miniflux >= 2.3.2).");
  addEntryFilterOptions(entriesIds);
  entriesIds
    .option("--limit <n>", "Max results (1-10000, default 10000).", intParser(1, 10000))
    .option("--offset <n>", "Offset for pagination.", intParser(0))
    .option("--with-total", "JSON object with total and entry_ids.")
    .action(async (opts: EntryFilterOpts & { withTotal?: boolean }) => {
      const filters = buildEntryFilters(opts);
      validateEntryFilterBounds(filters);
      const client = await getClient();
      const result = await client.getEntryIds(filters);
      if (Array.isArray(result)) {
        emit(
          opts.withTotal ? { total: result.length, entry_ids: result } : result,
          { json: jsonOut() },
        );
        return;
      }
      const record = result as Record<string, unknown>;
      const ids = Array.isArray(record.entry_ids) ? record.entry_ids : [];
      emit(opts.withTotal ? record : ids, { json: jsonOut() });
    });

  entries
    .command("mark")
    .description("Mark entries as read/unread and/or starred/unstarred.")
    .argument("[entry_ids...]", "Entry IDs (or use --ids-file).")
    .option(
      "--ids-file <path>",
      "Read entry IDs from a file, or '-' for stdin (whitespace/comma-separated or JSON array).",
    )
    .option("--status <status>", "New status (read or unread).", choiceParser(["read", "unread"]))
    .option("--starred", "Set starred to true.")
    .option("--no-starred", "Set starred to false.")
    .action(
      async (
        rawEntryIds: string[],
        opts: { status?: string; starred?: boolean; idsFile?: string },
      ) => {
        if (opts.status === undefined && opts.starred === undefined) {
          throw new UsageError("Specify --status and/or --starred/--no-starred");
        }
        if (rawEntryIds.length > 0 && opts.idsFile !== undefined) {
          throw new UsageError("Use either entry_ids arguments or --ids-file, not both");
        }
        if (rawEntryIds.length === 0 && opts.idsFile === undefined) {
          throw new UsageError("Specify at least one entry ID or --ids-file");
        }
        const entryIds =
          opts.idsFile !== undefined
            ? parseEntryIdsText(await readTextInput(opts.idsFile, "entry IDs"))
            : rawEntryIds.map(parseEntryId);
        const changes: { status?: string; starred?: boolean } = {};
        if (opts.status !== undefined) changes.status = opts.status;
        if (opts.starred !== undefined) changes.starred = opts.starred;
        const client = await getClient();
        const result = await client.updateEntries(entryIds, changes);
        const message =
          changes.status !== undefined && changes.starred === undefined
            ? `✓ Marked ${entryIds.length} entries as ${changes.status}`
            : `✓ Updated ${entryIds.length} entries`;
        emit(result, { json: jsonOut(), message });
      },
    );

  entries
    .command("star")
    .description(
      "Toggle starred state of an entry (use 'entries mark --starred/--no-starred' to set explicitly).",
    )
    .argument("<entry_id>", "Entry ID.", idParser)
    .action(async (entryId: number) => {
      const client = await getClient();
      const result = await client.toggleBookmark(entryId);
      emit(result, { json: jsonOut(), message: `✓ Toggled bookmark for entry ${entryId}` });
    });

  entries
    .command("update")
    .description("Update entry title or content.")
    .argument("<entry_id>", "Entry ID.", idParser)
    .option("--title <title>", "New title.")
    .option("--content <content>", "New content.")
    .option("--content-file <path>", "Read new content from a file, or '-' for stdin.")
    .option("--raw", "Output the raw API entry (no Markdown conversion, full feed).")
    .option("--no-markdown", "Keep HTML content instead of converting it to Markdown.")
    .option("--full-feed", "Keep the full nested feed object.")
    .action(async (entryId: number, opts: {
      title?: string;
      content?: string;
      contentFile?: string;
      raw?: boolean;
      markdown?: boolean;
      fullFeed?: boolean;
    }) => {
      if (opts.content !== undefined && opts.contentFile !== undefined) {
        throw new UsageError("Use either --content or --content-file, not both");
      }
      const content =
        opts.contentFile !== undefined
          ? await readTextInput(opts.contentFile, "entry content")
          : opts.content;
      if (opts.title === undefined && content === undefined) {
        throw new UsageError("Nothing to update: pass --title and/or --content");
      }
      if (opts.title === "" || content === "") {
        throw new UsageError("--title and --content cannot be empty strings");
      }
      const changes: { title?: string; content?: string } = {};
      if (opts.title !== undefined) changes.title = opts.title;
      if (content !== undefined) changes.content = content;
      const client = await getClient();
      const result = (await client.updateEntry(entryId, changes)) as Record<string, unknown>;
      emit(formatEntry(result, opts), { json: jsonOut(), message: `✓ Updated entry ${entryId}` });
    });

  entries
    .command("save")
    .description("Save entry to third-party integrations.")
    .argument("<entry_id>", "Entry ID.", idParser)
    .action(async (entryId: number) => {
      const client = await getClient();
      const result = await client.saveEntry(entryId);
      emit(result, { json: jsonOut(), message: `✓ Saved entry ${entryId}` });
    });

  entries
    .command("share")
    .description("Create a public share link for an entry.")
    .argument("<entry_id>", "Entry ID.", idParser)
    .action(async (entryId: number) => {
      const client = await getClient();
      const result = await client.shareEntry(entryId);
      const shareCode = result?.share_code;
      const output =
        typeof shareCode === "string" && shareCode
          ? {
              ...result,
              share_url: `${client.baseUrl}/share/${encodeURIComponent(shareCode)}`,
            }
          : result;
      emit(output, { json: jsonOut(), message: `✓ Shared entry ${entryId}` });
    });

  entries
    .command("unshare")
    .description("Remove the public share link from an entry.")
    .argument("<entry_id>", "Entry ID.", idParser)
    .action(async (entryId: number) => {
      const client = await getClient();
      const result = await client.unshareEntry(entryId);
      emit(result, { json: jsonOut(), message: `✓ Unshared entry ${entryId}` });
    });

  // ========== Categories ==========

  const categories = program.command("categories").description("Manage feed categories.");

  categories
    .command("list")
    .description("List all categories.")
    .option("--counts", "Include feed_count and total_unread per category.")
    .action(async (opts: { counts?: boolean }) => {
      const json = jsonOut();
      const client = await getClient();
      const list = asArray(await client.getCategories({ counts: Boolean(opts.counts) }));
      if (json) {
        emit(list, { json });
        return;
      }
      const headers = opts.counts
        ? ["ID", "Title", "Feeds", "Unread"]
        : ["ID", "Title"];
      const rows = list.map((c) =>
        opts.counts
          ? [c.id ?? "", trunc(c.title, 40), c.feed_count ?? 0, c.total_unread ?? 0]
          : [c.id ?? "", trunc(c.title, 40)],
      );
      emitTable(headers, rows, `Categories (${list.length})`, { json });
    });

  categories
    .command("create")
    .description("Create a new category.")
    .argument("<title>", "Category title.")
    .option("--hide-globally", "Hide the category from the global unread list.")
    .action(async (title: string, opts: { hideGlobally?: boolean }) => {
      if (title.trim() === "") {
        throw new UsageError("Category title must not be empty");
      }
      const client = await getClient();
      const result = await client.createCategory(title, {
        hideGlobally: opts.hideGlobally,
      });
      emit(result, { json: jsonOut(), message: `✓ Created category: ${title}` });
    });

  categories
    .command("rename")
    .description("Rename a category.")
    .argument("<category_id>", "Category ID.", idParser)
    .argument("<title>", "New title.")
    .option("--hide-globally", "Hide the category from the global unread list.")
    .option("--no-hide-globally", "Show the category in the global unread list.")
    .action(async (categoryId: number, title: string, opts: { hideGlobally?: boolean }) => {
      if (title.trim() === "") {
        throw new UsageError("Category title must not be empty");
      }
      const fields: Record<string, unknown> = { title };
      if (opts.hideGlobally !== undefined) fields["hide_globally"] = opts.hideGlobally;
      const client = await getClient();
      const result = await client.updateCategory(categoryId, fields);
      emit(result, { json: jsonOut(), message: `✓ Renamed category ${categoryId} to '${title}'` });
    });

  categories
    .command("update")
    .description("Update a category title and/or global visibility.")
    .argument("<category_id>", "Category ID.", idParser)
    .option("--title <title>", "New title.")
    .option("--hide-globally", "Hide the category from the global unread list.")
    .option("--no-hide-globally", "Show the category in the global unread list.")
    .action(async (categoryId: number, opts: { title?: string; hideGlobally?: boolean }) => {
      if (opts.title !== undefined && opts.title.trim() === "") {
        throw new UsageError("--title must not be empty");
      }
      const fields: Record<string, unknown> = {};
      if (opts.title !== undefined) fields["title"] = opts.title;
      if (opts.hideGlobally !== undefined) fields["hide_globally"] = opts.hideGlobally;
      if (Object.keys(fields).length === 0) {
        throw new UsageError("Nothing to update: pass --title and/or --hide-globally/--no-hide-globally");
      }
      const client = await getClient();
      const result = await client.updateCategory(categoryId, fields);
      emit(result, { json: jsonOut(), message: `✓ Updated category ${categoryId}` });
    });

  categories
    .command("delete")
    .description("Delete a category.")
    .argument("<category_id>", "Category ID.", idParser)
    .option("--force", "Force delete.")
    .action(async (categoryId: number, opts: { force?: boolean }) => {
      if (!opts.force && jsonOut()) {
        throw new UsageError("Deletion requires --force after confirming the target");
      }
      if (!opts.force) await confirmOrAbort(`Delete category ${categoryId}?`);
      const client = await getClient();
      const result = await client.deleteCategory(categoryId);
      emit(result, { json: jsonOut(), message: `✓ Deleted category ${categoryId}` });
    });

  categories
    .command("refresh")
    .description("Refresh all feeds in category.")
    .argument("<category_id>", "Category ID.", idParser)
    .action(async (categoryId: number) => {
      const client = await getClient();
      const result = await client.refreshCategory(categoryId);
      emit(result, { json: jsonOut(), message: `✓ Refreshed feeds in category ${categoryId}` });
    });

  categories
    .command("mark-read")
    .description("Mark all entries in category as read.")
    .argument("<category_id>", "Category ID.", idParser)
    .action(async (categoryId: number) => {
      const client = await getClient();
      const result = await client.markCategoryEntriesRead(categoryId);
      emit(result, { json: jsonOut(), message: `✓ Marked all entries in category ${categoryId} as read` });
    });

  // ========== Users ==========

  const users = program.command("users").description("Manage users (most commands require admin).");

  users
    .command("list")
    .description("List all users.")
    .action(async () => {
      const json = jsonOut();
      const client = await getClient();
      const list = asArray(await client.getUsers());
      if (json) {
        emit(list, { json });
        return;
      }
      const rows = list.map((u) => [u.id ?? "", u.username ?? "", u.is_admin ? "Yes" : "No"]);
      emitTable(["ID", "Username", "Admin"], rows, `Users (${list.length})`, { json });
    });

  users
    .command("create")
    .description("Create a new user.")
    .argument("<username>", "Username.")
    .argument("[password]", "Password (prompted if omitted).")
    .option("--password-file <path>", "Read password from a file, or '-' for stdin.")
    .option("--admin", "Create as admin.")
    .option("--google-id <id>", "Link the account to a Google user.")
    .option("--openid-connect-id <id>", "Link the account to an OpenID Connect user.")
    .action(
      async (
        username: string,
        password: string | undefined,
        opts: {
          admin?: boolean;
          googleId?: string;
          openidConnectId?: string;
          passwordFile?: string;
        },
      ) => {
        if (password !== undefined && opts.passwordFile !== undefined) {
          throw new UsageError("Use either the password argument or --password-file, not both");
        }
        if (opts.passwordFile !== undefined) {
          password = await readSecretInput(opts.passwordFile, "password");
        }
        if (password === undefined) password = await promptNewPassword();
        if (password) secrets.push(password);
        const client = await getClient();
        const result = await client.createUser(username, password, Boolean(opts.admin), {
          googleId: opts.googleId,
          openidConnectId: opts.openidConnectId,
        });
        emit(result, { json: jsonOut(), message: `✓ Created user: ${username}` });
      },
    );

  users
    .command("get")
    .description("Get user by numeric ID or username.")
    .argument("<user_id_or_username>", "User ID or username.")
    .action(async (idOrUsername: string) => {
      const lookup = idOrUsername.replace(/^\/+|\/+$/g, "").trim();
      if (!lookup) {
        throw new UsageError("User ID or username must not be empty");
      }
      const client = await getClient();
      emit(await client.getUser(lookup), { json: jsonOut() });
    });

  const userUpdate = users.command("update").description("Update user settings.")
    .argument("<user_id>", "User ID.", idParser);
  addUserUpdateOptions(userUpdate);
  userUpdate.action(async (userId: number, opts: UserUpdateOpts) => {
    if (opts.password !== undefined && opts.passwordFile !== undefined) {
      throw new UsageError("Use either --password or --password-file, not both");
    }
    const changes = buildUserFields(opts);
    if (opts.passwordFile !== undefined) {
      changes["password"] = await readSecretInput(opts.passwordFile, "password");
    }
    if (Object.keys(changes).length === 0) throw new UsageError("Nothing to update");
    const client = await getClient();
    const result = await client.updateUser(userId, changes);
    emit(result, { json: jsonOut(), message: `✓ Updated user ${userId}` });
  });

  users
    .command("delete")
    .description("Delete a user.")
    .argument("<user_id>", "User ID.", idParser)
    .option("--force", "Force delete without confirmation.")
    .action(async (userId: number, opts: { force?: boolean }) => {
      if (!opts.force && jsonOut()) {
        throw new UsageError("Deletion requires --force after confirming the target");
      }
      if (!opts.force) await confirmOrAbort(`Delete user ${userId}?`);
      const client = await getClient();
      await client.deleteUser(userId);
      emit({ status: "success" }, { json: jsonOut(), message: `✓ Deleted user ${userId}` });
    });

  users
    .command("mark-read")
    .description("Mark all entries for user as read (current user only).")
    .argument("<user_id>", "User ID.", idParser)
    .action(async (userId: number) => {
      const client = await getClient();
      const result = await client.markUserEntriesRead(userId);
      emit(result, { json: jsonOut(), message: `✓ Marked all entries for user ${userId} as read` });
    });

  // ========== Discover ==========

  program
    .command("discover")
    .description("Discover feed subscriptions from a URL.")
    .argument("<url>", "Site URL.")
    .option("--user-agent <agent>", "User agent sent when fetching the URL.")
    .option("--cookie <cookie>", "Cookie header sent when fetching the URL.")
    .option("--cookie-file <path>", "Read cookie header from a file, or '-' for stdin.")
    .option("--username <username>", "HTTP Basic username.")
    .option("--password <password>", "HTTP Basic password.")
    .option("--password-file <path>", "Read HTTP Basic password from a file, or '-' for stdin.")
    .option("--proxy-url <url>", "Proxy URL.")
    .option("--fetch-via-proxy", "Use the global HTTP_CLIENT_PROXY.")
    .option("--no-fetch-via-proxy", "Do not use the global proxy.")
    .option("--allow-self-signed-certificates", "Allow self-signed TLS certificates.")
    .option("--no-allow-self-signed-certificates", "Reject self-signed TLS certificates.")
    .option("--disable-http2", "Disable HTTP/2.")
    .option("--no-disable-http2", "Enable HTTP/2.")
    .action(
      async (
        url: string,
        opts: {
          userAgent?: string;
          cookie?: string;
          cookieFile?: string;
          username?: string;
          password?: string;
          passwordFile?: string;
          proxyUrl?: string;
          fetchViaProxy?: boolean;
          allowSelfSignedCertificates?: boolean;
          disableHttp2?: boolean;
        },
      ) => {
        if (url.trim() === "") {
          throw new UsageError("Site URL must not be empty");
        }
        if (opts.cookie !== undefined && opts.cookieFile !== undefined) {
          throw new UsageError("Use either --cookie or --cookie-file, not both");
        }
        if (opts.password !== undefined && opts.passwordFile !== undefined) {
          throw new UsageError("Use either --password or --password-file, not both");
        }
        if (opts.cookieFile === "-" && opts.passwordFile === "-") {
          throw new UsageError("Only one option can read from stdin ('-')");
        }
        const fields: Record<string, unknown> = {};
        if (opts.userAgent !== undefined) fields["user_agent"] = opts.userAgent;
        if (opts.cookieFile !== undefined) {
          fields["cookie"] = await readSecretInput(opts.cookieFile, "cookie");
        } else if (opts.cookie !== undefined) fields["cookie"] = opts.cookie;
        if (opts.username !== undefined) fields["username"] = opts.username;
        if (opts.passwordFile !== undefined) {
          fields["password"] = await readSecretInput(opts.passwordFile, "password");
        } else if (opts.password !== undefined) fields["password"] = opts.password;
        if (opts.proxyUrl !== undefined) fields["proxy_url"] = opts.proxyUrl;
        if (opts.fetchViaProxy !== undefined) fields["fetch_via_proxy"] = opts.fetchViaProxy;
        if (opts.allowSelfSignedCertificates !== undefined) {
          fields["allow_self_signed_certificates"] = opts.allowSelfSignedCertificates;
        }
        if (opts.disableHttp2 !== undefined) fields["disable_http2"] = opts.disableHttp2;
        const json = jsonOut();
        const client = await getClient();
        const list = asArray(await client.discover(url, fields));
        if (json) {
          emit(list, { json });
          return;
        }
        const rows = list.map((f) => [trunc(f.title, 30), trunc(f.url, 50), f.type ?? ""]);
        emitTable(["Title", "URL", "Type"], rows, `Discovered feeds (${list.length})`, { json });
      },
    );

  // ========== OPML Import/Export ==========

  program
    .command("export")
    .description("Export feeds as OPML.")
    .option("-o, --output <path>", "Output file path.")
    .action(async (opts: { output?: string }) => {
      const client = await getClient();
      const opml = await client.exportOpml();
      if (opts.output) {
        await fs.writeFile(opts.output, opml, "utf-8");
        emit({ path: opts.output }, { json: jsonOut(), message: `✓ Exported to ${opts.output}` });
      } else if (jsonOut()) {
        emit(opml, { json: true });
      } else {
        process.stdout.write(opml.endsWith("\n") ? opml : `${opml}\n`);
      }
    });

  program
    .command("import")
    .description("Import feeds from OPML file, or '-' for stdin.")
    .argument("<file>", "OPML file path, or '-' to read from stdin.")
    .action(async (file: string) => {
      const opml = await readTextInput(file, "OPML");
      const client = await getClient();
      const result = await client.importOpml(opml);
      const source = file === "-" ? "stdin" : file;
      emit(result, { json: jsonOut(), message: `✓ Imported feeds from ${source}` });
    });

  // ========== Counters ==========

  program
    .command("counters")
    .description("Get read/unread statistics.")
    .action(async () => {
      const client = await getClient();
      emit(await client.getCounters(), { json: jsonOut() });
    });

  // ========== Integrations ==========

  program
    .command("integrations")
    .description("Show third-party integration status (Miniflux >= 2.2.2).")
    .action(async () => {
      const client = await getClient();
      const status = await client.getIntegrationsStatus();
      const hasIntegrations = Boolean(
        (status as Record<string, unknown> | null | undefined)?.has_integrations,
      );
      emit(status, {
        json: jsonOut(),
        message: hasIntegrations ? "✓ Integrations enabled" : "No integrations enabled",
      });
    });

  // ========== Icons ==========

  program
    .command("icons")
    .description("Get feed icon by icon ID.")
    .argument("<icon_id>", "Icon ID.", idParser)
    .action(async (iconId: number) => {
      const client = await getClient();
      const icon = await client.getIcon(iconId);
      const mimeType = (icon as Record<string, unknown> | null | undefined)?.mime_type;
      emit(icon, {
        json: jsonOut(),
        message: `✓ Icon ${iconId}: ${mimeType === undefined ? "unknown" : String(mimeType)}`,
      });
    });

  // ========== Enclosures ==========

  const enclosures = program
    .command("enclosures")
    .description("Read and update entry enclosures.");

  enclosures
    .command("get")
    .description("Get an enclosure by ID.")
    .argument("<enclosure_id>", "Enclosure ID.", idParser)
    .action(async (enclosureId: number) => {
      const client = await getClient();
      emit(await client.getEnclosure(enclosureId), { json: jsonOut() });
    });

  enclosures
    .command("update")
    .description("Save the playback position of an enclosure.")
    .argument("<enclosure_id>", "Enclosure ID.", idParser)
    .requiredOption(
      "--media-progression <seconds>",
      "Playback position in seconds (non-negative).",
      intParser(0),
    )
    .action(async (enclosureId: number, opts: { mediaProgression: number }) => {
      const client = await getClient();
      const result = await client.updateEnclosure(enclosureId, opts.mediaProgression);
      emit(result, {
        json: jsonOut(),
        message: `✓ Updated enclosure ${enclosureId}: ${opts.mediaProgression}s`,
      });
    });

  // ========== Config ==========

  const configCmd = program.command("config").description("Configure connection settings.");

  configCmd
    .command("show")
    .description("Show current configuration.")
    .action(async () => {
      const config = await getConfig();
      emit(
        {
          url: config.url,
          api_key_set: Boolean(config.apiKey),
          json_output: jsonOut(),
          config_file: config.configFile,
        },
        { json: jsonOut() },
      );
    });

  configCmd
    .command("save")
    .description("Save URL to a config file (--url or MINIFLUX_URL; creates parent directories).")
    .argument("<file>", "Config file path.")
    .action(async (file: string) => {
      const rootOpts = program.opts() as RootOpts;
      if (rootOpts.apiKey !== undefined || rootOpts.apiKeyFile !== undefined) {
        throw new UsageError(
          "Use MINIFLUX_API_KEY or --api-key-file from a credential provider; config save no longer stores keys",
        );
      }
      const url = rootOpts.url || process.env.MINIFLUX_URL;
      if (!url || url.trim() === "") {
        throw new UsageError("config save requires --url or MINIFLUX_URL");
      }
      await saveConfig(file, url);
      emit({ path: file }, { json: jsonOut(), message: `✓ Configuration saved to ${file}` });
    });

  configCmd
    .command("set")
    .description("Not supported: a standalone CLI cannot modify the parent shell environment.")
    .action(async () => {
      throw new UsageError(
        "config set only affects an explicit REPL session; standalone commands cannot change the parent shell environment",
      );
    });

  // ========== History ==========

  program
    .command("flush-history")
    .description("Flush entry history.")
    .option("--force", "Confirm deletion of entry history.")
    .action(async (opts: { force?: boolean }) => {
      if (!opts.force && jsonOut()) {
        throw new UsageError("Flushing history requires --force after confirming the scope");
      }
      if (!opts.force) await confirmOrAbort("Flush entry history?");
      const client = await getClient();
      const result = await client.flushHistory();
      emit(result, { json: jsonOut(), message: "✓ History flushed" });
    });

  // ========== API Keys ==========

  const apiKeys = program.command("api-keys").description("Manage API keys.");

  apiKeys
    .command("list")
    .description("List all API keys.")
    .action(async () => {
      const json = jsonOut();
      const client = await getClient();
      const list = asArray(await client.getApiKeys());
      if (json) {
        emit(list, { json });
        return;
      }
      const rows = list.map((k) => [
        k.id ?? "",
        trunc(k.description, 40) || "(none)",
        k.created_at ? trunc(k.created_at, 10) : "",
      ]);
      emitTable(["ID", "Description", "Created"], rows, `API Keys (${list.length})`, { json });
    });

  apiKeys
    .command("create")
    .description("Create a new API key.")
    .requiredOption("--description <desc>", "Key description (required by the API).")
    .option(
      "--token-file <path>",
      "Write the returned token to a new file (0600) without printing it.",
    )
    .action(async (opts: { description: string; tokenFile?: string }) => {
      if (opts.description.trim() === "") {
        throw new UsageError("--description must not be empty");
      }
      const tokenFile = opts.tokenFile;
      let tokenHandle: FileHandle | null = null;
      if (tokenFile !== undefined) {
        try {
          tokenHandle = await fs.open(tokenFile, "wx", 0o600);
        } catch (e) {
          const code = (e as NodeJS.ErrnoException).code;
          const detail =
            code === "EEXIST"
              ? `Token file already exists: ${tokenFile}`
              : `Cannot create token file '${tokenFile}': ${e instanceof Error ? e.message : String(e)}`;
          throw new UsageError(detail);
        }
        try {
          await fs.chmod(tokenFile, 0o600);
        } catch (e) {
          if (!(process.platform === "win32" && (e as NodeJS.ErrnoException).code === "EPERM")) {
            await tokenHandle.close().catch(() => {});
            await fs.unlink(tokenFile).catch(() => {});
            throw e;
          }
        }
      }
      try {
        const client = await getClient();
        const result = await client.createApiKey(opts.description);
        const token = typeof result?.token === "string" ? result.token : "";
        if (token) secrets.push(token);
        if (tokenFile !== undefined) {
          if (!token) throw new Error("API key response did not include a token");
          if (tokenHandle) {
            await tokenHandle.writeFile(`${token}\n`, "utf8");
            await tokenHandle.close();
            tokenHandle = null;
          }
        }
        const output =
          tokenFile !== undefined ? { ...result, token_file: tokenFile } : result;
        emit(output, {
          json: jsonOut(),
          message:
            tokenFile !== undefined
              ? `✓ Created API key (token written to ${tokenFile})`
              : "✓ Created API key (secret hidden; manage credentials in the Miniflux web UI)",
        });
      } catch (e) {
        if (tokenHandle) await tokenHandle.close().catch(() => {});
        if (tokenFile !== undefined) await fs.unlink(tokenFile).catch(() => {});
        throw e;
      }
    });

  apiKeys
    .command("delete")
    .description("Delete an API key.")
    .argument("<key_id>", "API key ID.", idParser)
    .option("--force", "Force delete without confirmation.")
    .action(async (keyId: number, opts: { force?: boolean }) => {
      if (!opts.force && jsonOut()) {
        throw new UsageError("Deletion requires --force after confirming the target");
      }
      if (!opts.force) await confirmOrAbort(`Delete API key ${keyId}?`);
      const client = await getClient();
      const result = await client.deleteApiKey(keyId);
      emit(result, { json: jsonOut(), message: `✓ Deleted API key ${keyId}` });
    });

  // ========== Entry point ==========

  attachExitOverride(program);

  try {
    await program.parseAsync(argv, { from: "user" });
    return 0;
  } catch (err) {
    if (err instanceof ExitError) return err.code;
    const message = err instanceof Error ? err.message : String(err);
    return reportError(message, err instanceof UsageError);
  }
}
