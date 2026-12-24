import { createHash, timingSafeEqual } from "node:crypto";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { Engine } from "../engine.js";
import {
  handleScrapeRequest,
  handleExtractRequest,
  handleSearchRequest,
  handleCrawlRequest,
  handleGetCrawlStatus,
  handleGetCrawlResults,
  type HandlerResult,
} from "../handlers/index.js";
import { crawlSlotsFor } from "../handlers/crawl.js";

export { DEFAULT_MAX_CONCURRENT_CRAWLS } from "../handlers/crawl.js";

/** Decides whether a request's token is valid. */
export type TokenVerifier = (token: string) => boolean | Promise<boolean>;

export interface HttpServerOptions {
  engine: Engine;
  /** Require a token on every route except `/health`, sent as
   *  `Authorization: Bearer <token>` or `x-api-key: <token>`. Pass the shared
   *  token itself, or a function that checks it. Omit for no authentication (the
   *  default). An empty or undefined value throws, so an unset environment
   *  variable cannot leave the server open. */
  auth?: string | TokenVerifier;
  /** How many crawls may run at once; more are refused with 429. Crawls started by
   *  an MCP server on the same engine count too. Default {@link DEFAULT_MAX_CONCURRENT_CRAWLS}.
   *  Pass `Infinity` for no limit. */
  maxConcurrentCrawls?: number;
  /** Called with the original error when a reply hides its details, so you can log
   *  it. `requestId` matches the reply, on the routes that return one. Storage errors
   *  on the crawl results route are not passed on. */
  onError?: (error: unknown, context: { code: string; requestId?: string }) => void;
}

const digest = (value: string): Buffer => createHash("sha256").update(value).digest();

function tokenVerifier(auth: string | TokenVerifier | undefined): TokenVerifier {
  if (typeof auth === "function") return auth;
  if (!auth) {
    throw new Error("createServer: `auth` is empty. Omit it to run without authentication.");
  }
  const expected = digest(auth);
  return (token) => timingSafeEqual(digest(token), expected);
}

function requestToken(req: FastifyRequest): string | undefined {
  const bearer = /^Bearer +(\S+) *$/i.exec(req.headers.authorization ?? "")?.[1];
  const apiKey = req.headers["x-api-key"];
  return bearer ?? (typeof apiKey === "string" && apiKey !== "" ? apiKey : undefined);
}

function statusFor(errorKind?: HandlerResult["errorKind"]): number {
  switch (errorKind) {
    case "client":
      return 400;
    case "capExceeded":
      return 402;
    case "robotsDisallowed":
      return 403;
    case "notConfigured":
      return 503;
    default:
      return 502;
  }
}

/**
 * `@use-pith/core/http` — the optional Fastify HTTP face over the same handlers the
 * MCP face uses. Fastify is a dynamic import so the main `@use-pith/core` entry
 * never requires it (an SDK-only consumer installs nothing extra).
 *
 *   const app = await createServer({ engine, auth: process.env.PITH_API_KEY });
 *   await app.listen({ port: 3000 });
 */
export async function createServer(
  options: HttpServerOptions,
): Promise<FastifyInstance> {
  const { engine } = options;
  const verify = "auth" in options ? tokenVerifier(options.auth) : undefined;
  const crawlSlots = crawlSlotsFor(engine, options.maxConcurrentCrawls);
  const Fastify = (await import("fastify")).default;
  const app: FastifyInstance = Fastify({ logger: false });

  const report = (error: unknown, code: string, requestId?: string): void => {
    try {
      options.onError?.(error, { code, requestId });
    } catch {
      /* a failing logger must not change the reply */
    }
  };

  // Fastify's own request errors (such as malformed JSON) are 4xx. Anything else
  // that reaches this was thrown by a route, for example by the state store.
  app.setErrorHandler<Error & { statusCode?: number }>((error, _req, reply) => {
    const status = error.statusCode ?? 500;
    if (status >= 400 && status < 500) {
      return reply.code(status).send({ error: error.message, code: "invalid_request" });
    }
    report(error, "internal_error");
    return reply.code(500).send({ error: "Internal error", code: "internal_error" });
  });

  if (verify) {
    app.addHook("onRequest", async (req, reply) => {
      if (req.routeOptions.url === "/health") return;
      const token = requestToken(req);
      let valid = false;
      try {
        valid = token !== undefined && (await verify(token)) === true;
      } catch (err) {
        report(err, "auth_unavailable");
        return reply.code(503).send({ error: "Authentication is unavailable", code: "auth_unavailable" });
      }
      if (!valid) {
        return reply
          .code(401)
          .header("www-authenticate", "Bearer")
          .send({ error: "Missing or invalid API key", code: "unauthorized" });
      }
    });
  }

  app.get("/health", async () => ({ status: "ok" }));

  const send = async (reply: FastifyReply, promise: Promise<HandlerResult>) => {
    const result = await promise;
    if (result.error) {
      const { requestId, error, code = "upstream_error", cause } = result;
      if (cause !== undefined) report(cause, code, requestId);
      return reply.code(statusFor(result.errorKind)).send({ requestId, error, code });
    }
    return reply
      .code(200)
      .send({ requestId: result.requestId, ...(result.body ?? {}) });
  };

  app.post("/v1/scrape", async (req, reply) =>
    send(reply, handleScrapeRequest(req.body, engine)),
  );
  app.post("/v1/extract", async (req, reply) =>
    send(reply, handleExtractRequest(req.body, engine)),
  );
  app.post("/v1/search", async (req, reply) =>
    send(reply, handleSearchRequest(req.body, engine)),
  );
  app.post("/v1/crawl", async (req, reply) => {
    const r = await handleCrawlRequest(req.body, engine, crawlSlots);
    if ("error" in r) {
      const busy = r.errorKind === "busy";
      return reply
        .code(busy ? 429 : 400)
        .send({ ...r, code: busy ? "too_many_crawls" : "invalid_request" });
    }
    return reply.code(202).send(r);
  });
  app.get("/v1/crawl/:id", async (req, reply) => {
    const { id } = req.params as { id: string };
    const status = await handleGetCrawlStatus(id, engine);
    if (!status) return reply.code(404).send({ error: "Crawl not found", code: "not_found" });
    return reply.code(200).send(status);
  });
  app.get("/v1/crawl/:id/results", async (req, reply) => {
    const { id } = req.params as { id: string };
    const query = req.query as Record<string, unknown>;
    const r = await handleGetCrawlResults({ ...query, crawlId: id }, engine);
    // The URL alone grants access to the content, so keep it out of shared caches.
    reply.header("cache-control", "no-store");
    if ("error" in r) {
      const code = r.errorKind === "notFound" ? 404 : statusFor(r.errorKind);
      const name = { client: "invalid_request", notFound: "not_found", upstream: "upstream_error" };
      return reply.code(code).send({ error: r.error, code: name[r.errorKind] });
    }
    return reply.code(200).send(r);
  });

  return app;
}
