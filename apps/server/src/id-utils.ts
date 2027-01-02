import { randomUUID } from "node:crypto";
import { PRESET_SCRIPT_OWNER_PREFIX } from "./store-script-helpers.ts";

export const MAX_SAFE_ID_LENGTH = 96;
export const SAFE_ID_RE = /^[a-zA-Z0-9._-]+$/;

export function sanitizeId(raw: string, fallbackPrefix = "item"): string {
	const cleaned = raw.replace(/[^a-zA-Z0-9._-]+/g, "_").replace(/^_+|_+$/g, "");
	if (!cleaned || cleaned.includes("..")) {
		return `${fallbackPrefix}-${randomUUID().slice(0, 8)}`;
	}
	return cleaned.slice(0, MAX_SAFE_ID_LENGTH);
}

export function assertSafeId(id: string): void {
	if (!id || !SAFE_ID_RE.test(id) || id.includes("..")) {
		throw new Error(`Invalid resource id: "${id}"`);
	}
}

/**
 * Formats `<base>-<suffix>` within `MAX_SAFE_ID_LENGTH` (96 chars) by slicing `base`
 * before appending `-${suffix}` so truncation never collapses back to `base`.
 */
export function formatSuffixedId(base: string, suffix: string, fallbackPrefix = "item"): string {
	const safeBase = sanitizeId(base, fallbackPrefix);
	const safeSuffix = suffix.replace(/[^a-zA-Z0-9._-]+/g, "").slice(0, 32) || randomUUID().slice(0, 8);
	const maxBaseLen = Math.max(1, MAX_SAFE_ID_LENGTH - safeSuffix.length - 1);
	const sliced = safeBase.slice(0, maxBaseLen);
	const trimmedBase = sliced.replace(/[_-]+$/g, "") || sliced;
	return `${trimmedBase}-${safeSuffix}`.slice(0, MAX_SAFE_ID_LENGTH);
}

/**
 * Resolves a unique sanitized ID within `MAX_SAFE_ID_LENGTH` using bounded sequential
 * disambiguation (`-2`, `-3`, ...) followed by a bounded random-hash fallback so
 * collisions at 96-char truncation can never spin in an infinite loop.
 */
export async function resolveUniqueId(
	preferredId: string,
	fallbackPrefix: string,
	isAvailable: (candidate: string) => boolean | Promise<boolean>,
	maxSequentialAttempts = 1000,
): Promise<string> {
	const base = sanitizeId(preferredId, fallbackPrefix);
	if (await isAvailable(base)) {
		return base;
	}
	for (let suffix = 2; suffix < 2 + maxSequentialAttempts; suffix++) {
		const candidate = formatSuffixedId(base, String(suffix), fallbackPrefix);
		if (candidate !== base && (await isAvailable(candidate))) {
			return candidate;
		}
	}
	for (let attempt = 0; attempt < 32; attempt++) {
		const candidate = formatSuffixedId(base, randomUUID().slice(0, 8), fallbackPrefix);
		if (await isAvailable(candidate)) {
			return candidate;
		}
	}
	throw new Error(`Unable to allocate unique ${fallbackPrefix} id for "${preferredId}"`);
}

/**
 * Prevents non-preset resource IDs (characters, modules) from colliding with
 * reserved script owner partitions (`"global"` and `PRESET_SCRIPT_OWNER_PREFIX`),
 * matched case-insensitively to remain safe on case-insensitive filesystems.
 */
export function ensureNonReservedOwnerId(id: string, fallbackPrefix: string): string {
	const lower = id.toLowerCase();
	if (lower === "global" || lower.startsWith(PRESET_SCRIPT_OWNER_PREFIX.toLowerCase())) {
		return sanitizeId(`${fallbackPrefix}-${id}`, fallbackPrefix);
	}
	return id;
}
