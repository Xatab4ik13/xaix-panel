import test from "node:test";
import assert from "node:assert/strict";
import { createServer, request } from "node:http";
import { createLocalTestProxy } from "../src/local/test-proxy.js";
import { ipCheckURL } from "../src/lib/proxies.js";

test("local proxy authenticates, verifies a test identity and forwards only its owned loopback origin", async t => {
  let received = 0;
  const target = createServer((req, res) => {
    received++;
    assert.equal(req.headers["proxy-authorization"], undefined);
    res.end("local chat");
  });
  await new Promise<void>(resolve => target.listen(0, "127.0.0.1", resolve));
  const address = target.address(); assert.ok(address && typeof address !== "string");
  const targetOrigin = `http://127.0.0.1:${address.port}`;
  const proxy = await createLocalTestProxy({ targetOrigin, username: "local", password: "test-only", exitIP: "198.51.100.1" });
  t.after(async () => { await proxy.close(); target.closeAllConnections(); await new Promise<void>(resolve => target.close(() => resolve())); });
  const send = (url: string, authorized = true) => new Promise<{ status: number; body: string }>((resolve, reject) => {
    const req = request(proxy.proxy.server, { path: url, headers: authorized ? { "proxy-authorization": `Basic ${Buffer.from("local:test-only").toString("base64")}` } : {} }, res => {
      let body = ""; res.setEncoding("utf8"); res.on("data", chunk => { body += chunk; });
      res.on("end", () => resolve({ status: res.statusCode!, body }));
    }); req.on("error", reject); req.end();
  });
  assert.equal((await send(`${targetOrigin}/test/stream`, false)).status, 407);
  assert.equal((await send("http://outside.invalid/anything")).status, 403);
  assert.equal(received, 0);
  const egress = await send(`${targetOrigin}/test/egress`);
  assert.equal(egress.status, 200); assert.deepEqual(JSON.parse(egress.body), { ip: "198.51.100.1" });
  assert.equal(received, 0);
  assert.deepEqual(await send(`${targetOrigin}/test/stream`), { status: 200, body: "local chat" });
  assert.equal(received, 1); assert.equal(proxy.requests.length, 2);
});

test("local proxy rejects external or credential-bearing target configuration", async () => {
  for (const targetOrigin of ["https://127.0.0.1", "http://example.com", "http://user:pass@127.0.0.1", "http://127.0.0.1/path"]) {
    await assert.rejects(createLocalTestProxy({ targetOrigin, username: "local", password: "test-only", exitIP: "198.51.100.1" }), /loopback/);
  }
});

test("local proxy tunnels authenticated health checks only to its exact local target", async t => {
  const target = createServer((_req, res) => { res.end("healthy"); });
  await new Promise<void>(resolve => target.listen(0, "127.0.0.1", resolve));
  const address = target.address(); assert.ok(address && typeof address !== "string");
  const authority = `127.0.0.1:${address.port}`;
  const proxy = await createLocalTestProxy({ targetOrigin: `http://${authority}`, username: "local", password: "test-only", exitIP: "198.51.100.1" });
  t.after(async () => { await proxy.close(); target.closeAllConnections(); await new Promise<void>(resolve => target.close(() => resolve())); });
  const tunnel = (destination: string, authorized = true) => new Promise<{ status: number; body: string }>((resolve, reject) => {
    const req = request(proxy.proxy.server, {
      method: "CONNECT", path: destination,
      headers: authorized ? { "proxy-authorization": `Basic ${Buffer.from("local:test-only").toString("base64")}` } : {},
    });
    req.on("error", reject);
    req.on("connect", (res, socket, head) => {
      if (res.statusCode !== 200) { socket.destroy(); resolve({ status: res.statusCode!, body: "" }); return; }
      let body = head.toString("utf8");
      socket.setEncoding("utf8"); socket.on("data", chunk => { body += chunk; });
      socket.on("error", reject);
      socket.on("end", () => resolve({ status: res.statusCode!, body }));
      socket.write(`GET /health HTTP/1.1\r\nHost: ${authority}\r\nConnection: close\r\n\r\n`);
    });
    req.end();
  });
  assert.equal((await tunnel(authority, false)).status, 407);
  assert.equal((await tunnel("outside.invalid:443")).status, 403);
  assert.equal((await tunnel("127.0.0.1:1")).status, 403);
  const allowed = await tunnel(authority);
  assert.equal(allowed.status, 200); assert.match(allowed.body, /healthy$/);
  assert.deepEqual(proxy.requests, [{ method: "CONNECT", url: authority }]);
});

test("IP checks keep the production default and allow explicit local tests", t => {
  const before = process.env.IP_CHECK_URL;
  t.after(() => { if (before === undefined) delete process.env.IP_CHECK_URL; else process.env.IP_CHECK_URL = before; });
  delete process.env.IP_CHECK_URL;
  assert.equal(ipCheckURL(), "https://api.ipify.org/?format=json");
  process.env.IP_CHECK_URL = "http://127.0.0.1:4100/test/egress";
  assert.equal(ipCheckURL(), process.env.IP_CHECK_URL);
  for (const url of ["http://example.com", "https://user:pass@example.com", "file:///etc/hosts", "https://example.com/#fragment"]) {
    process.env.IP_CHECK_URL = url; assert.throws(ipCheckURL);
  }
});
