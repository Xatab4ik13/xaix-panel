import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import test, { type TestContext } from "node:test";
import { createPlaybackFixture } from "../src/local/playback-fixture.js";

const host = "127.0.0.1:4100";
const baseHeaders = { host };
async function mediaDirectory(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), "owned-hls-fixture-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const renditions = [
    { id: "360p", width: 640, height: 360, fps: 30, targetBitrateMbps: 0.8 },
    { id: "720p", width: 1280, height: 720, fps: 30, targetBitrateMbps: 3 },
  ];
  await writeFile(join(directory, "profiles.json"), JSON.stringify({ renditions }));
  for (const rendition of renditions) {
    const path = join(directory, rendition.id); await mkdir(path);
    const lines = ["#EXTM3U", "#EXT-X-TARGETDURATION:2"];
    for (let index = 0; index < 6; index++) {
      const name = `segment-${String(index).padStart(3, "0")}.ts`;
      lines.push("#EXTINF:2.000000,", name);
      // Opaque transport bytes for HTTP/protocol tests, not a media-generation fixture.
      await writeFile(join(path, name), Buffer.alloc(rendition.id === "360p" ? 64 : 192, index + 1));
    }
    await writeFile(join(path, "source.m3u8"), lines.join("\n") + "\n");
  }
  return directory;
}
async function harness(t: TestContext) {
  const directory = await mediaDirectory(t);
  let clock = 1000;
  const fixture = await createPlaybackFixture(directory, { quality: "360p", now: () => clock });
  t.after(() => fixture.app.close());
  const get = (url: string, cookie?: string, remoteAddress = "127.0.0.1", extra: Record<string, string> = {}) => fixture.app.inject({ url, headers: { ...baseHeaders, ...(cookie ? { cookie } : {}), ...extra }, remoteAddress });
  const watch = async (cookie?: string, remoteAddress = "127.0.0.1") => {
    const response = await get("/watch", cookie, remoteAddress);
    assert.equal(response.statusCode, 200);
    return { response, cookie: String(response.headers["set-cookie"] ?? cookie).split(";")[0] };
  };
  const heartbeat = (cookie: string, position: number, frames: number, playing = true, remoteAddress = "127.0.0.1", extra: Record<string, string> = {}, elapsedMs = 300) => {
    // Normal observations are separated in time; pass 0 to exercise racing events.
    clock += elapsedMs;
    return fixture.app.inject({ method: "POST", url: "/api/presence", headers: { ...baseHeaders, cookie, ...extra }, remoteAddress, payload: { position, frames, playing } });
  };
  return { ...fixture, directory, get, watch, heartbeat, advance: (ms: number) => { clock += ms; } };
}

