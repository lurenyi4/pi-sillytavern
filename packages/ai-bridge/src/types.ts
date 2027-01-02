import type { CompiledPrompt } from "@pi-sillytavern/prompt-engine";

export interface UsageMetrics {
	/** Total prompt / input tokens processed (cached + uncached). */
	inputTokens: number;
	/** Generated completion / output tokens. */
	outputTokens: number;
	/** Prompt tokens served from provider KV / explicit cache (`undefined` when provider omits cache-read reporting). */
	cacheReadTokens?: number;
	/** Prompt tokens written into explicit cache during this call (if any). */
	cacheWriteTokens: number;
	/** Total tokens (`inputTokens + outputTokens`). */
	totalTokens: number;
	/** Reasoning / thinking tokens (DeepSeek-R1, Gemini Thinking, etc.). */
	reasoningTokens?: number;
	/** Normalized cache hit ratio (`cacheReadTokens / inputTokens`, clamped 0..1; `undefined` when cache-read is unreported). */
	cacheHitRate?: number;
	/** True when telemetry (e.g. cacheReadTokens) is synthetically simulated by FauxProvider rather than reported by a live LLM API. */
	simulated?: boolean;
}

export interface CacheOptions {
	/** Enable provider prompt caching features (default: true). */
	enabled?: boolean;
	/** Optional chat/session identifier to isolate explicit caches per conversation. */
	sessionId?: string;
	/** Minimum prefix tokens to trigger Gemini explicit `cachedContents` (default: 4096). */
	explicitCacheMinTokens?: number;
	/** Uncached Tier 1 token delta threshold before refreshing Gemini explicit `cachedContents` (default: 4096). */
	explicitCacheRefreshDeltaTokens?: number;
	/** TTL in seconds for explicit context caches (default: 3600). */
	ttlSeconds?: number;
	/** Refresh explicit cache TTL when remaining lifetime falls below this threshold in seconds (default: 300). */
	refreshThresholdSeconds?: number;
	/** Optional prefix for cache display names. */
	cacheKeyPrefix?: string;
	/**
	 * Hint for provider prompt cache retention (`"short"` or `"long"`).
	 * Note: DeepSeek and DeepSeek-targeted endpoints ignore OpenAI-only
	 * `prompt_cache_key` / `prompt_cache_retention` parameters.
	 */
	cacheRetention?: "short" | "long";
}

export interface GenerateRequest {
	compiledPrompt: CompiledPrompt;
	model: string;
	temperature?: number;
	topP?: number;
	topK?: number;
	maxTokens?: number;
	stopSequences?: string[];
	signal?: AbortSignal;
	cache?: CacheOptions;
}

export type StreamEvent =
	| {
			type: "start";
			provider: string;
			model: string;
			cacheKey?: string;
			explicitCacheUsed?: boolean;
	  }
	| {
			type: "text_delta";
			text: string;
	  }
	| {
			type: "reasoning_delta";
			text: string;
	  }
	| {
			type: "usage";
			usage: UsageMetrics;
	  }
	| {
			type: "done";
			content: string;
			reasoning?: string;
			usage: UsageMetrics;
			finishReason?: string;
	  }
	| {
			type: "error";
			error: Error;
	  };

export interface GenerateResult {
	provider: string;
	model: string;
	content: string;
	reasoning?: string;
	usage: UsageMetrics;
	finishReason?: string;
	cacheKey?: string;
	explicitCacheUsed?: boolean;
}

export interface LLMProvider {
	readonly name: string;
	stream(request: GenerateRequest): AsyncGenerator<StreamEvent, void, unknown>;
	complete(request: GenerateRequest): Promise<GenerateResult>;
}
