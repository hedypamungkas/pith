import { promises as dns } from "node:dns";
import { BlockList, isIPv4, isIPv6 } from "node:net";

export class BlockedHostError extends Error {
  constructor(host: string, reason: string) {
    super(`Refusing to fetch ${host}: ${reason}`);
    this.name = "BlockedHostError";
  }
}

function ipv4ToInt(ip: string): number {
  return ip
    .split(".")
    .reduce((acc, octet) => (acc << 8) + Number(octet), 0);
}

function inIpv4Range(ip: string, base: string, prefixBits: number): boolean {
  const mask = prefixBits === 0 ? 0 : (0xffffffff << (32 - prefixBits)) >>> 0;
  return (ipv4ToInt(ip) & mask) === (ipv4ToInt(base) & mask);
}

// Private, loopback, link-local, and other non-public IPv4 ranges an SSRF
// attempt could target (cloud metadata endpoints live in 169.254.0.0/16).
const BLOCKED_IPV4_RANGES: Array<[string, number]> = [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10], // carrier-grade NAT
  ["127.0.0.0", 8], // loopback
  ["169.254.0.0", 16], // link-local / cloud metadata
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 4], // multicast
  ["240.0.0.0", 4], // reserved
];

function isBlockedIpv4(ip: string): boolean {
  return BLOCKED_IPV4_RANGES.some(([base, bits]) => inIpv4Range(ip, base, bits));
}

// Allow-list, not block-list: only global unicast (2000::/3) is ever public, so
// loopback, unique-local, link-local, multicast, NAT64 and IPv4-compatible
// addresses all fail closed. The special-purpose ranges inside 2000::/3 that
// embed or tunnel to other addresses are carved back out.
const GLOBAL_UNICAST_IPV6 = new BlockList();
GLOBAL_UNICAST_IPV6.addSubnet("2000::", 3, "ipv6");
const NON_PUBLIC_IPV6 = new BlockList();
NON_PUBLIC_IPV6.addSubnet("2001::", 23, "ipv6"); // IETF protocol assignments, incl. Teredo
NON_PUBLIC_IPV6.addSubnet("2001:db8::", 32, "ipv6"); // documentation
NON_PUBLIC_IPV6.addSubnet("2002::", 16, "ipv6"); // 6to4 (embeds an IPv4 address)

function isBlockedIpv6(ip: string): boolean {
  // IPv4-mapped IPv6 (::ffff:a.b.c.d) — unwrap and check the embedded address.
  const mapped = ip.toLowerCase().match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
  if (mapped) return isBlockedIpv4(mapped[1] as string);
  return !GLOBAL_UNICAST_IPV6.check(ip, "ipv6") || NON_PUBLIC_IPV6.check(ip, "ipv6");
}

function isBlockedIp(ip: string): boolean {
  if (isIPv4(ip)) return isBlockedIpv4(ip);
  if (isIPv6(ip)) return isBlockedIpv6(ip);
  return true; // unrecognized format — fail closed
}

export interface ResolvedAddress {
  address: string;
  family: number;
}

/** Resolves `hostname` to every address it currently has. Does NOT validate them. */
export async function resolveHost(hostname: string): Promise<ResolvedAddress[]> {
  try {
    return await dns.lookup(hostname, { all: true });
  } catch (err) {
    throw new BlockedHostError(
      hostname,
      `DNS resolution failed: ${(err as Error).message}`,
    );
  }
}

/**
 * Throws BlockedHostError if any address of `hostname` is non-public.
 *
 * Without `addresses` this resolves the name itself, which is only a pre-check:
 * a later connection resolves again and may get a different answer. Code that
 * opens a connection must resolve once, pass those `addresses` here, and connect
 * to exactly them — see `resolvePublicAddresses` in pinnedEgress.ts.
 */
export async function assertPublicHost(
  hostname: string,
  addresses?: ResolvedAddress[],
): Promise<void> {
  for (const { address } of addresses ?? (await resolveHost(hostname))) {
    if (isBlockedIp(address)) {
      throw new BlockedHostError(
        hostname,
        `resolves to non-public address ${address}`,
      );
    }
  }
}

export function assertAllowedScheme(url: URL): void {
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new BlockedHostError(url.hostname, `disallowed scheme ${url.protocol}`);
  }
}
