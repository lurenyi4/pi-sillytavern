import { createHash } from "node:crypto";

/**
 * Generates an ASCII kebab-case slug from `name`. When ASCII stripping produces an
 * empty string for a non-empty name (e.g. pure CJK/non-ASCII names like `"山海"` or
 * `"花火"`), falls back to a deterministic short SHA-256 hash slug (`<hashPrefix>-<10hex>`)
 * so distinct names never collapse onto a single constant ID.
 */
export function slugifyWithHashFallback(name: string, hashPrefix: string, emptyFallback: string): string {
	const trimmed = name.trim();
	const asciiSlug = trimmed
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "");
	if (asciiSlug) {
		return asciiSlug;
	}
	if (trimmed.length > 0) {
		const hash = createHash("sha256").update(trimmed, "utf8").digest("hex").slice(0, 10);
		return `${hashPrefix}-${hash}`;
	}
	return emptyFallback;
}
