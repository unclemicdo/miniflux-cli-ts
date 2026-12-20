/** Recursive secret redaction helpers. */

export const REDACTED = "[REDACTED]";

const SECRET_KEYS: Record<string, true> = {
  password: true,
  api_key: true,
  token: true,
  cookie: true,
  apprise_service_urls: true,
  webhook_url: true,
};

const FEED_CREDENTIAL_OBJECT_KEYS: Record<string, true> = {
  feed_url: true,
  site_url: true,
  crawler: true,
  parsing_error_count: true,
};

function isSecretKey(key: string): boolean {
  const lower = key.toLowerCase();
  return SECRET_KEYS[lower] === true || lower.endsWith("_token");
}

function isFeedCredentialObject(record: Record<string, unknown>): boolean {
  return Object.keys(record).some(
    (key) => FEED_CREDENTIAL_OBJECT_KEYS[key.toLowerCase()] === true,
  );
}

/** Strip userinfo from proxy URLs so `user:pass@host` never leaves the process. */
export function redactProxyUrl(value: string): string {
  try {
    const parsed = new URL(value);
    if (!parsed.username && !parsed.password) return value;
    if (parsed.username) parsed.username = "REDACTED";
    if (parsed.password) parsed.password = "REDACTED";
    return parsed.toString();
  } catch {
    return value.replace(/\/\/([^/?#\s]+)@/u, "//REDACTED@");
  }
}

/** Recursively redact secret-keyed values in dicts/arrays (case-insensitive). */
export function redactSecrets(data: unknown): unknown {
  if (Array.isArray(data)) {
    return data.map((value) => redactSecrets(value));
  }
  if (data !== null && typeof data === "object") {
    const source = data as Record<string, unknown>;
    const feedCredentials = isFeedCredentialObject(source);
    const result: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(source)) {
      const lower = key.toLowerCase();
      if (isSecretKey(key) || (feedCredentials && lower === "username")) {
        result[key] = REDACTED;
      } else if (lower === "proxy_url" && typeof value === "string") {
        result[key] = redactProxyUrl(value);
      } else {
        result[key] = redactSecrets(value);
      }
    }
    return result;
  }
  return data;
}

/** Replace every occurrence of each secret in `text` with [REDACTED]. */
export function redactText(
  text: string,
  secrets: Array<string | null | undefined>,
): string {
  let result = text;
  for (const secret of secrets) {
    if (secret) {
      result = result.split(secret).join(REDACTED);
    }
  }
  return result;
}
