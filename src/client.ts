/** Miniflux REST API client wrapper. */

import { setTimeout as delay } from "node:timers/promises";
import { REDACTED } from "./redact.js";
import { MinifluxAPIError } from "./errors.js";

export interface MinifluxClientConfig {
  url: string;
  apiKey: string;
  username?: string;
  password?: string;
  timeoutMs?: number;
  retries?: number;
}

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

const DEFAULT_TIMEOUT_MS = 30_000;
const HEALTH_TIMEOUT_MS = 5_000;

export interface HealthcheckResult {
  ok: boolean;
  statusCode?: number;
  reason: string;
}

interface RequestOptions {
  method: string;
  endpoint: string;
  params?: Record<string, unknown> | null;
  json?: unknown;
  rawBody?: string;
  contentType?: string;
  timeoutMs?: number;
  retryable?: boolean;
}

function describeNetworkError(err: unknown): string {
  if (!(err instanceof Error)) return String(err);
  const cause = (err as Error & { cause?: unknown }).cause;
  if (!cause) return err.message;
  if (cause instanceof AggregateError && cause.errors.length > 0) {
    const first = cause.errors[0];
    const detail = first instanceof Error ? first.message : String(first);
    return detail ? `${err.message}: ${detail}` : err.message;
  }
  if (cause instanceof Error && cause.message) {
    return `${err.message}: ${cause.message}`;
  }
  return err.message;
}

function paramToString(value: unknown): string {
  if (typeof value === "boolean") return value ? "true" : "false";
  return String(value);
}

/** Serialize query params: drop null/undefined and empty arrays; arrays repeat. */
function serializeParams(
  params?: Record<string, unknown> | null,
): string {
  if (!params) return "";
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value === null || value === undefined) continue;
    if (Array.isArray(value)) {
      if (value.length === 0) continue;
      for (const item of value) {
        search.append(key, paramToString(item));
      }
      continue;
    }
    search.append(key, paramToString(value));
  }
  const qs = search.toString();
  return qs ? `?${qs}` : "";
}

function truncate(s: string, n: number): string {
  const chars = [...s];
  return chars.length > n ? chars.slice(0, n).join("") : s;
}

const FEED_CAMEL_KEYS: Record<string, string> = {
  categoryId: "category_id",
  userAgent: "user_agent",
  proxyUrl: "proxy_url",
  fetchViaProxy: "fetch_via_proxy",
  allowSelfSignedCertificates: "allow_self_signed_certificates",
  disableHttp2: "disable_http2",
  ignoreHttpCache: "ignore_http_cache",
  noMediaPlayer: "no_media_player",
  hideGlobally: "hide_globally",
  ignoreEntryUpdates: "ignore_entry_updates",
  scraperRules: "scraper_rules",
  rewriteRules: "rewrite_rules",
  urlrewriteRules: "urlrewrite_rules",
  blocklistRules: "blocklist_rules",
  keeplistRules: "keeplist_rules",
  blockFilterEntryRules: "block_filter_entry_rules",
  keepFilterEntryRules: "keep_filter_entry_rules",
};

export class MinifluxClient {
  readonly config: MinifluxClientConfig;
  readonly headers: Record<string, string>;
  readonly baseUrl: string;
  private readonly fetchImpl: FetchLike;
  private readonly redactValues: string[];

  constructor(config: MinifluxClientConfig, opts?: { fetch?: FetchLike }) {
    this.config = config;
    this.headers = {};
    if (config.apiKey) {
      this.headers["X-Auth-Token"] = config.apiKey;
    } else if (config.username && config.password) {
      this.headers["Authorization"] =
        `Basic ${Buffer.from(`${config.username}:${config.password}`).toString("base64")}`;
    }
    this.baseUrl = config.url.replace(/\/+$/, "");
    this.fetchImpl = opts?.fetch ?? ((input, init) => fetch(input, init));
    this.redactValues = [config.apiKey, config.password].filter(
      (value): value is string => Boolean(value),
    );
  }

  private redact(text: string): string {
    let result = text;
    for (const secret of this.redactValues) {
      result = result.split(secret).join(REDACTED);
    }
    return result;
  }