test("adaptive master and rolling variants advertise both profiles, aligned timestamps and fresh segment URLs", async t => {
  const h = await harness(t);
  const master = await h.get("/live.m3u8");
  assert.equal(master.statusCode, 200); assert.equal(master.headers["cache-control"], "no-store");
  assert.match(master.body, /RESOLUTION=640x360/); assert.match(master.body, /RESOLUTION=1280x720/);
  assert.match(master.body, /\/hls\/360p\/live\.m3u8/); assert.match(master.body, /\/hls\/720p\/live\.m3u8/);
  const initial = await h.get("/hls/360p/live.m3u8");
  assert.match(initial.body, /#EXT-X-MEDIA-SEQUENCE:1/);
  assert.equal((initial.body.match(/#EXTINF:/g) ?? []).length, 6);
  assert.match(initial.body, /#EXT-X-DISCONTINUITY\n#EXTINF:2\.000000,\n\/hls\/360p\/segment\/6\.ts/);
  h.advance(12_000);
  const later = await h.get("/hls/720p/live.m3u8");
  assert.match(later.body, /#EXT-X-MEDIA-SEQUENCE:7/); assert.match(later.body, /#EXT-X-DISCONTINUITY-SEQUENCE:1/);
  assert.match(later.body, /\/hls\/720p\/segment\/12\.ts/);
  assert.equal((await h.get("/hls/1080p/live.m3u8")).statusCode, 404);
  assert.equal((await h.get("/hls/360p/segment/999.ts")).statusCode, 404);
  const segment = await h.get("/hls/360p/segment/12.ts");
  assert.equal(segment.statusCode, 200); assert.equal(segment.rawPayload.length, 64);
  assert.equal(h.stats().segmentRequests, 1); assert.equal(h.stats().mediaBytesOffered, 64);
  assert.equal(h.stats().renditions["360p"].segmentRequests, 1);
  assert.equal(h.profile.width, 640); assert.equal(h.profile.height, 360); assert.equal(h.profile.adaptiveQuality, false);
  assert.equal(h.profileRenditions.length, 2);
});

test("watch issues opaque HttpOnly cookies, deduplicates tabs, and only moving playback plus delivered media becomes active", async t => {
  const h = await harness(t);
  const first = await h.watch();
  assert.match(String(first.response.headers["set-cookie"]), /HttpOnly; SameSite=Strict/);
  assert.equal((await h.watch(first.cookie)).cookie, first.cookie);
  const second = await h.watch(); assert.notEqual(second.cookie, first.cookie);
  assert.deepEqual((await h.get("/api/audience")).json(), { active: 0, sessions: 2, uniqueIPs: 0, ttlMs: 15000, heartbeatMs: 3000 });
  assert.equal((await h.heartbeat(first.cookie, 1, 30)).json().active, false);
  assert.equal((await h.heartbeat(first.cookie, 2, 60)).json().active, false, "Client heartbeat without media cannot count");
  await h.get("/hls/360p/segment/6.ts", first.cookie);
  assert.equal((await h.heartbeat(first.cookie, 3, 90)).json().active, true);
  assert.equal((await h.get("/api/audience")).json().active, 1);
  assert.equal((await h.heartbeat(first.cookie, 3, 90)).json().active, false, "Repeated frame/time sample cannot remain active");
  assert.equal((await h.heartbeat(first.cookie, 4, 90)).json().active, false, "Time movement without decoded frames cannot count");
  assert.equal((await h.heartbeat(first.cookie, 4, 120)).json().active, false, "Frames without time movement cannot count");
});

test("first heartbeat is a baseline even after segment delivery; pause is immediate and resume needs consecutive observations", async t => {
  const h = await harness(t), { cookie } = await h.watch();
  await h.get("/hls/360p/segment/6.ts", cookie);
  assert.equal((await h.heartbeat(cookie, 1, 30)).json().active, false);
  assert.equal((await h.heartbeat(cookie, 2, 60)).json().active, true);
  assert.equal((await h.heartbeat(cookie, 2, 60, false)).json().active, false);
  assert.equal((await h.get("/api/audience")).json().active, 0);
  assert.equal((await h.heartbeat(cookie, 3, 90)).json().active, false);
  assert.equal((await h.heartbeat(cookie, 4, 120)).json().active, true);
  const removed = await h.app.inject({ method: "DELETE", url: "/api/presence", headers: { ...baseHeaders, cookie } });
  assert.equal(removed.statusCode, 200); assert.match(String(removed.headers["set-cookie"]), /Max-Age=0/);
  assert.equal((await h.get("/api/audience")).json().sessions, 0);
  assert.equal((await h.heartbeat(cookie, 5, 150)).statusCode, 401);
  assert.notEqual((await h.watch(cookie)).cookie, cookie);
});

test("stale media cannot sustain presence with heartbeats and abandoned sessions expire at 15 seconds", async t => {
  const h = await harness(t), { cookie } = await h.watch();
  await h.get("/hls/360p/segment/6.ts", cookie);
  await h.heartbeat(cookie, 1, 30); await h.heartbeat(cookie, 2, 60);
  h.advance(14_000); assert.equal((await h.heartbeat(cookie, 16, 480)).json().active, true);
  h.advance(1001); assert.equal((await h.heartbeat(cookie, 17, 510)).json().active, false);
  assert.equal((await h.get("/api/audience")).json().sessions, 1);
  await h.get("/hls/360p/segment/12.ts", cookie);
  assert.equal((await h.heartbeat(cookie, 18, 540)).json().active, true);
  h.advance(15_000);
  assert.deepEqual((await h.get("/api/audience")).json(), { active: 0, sessions: 0, uniqueIPs: 0, ttlMs: 15000, heartbeatMs: 3000 });
  assert.equal((await h.heartbeat(cookie, 33, 990)).statusCode, 401);
});

test("racing playing heartbeats preserve observation without extending TTL; genuine stalls and pauses clear activity", async t => {
  const h = await harness(t), { cookie } = await h.watch();
  await h.get("/hls/360p/segment/6.ts", cookie);
  await h.heartbeat(cookie, 1, 30); assert.equal((await h.heartbeat(cookie, 2, 60)).json().active, true);
  assert.equal((await h.heartbeat(cookie, 2, 60, true, "127.0.0.1", {}, 0)).json().active, true);
  assert.equal((await h.heartbeat(cookie, 2, 60, true, "127.0.0.1", {}, 250)).json().active, false);
  assert.equal((await h.heartbeat(cookie, 3, 90)).json().active, true);
  assert.equal((await h.heartbeat(cookie, 3, 90, false, "127.0.0.1", {}, 0)).json().active, false);
  await h.heartbeat(cookie, 4, 120); assert.equal((await h.heartbeat(cookie, 5, 150)).json().active, true);
  assert.equal((await h.heartbeat(cookie, 5, 150, true, "127.0.0.1", {}, 249)).json().active, true);
  h.advance(14_751);
  assert.equal((await h.get("/api/audience")).json().sessions, 0, "Ignored duplicate must not refresh lastSeen");
});

test("HEAD requests do not qualify as delivered video or inflate media byte statistics", async t => {
  const h = await harness(t), { cookie } = await h.watch();
  const response = await h.app.inject({ method: "HEAD", url: "/hls/360p/segment/6.ts", headers: { ...baseHeaders, cookie } });
  assert.equal(response.statusCode, 200); assert.equal(response.body, "");
  await h.heartbeat(cookie, 1, 30);
  assert.equal((await h.heartbeat(cookie, 2, 60)).json().active, false);
  assert.equal(h.stats().segmentRequests, 0); assert.equal(h.stats().mediaBytesOffered, 0);
});

test("unique IP diagnostics use transport peer addresses, ignore forwarded headers and do not deduplicate cookies by IP", async t => {
  const h = await harness(t);
  const addresses = ["203.0.113.1", "203.0.113.1", "203.0.113.2"];
  for (let index = 0; index < addresses.length; index++) {
    const ip = addresses[index], { cookie } = await h.watch(undefined, ip);
    await h.get("/hls/360p/segment/6.ts", cookie, ip);
    const forwarded = { "x-forwarded-for": `198.51.100.${index + 1}`, forwarded: `for=198.51.100.${index + 1}` };
    await h.heartbeat(cookie, 1, 30, true, ip, forwarded);
    assert.equal((await h.heartbeat(cookie, 2, 60, true, ip, forwarded)).json().active, true);
  }
  const audience = (await h.get("/api/audience")).json();
  assert.equal(audience.active, 3); assert.equal(audience.sessions, 3); assert.equal(audience.uniqueIPs, 2);
  assert.doesNotMatch(JSON.stringify(audience), /203\.0\.113|198\.51\.100/);
});

test("loopback Host and same-origin mutation checks protect sessions; malformed heartbeats are rejected", async t => {
  const h = await harness(t), { cookie } = await h.watch();
  assert.equal((await h.app.inject({ url: "/watch", headers: { host: "evil.test" } })).statusCode, 403);
  assert.equal((await h.heartbeat(cookie, 1, 30, true, "127.0.0.1", { origin: "https://other.test" })).statusCode, 403);
  assert.equal((await h.app.inject({ method: "DELETE", url: "/api/presence", headers: { ...baseHeaders, cookie, origin: "https://other.test" } })).statusCode, 403);
  assert.equal((await h.app.inject({ method: "POST", url: "/api/presence", headers: { ...baseHeaders, cookie, "content-type": "text/plain" }, payload: "{}" })).statusCode, 415);
  assert.equal((await h.app.inject({ method: "POST", url: "/api/presence", headers: { ...baseHeaders, cookie }, payload: { position: 1, frames: 30.5, playing: true } })).statusCode, 400);
  assert.equal((await h.app.inject({ method: "POST", url: "/api/presence", headers: baseHeaders, payload: { position: 1, frames: 30, playing: true } })).statusCode, 401);
});

test("test chat is cookie-scoped, rate-limited and bounded to the latest 200 messages", async t => {
  const h = await harness(t), { cookie } = await h.watch();
  const send = (text: string, cookieValue = cookie) => h.app.inject({ method: "POST", url: "/api/chat", headers: { ...baseHeaders, cookie: cookieValue }, payload: { name: " Local tester ", text } });
  assert.equal((await send("No cookie", "")).statusCode, 401);
  assert.equal((await send("x".repeat(501))).statusCode, 400);
  const first = await send("<b>Visible as text</b>"); assert.equal(first.statusCode, 201); assert.equal(first.json().test, true); assert.equal(first.json().name, "Local tester");
  const limited = await send("Too early"); assert.equal(limited.statusCode, 429); assert.equal(limited.headers["retry-after"], "1");
  for (let id = 2; id <= 202; id++) { h.advance(1000); assert.equal((await send(`Message ${id}`)).statusCode, 201); }
  const messages = (await h.get("/api/chat")).json().messages;
  assert.equal(messages.length, 200); assert.equal(messages[0].id, 3); assert.equal(messages.at(-1).id, 202);
});

test("automatic profile does not claim a fixed rendition and malformed metadata cannot silently fall back", async t => {
  const directory = await mediaDirectory(t);
  const fixture = await createPlaybackFixture(directory, { quality: "auto" }); t.after(() => fixture.app.close());
  assert.equal(fixture.profile.adaptiveQuality, true); assert.equal(fixture.profile.width, null); assert.equal(fixture.profile.quality, "auto");
  await writeFile(join(directory, "profiles.json"), "not-json");
  await assert.rejects(createPlaybackFixture(directory), /Invalid playback profiles/);
});
