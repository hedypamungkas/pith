import { guardedFetch } from "../fetch/guardedFetch.js";
import { USER_AGENT } from "../fetch/userAgent.js";

const TIMEOUT_MS = 10_000;
const MAX_REDIRECTS = 5;

/**
 * GET a crawl support file, such as a sitemap. Every hop goes through
 * guardedFetch, and at most `maxBytes` of the decoded body are kept; the rest is
 * not downloaded. With `onlyHost`, a redirect to another host is not followed.
 * Returns null on any failure, because these files are optional.
 */
export async function fetchBounded(
  url: string,
  maxBytes: number,
  onlyHost?: string,
): Promise<{ body: Buffer; finalUrl: string } | null> {
  const signal = AbortSignal.timeout(TIMEOUT_MS);
  try {
    let current = new URL(url);
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      if (onlyHost && current.host !== onlyHost) return null;
      const response = await guardedFetch(current, {
        signal,
        headers: { "User-Agent": USER_AGENT },
      });
      const location = response.headers.get("location");
      if (response.status >= 300 && response.status < 400 && location) {
        await response.body?.cancel();
        current = new URL(location, current);
        continue;
      }
      if (!response.ok || !response.body) {
        await response.body?.cancel();
        return null;
      }
      const chunks: Uint8Array[] = [];
      let size = 0;
      // Leaving the loop early cancels the stream, which stops the download.
      for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
        chunks.push(chunk);
        size += chunk.length;
        if (size >= maxBytes) break;
      }
      return { body: Buffer.concat(chunks).subarray(0, maxBytes), finalUrl: current.href };
    }
    return null;
  } catch {
    return null;
  }
}
