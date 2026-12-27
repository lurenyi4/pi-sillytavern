import { createHash } from "node:crypto";
import type { PromptMessage, TokenEstimator } from "./types.ts";

/**
 * Normalizes line endings and trims trailing whitespace per line so
 * canonical text is platform-independent and byte-deterministic.
 */
export function normalizeText(text: string): string {
	return text.replace(/\r\n?/g, "\n").trim();
}

/**
 * Deterministic SHA-256 hex digest over UTF-8 text.
 */
export function sha256Hex(input: string): string {
	return createHash("sha256").update(input, "utf8").digest("hex");
}

/**
 * Deterministic canonical JSON serialization of an array of PromptMessages.
 * Only serializes semantic fields (`role`, `name`, `content`) so metadata
 * never causes spurious hash changes.
 */
export function canonicalizeMessages(messages: readonly PromptMessage[]): string {
	const normalized = messages.map((msg) => ({
		role: msg.role,
		...(msg.name ? { name: msg.name } : {}),
		content: msg.content,
	}));
	return JSON.stringify(normalized);
}

/**
 * Fast, deterministic token estimator with CJK awareness:
 * - ASCII / Latin text: ~4 chars per token
 * - CJK characters: ~1.5 chars per token
 */
export const defaultTokenEstimator: TokenEstimator = (text: string): number => {
	if (!text) return 0;
	let cjkCount = 0;
	for (let i = 0; i < text.length; i++) {
		const code = text.charCodeAt(i);
		if (
			(code >= 0x4e00 && code <= 0x9fff) ||
			(code >= 0x3040 && code <= 0x30ff) ||
			(code >= 0xac00 && code <= 0xd7af)
		) {
			cjkCount++;
		}
	}
	const nonCjkCount = text.length - cjkCount;
	return Math.ceil(nonCjkCount / 4 + cjkCount / 1.5);
};

export function estimateMessagesTokens(
	messages: readonly PromptMessage[],
	estimator: TokenEstimator = defaultTokenEstimator,
): number {
	let total = 0;
	for (const msg of messages) {
		// Small per-message framing overhead (~4 tokens)
		total += 4 + estimator(msg.content) + (msg.name ? estimator(msg.name) : 0);
	}
	return total;
}
