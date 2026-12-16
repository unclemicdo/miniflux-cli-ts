/** Recursive secret redaction helpers. */

export const REDACTED = "[REDACTED]";

const SECRET_KEYS = new Set([
  "password",
  "api_key",
  "token",
  "cookie",
  "apprise_service_urls",
]);

/** Recursively redact secret-keyed values in dicts/arrays (case-insensitive). */
export function redactSecrets(data: unknown): unknown {
  if (Array.isArray(data)) {
    return data.map((value) => redactSecrets(value));
  }
  if (data !== null && typeof data === "object") {
    const source = data as Record<string, unknown>;
    const result: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(source)) {
      result[key] = SECRET_KEYS.has(key.toLowerCase())
        ? REDACTED
        : redactSecrets(value);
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