  private async requestRaw(opts: RequestOptions): Promise<Response> {
    const url = `${this.baseUrl}${opts.endpoint}${serializeParams(opts.params)}`;
    const headers: Record<string, string> = { ...this.headers };
    if (opts.contentType) headers["Content-Type"] = opts.contentType;
    const init: RequestInit = {
      method: opts.method,
      headers,
      redirect: "manual",
    };
    if (opts.json !== undefined) {
      init.body = JSON.stringify(opts.json);
      headers["Content-Type"] = "application/json";
    } else if (opts.rawBody !== undefined) {
      init.body = opts.rawBody;
      if (opts.contentType) headers["Content-Type"] = opts.contentType;
    }

    const timeoutMs = opts.timeoutMs ?? this.config.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const isRetryable = opts.retryable ?? opts.method === "GET";
    const maxAttempts = isRetryable ? 1 + Math.max(0, this.config.retries ?? 0) : 1;

    for (let attempt = 1; ; attempt++) {
      const canRetry = attempt < maxAttempts;
      let res: Response;
      try {
        res = await this.fetchImpl(url, {
          ...init,
          signal: AbortSignal.timeout(timeoutMs),
        });
      } catch (e) {
        if (canRetry) {
          await delay(Math.min(1000, 100 * 2 ** (attempt - 1)));
          continue;
        }
        if (
          e instanceof Error &&
          (e.name === "TimeoutError" || e.name === "AbortError")
        ) {
          throw new Error(
            `Miniflux API request timed out after ${timeoutMs / 1000} seconds`,
          );
        }
        throw new Error(this.redact(describeNetworkError(e)));
      }

      const retryableStatus =
        res.status === 408 ||
        res.status === 429 ||
        (res.status >= 500 && res.status <= 599);
      if (canRetry && retryableStatus) {
        await res.arrayBuffer().catch(() => {});
        await delay(Math.min(1000, 100 * 2 ** (attempt - 1)));
        continue;
      }

      if (res.status >= 300 && res.status < 400) {
        throw new MinifluxAPIError(
          "Miniflux API redirect refused; configure the final server URL",
        );
      }

      if (res.status >= 400) {
        const text = await res.text();
        let msg: string;
        try {
          const parsed = JSON.parse(text) as Record<string, unknown> | null;
          if (
            parsed !== null &&
            typeof parsed === "object" &&
            "error_message" in parsed
          ) {
            msg = String(parsed.error_message);
          } else {
            msg = text;
          }
        } catch {
          msg = text || `HTTP ${res.status}`;
        }
        throw new MinifluxAPIError(
          `Miniflux API HTTP ${res.status}: ${truncate(this.redact(msg), 300)}`,
        );
      }

      return res;
    }
  }

  private async request(opts: RequestOptions): Promise<unknown> {
    const res = await this.requestRaw(opts);
    if (res.status === 204) return { status: "success" };
    const text = await res.text();
    if (!text) return {};
    try {
      return JSON.parse(text) as unknown;
    } catch {
      throw new MinifluxAPIError(
        `Miniflux API returned invalid JSON (HTTP ${res.status}): ${truncate(this.redact(text), 300)}`,
      );
    }
  }

  // ========== Health & Version ==========

  async healthcheck(): Promise<HealthcheckResult> {
    try {
      const res = await this.fetchImpl(`${this.baseUrl}/healthcheck`, {
        method: "GET",
        headers: {},
        redirect: "manual",
        signal: AbortSignal.timeout(this.config.timeoutMs ?? HEALTH_TIMEOUT_MS),
      });
      if (res.status >= 300 && res.status < 400) {
        return {
          ok: false,
          statusCode: res.status,
          reason: "HTTP redirect refused",
        };
      }
      const text = await res.text();
      if (res.status !== 200) {
        return {
          ok: false,
          statusCode: res.status,
          reason: `HTTP ${res.status}`,
        };
      }
      if (text.trim() !== "OK") {
        return {
          ok: false,
          statusCode: 200,
          reason: "unexpected healthcheck body",
        };
      }
      return { ok: true, statusCode: 200, reason: "ok" };
    } catch (e) {
      if (
        e instanceof Error &&
        (e.name === "TimeoutError" || e.name === "AbortError")
      ) {
        const timeoutMs = this.config.timeoutMs ?? HEALTH_TIMEOUT_MS;
        return {
          ok: false,
          reason: `timed out after ${timeoutMs / 1000} seconds`,
        };
      }
      return { ok: false, reason: this.redact(describeNetworkError(e)) };
    }
  }

  getVersion(): Promise<Record<string, unknown>> {
    return this.request({ method: "GET", endpoint: "/v1/version" }) as Promise<
      Record<string, unknown>
    >;
  }

  me(): Promise<Record<string, unknown>> {
    return this.request({ method: "GET", endpoint: "/v1/me" }) as Promise<
      Record<string, unknown>
    >;
  }

