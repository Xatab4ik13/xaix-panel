import { lookup } from "node:dns/promises";
import { BlockList, isIP } from "node:net";

// Keep special-purpose networks out of automatic playback, including metadata,
// carrier NAT, documentation, benchmarking, multicast and reserved addresses.
const excluded = new BlockList();
for (const [network, prefix] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8],
  ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.0.2.0", 24],
  ["192.31.196.0", 24], ["192.52.193.0", 24], ["192.88.99.0", 24], ["192.168.0.0", 16],
  ["192.175.48.0", 24], ["198.18.0.0", 15], ["198.51.100.0", 24], ["203.0.113.0", 24],
  ["224.0.0.0", 3],
] as const) excluded.addSubnet(network, prefix);
excluded.addAddress("168.63.129.16"); // Azure platform virtual IP

// IPv6 must be global unicast. This also excludes mapped IPv4, local and NAT64
// prefixes. Exclude special allocations *inside* global unicast separately.
const unicast = new BlockList();
unicast.addSubnet("2000::", 3, "ipv6");
excluded.addSubnet("2001::", 23, "ipv6"); // protocol assignments, including Teredo
excluded.addSubnet("2001:db8::", 32, "ipv6");
excluded.addSubnet("2002::", 16, "ipv6"); // 6to4
excluded.addSubnet("2620:4f:8000::", 48, "ipv6");
excluded.addSubnet("3fff::", 20, "ipv6");

export function isPublicIP(address: string): boolean {
  if (typeof address !== "string" || address.includes("%")) return false;
  switch (isIP(address)) {
    case 4: return !excluded.check(address);
    case 6: return unicast.check(address, "ipv6") && !excluded.check(address, "ipv6");
    default: return false;
  }
}

type Lookup = (host: string) => Promise<readonly { address: string; family: number }[]>;
// Use an absolute name so the OS cannot append a local DNS search suffix.
const lookupAll: Lookup = host => lookup(host + ".", { all: true });
const specialSuffix = /\.(?:localhost|localdomain|local|internal|home|lan|corp|intranet|svc|arpa|onion|alt|test|invalid|example)$/;
const dnsLabel = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

/** Connect to the returned numeric address, never resolve the original hostname again. */
export async function resolvePublicAddress(
  hostname: string, resolve: Lookup = lookupAll, timeoutMs = 3000,
): Promise<string | undefined> {
  if (!hostname || hostname.length > 254) return;
  if (hostname.startsWith("[") && hostname.endsWith("]")) {
    hostname = hostname.slice(1, -1);
    if (isIP(hostname) !== 6) return;
  }
  if (isIP(hostname)) return isPublicIP(hostname) ? hostname : undefined;
  const host = hostname.toLowerCase().replace(/\.$/, "");
  const labels = host.split(".");
  if (host.length > 253 || labels.length < 2 || !labels.every(label => dnsLabel.test(label)) ||
      specialSuffix.test(host) || /^(?:\d+|0x[\da-f]+)$/.test(labels[labels.length - 1])) return;

  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const answers = await Promise.race([
      resolve(host),
      new Promise<undefined>(done => { timer = setTimeout(() => done(undefined), Math.min(timeoutMs, 3000)); }),
    ]);
    if (!answers?.length || answers.some(a => !isPublicIP(a.address) || a.family !== isIP(a.address))) return;
    return (answers.find(a => a.family === 4) ?? answers[0]).address;
  } catch {
    return;
  } finally {
    clearTimeout(timer);
  }
}
