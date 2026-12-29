import { isIP } from "node:net";

/** Compare IP addresses by their value, including IPv4-mapped IPv6 replies. */
export function normalizeEgressIP(value: string): string {
  const family = typeof value === "string" ? isIP(value) : 0;
  if (family === 4) return value;
  if (family !== 6 || value.includes("%")) throw new Error("Некорректный выходной IP");
  const canonical = new URL(`http://[${value}]/`).hostname.slice(1, -1);
  const mapped = /^::ffff:([a-f0-9]{1,4}):([a-f0-9]{1,4})$/.exec(canonical);
  if (!mapped) return canonical;
  const high = parseInt(mapped[1], 16), low = parseInt(mapped[2], 16);
  return [high >>> 8, high & 255, low >>> 8, low & 255].join(".");
}