  getIntegrationsStatus(): Promise<Record<string, unknown>> {
    return this.request({
      method: "GET",
      endpoint: "/v1/integrations/status",
    }) as Promise<Record<string, unknown>>;
  }

  // ========== Feeds ==========

  getFeeds(): Promise<unknown[]> {
    return this.request({ method: "GET", endpoint: "/v1/feeds" }) as Promise<
      unknown[]
    >;
  }

  getFeed(id: number): Promise<Record<string, unknown>> {
    return this.request({
      method: "GET",
      endpoint: `/v1/feeds/${id}`,
    }) as Promise<Record<string, unknown>>;
  }

  getFeedIcon(id: number): Promise<Record<string, unknown>> {
    return this.request({
      method: "GET",
      endpoint: `/v1/feeds/${id}/icon`,
    }) as Promise<Record<string, unknown>>;
  }

  getIcon(id: number): Promise<Record<string, unknown>> {
    return this.request({
      method: "GET",
      endpoint: `/v1/icons/${id}`,
    }) as Promise<Record<string, unknown>>;
  }

  createFeed(
    feedUrl: string,
    fields?: Record<string, unknown> | null,
  ): Promise<Record<string, unknown>> {
    const data: Record<string, unknown> = { feed_url: feedUrl };
    if (fields) {
      for (const [key, value] of Object.entries(fields)) {
        if (value === undefined) continue;
        data[FEED_CAMEL_KEYS[key] ?? key] = value;
      }
    }
    return this.request({
      method: "POST",
      endpoint: "/v1/feeds",
      json: data,
    }) as Promise<Record<string, unknown>>;
  }

  updateFeed(
    feedId: number,
    fields: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    return this.request({
      method: "PUT",
      endpoint: `/v1/feeds/${feedId}`,
      json: fields,
    }) as Promise<Record<string, unknown>>;
  }

  refreshFeed(feedId: number, force = false): Promise<Record<string, unknown>> {
    return this.request({
      method: "PUT",
      endpoint: `/v1/feeds/${feedId}/refresh`,
      params: force ? { force: "true" } : null,
    }) as Promise<Record<string, unknown>>;
  }

  refreshAllFeeds(): Promise<Record<string, unknown>> {
    return this.request({
      method: "PUT",
      endpoint: "/v1/feeds/refresh",
    }) as Promise<Record<string, unknown>>;
  }

  deleteFeed(id: number): Promise<Record<string, unknown>> {
    return this.request({
      method: "DELETE",
      endpoint: `/v1/feeds/${id}`,
    }) as Promise<Record<string, unknown>>;
  }

  markFeedEntriesRead(feedId: number): Promise<Record<string, unknown>> {
    return this.request({
      method: "PUT",
      endpoint: `/v1/feeds/${feedId}/mark-all-as-read`,
    }) as Promise<Record<string, unknown>>;
  }

  getCategoryFeeds(id: number): Promise<unknown[]> {
    return this.request({
      method: "GET",
      endpoint: `/v1/categories/${id}/feeds`,
    }) as Promise<unknown[]>;
  }

  getCategoryEntry(
    categoryId: number,
    entryId: number,
  ): Promise<Record<string, unknown>> {
    return this.request({
      method: "GET",
      endpoint: `/v1/categories/${categoryId}/entries/${entryId}`,
    }) as Promise<Record<string, unknown>>;
  }

  importFeedEntry(
    feedId: number,
    fields: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    return this.request({
      method: "POST",
      endpoint: `/v1/feeds/${feedId}/entries/import`,
      json: fields,
    }) as Promise<Record<string, unknown>>;
  }

  // ========== Entries ==========

  getEntries(
    filters: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    return this.request({
      method: "GET",
      endpoint: "/v1/entries",
      params: filters,
    }) as Promise<Record<string, unknown>>;
  }

  getEntry(id: number): Promise<Record<string, unknown>> {
    return this.request({
      method: "GET",
      endpoint: `/v1/entries/${id}`,
    }) as Promise<Record<string, unknown>>;
  }

  getFeedEntry(
    feedId: number,
    entryId: number,
  ): Promise<Record<string, unknown>> {
    return this.request({
      method: "GET",
      endpoint: `/v1/feeds/${feedId}/entries/${entryId}`,
    }) as Promise<Record<string, unknown>>;
  }

