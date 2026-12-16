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

function isSecretKey(key: string): boolean {
  const lower = key.toLowerCase();
  return SECRET_KEYS[lower] === true || lower.endsWith("_token");
}

/** Recursively redact secret-keyed values in dicts/arrays (case-insensitive). */
export function redactSecrets(data: unknown): unknown {
  if (Array.isArray(data)) {
    return data.map((value) => redactSecrets(value));
  }
  if (data !== null && typeof data === "object") {
    const source = data as Record<string, unknown>;
    const result: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(source)) {
      result[key] = isSecretKey(key) ? REDACTED : redactSecrets(value);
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
