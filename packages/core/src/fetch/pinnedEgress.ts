import type { LookupFunction } from "node:net";
import { assertPublicHost, resolveHost, type ResolvedAddress } from "./ssrfGuard.js";

/**
 * Resolves `hostname` exactly once and validates that answer. Connect with
 * {@link createPinnedLookup} over the returned addresses, so the address that
 * was checked is the address that is dialled (no DNS-rebinding window).
 */
export async function resolvePublicAddresses(
  hostname: string,
): Promise<ResolvedAddress[]> {
  const addresses = await resolveHost(hostname);
  await assertPublicHost(hostname, addresses);
  return addresses;
}

/** A `lookup` for net/http/https that only ever answers with `addresses`. */
export function createPinnedLookup(addresses: ResolvedAddress[]): LookupFunction {
  return (hostname, options, callback) => {
    const first = addresses[0];
    if (!first) {
      callback(new Error(`No validated address for ${hostname}`), "", 0);
    } else if (options.all) {
      callback(null, addresses);
    } else {
      callback(null, first.address, first.family);
    }
  };
}
