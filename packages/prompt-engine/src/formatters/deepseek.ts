import type { MessageRole } from "@pi-sillytavern/core";
import { stripReasoningTags } from "../compiler.ts";
import { sha256Hex } from "../hash.ts";
import type { CompiledPrompt, PromptMessage } from "../types.ts";

export interface DeepSeekChatMessage {
	role: MessageRole;
	content: string;
	name?: string;
}

export interface DeepSeekFormattedPrompt {
	/** Complete ordered messages ready for DeepSeek / OpenAI-compatible chat completions. */
	messages: DeepSeekChatMessage[];
	/** Number of leading messages belonging to the stable Tier 0 + Tier 1 prefix. */
	stablePrefixMessageCount: number;
	/** Exact deterministic JSON string of the stable Tier 0 + Tier 1 messages. */
	stablePrefixJson: string;
	/** SHA-256 hash of `stablePrefixJson` for verifying byte-identical KV prefix stability. */
	stablePrefixHash: string;
}

export interface DeepSeekFormatOptions {
	/** Merge adjacent Tier 0 system blocks into a single leading system message (default: true). */
	mergeTier0System?: boolean;
	/** Merge adjacent Tier 2 system injections into a single tail system message (default: true). */
	mergeTier2System?: boolean;
	/** Strip `<think>...</think>` blocks from assistant messages (default: true). */
	stripReasoningContent?: boolean;
}

export interface DeepSeekUsageLike {
	prompt_tokens?: number;
	completion_tokens?: number;
	total_tokens?: number;
	prompt_cache_hit_tokens?: number;
	prompt_cache_miss_tokens?: number;
	prompt_tokens_details?: {
		cached_tokens?: number;
	};
	completion_tokens_details?: {
		reasoning_tokens?: number;
	};
}

export interface DeepSeekCacheStats {
	promptTokens: number;
	cacheHitTokens: number | undefined;
	cacheMissTokens: number | undefined;
	hitRate: number | undefined;
}

function resolveStablePrefixEndIndex(compiled: CompiledPrompt): number {
	if (
		typeof compiled.stablePrefixEndIndex === "number" &&
		Number.isInteger(compiled.stablePrefixEndIndex) &&
		compiled.stablePrefixEndIndex >= 0 &&
		compiled.stablePrefixEndIndex <= compiled.allMessages.length
	) {
		return compiled.stablePrefixEndIndex;
	}
	const idx = compiled.allMessages.findIndex((m) => m.tier === 2);
	return idx === -1 ? compiled.allMessages.length : idx;
}

function toDeepSeekMessagesTierAware(
	messages: readonly PromptMessage[],
	mergeableTier: 0 | 2 | null,
	stripReasoning: boolean,
): DeepSeekChatMessage[] {
	const result: DeepSeekChatMessage[] = [];
	let lastTier: PromptMessage["tier"] | null = null;

	for (const msg of messages) {
		const content = stripReasoning && msg.role === "assistant" ? stripReasoningTags(msg.content) : msg.content;
		if (!content) continue;

		const last = result[result.length - 1];
		if (
			mergeableTier !== null &&
			msg.tier === mergeableTier &&
			lastTier === mergeableTier &&
			msg.role === "system" &&
			last &&
			last.role === "system" &&
			!msg.name &&
			!last.name
		) {
			last.content = `${last.content}\n\n${content}`;
		} else {
			result.push({
				role: msg.role,
				content,
				...(msg.name ? { name: msg.name } : {}),
			});
			lastTier = msg.tier;
		}
	}

	return result;
}

/**
 * Formats a `CompiledPrompt` for DeepSeek (`deepseek-chat` / `deepseek-reasoner`)
 * and OpenAI-compatible chat completion APIs.
 *
 * - Serializes `compiled.allMessages` in wire-faithful order (preserving depth-spliced Tier 2 blocks).
 * - Enforces byte-identical message prefix serialization across turns up to `stablePrefixEndIndex`.
 * - Never merges Tier 1 messages with adjacent Tier 0, Tier 1, or Tier 2 messages.
 * - Keeps `reasoning_content` strictly out of assistant history messages so DeepSeek-R1/V3
 *   KV cache stays compact and uncorrupted.
 */
export function formatForDeepSeek(
	compiled: CompiledPrompt,
	options: DeepSeekFormatOptions = {},
): DeepSeekFormattedPrompt {
	const mergeTier0System = options.mergeTier0System ?? true;
	const mergeTier2System = options.mergeTier2System ?? true;
	const stripReasoningContent = options.stripReasoningContent ?? true;

	const prefixEnd = resolveStablePrefixEndIndex(compiled);
	const prefixSlice = compiled.allMessages.slice(0, prefixEnd);
	const suffixSlice = compiled.allMessages.slice(prefixEnd);

	// Prefix contains Tier 0 (optionally merged across adjacent Tier 0 system blocks)
	// followed by Tier 1 (strictly append-only, never merged).
	const stablePrefixMessages = toDeepSeekMessagesTierAware(
		prefixSlice,
		mergeTier0System ? 0 : null,
		stripReasoningContent,
	);
	// Suffix preserves exact wire order; merges adjacent system messages ONLY when both belong to Tier 2.
	const suffixMessages = toDeepSeekMessagesTierAware(suffixSlice, mergeTier2System ? 2 : null, stripReasoningContent);

	const stablePrefixJson = JSON.stringify(stablePrefixMessages);
	const stablePrefixHash = sha256Hex(stablePrefixJson);

	return {
		messages: [...stablePrefixMessages, ...suffixMessages],
		stablePrefixMessageCount: stablePrefixMessages.length,
		stablePrefixJson,
		stablePrefixHash,
	};
}

/**
 * Parses DeepSeek's `prompt_cache_hit_tokens` / `prompt_cache_miss_tokens`
 * (or OpenAI's `prompt_tokens_details.cached_tokens`) into normalized cache statistics.
 * Preserves `undefined` when the provider omits cache-read fields (distinct from explicit `0`).
 */
export function computeDeepSeekCacheStats(usage?: DeepSeekUsageLike): DeepSeekCacheStats {
	const rawHit =
		typeof usage?.prompt_cache_hit_tokens === "number" && Number.isFinite(usage.prompt_cache_hit_tokens)
			? usage.prompt_cache_hit_tokens
			: typeof usage?.prompt_tokens_details?.cached_tokens === "number" &&
					Number.isFinite(usage.prompt_tokens_details.cached_tokens)
				? usage.prompt_tokens_details.cached_tokens
				: undefined;
	const rawPromptTokens = Math.max(0, usage?.prompt_tokens ?? 0);

	if (rawHit === undefined) {
		const missTokens =
			typeof usage?.prompt_cache_miss_tokens === "number" && Number.isFinite(usage.prompt_cache_miss_tokens)
				? Math.max(0, usage.prompt_cache_miss_tokens)
				: undefined;
		return {
			promptTokens: rawPromptTokens,
			cacheHitTokens: undefined,
			cacheMissTokens: missTokens,
			hitRate: undefined,
		};
	}

	const hitTokens = Math.max(0, rawHit);
	const missTokens = Math.max(0, usage?.prompt_cache_miss_tokens ?? Math.max(0, rawPromptTokens - hitTokens));
	const totalPrompt = rawPromptTokens > 0 ? rawPromptTokens : hitTokens + missTokens;
	const hitRate = totalPrompt > 0 ? Math.min(1, hitTokens / totalPrompt) : 0;

	return {
		promptTokens: totalPrompt,
		cacheHitTokens: hitTokens,
		cacheMissTokens: missTokens,
		hitRate,
	};
}