  async updateEntry(
    id: number,
    changes: { title?: string; content?: string },
  ): Promise<Record<string, unknown>> {
    const data: Record<string, string> = {};
    if (changes.title != null) data["title"] = changes.title;
    if (changes.content != null) data["content"] = changes.content;
    if (Object.keys(data).length === 0) {
      throw new Error("Nothing to update: pass --title and/or --content");
    }
    return this.request({
      method: "PUT",
      endpoint: `/v1/entries/${id}`,
      json: data,
    }) as Promise<Record<string, unknown>>;
  }

  getEntryIds(
    filters: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    return this.request({
      method: "GET",
      endpoint: "/v1/entries/ids",
      params: filters,
    }) as Promise<Record<string, unknown>>;
  }

  async updateEntries(
    entryIds: number[],
    changes: string | { status?: string | null; starred?: boolean | null },
  ): Promise<Record<string, unknown>> {
    const data: Record<string, unknown> = { entry_ids: entryIds };
    if (typeof changes === "string") {
      data["status"] = changes;
    } else {
      if (changes.status != null) data["status"] = changes.status;
      if (changes.starred != null) data["starred"] = changes.starred;
    }
    if (data["status"] === undefined && data["starred"] === undefined) {
      throw new Error("Nothing to update: pass status and/or starred");
    }
    return this.request({
      method: "PUT",
      endpoint: "/v1/entries",
      json: data,
    }) as Promise<Record<string, unknown>>;
  }

  toggleBookmark(id: number): Promise<Record<string, unknown>> {
    return this.request({
      method: "PUT",
      endpoint: `/v1/entries/${id}/bookmark`,
    }) as Promise<Record<string, unknown>>;
  }

  fetchEntryContent(
    id: number,
    updateContent = false,
  ): Promise<Record<string, unknown>> {
    return this.request({
      method: "GET",
      endpoint: `/v1/entries/${id}/fetch-content`,
      params: { update_content: updateContent ? "true" : "false" },
      retryable: !updateContent,
    }) as Promise<Record<string, unknown>>;
  }

  saveEntry(id: number): Promise<Record<string, unknown>> {
    return this.request({
      method: "POST",
      endpoint: `/v1/entries/${id}/save`,
    }) as Promise<Record<string, unknown>>;
  }

  shareEntry(id: number): Promise<Record<string, unknown>> {
    return this.request({
      method: "POST",
      endpoint: `/v1/entries/${id}/share`,
    }) as Promise<Record<string, unknown>>;
  }

  unshareEntry(id: number): Promise<Record<string, unknown>> {
    return this.request({
      method: "DELETE",
      endpoint: `/v1/entries/${id}/share`,
    }) as Promise<Record<string, unknown>>;
  }

  // ========== Categories ==========

  getCategories(opts?: { counts?: boolean }): Promise<unknown[]> {
    return this.request({
      method: "GET",
      endpoint: "/v1/categories",
      params: opts?.counts ? { counts: "true" } : null,
    }) as Promise<unknown[]>;
  }

  createCategory(
    title: string,
    opts?: { hideGlobally?: boolean } | Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const data: Record<string, unknown> = { title };
    if (opts && "hideGlobally" in opts && opts.hideGlobally !== undefined) {
      data["hide_globally"] = opts.hideGlobally;
    } else if (opts && "hide_globally" in opts && opts.hide_globally !== undefined) {
      data["hide_globally"] = opts.hide_globally;
    }
    return this.request({
      method: "POST",
      endpoint: "/v1/categories",
      json: data,
    }) as Promise<Record<string, unknown>>;
  }

  updateCategory(
    id: number,
    fields: string | Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const json = typeof fields === "string" ? { title: fields } : fields;
    return this.request({
      method: "PUT",
      endpoint: `/v1/categories/${id}`,
      json,
    }) as Promise<Record<string, unknown>>;
  }

  deleteCategory(id: number): Promise<Record<string, unknown>> {
    return this.request({
      method: "DELETE",
      endpoint: `/v1/categories/${id}`,
    }) as Promise<Record<string, unknown>>;
  }

  refreshCategory(id: number): Promise<Record<string, unknown>> {
    return this.request({
      method: "PUT",
      endpoint: `/v1/categories/${id}/refresh`,
    }) as Promise<Record<string, unknown>>;
  }

  markCategoryEntriesRead(id: number): Promise<Record<string, unknown>> {
    return this.request({
      method: "PUT",
      endpoint: `/v1/categories/${id}/mark-all-as-read`,
    }) as Promise<Record<string, unknown>>;
  }

  // ========== Users ==========

  getUsers(): Promise<unknown[]> {
    return this.request({ method: "GET", endpoint: "/v1/users" }) as Promise<
      unknown[]
    >;
  }

