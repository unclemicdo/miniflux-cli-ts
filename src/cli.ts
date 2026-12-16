import { promises as fs } from "node:fs";
import { Command, InvalidArgumentError, Option } from "commander";
import { ExitError, UsageError, CliError } from "./errors.js";
import { redactText } from "./redact.js";
import { optimizeEntry } from "./markdown.js";
import { resolveConfig, saveConfig, type ResolvedConfig } from "./config.js";
import { MinifluxClient } from "./client.js";
import { confirmOrAbort, emit, emitTable, jsonText, promptHidden } from "./output.js";
import { VERSION } from "./version.js";

interface RootOpts {
  json?: boolean;
  url?: string;
  apiKey?: string;
  config?: string;
}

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

function intParser(min?: number): (value: string) => number {
  return (value: string): number => {
    if (!/^-?\d+$/.test(value)) {
      throw new InvalidArgumentError(`'${value}' is not a valid integer`);
    }
    const parsed = Number(value);
    if (min !== undefined && parsed < min) {
      throw new InvalidArgumentError(`'${value}' must be >= ${min}`);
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

function collectStatus(value: string, previous: string[]): string[] {
  previous.push(choiceParser(["read", "unread", "removed"])(value));
  return previous;
}

function trunc(value: unknown, max: number): string {
  if (value === null || value === undefined) return "";
  const chars = [...String(value)];
  return chars.length > max ? chars.slice(0, max).join("") : String(value);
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
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] as string;
    if (arg === "--api-key") {
      const value = argv[i + 1];
      if (value) found.push(value);
    } else if (arg.startsWith("--api-key=")) {
      const value = arg.slice("--api-key=".length);
      if (value) found.push(value);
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

export async function runCli(argv: string[]): Promise<number> {
  const jsonMode = argv.includes("--json");
  const secrets = collectArgvSecrets(argv);
  const envKey = process.env.MINIFLUX_API_KEY;
  if (envKey) secrets.push(envKey);

  let cachedConfig: ResolvedConfig | null = null;
  let cachedClient: MinifluxClient | null = null;

  function reportError(message: string, isUsage: boolean): number {
    const redacted = redactText(message, secrets);
    if (jsonMode) {
      console.log(jsonText({ error_message: redacted }));
    } else {
      console.error(`Error: ${redacted}`);
    }
    return isUsage ? 2 : 1;
  }

  function jsonOut(): boolean {
    return Boolean((program.opts() as RootOpts).json);
  }

  async function getConfig(): Promise<ResolvedConfig> {
    if (cachedConfig) return cachedConfig;
    const opts = program.opts() as RootOpts;
    cachedConfig = await resolveConfig({
      configFile: opts.config ?? undefined,
      url: opts.url ?? undefined,
      apiKey: opts.apiKey ?? undefined,
    });
    if (cachedConfig.apiKey) secrets.push(cachedConfig.apiKey);
    return cachedConfig;
  }

  async function getClient(): Promise<MinifluxClient> {
    if (!cachedClient) {
      const config = await getConfig();
      cachedClient = new MinifluxClient({ url: config.url, apiKey: config.apiKey });
    }
    return cachedClient;
  }

  const program = new Command();
  program
    .name("miniflux-cli")
    .description(
      "Agent-native CLI for Miniflux RSS reader.\n\n" +
        "Commands:\n" +
        "  feeds      - Manage RSS subscriptions\n" +
        "  entries    - Read and manage articles\n" +
        "  categories - Organize feeds into categories\n" +
        "  users      - User management (admin)\n" +
        "  discover   - Find feeds from URLs\n" +
        "  export     - Export/import OPML\n" +
        "  counters   - Get read/unread statistics\n" +
        "  config     - Configure connection settings\n\n" +
        "Use --json flag for machine-readable output.",
    )
    .version(VERSION, "--version", "Output the version number")
    .option("--json", "Output in JSON format.")
    .option("--url <url>", "Miniflux server URL.")
    .option("--api-key <key>", "Miniflux API key.")
    .option("--config <path>", "Config file path.");

  program.configureOutput({ writeErr: () => "" });

  program.exitOverride((err) => {
    if (err.code === "commander.helpDisplayed" || err.code === "commander.version") {
      throw new ExitError(0);
    }
    if (err.code === "commander.help") {
      // No subcommand was given: print help to stdout and exit 0.
      process.stdout.write(program.helpInformation());
      throw new ExitError(0);
    }
    throw new UsageError(err.message.replace(/^error:\s*/, ""));
  });

  // ========== Health & Info ==========

  program
    .command("health")
    .description("Check Miniflux server health.")
    .action(async () => {
      const client = await getClient();
      const ok = await client.healthcheck();
      if (ok) {
        emit({ status: "healthy", url: client.config.url }, { json: jsonOut(), message: "✓ Miniflux is healthy" });
      } else {
        emit(
          { status: "unhealthy", url: client.config.url },
          { json: jsonOut(), message: "✗ Miniflux is not responding" },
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
    .option("--category <id>", "Filter by category ID.", intParser())
    .action(async (opts: { category?: number }) => {
      const json = jsonOut();
      const client = await getClient();
      const list = asArray(
        opts.category ? await client.getCategoryFeeds(opts.category) : await client.getFeeds(),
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
    .argument("<feed_id>", "Feed ID.", intParser())
    .action(async (feedId: number) => {
      const client = await getClient();
      emit(await client.getFeed(feedId), { json: jsonOut() });
    });

  feeds
    .command("add")
    .description("Subscribe to a new feed.")
    .argument("<url>", "Feed URL.")
    .option("--category <id>", "Category ID.", intParser())
    .option("--crawler", "Enable full-text crawler.")
    .option("--user-agent <agent>", "Custom user agent.")
    .action(async (url: string, opts: { category?: number; crawler?: boolean; userAgent?: string }) => {
      const client = await getClient();
      const feedOpts: { categoryId?: number; crawler?: boolean; userAgent?: string } = {};
      if (opts.category) feedOpts.categoryId = opts.category;
      if (opts.crawler) feedOpts.crawler = true;
      if (opts.userAgent) feedOpts.userAgent = opts.userAgent;
      const result = await client.createFeed(url, feedOpts);
      const feedId = (result as Record<string, unknown> | null | undefined)?.feed_id;
      emit(result, {
        json: jsonOut(),
        message: `✓ Created feed: ${feedId === undefined || feedId === null ? "unknown" : String(feedId)}`,
      });
    });

  feeds
    .command("update")
    .description("Update feed settings.")
    .argument("<feed_id>", "Feed ID.", intParser())
    .option("--title <title>", "New title.")
    .option("--category <id>", "New category ID.", intParser())
    .option("--crawler", "Enable crawler.")
    .option("--no-crawler", "Disable crawler.")
    .action(async (feedId: number, opts: { title?: string; category?: number; crawler?: boolean }) => {
      const client = await getClient();
      const fields: Record<string, unknown> = {};
      if (opts.title) fields.title = opts.title;
      if (opts.category) fields.category_id = opts.category;
      if (opts.crawler !== undefined) fields.crawler = opts.crawler;
      const result = await client.updateFeed(feedId, fields);
      emit(result, { json: jsonOut(), message: `✓ Updated feed ${feedId}` });
    });

  feeds
    .command("refresh")
    .description("Refresh feed(s).")
    .argument("[feed_id]", "Feed ID (optional).", intParser())
    .option("--all", "Refresh all feeds.")
    .option("--force", "Bypass HTTP cache and reprocess stored entries (Miniflux >= 2.3.5).")
    .action(async (feedId: number | undefined, opts: { all?: boolean; force?: boolean }) => {
      if (opts.all) {
        if (feedId !== undefined) throw new CliError("--all cannot be combined with a feed_id");
        if (opts.force) throw new CliError("--force is only supported for a single feed refresh");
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
        throw new CliError("Specify feed_id or use --all");
      }
    });

  feeds
    .command("delete")
    .description("Delete a feed.")
    .argument("<feed_id>", "Feed ID.", intParser())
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
    .argument("<feed_id>", "Feed ID.", intParser())
    .action(async (feedId: number) => {
      const client = await getClient();
      const result = await client.markFeedEntriesRead(feedId);
      emit(result, { json: jsonOut(), message: `✓ Marked all entries in feed ${feedId} as read` });
    });

  feeds
    .command("icon")
    .description("Get feed icon.")
    .argument("<feed_id>", "Feed ID.", intParser())
    .action(async (feedId: number) => {
      const client = await getClient();
      emit(await client.getFeedIcon(feedId), { json: jsonOut() });
    });

  // ========== Entries ==========

  const entries = program.command("entries").description("Read and manage articles.");

  entries
    .command("list")
    .description("List entries with filters.")
    .option("--status <status>", "Entry status filter (repeatable).", collectStatus, [])
    .option("--starred", "Filter starred entries.")
    .option("--feed <id>", "Filter by feed ID.", intParser())
    .option("--category <id>", "Filter by category ID.", intParser())
    .option("--search <query>", "Search query.")
    .option("--limit <n>", "Max results.", intParser(1), 50)
    .option("--offset <n>", "Offset for pagination.", intParser(0), 0)
    .option("--published-after <ts>", "Publication lower bound (Unix timestamp).", intParser(0))
    .option("--published-before <ts>", "Publication upper bound (Unix timestamp).", intParser(0))
    .option("--after-entry-id <id>", "Only entries above this ID.", intParser(0))
    .option("--before-entry-id <id>", "Only entries below this ID.", intParser(0))
    .option("--with-total", "JSON object with total, limit, offset and entries.")
    .option("--metadata-only", "Omit article body and attachments.")
    .addOption(
      new Option("--order <field>", "Sort field.")
        .choices(["id", "status", "published_at", "category_title", "category_id"])
        .default("published_at"),
    )
    .addOption(new Option("--direction <dir>", "Sort direction.").choices(["asc", "desc"]).default("desc"))
    .action(
      async (
        opts: {
          status?: string[];
          starred?: boolean;
          feed?: number;
          category?: number;
          search?: string;
          limit: number;
          offset: number;
          order: string;
          direction: string;
          publishedAfter?: number;
          publishedBefore?: number;
          afterEntryId?: number;
          beforeEntryId?: number;
          withTotal?: boolean;
          metadataOnly?: boolean;
        },
      ) => {
        const json = jsonOut();
        if (
          opts.publishedAfter !== undefined &&
          opts.publishedBefore !== undefined &&
          opts.publishedAfter >= opts.publishedBefore
        ) {
          throw new UsageError("--published-after must be earlier than --published-before");
        }
        if (
          opts.afterEntryId !== undefined &&
          opts.beforeEntryId !== undefined &&
          opts.afterEntryId >= opts.beforeEntryId
        ) {
          throw new UsageError("--after-entry-id must be below --before-entry-id");
        }
        const client = await getClient();
        const filters: Record<string, unknown> = {
          limit: opts.limit,
          offset: opts.offset,
          order: opts.order,
          direction: opts.direction,
          published_after: opts.publishedAfter ?? null,
          published_before: opts.publishedBefore ?? null,
          after_entry_id: opts.afterEntryId ?? null,
          before_entry_id: opts.beforeEntryId ?? null,
        };
        if (opts.status && opts.status.length > 0) filters.status = opts.status;
        if (opts.starred) filters.starred = true;
        if (opts.feed) filters.feed_id = opts.feed;
        if (opts.category) filters.category_id = opts.category;
        if (opts.search) filters.search = opts.search;

        const result = (await client.getEntries(filters)) as Record<string, unknown>;
        const rawEntries = asArray(result?.entries);
        const total = (result as Record<string, unknown> | null | undefined)?.total ?? 0;

        if (json) {
          let list = rawEntries;
          if (opts.metadataOnly) list = rawEntries.map(pickMetadataFields);
          const optimized = list.map((entry) => optimizeEntry(entry));
          emit(
            opts.withTotal ? { total, limit: opts.limit, offset: opts.offset, entries: optimized } : optimized,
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

  entries
    .command("get")
    .description("Get entry details.")
    .argument("<entry_id>", "Entry ID.", intParser())
    .option("--fetch-content", "Fetch original article content.")
    .action(async (entryId: number, opts: { fetchContent?: boolean }) => {
      const client = await getClient();
      const entry = (await client.getEntry(entryId)) as Record<string, unknown>;
      if (opts.fetchContent) {
        const content = (await client.fetchEntryContent(entryId)) as Record<string, unknown> | null;
        entry.original_content = content?.content ?? "";
      }
      emit(optimizeEntry(entry), { json: jsonOut() });
    });

  entries
    .command("ids")
    .description("Get entry IDs matching filters (Miniflux >= 2.3.2).")
    .option("--status <status>", "Entry status filter.", choiceParser(["read", "unread"]))
    .option("--starred", "Filter starred entries.")
    .option("--limit <n>", "Max results (up to 10000).", intParser())
    .option("--offset <n>", "Offset for pagination.", intParser())
    .action(async (opts: { status?: string; starred?: boolean; limit?: number; offset?: number }) => {
      const client = await getClient();
      const result = await client.getEntryIds({
        status: opts.status ?? undefined,
        starred: opts.starred ? true : undefined,
        offset: opts.offset ?? undefined,
        limit: opts.limit ?? undefined,
      });
      emit(result, { json: jsonOut() });
    });

  entries
    .command("mark")
    .description("Mark entries as read/unread/removed.")
    .argument("<entry_ids...>", "Entry IDs.")
    .requiredOption("--status <status>", "New status.", choiceParser(["read", "unread", "removed"]))
    .action(async (rawEntryIds: string[], opts: { status: string }) => {
      const entryIds = rawEntryIds.map((value) => {
        if (!/^-?\d+$/.test(value)) {
          throw new UsageError(`'${value}' is not a valid integer`);
        }
        return Number(value);
      });
      const client = await getClient();
      const result = await client.updateEntries(entryIds, opts.status);
      emit(result, { json: jsonOut(), message: `✓ Marked ${entryIds.length} entries as ${opts.status}` });
    });

  entries
    .command("star")
    .description("Toggle entry star/bookmark.")
    .argument("<entry_id>", "Entry ID.", intParser())
    .action(async (entryId: number) => {
      const client = await getClient();
      const result = await client.toggleBookmark(entryId);
      emit(result, { json: jsonOut(), message: `✓ Toggled bookmark for entry ${entryId}` });
    });

  entries
    .command("update")
    .description("Update entry title or content.")
    .argument("<entry_id>", "Entry ID.", intParser())
    .option("--title <title>", "New title.")
    .option("--content <content>", "New content.")
    .action(async (entryId: number, opts: { title?: string; content?: string }) => {
      const changes: { title?: string; content?: string } = {};
      if (opts.title !== undefined) changes.title = opts.title;
      if (opts.content !== undefined) changes.content = opts.content;
      if (changes.title === undefined && changes.content === undefined) {
        throw new CliError("Nothing to update: pass --title and/or --content");
      }
      const client = await getClient();
      const result = await client.updateEntry(entryId, changes);
      emit(result, { json: jsonOut(), message: `✓ Updated entry ${entryId}` });
    });

  entries
    .command("save")
    .description("Save entry to third-party integrations.")
    .argument("<entry_id>", "Entry ID.", intParser())
    .action(async (entryId: number) => {
      const client = await getClient();
      const result = await client.saveEntry(entryId);
      emit(result, { json: jsonOut(), message: `✓ Saved entry ${entryId}` });
    });

  // ========== Categories ==========

  const categories = program.command("categories").description("Manage feed categories.");

  categories
    .command("list")
    .description("List all categories.")
    .action(async () => {
      const json = jsonOut();
      const client = await getClient();
      const list = asArray(await client.getCategories());
      if (json) {
        emit(list, { json });
        return;
      }
      const rows = list.map((c) => [c.id ?? "", trunc(c.title, 40)]);
      emitTable(["ID", "Title"], rows, `Categories (${list.length})`, { json });
    });

  categories
    .command("create")
    .description("Create a new category.")
    .argument("<title>", "Category title.")
    .action(async (title: string) => {
      const client = await getClient();
      const result = await client.createCategory(title);
      emit(result, { json: jsonOut(), message: `✓ Created category: ${title}` });
    });

  categories
    .command("rename")
    .description("Rename a category.")
    .argument("<category_id>", "Category ID.", intParser())
    .argument("<title>", "New title.")
    .action(async (categoryId: number, title: string) => {
      const client = await getClient();
      const result = await client.updateCategory(categoryId, title);
      emit(result, { json: jsonOut(), message: `✓ Renamed category ${categoryId} to '${title}'` });
    });

  categories
    .command("delete")
    .description("Delete a category.")
    .argument("<category_id>", "Category ID.", intParser())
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
    .argument("<category_id>", "Category ID.", intParser())
    .action(async (categoryId: number) => {
      const client = await getClient();
      const result = await client.refreshCategory(categoryId);
      emit(result, { json: jsonOut(), message: `✓ Refreshed feeds in category ${categoryId}` });
    });

  categories
    .command("mark-read")
    .description("Mark all entries in category as read.")
    .argument("<category_id>", "Category ID.", intParser())
    .action(async (categoryId: number) => {
      const client = await getClient();
      const result = await client.markCategoryEntriesRead(categoryId);
      emit(result, { json: jsonOut(), message: `✓ Marked all entries in category ${categoryId} as read` });
    });

  // ========== Users ==========

  const users = program.command("users").description("User management (admin only).");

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
    .option("--admin", "Create as admin.")
    .action(async (username: string, password: string | undefined, opts: { admin?: boolean }) => {
      if (password === undefined) password = await promptNewPassword();
      const client = await getClient();
      const result = await client.createUser(username, password, Boolean(opts.admin));
      emit(result, { json: jsonOut(), message: `✓ Created user: ${username}` });
    });

  users
    .command("get")
    .description("Get user by numeric ID or username.")
    .argument("<user_id_or_username>", "User ID or username.")
    .action(async (idOrUsername: string) => {
      const client = await getClient();
      emit(await client.getUser(idOrUsername), { json: jsonOut() });
    });

  users
    .command("update")
    .description("Update user settings.")
    .argument("<user_id>", "User ID.", intParser())
    .option("--username <username>", "New username.")
    .option("--password <password>", "New password.")
    .option("--timezone <tz>", "New timezone.")
    .option("--language <lang>", "New language.")
    .option("--theme <theme>", "New theme.")
    .action(
      async (
        userId: number,
        opts: { username?: string; password?: string; timezone?: string; language?: string; theme?: string },
      ) => {
        const changes: Record<string, unknown> = {};
        for (const [key, value] of Object.entries({
          username: opts.username,
          password: opts.password,
          timezone: opts.timezone,
          language: opts.language,
          theme: opts.theme,
        })) {
          if (value !== undefined && value !== null) changes[key] = value;
        }
        if (Object.keys(changes).length === 0) throw new CliError("Nothing to update");
        const client = await getClient();
        const result = await client.updateUser(userId, changes);
        emit(result, { json: jsonOut(), message: `✓ Updated user ${userId}` });
      },
    );

  users
    .command("delete")
    .description("Delete a user.")
    .argument("<user_id>", "User ID.", intParser())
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
    .description("Mark all entries for user as read.")
    .argument("<user_id>", "User ID.", intParser())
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
    .action(async (url: string) => {
      const json = jsonOut();
      const client = await getClient();
      const list = asArray(await client.discover(url));
      if (json) {
        emit(list, { json });
        return;
      }
      const rows = list.map((f) => [trunc(f.title, 30), trunc(f.url, 50), f.type ?? ""]);
      emitTable(["Title", "URL", "Type"], rows, `Discovered feeds (${list.length})`, { json });
    });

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
      } else {
        // Legacy prints the raw OPML regardless of --json.
        process.stdout.write(opml + "\n");
      }
    });

  program
    .command("import")
    .description("Import feeds from OPML file.")
    .argument("<file>", "OPML file.")
    .action(async (file: string) => {
      try {
        await fs.access(file);
      } catch {
        throw new UsageError(`Path '${file}' does not exist`);
      }
      const opml = await fs.readFile(file, "utf-8");
      const client = await getClient();
      const result = await client.importOpml(opml);
      emit(result, { json: jsonOut(), message: `✓ Imported feeds from ${file}` });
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
    .argument("<icon_id>", "Icon ID.", intParser())
    .action(async (iconId: number) => {
      const client = await getClient();
      const icon = await client.getIcon(iconId);
      const mimeType = (icon as Record<string, unknown> | null | undefined)?.mime_type;
      emit(icon, {
        json: jsonOut(),
        message: `✓ Icon ${iconId}: ${mimeType === undefined ? "unknown" : String(mimeType)}`,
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
    .description("Save configuration to file.")
    .argument("<file>", "Config file path.")
    .action(async (file: string) => {
      const rootOpts = program.opts() as RootOpts;
      if (rootOpts.apiKey !== undefined) {
        throw new UsageError(
          "Use MINIFLUX_API_KEY from a credential provider; config save no longer stores keys",
        );
      }
      if (!rootOpts.url) {
        throw new UsageError("required option '--url <url>' not specified");
      }
      await saveConfig(file, rootOpts.url);
      emit({ path: file }, { json: jsonOut(), message: `✓ Configuration saved to ${file}` });
    });

  configCmd
    .command("set")
    .description("Set environment variables.")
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
      const client = await getClient();
      const list = asArray(await client.getApiKeys());
      const rows = list.map((k) => [
        k.id ?? "",
        trunc(k.description, 40) || "(none)",
        k.created_at ? trunc(k.created_at, 10) : "",
      ]);
      emitTable(["ID", "Description", "Created"], rows, `API Keys (${list.length})`, { json: jsonOut() });
    });

  apiKeys
    .command("create")
    .description("Create a new API key.")
    .option("--description <desc>", "Key description.", "")
    .action(async (opts: { description?: string }) => {
      const client = await getClient();
      const result = await client.createApiKey(opts.description ?? "");
      emit(result, {
        json: jsonOut(),
        message: "✓ Created API key (secret hidden; manage credentials in the Miniflux web UI)",
      });
    });

  apiKeys
    .command("delete")
    .description("Delete an API key.")
    .argument("<key_id>", "API key ID.", intParser())
    .action(async (keyId: number) => {
      const client = await getClient();
      const result = await client.deleteApiKey(keyId);
      emit(result, { json: jsonOut(), message: `✓ Deleted API key ${keyId}` });
    });

  // ========== Entry point ==========

  try {
    await program.parseAsync(argv, { from: "user" });
    return 0;
  } catch (err) {
    if (err instanceof ExitError) return err.code;
    const message = err instanceof Error ? err.message : String(err);
    return reportError(message, err instanceof UsageError);
  }
}
