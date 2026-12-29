import assert from "node:assert/strict";
import test from "node:test";
import { isPublicIP, resolvePublicAddress } from "../src/lib/playback-public-ip.js";

const v4 = { address: "1.1.1.1", family: 4 };
const v6 = { address: "2606:4700:4700::1111", family: 6 };

test("automatic playback rejects private, metadata, shared and special-purpose IPv4", () => {
  for (const ip of [
    "0.0.0.0", "0.255.255.255", "10.255.255.255", "100.64.0.0", "100.100.100.200",
    "100.127.255.255", "127.1.2.3", "168.63.129.16", "169.254.169.254", "172.16.0.0",
    "172.31.255.255", "192.0.0.9", "192.0.2.1", "192.31.196.1", "192.52.193.1",
    "192.88.99.1", "192.168.0.1", "192.175.48.1", "198.18.0.1", "198.19.255.255",
    "198.51.100.1", "203.0.113.1", "224.0.0.1", "239.255.255.255", "240.0.0.0", "255.255.255.255",
  ]) assert.equal(isPublicIP(ip), false, ip);
  for (const ip of [v4.address, "100.63.255.255", "100.128.0.0", "172.15.255.255", "172.32.0.0"])
    assert.equal(isPublicIP(ip), true, ip);
});

test("only public global unicast IPv6 is eligible, excluding mapped, scoped and transition addresses", () => {
  for (const ip of [
    "::", "::1", "::ffff:127.0.0.1", "::ffff:0101:0101", "::1.1.1.1", "64:ff9b::7f00:1",
    "64:ff9b:1::1", "100::1", "2001::1", "2001:1ff::1", "2001:db8::1", "2002:7f00:1::1",
    "2620:4f:8000::1", "3fff:fff::1", "fc00::1", "fd00:ec2::254", "fe80::1", "ff02::1",
    v6.address + "%eth0",
  ]) assert.equal(isPublicIP(ip), false, ip);
  assert.equal(isPublicIP(v6.address), true);
});

test("IP literals and untrusted hostname forms never reach DNS", async () => {
  let queries = 0;
  const lookup = async () => { queries++; return [v4]; };
  assert.equal(await resolvePublicAddress(v4.address, lookup), v4.address);
  assert.equal(await resolvePublicAddress(v6.address, lookup), v6.address);
  assert.equal(await resolvePublicAddress("[" + v6.address + "]", lookup), v6.address);
  for (const host of [
    "", "127.0.0.1", "127.1", "0177.0.0.1", "0x7f.0x1", "2130706433", "1.1.1.1.",
    "[::1]", "[::ffff:1.1.1.1]", "[1.1.1.1]", "localhost", "db", "gateway", "api.LOCALHOST.",
    "host.docker.internal", "db.svc.cluster.local", "host.home.arpa", "cdn.lan", "test.invalid",
    "a".repeat(64) + ".org", "-a.example.org", "cdn..example.org", "cdn.example.org:443",
    "example.org/path", "https://example.org", "user@cdn.example.org",
  ]) assert.equal(await resolvePublicAddress(host, lookup), undefined, host);
  assert.equal(queries, 0);
});

test("one absolute name lookup yields a numeric destination and prefers IPv4", async () => {
  const queries: string[] = [];
  assert.equal(await resolvePublicAddress("CDN.Example.org.", async name => {
    queries.push(name);
    return [v6, v4];
  }), v4.address);
  assert.deepEqual(queries, ["cdn.example.org"]);
  assert.equal(await resolvePublicAddress("cdn.example.org", async () => [v6]), v6.address);
});

test("DNS mixed answers, malformed records, empty replies, errors and timeouts fail closed", async () => {
  for (const answers of [
    [], [v6, { family: 4, address: "169.254.169.254" }], [{ family: 6, address: "::1" }, v4],
    [{ family: 6, address: v4.address }], [{ family: 4, address: "not-an-ip" }],
  ]) assert.equal(await resolvePublicAddress("cdn.example.org", async () => answers), undefined);
  assert.equal(await resolvePublicAddress("cdn.example.org", async () => { throw Error(); }), undefined);
  assert.equal(await resolvePublicAddress("cdn.example.org", () => new Promise(() => {}), 5), undefined);
});