  async getUser(idOrUsername: number | string): Promise<Record<string, unknown>> {
    const lookup = String(idOrUsername).replace(/^\/+|\/+$/g, "");
    if (!lookup) {
      throw new Error("User ID or username must not be empty");
    }
    return this.request({
      method: "GET",
      endpoint: `/v1/users/${encodeURIComponent(lookup)}`,
    }) as Promise<Record<string, unknown>>;
  }

  createUser(
    username: string,
    password: string,
    isAdmin = false,
    opts?: { googleId?: string; openidConnectId?: string },
  ): Promise<Record<string, unknown>> {
    const data: Record<string, unknown> = {
      username,
      password,
      is_admin: isAdmin,
    };
    if (opts?.googleId !== undefined) data["google_id"] = opts.googleId;
    if (opts?.openidConnectId !== undefined) {
      data["openid_connect_id"] = opts.openidConnectId;
    }
    return this.request({
      method: "POST",
      endpoint: "/v1/users",
      json: data,
    }) as Promise<Record<string, unknown>>;
  }

  updateUser(
    id: number,
    changes: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    return this.request({
      method: "PUT",
      endpoint: `/v1/users/${id}`,
      json: changes,
    }) as Promise<Record<string, unknown>>;
  }

  deleteUser(id: number): Promise<Record<string, unknown>> {
    return this.request({
      method: "DELETE",
      endpoint: `/v1/users/${id}`,
    }) as Promise<Record<string, unknown>>;
  }

  markUserEntriesRead(id: number): Promise<Record<string, unknown>> {
    return this.request({
      method: "PUT",
      endpoint: `/v1/users/${id}/mark-all-as-read`,
    }) as Promise<Record<string, unknown>>;
  }

  // ========== OPML Import/Export ==========

  async exportOpml(): Promise<string> {
    const res = await this.requestRaw({
      method: "GET",
      endpoint: "/v1/export",
    });
    return res.text();
  }

  importOpml(opmlContent: string): Promise<Record<string, unknown>> {
    return this.request({
      method: "POST",
      endpoint: "/v1/import",
      rawBody: opmlContent,
      contentType: "application/xml",
    }) as Promise<Record<string, unknown>>;
  }

  // ========== API Keys ==========

  getApiKeys(): Promise<unknown[]> {
    return this.request({
      method: "GET",
      endpoint: "/v1/api-keys",
    }) as Promise<unknown[]>;
  }

  createApiKey(description = ""): Promise<Record<string, unknown>> {
    return this.request({
      method: "POST",
      endpoint: "/v1/api-keys",
      json: { description },
    }) as Promise<Record<string, unknown>>;
  }

  deleteApiKey(id: number): Promise<Record<string, unknown>> {
    return this.request({
      method: "DELETE",
      endpoint: `/v1/api-keys/${id}`,
    }) as Promise<Record<string, unknown>>;
  }

  // ========== Counters ==========

  getCounters(): Promise<Record<string, unknown>> {
    return this.request({
      method: "GET",
      endpoint: "/v1/feeds/counters",
    }) as Promise<Record<string, unknown>>;
  }

  // ========== Discover ==========

  discover(
    url: string,
    fields?: Record<string, unknown> | null,
  ): Promise<unknown[]> {
    const data: Record<string, unknown> = { url };
    if (fields) {
      for (const [key, value] of Object.entries(fields)) {
        if (value !== undefined) data[FEED_CAMEL_KEYS[key] ?? key] = value;
      }
    }
    return this.request({
      method: "POST",
      endpoint: "/v1/discover",
      json: data,
    }) as Promise<unknown[]>;
  }

  // ========== History ==========

  flushHistory(): Promise<Record<string, unknown>> {
    return this.request({
      method: "PUT",
      endpoint: "/v1/flush-history",
    }) as Promise<Record<string, unknown>>;
  }

  // ========== Enclosures ==========

  getEnclosure(id: number): Promise<Record<string, unknown>> {
    return this.request({
      method: "GET",
      endpoint: `/v1/enclosures/${id}`,
    }) as Promise<Record<string, unknown>>;
  }

  updateEnclosure(
    id: number,
    mediaProgression?: number | null,
  ): Promise<Record<string, unknown>> {
    const data: Record<string, unknown> = {};
    if (mediaProgression != null) {
      data["media_progression"] = mediaProgression;
    }
    return this.request({
      method: "PUT",
      endpoint: `/v1/enclosures/${id}`,
      json: data,
    }) as Promise<Record<string, unknown>>;
  }
}
