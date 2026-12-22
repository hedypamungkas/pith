import { Readable } from "node:stream";
import { createGunzip } from "node:zlib";
import { fetchBounded } from "./boundedFetch.js";

const MAX_FILES = 10;
const MAX_BYTES_PER_FILE = 5 * 1024 * 1024; // compressed, and again once unpacked

/** Unpack at most the size limit. Whatever was unpacked before an error (such as
 *  input cut off by the download limit) is still used. */
async function gunzipBounded(body: Buffer): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  const gunzip = createGunzip();
  const source = Readable.from([body]);
  source.pipe(gunzip);
  try {
    for await (const chunk of gunzip as AsyncIterable<Buffer>) {
      chunks.push(chunk);
      size += chunk.length;
      if (size >= MAX_BYTES_PER_FILE) break;
    }
  } catch {
    /* keep what was unpacked */
  }
  source.destroy();
  return Buffer.concat(chunks).subarray(0, MAX_BYTES_PER_FILE);
}

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };

/** The `<loc>` values of a sitemap or sitemap index. A plain scan rather than an
 *  XML parser: it takes linear time on any input and copes with cut-off files. */
export function* sitemapLocations(xml: string): Generator<string> {
  let from = 0;
  for (;;) {
    const open = xml.indexOf("<loc>", from);
    if (open < 0) return;
    const close = xml.indexOf("</loc>", open);
    if (close < 0) return;
    from = close + 6;
    yield xml
      .slice(open + 5, close)
      .trim()
      .replace(/^<!\[CDATA\[(.*)\]\]>$/s, "$1")
      .replace(/&(amp|lt|gt|quot|apos);/g, (_match, name: string) => ENTITIES[name]!)
      .trim();
  }
}

/**
 * Collect page URLs from a site's sitemaps, following sitemap indexes. Reads at
 * most 10 files of 5 MiB each and stops at `limit` pages. Missing or broken
 * sitemaps give an empty list; this never rejects.
 *
 * `accept` returns the normalized URL of a page that is in the crawl's bounds, or
 * null for one that is not.
 */
export async function collectSitemapUrls(
  sitemaps: string[],
  limit: number,
  accept: (url: string) => string | null,
): Promise<string[]> {
  const files = [...new Set(sitemaps)];
  const pages = new Set<string>();
  for (let i = 0; i < Math.min(files.length, MAX_FILES) && pages.size < limit; i++) {
    let body = await fetchBounded(files[i]!, MAX_BYTES_PER_FILE);
    if (!body) continue;
    if (body[0] === 0x1f && body[1] === 0x8b) body = await gunzipBounded(body);
    const xml = body.toString("utf8");
    const isIndex = xml.includes("<sitemapindex");
    for (const location of sitemapLocations(xml)) {
      if (isIndex) {
        if (files.length >= MAX_FILES) break;
        if (!files.includes(location)) files.push(location);
      } else {
        const url = accept(location);
        if (url) pages.add(url);
        if (pages.size >= limit) break;
      }
    }
  }
  return [...pages];
}
