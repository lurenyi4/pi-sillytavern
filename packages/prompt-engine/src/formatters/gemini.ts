import { defaultTokenEstimator, sha256Hex } from "../hash.ts";
import type { CompiledPrompt, PromptMessage, TokenEstimator } from "../types.ts";

export interface GeminiPart {
	text: string;
}

export interface GeminiContent {
	role: "user" | "model";
	parts: GeminiPart[];
}

export interface GeminiCacheablePrefix {
	systemInstruction?: GeminiContent;
	contents: GeminiContent[];
	/** Deterministic SHA-256 hash of the exact serialized cacheable prefix (systemInstruction + contents). */
	prefixHash: string;
	estimatedTokens: number;
	eligibleForExplicitCache: boolean;
}

export interface GeminiFormattedPrompt {
	systemInstruction?: GeminiContent;
	/** Complete contents array for implicit caching / standard generateContent calls. */
	contents: GeminiContent[];
	/** Exact Tier 0 + Tier 1 prefix suitable for Gemini Explicit Context Caching (`cachedContents`). */
	cacheablePrefix: GeminiCacheablePrefix;
	/** Only the Tier 2 uncached suffix contents to send alongside `cachedContent`. */
	suffixContents: GeminiContent[];
}

export interface GeminiFormatOptions {
	/** Minimum estimated tokens required to mark prefix eligible for explicit `cachedContents` (default: 4096). */
	explicitCacheMinTokens?: number;
	tokenEstimator?: TokenEstimator;
}

export interface GeminiUsageMetadataLike {
	promptTokenCount?: number;
	candidatesTokenCount?: number;
	cachedContentTokenCount?: number;
	thoughtsTokenCount?: number;
	totalTokenCount?: number;
}

export interface GeminiCacheStats {
	promptTokenCount: number;
	cachedContentTokenCount: number;
	uncachedPromptTokenCount: number;
	hitRate: number;
}

function mapRoleToGemini(role: PromptMessage["role"]): "user" | "model" {
	return role === "assistant" ? "model" : "user";
}

/**
 * Converts PromptMessages to GeminiContent[] enforcing strict `user`/`model` alternation
 * by merging adjacent messages that map to the same Gemini role.
 */
function toAlternatingGeminiContents(messages: readonly PromptMessage[]): GeminiContent[] {
	const result: GeminiContent[] = [];

	for (const msg of messages) {
		const role = mapRoleToGemini(msg.role);
		const text = msg.role === "system" ? `[System Note]\n${msg.content}` : msg.content;
		const last = result[result.length - 1];
		if (last && last.role === role) {
			last.parts = [...last.parts, { text }];
		} else {
			result.push({ role, parts: [{ text }] });
		}
	}

	return result;
}

/**
 * Formats a `CompiledPrompt` for Google Gemini (`@google/genai`).
 *
 * - Cleanly separates Tier 0 system messages into `systemInstruction`.
 * - Enforces strict `user`/`model` alternation.
 * - Computes the exact `cacheablePrefix` boundary for Gemini Explicit Context Caching
 *   (`cachedContents`) and Implicit Caching without mutating Tier 0/1 when Tier 2 changes.
 */
export function formatForGemini(compiled: CompiledPrompt, options: GeminiFormatOptions = {}): GeminiFormattedPrompt {
	const explicitCacheMinTokens = options.explicitCacheMinTokens ?? 4096;
	const tokenEstimator = options.tokenEstimator ?? defaultTokenEstimator;

	const tier0SystemTexts: string[] = [];
	const tier0NonSystem: PromptMessage[] = [];

	for (const block of compiled.tier0.blocks) {
		if (block.role === "system") {
			tier0SystemTexts.push(block.content);
		} else {
			tier0NonSystem.push(block);
		}
	}

	const systemInstruction: GeminiContent | undefined =
		tier0SystemTexts.length > 0 ? { role: "user", parts: [{ text: tier0SystemTexts.join("\n\n") }] } : undefined;

	const prefixMessages = [...tier0NonSystem, ...compiled.tier1.messages];
	const prefixContents = toAlternatingGeminiContents(prefixMessages);
	const suffixContents = toAlternatingGeminiContents(compiled.tier2.blocks);

	// Full contents for implicit caching / standard calls: combine prefix + suffix
	// while enforcing strict alternation at the boundary without mutating `prefixContents`.
	const fullContents: GeminiContent[] = prefixContents.map((c) => ({
		role: c.role,
		parts: [...c.parts],
	}));

	for (const suffixItem of suffixContents) {
		const last = fullContents[fullContents.length - 1];
		if (last && last.role === suffixItem.role) {
			last.parts = [...last.parts, ...suffixItem.parts];
		} else {
			fullContents.push({ role: suffixItem.role, parts: [...suffixItem.parts] });
		}
	}

	// Ensure at least one content item exists if suffixContents is empty (Gemini API requirement)
	const effectiveSuffixContents: GeminiContent[] =
		suffixContents.length > 0 ? suffixContents : [{ role: "user", parts: [{ text: "Continue." }] }];

	const prefixPayloadForHash = JSON.stringify({
		systemInstruction: systemInstruction ?? null,
		contents: prefixContents,
	});
	const prefixHash = sha256Hex(prefixPayloadForHash);

	let estimatedPrefixTokens = 0;
	if (systemInstruction) {
		for (const part of systemInstruction.parts) {
			estimatedPrefixTokens += tokenEstimator(part.text);
		}
	}
	for (const item of prefixContents) {
		for (const part of item.parts) {
			estimatedPrefixTokens += 4 + tokenEstimator(part.text);
		}
	}

	return {
		systemInstruction,
		contents: fullContents.length > 0 ? fullContents : effectiveSuffixContents,
		cacheablePrefix: {
			systemInstruction,
			contents: prefixContents,
			prefixHash,
			estimatedTokens: estimatedPrefixTokens,
			eligibleForExplicitCache: estimatedPrefixTokens >= explicitCacheMinTokens,
		},
		suffixContents: effectiveSuffixContents,
	};
}

/**
 * Extracts exact cache-hit statistics from Gemini `usageMetadata`.
 */
export function computeGeminiCacheStats(usage?: GeminiUsageMetadataLike): GeminiCacheStats {
	const promptTokenCount = Math.max(0, usage?.promptTokenCount ?? 0);
	const cachedContentTokenCount = Math.max(0, usage?.cachedContentTokenCount ?? 0);
	const uncachedPromptTokenCount = Math.max(0, promptTokenCount - cachedContentTokenCount);
	const hitRate = promptTokenCount > 0 ? Math.min(1, cachedContentTokenCount / promptTokenCount) : 0;

	return {
		promptTokenCount,
		cachedContentTokenCount,
		uncachedPromptTokenCount,
		hitRate,
	};
}
