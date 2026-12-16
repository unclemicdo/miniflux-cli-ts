/** HTML -> Markdown conversion and entry output optimization. */

import { NodeHtmlMarkdown } from "node-html-markdown";

export function htmlToMarkdown(html: string): string {
  return NodeHtmlMarkdown.translate(html).trim();
}

export function slimFeed(feed: Record<string, unknown>): {
  id: unknown;
  title: unknown;
} {
  return {
    id: feed.id ?? null,
    title: feed.title ?? null,
  };
}

export interface OptimizeEntryOptions {
  markdown?: boolean;
  fullFeed?: boolean;
}

export function optimizeEntry<T extends Record<string, unknown>>(
  entry: T,
  opts: OptimizeEntryOptions = {},
): T {
  const result: Record<string, unknown> = { ...entry };
  if (opts.markdown !== false) {
    const content = result["content"];
    if (typeof content === "string" && content) {
      result["content"] = htmlToMarkdown(content);
    }
    const originalContent = result["original_content"];
    if (typeof originalContent === "string" && originalContent) {
      result["original_content"] = htmlToMarkdown(originalContent);
    }
  }
  const feed = result["feed"];
  if (
    opts.fullFeed !== true &&
    feed !== null &&
    typeof feed === "object" &&
    !Array.isArray(feed)
  ) {
    result["feed"] = slimFeed(feed as Record<string, unknown>);
  }
  return result as T;
}
