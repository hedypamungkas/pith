import http from "node:http";
import net, { type AddressInfo } from "node:net";
import type { Duplex } from "node:stream";
import { createPinnedLookup, resolvePublicAddresses } from "./pinnedEgress.js";
import { BlockedHostError } from "./ssrfGuard.js";

export interface EgressProxy {
  url: string;
  close(): Promise<void>;
}

/** Refuse the request for good. A blocked host gets a status; for anything else
 *  (a refused or lost connection) the caller drops the socket instead, so that the
 *  browser reports a connection error and not a response the site never sent. */
const isBlocked = (err: unknown): boolean => err instanceof BlockedHostError;

/** Plain-HTTP requests arrive in absolute form (`GET http://host/path`). */
async function forwardRequest(
  req: http.IncomingMessage,
  res: http.ServerResponse,
): Promise<void> {
  let target: URL;
  try {
    target = new URL(req.url ?? "");
  } catch {
    res.writeHead(400).end();
    return;
  }
  if (target.protocol !== "http:") {
    res.writeHead(400).end();
    return;
  }

  const fail = (err: unknown): void => {
    if (isBlocked(err) && !res.headersSent) res.writeHead(403).end();
    else res.destroy();
  };
  try {
    const addresses = await resolvePublicAddresses(target.hostname);
    const headers = { ...req.headers };
    delete headers["proxy-connection"];
    delete headers["proxy-authorization"];
    const upstream = http.request(
      target,
      { method: req.method, headers, agent: false, lookup: createPinnedLookup(addresses) },
      (message) => {
        res.writeHead(message.statusCode ?? 502, message.rawHeaders);
        message.on("error", fail);
        message.pipe(res);
      },
    );
    upstream.on("error", fail);
    res.on("close", () => upstream.destroy());
    req.pipe(upstream);
  } catch (err) {
    fail(err);
  }
}

/** HTTPS and WebSocket traffic arrives as `CONNECT host:port` and is tunnelled. */
async function openTunnel(
  req: http.IncomingMessage,
  client: Duplex,
  head: Buffer,
): Promise<void> {
  client.on("error", () => client.destroy());
  try {
    const target = new URL(`http://${req.url}`);
    const addresses = await resolvePublicAddresses(target.hostname);
    if (client.destroyed) return;
    const upstream = net.connect({
      host: target.hostname,
      port: Number(target.port || 80),
      lookup: createPinnedLookup(addresses),
    });
    upstream.on("connect", () => {
      client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head.length > 0) upstream.write(head);
      upstream.pipe(client);
      client.pipe(upstream);
    });
    upstream.on("error", () => client.destroy());
    client.on("close", () => upstream.destroy());
  } catch (err) {
    if (isBlocked(err)) client.end("HTTP/1.1 403 Blocked\r\n\r\n");
    else client.destroy();
  }
}

/**
 * A loopback forward proxy that is the headless browser's only way out. Every
 * connection the browser opens — navigations, each redirect hop, subresources,
 * popups, workers, WebSockets — asks this proxy for a host, and the proxy
 * resolves it once, validates the answer, and dials exactly that address. The
 * browser never resolves or connects on its own, so there is no request type or
 * second DNS lookup for the guard to miss.
 */
export async function startEgressProxy(): Promise<EgressProxy> {
  const sockets = new Set<net.Socket>();
  const server = http.createServer((req, res) => void forwardRequest(req, res));
  server.on("connect", (req, client, head) => void openTunnel(req, client, head));
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  // The browser process keeps the host alive while it is open; the proxy must not.
  server.unref();

  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    close: () =>
      new Promise((resolve) => {
        server.close(() => resolve());
        for (const socket of sockets) socket.destroy();
      }),
  };
}
