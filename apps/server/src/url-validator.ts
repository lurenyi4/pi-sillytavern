import { lookup } from "node:dns/promises";
import { isIP } from "node:net";

export interface ValidateProviderBaseUrlOptions {
	/**
	 * When true, skips private/loopback/local IP & DNS restrictions.
	 * Defaults to `process.env.PI_ST_ALLOW_PRIVATE_PROVIDER_URLS === "1"`.
	 */
	allowPrivateUrls?: boolean;
	/** Optional DNS resolver override for unit testing. */
	dnsLookup?: (hostname: string) => Promise<Array<{ address: string; family: number }>>;
}

export class ProviderUrlValidationError extends Error {
	readonly statusCode = 400;
	constructor(message: string) {
		super(message);
		this.name = "ProviderUrlValidationError";
	}
}

const BLOCKED_HOSTNAMES = new Set([
	"localhost",
	"localhost.localdomain",
	"ip6-localhost",
	"ip6-loopback",
	"metadata.google.internal",
	"metadata.goog",
	"instance-data",
	"169.254.169.254",
]);

const BLOCKED_HOSTNAME_SUFFIXES = [".localhost", ".local", ".internal", ".home.arpa", ".localdomain"];

function parseIpv4(ip: string): [number, number, number, number] | null {
	const parts = ip.split(".");
	if (parts.length !== 4) return null;
	const nums: number[] = [];
	for (const part of parts) {
		if (!/^\d{1,3}$/.test(part)) return null;
		const n = Number(part);
		if (!Number.isInteger(n) || n < 0 || n > 255) return null;
		nums.push(n);
	}
	return [nums[0], nums[1], nums[2], nums[3]];
}

export function isPrivateOrReservedIpv4(ip: string): boolean {
	const octets = parseIpv4(ip);
	if (!octets) return true;
	const [a, b, c] = octets;

	// 0.0.0.0/8 ("this" network)
	if (a === 0) return true;
	// 10.0.0.0/8 (RFC 1918)
	if (a === 10) return true;
	// 100.64.0.0/10 (CGNAT / RFC 6598)
	if (a === 100 && b >= 64 && b <= 127) return true;
	// 127.0.0.0/8 (loopback)
	if (a === 127) return true;
	// 169.254.0.0/16 (link-local & cloud metadata 169.254.169.254)
	if (a === 169 && b === 254) return true;
	// 172.16.0.0/12 (RFC 1918)
	if (a === 172 && b >= 16 && b <= 31) return true;
	// 192.0.0.0/24 (IETF protocol assignments)
	if (a === 192 && b === 0 && c === 0) return true;
	// 192.0.2.0/24 (TEST-NET-1)
	if (a === 192 && b === 0 && c === 2) return true;
	// 192.168.0.0/16 (RFC 1918)
	if (a === 192 && b === 168) return true;
	// 198.18.0.0/15 (benchmarking)
	if (a === 198 && (b === 18 || b === 19)) return true;
	// 198.51.100.0/24 (TEST-NET-2)
	if (a === 198 && b === 51 && c === 100) return true;
	// 203.0.113.0/24 (TEST-NET-3)
	if (a === 203 && b === 0 && c === 113) return true;
	// 224.0.0.0/4 (multicast) & 240.0.0.0/4 (reserved/broadcast)
	if (a >= 224) return true;

	return false;
}

