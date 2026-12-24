import { JSDOM } from "jsdom";
import { Minimatch } from "minimatch";

export interface LinkExtractionOptions {
  sameDomainOnly: boolean;
  includePatterns?: string[];
  excludePatterns?: string[];
}

type PathFilter = (path: string) => boolean;

/** Compile the patterns once, so a page with many links does not repeat the work. */
export function compilePathFilter(options: LinkExtractionOptions): PathFilter {
  const include = options.includePatterns?.map((pattern) => new Minimatch(pattern)) ?? [];
  const exclude = options.excludePatterns?.map((pattern) => new Minimatch(pattern)) ?? [];
  return (path) =>
    (include.length === 0 || include.some((m) => m.match(path))) &&
    !exclude.some((m) => m.match(path));
}

/** Resolve `href` against `baseUrl` and drop its fragment. Null when it is not a
 *  web page URL within the crawl's bounds. */
export function resolveInBounds(
  href: string,
  baseUrl: string,
  options: LinkExtractionOptions,
  allowsPath: PathFilter = compilePathFilter(options),
): string | null {
  let resolved: URL;
  try {
    resolved = new URL(href, baseUrl);
  } catch {
    return null;
  }

  if (resolved.protocol !== "http:" && resolved.protocol !== "https:") return null;
  if (options.sameDomainOnly && resolved.hostname !== new URL(baseUrl).hostname) return null;

  if (!allowsPath(resolved.pathname)) return null;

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
  const allowsPath = compilePathFilter(options);

  dom.window.document.querySelectorAll("a[href]").forEach((anchor) => {
    const href = anchor.getAttribute("href");
    const link = href ? resolveInBounds(href, baseUrl, options, allowsPath) : null;
    if (link) links.add(link);
  });

  return [...links];
}
