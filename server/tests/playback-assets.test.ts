import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer, request } from "node:http";
import { type AddressInfo } from "node:net";
import test from "node:test";
import { allowsAsset, openPlaybackAssetGate } from "../src/lib/playback-assets.js";
import type { BotProxy } from "../src/lib/proxies.js";

const sites = new Set(["https://site.example.org"]);
const assets = new Set(["https://media.example.org:8443", "https://127.0.0.1:8443"]);

test("automatic resources are HTTPS only, with exact opt-in for custom ports", () => {
  for (const target of ["https://cdn.example.org/style", "https://media.example.org:8443/movie"]) {
    assert.equal(allowsAsset(new URL(target), sites, assets), true);
  }
  for (const target of ["http://cdn.example.org", "https://other.example.org:8443",
    "https://user:pass@media.example.org:8443", "file:///tmp/video"]) {
    assert.equal(allowsAsset(new URL(target), sites, assets), false);
  }
});

function status(proxy: BotProxy, authority: string, authenticated = true) {
  return new Promise<number>((resolve, reject) => {
    const req = request(proxy.server, {
      method: "CONNECT", path: authority, agent: false,
      headers: authenticated ? { "Proxy-Authorization": "Basic " +
        Buffer.from(proxy.username + ":" + proxy.password).toString("base64") } : {},
    });
    req.once("connect", (response, socket) => {
      socket.destroy();
      resolve(response.statusCode!);
    });
    req.on("error", reject);
    req.setTimeout(3000, () => req.destroy(new Error("Timed out")));
    req.end();
  });
}

test("direct mode denies internal connections even for explicitly named ports and retires its listener", async t => {
  const gate = await openPlaybackAssetGate(sites, assets);
  t.after(() => gate.close());
  assert.equal(await status(gate.proxy, "127.0.0.1:8443", false), 407);
  for (const host of ["127.0.0.1:8443", "169.254.169.254:443", "localhost:443", "[::1]:443", "db:443"]) {
    assert.equal(await status(gate.proxy, host), 403);
  }
  await gate.close();
  await assert.rejects(status(gate.proxy, "127.0.0.1:8443"), { code: "ECONNREFUSED" });
});

test("an assigned proxy sees only numeric public targets and its own authorization", async t => {
  const upstream = createServer();
  const received: string[] = [];
  upstream.on("connect", (req, socket) => {
    received.push(req.url!);
    assert.equal(req.headers["proxy-authorization"], "Basic " + Buffer.from("guest:demo").toString("base64"));
    socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
    socket.on("error", () => socket.destroy());
    socket.on("end", () => socket.end());
  });
  upstream.listen(0, "127.0.0.1");
  await once(upstream, "listening");
  const gate = await openPlaybackAssetGate(sites, assets, {
    server: "http://127.0.0.1:" + (upstream.address() as AddressInfo).port, username: "guest", password: "demo",
  });
  t.after(async () => { await gate.close(); upstream.close(); });
  assert.equal(await status(gate.proxy, "127.0.0.1:8443"), 403);
  assert.equal(await status(gate.proxy, "[2606:4700:4700::1111]:443"), 200);
  assert.deepEqual(received, ["[2606:4700:4700::1111]:443"]);
});
