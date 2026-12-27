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
	cacheHitTokens: number;
	cacheMissTokens: number;
	hitRate: number;
}

function toDeepSeekMessages(
	messages: readonly PromptMessage[],
	mergeSystem: boolean,
	stripReasoning: boolean,
): DeepSeekChatMessage[] {
	const result: DeepSeekChatMessage[] = [];

	for (const msg of messages) {
		const content = stripReasoning && msg.role === "assistant" ? stripReasoningTags(msg.content) : msg.content;
		if (!content) continue;

		const last = result[result.length - 1];
		if (mergeSystem && msg.role === "system" && last && last.role === "system" && !msg.name && !last.name) {
			last.content = `${last.content}\n\n${content}`;
		} else {
			result.push({
				role: msg.role,
				content,
				...(msg.name ? { name: msg.name } : {}),
			});
		}
	}

	return result;
}

/**
 * Formats a `CompiledPrompt` for DeepSeek (`deepseek-chat` / `deepseek-reasoner`)
 * and OpenAI-compatible chat completion APIs.
 *
 * - Enforces byte-identical message prefix serialization across turns.
 * - Never merges Tier 2 into Tier 1 or retroactively alters Tier 0/1 messages.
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

	const tier0Messages = toDeepSeekMessages(compiled.tier0.blocks, mergeTier0System, stripReasoningContent);
	// Tier 1 is strictly append-only; never merge across messages so each appended turn
	// preserves every preceding message byte-for-byte.
	const tier1Messages = toDeepSeekMessages(compiled.tier1.messages, false, stripReasoningContent);
	const tier2Messages = toDeepSeekMessages(compiled.tier2.blocks, mergeTier2System, stripReasoningContent);

	const stablePrefixMessages = [...tier0Messages, ...tier1Messages];
	const stablePrefixJson = JSON.stringify(stablePrefixMessages);
	const stablePrefixHash = sha256Hex(stablePrefixJson);

	return {
		messages: [...stablePrefixMessages, ...tier2Messages],
		stablePrefixMessageCount: stablePrefixMessages.length,
		stablePrefixJson,
		stablePrefixHash,
	};
}

/**
 * Parses DeepSeek's `prompt_cache_hit_tokens` / `prompt_cache_miss_tokens`
 * (or OpenAI's `prompt_tokens_details.cached_tokens`) into normalized cache statistics.
 */
export function computeDeepSeekCacheStats(usage?: DeepSeekUsageLike): DeepSeekCacheStats {
	const hitTokens = Math.max(0, usage?.prompt_cache_hit_tokens ?? usage?.prompt_tokens_details?.cached_tokens ?? 0);
	const rawPromptTokens = Math.max(0, usage?.prompt_tokens ?? 0);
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
