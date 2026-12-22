import { JSDOM } from "jsdom";
import { minimatch } from "minimatch";

export interface LinkExtractionOptions {
  sameDomainOnly: boolean;
  includePatterns?: string[];
  excludePatterns?: string[];
}

/** Resolve `href` against `baseUrl` and drop its fragment. Null when it is not a
 *  web page URL within the crawl's bounds. */
export function resolveInBounds(
  href: string,
  baseUrl: string,
  options: LinkExtractionOptions,
): string | null {
  let resolved: URL;
  try {
    resolved = new URL(href, baseUrl);
  } catch {
    return null;
  }

  if (resolved.protocol !== "http:" && resolved.protocol !== "https:") return null;
  if (options.sameDomainOnly && resolved.hostname !== new URL(baseUrl).hostname) return null;

  const path = resolved.pathname;
  if (
    options.includePatterns?.length &&
    !options.includePatterns.some((pattern) => minimatch(path, pattern))
  ) {
    return null;
  }
  if (options.excludePatterns?.some((pattern) => minimatch(path, pattern))) return null;

  resolved.hash = "";
  return resolved.toString();
}

/**
 * Extracts absolute, deduped, in-bounds outbound links from a fetched page's
 * HTML. Fragment-only differences are collapsed (the same page shouldn't be
 * queued twice just because two links point at different anchors on it).
 */
export function extractLinks(
  html: string,
  baseUrl: string,
  options: LinkExtractionOptions,
): string[] {
  const dom = new JSDOM(html, { url: baseUrl });
  const links = new Set<string>();

  dom.window.document.querySelectorAll("a[href]").forEach((anchor) => {
    const href = anchor.getAttribute("href");
    const link = href ? resolveInBounds(href, baseUrl, options) : null;
    if (link) links.add(link);
  });

  return [...links];
}
