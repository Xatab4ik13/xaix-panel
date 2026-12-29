import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, X509Certificate } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer as httpServer } from "node:http";
import { createServer as httpsServer } from "node:https";
import { connect, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { chromium, type Page } from "playwright-core";
import { demoMedia } from "../src/lab/media.js";
import { PlaybackViewerPool } from "../src/lib/playback-viewers.js";

async function fixtureCertificate() {
  const { PLAYBACK_TEST_CERT, PLAYBACK_TEST_KEY } = process.env;
  if (PLAYBACK_TEST_CERT && PLAYBACK_TEST_KEY) {
    return { cert: await readFile(PLAYBACK_TEST_CERT), key: await readFile(PLAYBACK_TEST_KEY) };
  }
  const dir = await mkdtemp(join(tmpdir(), "playback-assets-"));
  try {
    const key = join(dir, "fixture.key"), cert = join(dir, "fixture.crt");
    execFileSync("openssl", [
      "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-subj", "/CN=localhost",
      "-addext", "subjectAltName=IP:1.1.1.1,IP:8.8.8.8", "-keyout", key, "-out", cert,
    ], { stdio: "ignore" });
    return { cert: await readFile(cert), key: await readFile(key) };
  } finally { await rm(dir, { recursive: true, force: true }); }
}

async function listen(server: Server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  return address.port;
}

test("guest loads public CSS, JS, fetch and video without granting navigation or private access", {
  timeout: 45_000,
}, async t => {
  // Use the same default headless shell as the server. Chromium 147 full and
  // headless shell handle competing auth interceptors differently.
  const executablePath = process.env.CHROMIUM_PATH || undefined;
  const required = process.env.REQUIRE_BROWSER_TESTS === "1";
  const tls = await fixtureCertificate().catch(error => {
    if (required || error.code !== "ENOENT" || error.path !== "openssl") throw error;
  });
  if (!tls) return t.skip("Install OpenSSL or set PLAYBACK_TEST_CERT and PLAYBACK_TEST_KEY");
  const spki = new X509Certificate(tls.cert).publicKey.export({ format: "der", type: "spki" });
  const pin = createHash("sha256").update(spki).digest("base64");

  // The fixture accepts two literal CONNECT authorities. Both terminate at the same
  // local HTTPS server. Neither authority is ever used as a network destination.
  const site = "https://1.1.1.1", cdn = "https://8.8.8.8";
  const requests: string[] = [], tunnels: string[] = [];
  let siteReceivedAuth = false;
  const upstreamAuth = "Basic " + Buffer.from("test:fixture").toString("base64");
  const fixture = httpsServer(tls, (req, res) => {
    requests.push(`${req.headers.host}${req.url}`);
    if (req.headers.authorization || req.headers["proxy-authorization"]) siteReceivedAuth = true;
    res.setHeader("Access-Control-Allow-Origin", site);
    res.setHeader("Cache-Control", "no-store");
    switch (req.url) {
      case "/watch":
        return res.writeHead(200, { "Content-Type": "text/html" }).end(`
          <!doctype html><link rel="stylesheet" href="${cdn}/player.css">
          <body><script src="${cdn}/player.js"></script></body>`);
      case "/player.css":
        return res.writeHead(200, { "Content-Type": "text/css" }).end("body { --loaded: yes }");
      case "/player.js":
        return res.writeHead(200, { "Content-Type": "text/javascript" }).end(`
          (async () => {
            if (getComputedStyle(document.body).getPropertyValue("--loaded").trim() !== "yes") return;
            const src = await (await fetch("${cdn}/source")).text();
            await fetch("${cdn}/redirect-private").catch(() => {});
            new WebSocket("wss://8.8.8.8/events");
            const video = document.createElement("video");
            video.muted = video.autoplay = video.loop = true;
            video.src = src;
            document.body.append(video);
          })();`);
      case "/source": return res.end(`${cdn}/clip.webm`);
      case "/need-auth":
        return res.writeHead(401, { "WWW-Authenticate": 'Basic realm="xaix-guest-gate-v2"' }).end();
      case "/clip.webm":
        return res.writeHead(200, { "Content-Type": "video/webm", "Content-Length": demoMedia.length }).end(demoMedia);
      case "/redirect-private":
        return res.writeHead(302, { Location: `https://127.0.0.1:${port}/private` }).end();
      case "/redirect-page":
        return res.writeHead(302, { Location: `${cdn}/forbidden` }).end();
      default: return res.writeHead(404).end();
    }
  });
  fixture.on("upgrade", (req, socket) => {
    requests.push(`${req.headers.host}${req.url}`);
    // Only check that the upgrade reached the fixture. No live feed is needed.
    socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
  });
  const port = await listen(fixture);
  const upstream = httpServer((_req, res) => res.writeHead(403).end());
  t.after(() => { upstream.close(); fixture.close(); });
  upstream.on("connect", (req, client, head) => {
    if (req.headers["proxy-authorization"] !== upstreamAuth) {
      client.end("HTTP/1.1 407 Proxy Authentication Required\r\nConnection: close\r\n\r\n");
      return;
    }
    tunnels.push(req.url!);
    if (!["1.1.1.1:443", "8.8.8.8:443"].includes(req.url!)) {
      client.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
      return;
    }
    const local = connect(port, "127.0.0.1", () => {
      client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head.length) local.write(head);
      client.pipe(local).pipe(client);
    });
    local.on("error", () => client.destroy()).on("close", () => client.destroy());
    client.on("error", () => local.destroy()).on("close", () => local.destroy());
  });
  const proxyPort = await listen(upstream);
  const pages: Page[] = [];
  let launchError: unknown;
  const pool = new PlaybackViewerPool({
    allowedOrigins: [site], publicAssets: true, sampleIntervalMs: 300, navigationTimeoutMs: 10_000,
    assetOrigins: [`https://127.0.0.1:${port}`], // Explicit ports still require a public IP.
    proxies: [{ server: `http://127.0.0.1:${proxyPort}`, username: "test", password: "fixture" }],
    launch: async options => {
      try {
        return await chromium.launch({ ...options, executablePath,
          args: [...(options.args ?? []), "--disable-background-networking", `--ignore-certificate-errors-spki-list=${pin}`] });
      } catch (error) {
        launchError = error;
        throw error;
      }
    },
    beforeNavigate: async context => { context.once("page", page => pages.push(page)); },
  });
  t.after(() => pool.close());
  pool.start({ url: `${site}/watch`, count: 1 });
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline && !pool.state().playing && !pool.state().failed) await delay(200);
  if (launchError) {
    if (!required && !executablePath && /executable doesn't exist/i.test(String(launchError))) {
      return t.skip("Install the Playwright headless shell or set CHROMIUM_PATH");
    }
    throw launchError;
  }
  assert.equal(pool.state().playing, 1, JSON.stringify({ errors: pool.state().errors, requests, tunnels }));
  assert.ok(pool.state().framesDecoded > 0);
  for (const path of ["player.css", "player.js", "source", "redirect-private", "clip.webm", "events"]) {
    assert.ok(requests.includes(`8.8.8.8/${path}`), path);
  }
  assert.ok(!requests.some(path => path.endsWith("/private")));
  assert.ok(!tunnels.some(host => host.startsWith("127.")));

  const [page] = pages;
  assert.equal(await page.evaluate(async () => (await fetch("/need-auth")).status), 401);
  assert.equal(requests.filter(path => path.endsWith("/need-auth")).length, 1);
  assert.equal(siteReceivedAuth, false, "the destination must never get either proxy credential");
  for (const url of [`${site}/redirect-page`, `${cdn}/forbidden`]) {
    await page.goto(url, { timeout: 4000 }).catch(() => undefined);
    assert.ok(!page.url().startsWith(cdn));
    assert.ok(!requests.includes("8.8.8.8/forbidden"));
  }
  assert.ok(requests.includes("1.1.1.1/redirect-page"));
});