function expandIpv6ToGroups(ip: string): number[] | null {
	const cleaned = ip.split("%")[0].toLowerCase();
	if (!cleaned) return null;

	// Handle embedded IPv4 tail (e.g. ::ffff:127.0.0.1)
	const lastColon = cleaned.lastIndexOf(":");
	let working = cleaned;
	if (lastColon !== -1 && cleaned.slice(lastColon + 1).includes(".")) {
		const ipv4 = parseIpv4(cleaned.slice(lastColon + 1));
		if (!ipv4) return null;
		const hi = ((ipv4[0] << 8) | ipv4[1]).toString(16);
		const lo = ((ipv4[2] << 8) | ipv4[3]).toString(16);
		working = `${cleaned.slice(0, lastColon + 1)}${hi}:${lo}`;
	}

	const halves = working.split("::");
	if (halves.length > 2) return null;

	const left = halves[0] ? halves[0].split(":") : [];
	const right = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
	if (halves.length === 1 && left.length !== 8) return null;
	if (halves.length === 2 && left.length + right.length >= 8) return null;

	const missing = halves.length === 2 ? 8 - (left.length + right.length) : 0;
	const fullParts = [...left, ...Array.from({ length: missing }, () => "0"), ...right];
	if (fullParts.length !== 8) return null;

	const groups: number[] = [];
	for (const part of fullParts) {
		if (!/^[0-9a-f]{1,4}$/.test(part)) return null;
		groups.push(Number.parseInt(part, 16));
	}
	return groups;
}

export function isPrivateOrReservedIpv6(ip: string): boolean {
	const groups = expandIpv6ToGroups(ip);
	if (!groups) return true;

	const isAllZeroExceptLast =
		groups[0] === 0 && groups[1] === 0 && groups[2] === 0 && groups[3] === 0 && groups[4] === 0 && groups[5] === 0;

	// :: (unspecified) and ::1 (loopback)
	if (isAllZeroExceptLast && groups[6] === 0 && (groups[7] === 0 || groups[7] === 1)) {
		return true;
	}

	// ::ffff:0:0/96 (IPv4-mapped IPv6)
	if (
		groups[0] === 0 &&
		groups[1] === 0 &&
		groups[2] === 0 &&
		groups[3] === 0 &&
		groups[4] === 0 &&
		groups[5] === 0xffff
	) {
		const ipv4 = `${(groups[6] >> 8) & 0xff}.${groups[6] & 0xff}.${(groups[7] >> 8) & 0xff}.${groups[7] & 0xff}`;
		return isPrivateOrReservedIpv4(ipv4);
	}

	// 64:ff9b::/96 (NAT64 well-known prefix embedding IPv4)
	if (
		groups[0] === 0x0064 &&
		groups[1] === 0xff9b &&
		groups[2] === 0 &&
		groups[3] === 0 &&
		groups[4] === 0 &&
		groups[5] === 0
	) {
		const ipv4 = `${(groups[6] >> 8) & 0xff}.${groups[6] & 0xff}.${(groups[7] >> 8) & 0xff}.${groups[7] & 0xff}`;
		return isPrivateOrReservedIpv4(ipv4);
	}

	// fc00::/7 (Unique Local Addresses: fc00:: - fdff::)
	if ((groups[0] & 0xfe00) === 0xfc00) return true;
	// fe80::/10 (Link-local unicast)
	if ((groups[0] & 0xffc0) === 0xfe80) return true;
	// fec0::/10 (Deprecated site-local)
	if ((groups[0] & 0xffc0) === 0xfec0) return true;
	// ff00::/8 (Multicast)
	if ((groups[0] & 0xff00) === 0xff00) return true;
	// 2001:db8::/32 (Documentation)
	if (groups[0] === 0x2001 && groups[1] === 0x0db8) return true;

	return false;
}

export function isPrivateOrReservedIp(ip: string): boolean {
	const cleaned = ip.replace(/^\[|\]$/g, "").trim();
	const family = isIP(cleaned);
	if (family === 4) return isPrivateOrReservedIpv4(cleaned);
	if (family === 6) return isPrivateOrReservedIpv6(cleaned);
	return true;
}

export function isPrivateUrlsAllowed(options?: ValidateProviderBaseUrlOptions): boolean {
	if (options?.allowPrivateUrls !== undefined) {
		return options.allowPrivateUrls;
	}
	return process.env.PI_ST_ALLOW_PRIVATE_PROVIDER_URLS === "1";
}

/**
 * Synchronous structural validation of a provider `baseURL` (protocol, credentials,
 * hostname syntax, and literal private/loopback/metadata IP blocking).
 */
