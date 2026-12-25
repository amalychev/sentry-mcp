import { lookup } from "node:dns";
import { BlockList, isIP, type LookupFunction } from "node:net";
import { Agent } from "undici";

/**
 * Keeps a hosted deployment away from the network it runs in (SSRF guard).
 * The name is checked up front for a clear message, and the resolved address
 * again while connecting: a public name may point at an internal address, and
 * may start doing so between a check and the request that follows it.
 */

const v4 = new BlockList();
for (const [net, bits] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
] as const) {
  v4.addSubnet(net, bits, "ipv4");
}

/** Only global unicast (2000::/3) is public, minus the ranges that wrap IPv4 addresses. */
const v6Public = new BlockList();
v6Public.addSubnet("2000::", 3, "ipv6");
const v6Wrapped = new BlockList();
v6Wrapped.addSubnet("2002::", 16, "ipv6");
v6Wrapped.addSubnet("2001::", 32, "ipv6");

const PRIVATE_NAME = /(^|\.)(localhost|localdomain|internal|local|lan|home\.arpa)$/i;

export function isPrivateAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 4) return v4.check(address, "ipv4");
  if (family === 6) return !v6Public.check(address, "ipv6") || v6Wrapped.check(address, "ipv6");
  return true;
}

/** `hostname` as URL gives it: lower case, IPv4 canonical, IPv6 in brackets. */
export function isPrivateHost(hostname: string): boolean {
  const host = hostname.replace(/^\[|\]$/g, "").replace(/\.$/, "");
  if (isIP(host)) return isPrivateAddress(host);
  // A name without a dot can only mean something on the local network.
  return PRIVATE_NAME.test(host) || !host.includes(".");
}

export const publicLookup: LookupFunction = (hostname, options, callback) => {
  lookup(hostname, { ...options, all: true }, (error, addresses) => {
    if (error) return callback(error, "", 0);
    if (addresses.length === 0 || addresses.some(({ address }) => isPrivateAddress(address))) {
      return callback(new Error(`${hostname} resolves to a private address`), "", 0);
    }
    if (options.all) return callback(null, addresses as never);
    callback(null, addresses[0].address, addresses[0].family);
  });
};

export const publicAgent = new Agent({ connect: { lookup: publicLookup } });
export const plainAgent = new Agent();
