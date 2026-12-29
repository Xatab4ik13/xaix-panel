import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import { createServer, request } from "node:http";
import { type AddressInfo } from "node:net";
import test from "node:test";
import type { CDPSession } from "playwright-core";
import { allowsAsset, guardPlaybackNavigation, openPlaybackAssetGate } from "../src/lib/playback-assets.js";
import type { BotProxy } from "../src/lib/proxies.js";

const sites = new Set(["https://site.example.org"]);
const assets = new Set(["https://media.example.org:8443", "https://127.0.0.1:8443"]);

test("one Fetch session handles redirects and answers only its own live gate challenge, once", async () => {
  const proxy = { server: "http://127.0.0.1:53210", username: "playback", password: "fixture-only" };
  let active = true;
  const replies: { response: string; username?: string; password?: string }[] = [];
  const decisions: string[] = [];
  const events = Object.assign(new EventEmitter(), {
    async send(method: string, params: { handleAuthRequests?: boolean; authChallengeResponse?: { response: string } }) {
      if (method === "Page.getFrameTree") return { frameTree: { frame: { id: "main" } } };
      if (method === "Fetch.enable") assert.equal(params.handleAuthRequests, true);
      else if (method === "Fetch.continueWithAuth") replies.push(params.authChallengeResponse!);
      else decisions.push(method);
    },
  });
  await guardPlaybackNavigation(events as unknown as CDPSession, sites, assets,
    { proxy, close: async () => {} }, () => active);
  const local = { source: "Proxy", scheme: "basic", realm: "xaix-guest-gate-v2", origin: proxy.server };
  const ask = (requestId: string, patch = {}) =>
    events.emit("Fetch.authRequired", { requestId, authChallenge: { ...local, ...patch } });
  ask("own");
  ask("own");
  ask("site", { source: "Server" });
  ask("different", { origin: "http://127.0.0.1:53211" });
  ask("realm", { realm: "other" });
  ask("scheme", { scheme: "digest" });
  for (const [resourceType, url] of [["Document", "https://site.example.org/watch"],
    ["Document", "https://cdn.example.org"], ["Script", "https://cdn.example.org/bundle.js"]]) {
    events.emit("Fetch.requestPaused", { requestId: url, frameId: "main", resourceType, request: { url } });
  }
  active = false;
  ask("late");
  assert.deepEqual(replies.shift(), { response: "ProvideCredentials", username: proxy.username, password: proxy.password });
  assert.deepEqual(replies, Array(6).fill({ response: "CancelAuth" }));
  assert.deepEqual(decisions, ["Fetch.continueRequest", "Fetch.failRequest", "Fetch.continueRequest"]);
});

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