export function validateProviderBaseUrlSync(rawUrl: string, options?: ValidateProviderBaseUrlOptions): URL {
	const trimmed = rawUrl.trim();
	if (!trimmed) {
		throw new ProviderUrlValidationError("Provider baseURL must not be empty");
	}

	let parsed: URL;
	try {
		parsed = new URL(trimmed);
	} catch {
		throw new ProviderUrlValidationError(`Invalid provider baseURL: "${trimmed}"`);
	}

	if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
		throw new ProviderUrlValidationError(
			`Unsupported provider baseURL protocol "${parsed.protocol}": only http: and https: are allowed`,
		);
	}

	if (parsed.username || parsed.password) {
		throw new ProviderUrlValidationError("Provider baseURL must not contain embedded credentials");
	}

	const rawHost = parsed.hostname.toLowerCase();
	if (!rawHost) {
		throw new ProviderUrlValidationError("Provider baseURL must include a valid hostname");
	}

	const allowPrivate = isPrivateUrlsAllowed(options);
	if (allowPrivate) {
		return parsed;
	}

	if (rawHost.endsWith(".")) {
		throw new ProviderUrlValidationError("Provider baseURL hostname must not end with a trailing dot");
	}

	const strippedHost = rawHost.replace(/^\[|\]$/g, "");
	if (BLOCKED_HOSTNAMES.has(strippedHost)) {
		throw new ProviderUrlValidationError(`Provider baseURL host "${strippedHost}" is blocked (local/metadata address)`);
	}

	for (const suffix of BLOCKED_HOSTNAME_SUFFIXES) {
		if (strippedHost.endsWith(suffix)) {
			throw new ProviderUrlValidationError(
				`Provider baseURL host "${strippedHost}" is blocked (local/internal domain)`,
			);
		}
	}

	// Single-label hostnames without dots (e.g. `redis`, `metadata`, `intranet`) are internal
	const ipFamily = isIP(strippedHost);
	if (ipFamily === 0 && !strippedHost.includes(".")) {
		throw new ProviderUrlValidationError(`Provider baseURL host "${strippedHost}" must be a public FQDN`);
	}

	if (ipFamily === 4 && isPrivateOrReservedIpv4(strippedHost)) {
		throw new ProviderUrlValidationError(`Provider baseURL IP "${strippedHost}" is in a private or reserved range`);
	}

	if (ipFamily === 6 && isPrivateOrReservedIpv6(strippedHost)) {
		throw new ProviderUrlValidationError(`Provider baseURL IPv6 "${strippedHost}" is in a private or reserved range`);
	}

	return parsed;
}

/**
 * Full async SSRF validation of a provider `baseURL`, including DNS resolution checks
 * to block hostnames that resolve to loopback, RFC1918, link-local, or metadata IPs.
 */
export async function validateProviderBaseUrl(rawUrl: string, options?: ValidateProviderBaseUrlOptions): Promise<URL> {
	const parsed = validateProviderBaseUrlSync(rawUrl, options);
	if (isPrivateUrlsAllowed(options)) {
		return parsed;
	}

	const strippedHost = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "");
	if (isIP(strippedHost) !== 0) {
		return parsed;
	}

	const resolveDns = options?.dnsLookup ?? (async (host: string) => lookup(host, { all: true, verbatim: true }));

	let records: Array<{ address: string; family: number }>;
	try {
		records = await resolveDns(strippedHost);
	} catch {
		throw new ProviderUrlValidationError(`Unable to resolve provider baseURL hostname "${strippedHost}"`);
	}

	if (!records || records.length === 0) {
		throw new ProviderUrlValidationError(`Provider baseURL hostname "${strippedHost}" resolved to no addresses`);
	}

	for (const rec of records) {
		if (isPrivateOrReservedIp(rec.address)) {
			throw new ProviderUrlValidationError(
				`Provider baseURL hostname "${strippedHost}" resolved to private/reserved IP "${rec.address}"`,
			);
		}
	}

	return parsed;
}
