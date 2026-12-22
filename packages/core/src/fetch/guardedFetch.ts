import http from "node:http";
import https from "node:https";
import { pipeline, Readable } from "node:stream";
import type { ReadableStream } from "node:stream/web";
import zlib from "node:zlib";
import { createPinnedLookup, resolvePublicAddresses } from "./pinnedEgress.js";
import { assertAllowedScheme } from "./ssrfGuard.js";

export interface GuardedFetchOptions {
  signal: AbortSignal;
  headers: Record<string, string>;
}

const NULL_BODY_STATUSES = new Set([204, 205, 304]);

function decoderFor(encoding: string | undefined) {
  switch (encoding?.trim().toLowerCase()) {
    case "gzip":
    case "x-gzip":
      return zlib.createGunzip();
    case "deflate":
      return zlib.createInflate();
    case "br":
      return zlib.createBrotliDecompress();
    default:
      return null;
  }
}

function toResponse(message: http.IncomingMessage): Response {
  const headers = new Headers();
  for (let i = 0; i < message.rawHeaders.length; i += 2) {
    headers.append(message.rawHeaders[i] as string, message.rawHeaders[i + 1] as string);
  }
  const status = message.statusCode ?? 0;
  if (NULL_BODY_STATUSES.has(status)) {
    message.resume();
    return new Response(null, { status, headers });
  }
  const decoder = decoderFor(message.headers["content-encoding"]);
  // pipeline forwards errors/aborts to the decoder; the body reader sees them.
  const body: Readable = decoder ? pipeline(message, decoder, () => {}) : message;
  return new Response(Readable.toWeb(body) as ReadableStream as BodyInit, {
    status,
    headers,
  });
}

/**
 * A single GET that connects only to an address the SSRF guard validated.
 * Global `fetch` resolves DNS on its own after any check we make, so it cannot
 * give that guarantee. Redirects are returned, never followed: the caller must
 * call this again for each hop.
 */
export async function guardedFetch(
  url: URL,
  { signal, headers }: GuardedFetchOptions,
): Promise<Response> {
  assertAllowedScheme(url);
  if (url.username || url.password) {
    throw new TypeError("URLs with embedded credentials are not supported");
  }
  const addresses = await resolvePublicAddresses(url.hostname);
  const { request } = url.protocol === "https:" ? https : http;

  return new Promise<Response>((resolve, reject) => {
    const req = request(
      url,
      {
        signal,
        // Never share a pooled socket with connections opened outside the guard.
        agent: false,
        lookup: createPinnedLookup(addresses),
        headers: { "Accept-Encoding": "gzip, br", ...headers },
      },
      (message) => {
        try {
          resolve(toResponse(message));
        } catch (err) {
          message.destroy();
          reject(err);
        }
      },
    );
    req.on("error", reject);
    req.end();
  });
}
