import { createServer, request as httpRequest } from "node:http";
import type { IncomingHttpHeaders } from "node:http";
import { connect, type Socket } from "node:net";

/** Local routing fixture: never forwards to an external site or public proxy. */
export async function createLocalTestProxy(options: {
  targetOrigin: string; username: string; password: string; exitIP: string; port?: number; sourceIP?: string;
}) {
  const target = new URL(options.targetOrigin);
  if (target.protocol !== "http:" || !["127.0.0.1", "localhost", "[::1]"].includes(target.hostname)
      || target.username || target.password || target.pathname !== "/" || target.search || target.hash) {
    throw new Error("Test proxy target must be a loopback HTTP origin");
  }
  if (!options.username || !options.password) throw new Error("Test proxy credentials are required");
  if (options.sourceIP && !/^127\.0\.0\.(?:[1-9]|[1-9]\d|1\d\d|2[0-4]\d|25[0-4])$/.test(options.sourceIP)) {
    throw new Error("Test proxy sourceIP must be a local 127.0.0.1–254 address");
  }
  const expected = `Basic ${Buffer.from(`${options.username}:${options.password}`).toString("base64")}`;
  const requests: { method: string; url: string }[] = [];
  const sockets = new Set<Socket>();
  const server = createServer((incoming, outgoing) => {
    if (incoming.headers["proxy-authorization"] !== expected) {
      outgoing.writeHead(407, { "Proxy-Authenticate": 'Basic realm="local-test"' }); outgoing.end(); return;
    }
    let url: URL;
    try { url = new URL(incoming.url ?? ""); }
    catch { outgoing.writeHead(400); outgoing.end(); return; }
    if (url.origin !== target.origin) { outgoing.writeHead(403); outgoing.end("Only the local test platform is allowed"); return; }
    requests.push({ method: incoming.method ?? "GET", url: url.href });
    if (requests.length > 10_000) requests.shift();
    if (url.pathname === "/test/egress" && incoming.method === "GET") {
      // Documentation-range test identity, not a measured public egress IP.
      outgoing.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
      outgoing.end(JSON.stringify({ ip: options.exitIP })); return;
    }
    const headers: IncomingHttpHeaders = { ...incoming.headers, host: target.host };
    delete headers["proxy-authorization"]; delete headers["proxy-connection"];
    const forwarded = httpRequest(url, { method: incoming.method, headers, timeout: 15_000, localAddress: options.sourceIP }, response => {
      outgoing.writeHead(response.statusCode ?? 502, response.headers);
      response.pipe(outgoing);
    });
    forwarded.on("timeout", () => forwarded.destroy(new Error("Local target timed out")));
    forwarded.on("error", () => { if (!outgoing.headersSent) outgoing.writeHead(502); outgoing.end(); });
    outgoing.on("close", () => forwarded.destroy());
    incoming.pipe(forwarded);
  });
  server.on("connection", socket => { sockets.add(socket); socket.once("close", () => sockets.delete(socket)); });
  // Playwright's APIRequestContext tunnels HTTP health checks as well as HTTPS.
  // The only permitted destination remains this fixture's exact loopback server.
  server.on("connect", (incoming, socket, head) => {
    if (incoming.headers["proxy-authorization"] !== expected) {
      socket.end('HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic realm="local-test"\r\nConnection: close\r\n\r\n');
      return;
    }
    const authority = `${target.hostname}:${target.port || "80"}`;
    if (incoming.url !== authority) {
      socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
      return;
    }
    requests.push({ method: "CONNECT", url: authority });
    if (requests.length > 10_000) requests.shift();
    const upstream = connect({ host: target.hostname.replace(/^\[|\]$/g, ""), port: Number(target.port || "80"), localAddress: options.sourceIP });
    sockets.add(upstream);
    upstream.once("close", () => { sockets.delete(upstream); socket.destroy(); });
    upstream.on("error", () => socket.destroy());
    socket.on("error", () => upstream.destroy());
    socket.once("close", () => upstream.destroy());
    upstream.setTimeout(15_000, () => upstream.destroy());
    upstream.once("connect", () => {
      socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head.length) upstream.write(head);
      socket.pipe(upstream); upstream.pipe(socket);
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port ?? 0, "127.0.0.1", () => { server.removeListener("error", reject); resolve(); });
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Test proxy did not bind a TCP port");
  return {
    proxy: { server: `http://127.0.0.1:${address.port}`, username: options.username, password: options.password }, requests,
    async close() {
      for (const socket of sockets) socket.destroy();
      if (!server.listening) return;
      await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    },
  };
}
