import { randomBytes } from "node:crypto";
import { createServer, request, type IncomingMessage } from "node:http";
import { connect, isIPv6, type Socket } from "node:net";
import type { Duplex } from "node:stream";
import type { CDPSession } from "playwright-core";
import type { BotProxy } from "./proxies.js";
import { resolvePublicAddress } from "./playback-public-ip.js";

/**
 * Public playback only allows HTTPS on the default port, or an explicitly
 * configured HTTPS origin on a custom port. An origin is never an IP exemption.
 */
export function allowsAsset(url: URL, sites: ReadonlySet<string>, assets: ReadonlySet<string>) {
  return url.protocol === "https:" && !url.username && !url.password &&
    (url.port === "" || sites.has(url.origin) || assets.has(url.origin));
}

// Chromium 147 can lose the proxy challenge when two Fetch sessions intercept
// navigation. Let one session own both routing (including redirects) and auth.
const realm = "xaix-guest-gate-v2";
export async function guardPlaybackNavigation(
  cdp: CDPSession, sites: ReadonlySet<string>, assets: ReadonlySet<string>,
  gate: PlaybackAssetGate, active: () => boolean,
) {
  const { frameTree } = await cdp.send("Page.getFrameTree");
  const main = frameTree.frame.id;
  const answered = new Set<string>();
  cdp.on("Fetch.authRequired", ({ requestId, authChallenge: challenge }) => {
    const local = active() && challenge.source === "Proxy" &&
      challenge.origin === gate.proxy.server && challenge.scheme.toLowerCase() === "basic" &&
      challenge.realm === realm && !answered.has(requestId);
    if (local) answered.add(requestId);
    void cdp.send("Fetch.continueWithAuth", {
      requestId,
      authChallengeResponse: local
        ? { response: "ProvideCredentials", username: gate.proxy.username, password: gate.proxy.password }
        : { response: "CancelAuth" },
    }).catch(() => undefined);
  });
  cdp.on("Fetch.requestPaused", event => {
    const { requestId } = event;
    let allow = false;
    try {
      const url = new URL(event.request.url);
      const mainDocument = event.resourceType === "Document" && event.frameId === main;
      allow = active() && allowsAsset(url, sites, assets) && (!mainDocument || sites.has(url.origin));
    } catch { /* Reject malformed navigation. */ }
    const result = allow ? cdp.send("Fetch.continueRequest", { requestId })
      : cdp.send("Fetch.failRequest", { requestId, errorReason: "BlockedByClient" });
    void result.catch(() => undefined); // A closing tab cancels pending requests.
  });
  await cdp.send("Fetch.enable", { handleAuthRequests: true, patterns: [{ urlPattern: "*", requestStage: "Request" }] });
}

function basic(user: string, password: string) {
  return "Basic " + Buffer.from(user + ":" + password).toString("base64");
}

// The upstream, if configured, always receives the same numeric destination
// we checked locally. TLS, SNI and certificate verification stay in Chromium.
function openTunnel(client: Socket, address: string, port: number, head: Buffer, proxy?: BotProxy) {
  const forward = (remote: Duplex, pending?: Buffer) => {
    if (client.destroyed) { remote.destroy(); return; }
    remote.on("error", () => client.destroy());
    remote.once("close", () => client.destroy());
    client.once("close", () => remote.destroy());
    client.setTimeout(0); // Established streams can be idle until a live event.
    client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
    if (head.length) remote.write(head);
    if (pending?.length) client.write(pending);
    client.pipe(remote).pipe(client);
  };

  if (!proxy) {
    const remote = connect({ host: address, port });
    remote.once("error", () => client.destroy());
    client.once("close", () => remote.destroy());
    remote.once("connect", () => forward(remote));
    return;
  }

  const endpoint = new URL(proxy.server);
  const authority = (isIPv6(address) ? "[" + address + "]" : address) + ":" + port;
  const tunnel = request(endpoint, {
    method: "CONNECT", path: authority, agent: false,
    headers: {
      Host: authority,
      ...(proxy.username ? { "Proxy-Authorization": basic(proxy.username, proxy.password ?? "") } : {}),
    },
  });
  client.once("close", () => tunnel.destroy());
  tunnel.on("error", () => client.destroy());
  tunnel.on("response", response => { response.destroy(); client.destroy(); });
  tunnel.on("connect", (response, socket, pending) => {
    if (response.statusCode !== 200) { socket.destroy(); client.destroy(); return; }
    forward(socket, pending);
  });
  tunnel.end();
}

export type PlaybackAssetGate = {
  proxy: BotProxy;
  close(): Promise<void>;
};

/**
 * A per-context, authenticated loopback endpoint. A hostname check followed
 * by route.continue() alone would leave a second, unverified DNS resolution
 * to the browser or its upstream proxy. No request bodies or TLS are decoded.
 */
export async function openPlaybackAssetGate(
  sites: ReadonlySet<string>, assets: ReadonlySet<string>, upstream?: BotProxy,
): Promise<PlaybackAssetGate> {
  const password = randomBytes(24).toString("hex");
  const expected = basic("playback", password);
  const clients = new Set<Duplex>();
  const server = createServer((_req, res) => { res.writeHead(403, { Connection: "close" }); res.end(); });
  server.maxConnections = 128;
  server.on("connection", socket => {
    clients.add(socket);
    socket.on("error", () => socket.destroy());
    socket.once("close", () => clients.delete(socket));
    socket.setTimeout(15_000, () => socket.destroy());
  });
  server.on("upgrade", (_req, socket) => socket.destroy());

  async function handle(req: IncomingMessage, socket: Socket, head: Buffer) {
    socket.setTimeout(15_000);
    if (req.headers["proxy-authorization"] !== expected) {
      socket.end('HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic realm="' + realm +
        '"\r\nContent-Length: 0\r\nConnection: close\r\n\r\n');
      return;
    }
    const target = new URL("https://" + req.url);
    const port = Number(target.port || 443);
    if (req.url !== target.hostname + ":" + port || !port || !allowsAsset(target, sites, assets)) {
      socket.destroy(); return;
    }
    const address = await resolvePublicAddress(target.hostname);
    if (socket.destroyed) return;
    if (!address) {
      socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
      return;
    }
    openTunnel(socket, address, port, head, upstream);
  }

  server.on("connect", (req, socket, head) => {
    void handle(req, socket as Socket, head).catch(() => socket.destroy());
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => { server.removeListener("error", reject); resolve(); });
  });
  const address = server.address();
  if (!address || typeof address === "string") {
    server.close();
    throw new Error("Не удалось настроить соединение плеера");
  }
  return {
    proxy: { server: "http://127.0.0.1:" + address.port, username: "playback", password },
    async close() {
      for (const socket of clients) socket.destroy();
      if (server.listening) await new Promise<void>(done => server.close(() => done()));
    },
  };
}
