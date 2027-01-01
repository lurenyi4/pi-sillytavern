import { GoogleGenAI } from "@google/genai";
import { computeGeminiCacheStats, formatForGemini, type GeminiContent } from "@pi-sillytavern/prompt-engine";
import { isSameOriginUrl } from "../pi-config-types.ts";
import type { GenerateRequest, GenerateResult, LLMProvider, StreamEvent, UsageMetrics } from "../types.ts";
import { collectStreamCompletion, normalizeUsage } from "../usage.ts";
import {
	computePrefixSliceHash,
	isStaleCachedContentError,
	mergeAlternatingContents,
	parseExpireTimeMs,
	sliceCachedPrefixContents,
} from "./gemini-cache-helpers.ts";
import {
	createFetchGeminiClient,
	DEFAULT_GEMINI_BASE_URL,
	type GeminiCachedContentLike,
	type GeminiClientLike,
	type GeminiStreamChunkLike,
	type GeminiStreamPartLike,
} from "./gemini-fetch-client.ts";

export type { GeminiCachedContentLike, GeminiClientLike, GeminiStreamChunkLike, GeminiStreamPartLike };

export interface GeminiProviderOptions {
	apiKey?: string;
	authType?: "api_key" | "oauth";
	baseURL?: string;
	headers?: Record<string, string>;
	providerName?: string;
	client?: GeminiClientLike;
	/** Optional custom fetch implementation (e.g. SSRF-safe pinned-IP fetch). */
	fetch?: typeof fetch;
	/** Default minimum tokens to trigger explicit `cachedContents` (default: 4096). */
	defaultExplicitCacheMinTokens?: number;
	/** Uncached Tier 1 token delta threshold before recreating explicit `cachedContents` (default: 4096). */
	explicitCacheRefreshDeltaTokens?: number;
	/** Default TTL in seconds for explicit caches (default: 3600). */
	defaultTtlSeconds?: number;
	/** Default refresh window in seconds before expiry (default: 300). */
	defaultRefreshThresholdSeconds?: number;
	/** Maximum number of explicit cache handles retained in memory (default: 64). */
	maxCacheEntries?: number;
	/** Clock function for deterministic testing (default: Date.now). */
	now?: () => number;
}

interface ExplicitCacheEntry {
	name: string;
	expiresAtMs: number;
	tokenCount: number;
	cachedMessageCount: number;
	lastCachedPartsCount: number;
	cachedTier1Tokens: number;
	cachedPrefixHash: string;
}

/**
 * Google Gemini streaming provider (`@google/genai`).
 *
 * Features:
 * - Automatic Explicit Context Caching (`cachedContents`) when static Tier 0 + Tier 1 prefix
 *   meets the token threshold, with checkpointed reuse by `(model, tier0Hash)` across turns
 *   and TTL refresh.
 * - Graceful fallback to Implicit Caching when explicit caching is disabled, below threshold,
 *   or unavailable for a model.
 * - Normalized `UsageMetrics` with `cacheReadTokens`, `cacheWriteTokens`, `reasoningTokens`,
 *   and `cacheHitRate`.
 */
export const DEFAULT_GEMINI_PROMPT_CACHE_TTL_SECONDS = 3600;

export class GeminiProvider implements LLMProvider {
	readonly name: string;
	private readonly client: GeminiClientLike;
	private readonly explicitCacheMinTokens: number;
	private readonly explicitCacheRefreshDeltaTokens: number;
	private readonly defaultTtlSeconds: number;
	private readonly defaultRefreshThresholdSeconds: number;
	private readonly maxCacheEntries: number;
	private readonly now: () => number;
	private readonly cacheRegistry = new Map<string, ExplicitCacheEntry>();

	constructor(options: GeminiProviderOptions = {}) {
		this.name = options.providerName ?? "gemini";
		const trimmedBaseURL = options.baseURL?.trim() || undefined;
		const allowEnvFallback = isSameOriginUrl(trimmedBaseURL, DEFAULT_GEMINI_BASE_URL);
		const resolvedApiKey = options.apiKey ?? (allowEnvFallback ? undefined : "");
		const httpOptions: Record<string, unknown> = {};
		if (trimmedBaseURL) {
			httpOptions.baseUrl = trimmedBaseURL;
		}
		if (options.headers && Object.keys(options.headers).length > 0) {
			httpOptions.headers = { ...options.headers };
		}
		this.client =
			options.client ??
			(options.fetch || options.authType === "oauth"
				? createFetchGeminiClient({
						apiKey: resolvedApiKey,
						authType: options.authType,
						baseURL: trimmedBaseURL,
						headers: options.headers,
						fetch: options.fetch ?? globalThis.fetch,
					})
				: (new GoogleGenAI({
						vertexai: false,
						apiKey: resolvedApiKey,
						...(Object.keys(httpOptions).length > 0 ? { httpOptions } : {}),
					}) as unknown as GeminiClientLike));
		this.explicitCacheMinTokens = options.defaultExplicitCacheMinTokens ?? 4096;
		this.explicitCacheRefreshDeltaTokens = options.explicitCacheRefreshDeltaTokens ?? 4096;
		this.defaultTtlSeconds = options.defaultTtlSeconds ?? DEFAULT_GEMINI_PROMPT_CACHE_TTL_SECONDS;
		this.defaultRefreshThresholdSeconds = options.defaultRefreshThresholdSeconds ?? 300;
		this.maxCacheEntries = Math.max(1, options.maxCacheEntries ?? 64);
		this.now = options.now ?? (() => Date.now());
	}

	/** Prompt cache TTL metadata in seconds for Gemini explicit context caches. */
	get promptCacheTtlSeconds(): number {
		return this.defaultTtlSeconds;
	}

	private evictRemoteCache(cacheName: string | undefined): void {
		if (!cacheName || !this.client.caches?.delete) return;
		try {
			void Promise.resolve(this.client.caches.delete({ name: cacheName })).catch(() => {
				// Best-effort remote eviction; never fail generation on delete errors
			});
		} catch {
			// Ignore synchronous mock/client delete errors
		}
	}

	private pruneCacheRegistry(nowMs: number): void {
		for (const [key, entry] of this.cacheRegistry) {
			if (!Number.isFinite(entry.expiresAtMs) || entry.expiresAtMs <= nowMs) {
				this.cacheRegistry.delete(key);
				this.evictRemoteCache(entry.name);
			}
		}
		while (this.cacheRegistry.size > this.maxCacheEntries) {
			const oldestKey = this.cacheRegistry.keys().next().value;
			if (oldestKey === undefined) break;
			const evicted = this.cacheRegistry.get(oldestKey);
			this.cacheRegistry.delete(oldestKey);
			this.evictRemoteCache(evicted?.name);
		}
	}

	private setCacheEntry(key: string, entry: ExplicitCacheEntry, nowMs: number): void {
		const previous = this.cacheRegistry.get(key);
		this.cacheRegistry.delete(key);
		this.cacheRegistry.set(key, entry);
		if (previous && previous.name !== entry.name) {
			this.evictRemoteCache(previous.name);
		}
		this.pruneCacheRegistry(nowMs);
	}

	/** Exposes active explicit cache count for diagnostics/testing. */
	get activeExplicitCacheCount(): number {
		return this.cacheRegistry.size;
	}

	clearExplicitCacheRegistry(): void {
		for (const entry of this.cacheRegistry.values()) {
			this.evictRemoteCache(entry.name);
		}
		this.cacheRegistry.clear();
	}

	/** Explicitly evicts a single cache handle (or all handles when `cacheKey` is omitted) and awaits remote delete. */
	async evictExplicitCache(cacheKey?: string): Promise<void> {
		const targets: string[] = [];
		if (cacheKey) {
			const entry = this.cacheRegistry.get(cacheKey);
			if (entry) {
				this.cacheRegistry.delete(cacheKey);
				targets.push(entry.name);
			}
		} else {
			for (const entry of this.cacheRegistry.values()) {
				targets.push(entry.name);
			}
			this.cacheRegistry.clear();
		}
		if (!this.client.caches?.delete || targets.length === 0) return;
		await Promise.all(
			targets.map(async (name) => {
				try {
					await this.client.caches?.delete?.({ name });
				} catch {
					// Best-effort remote eviction
				}
			}),
		);
	}

	private async resolveExplicitCache(
		model: string,
		formatted: ReturnType<typeof formatForGemini>,
		request: GenerateRequest,
	): Promise<{
		cacheName?: string;
		cacheWriteTokens: number;
		cacheKey: string;
		uncachedPrefixRemainder?: GeminiContent[];
	}> {
		const cacheOpts = request.cache;
		const tier0Hash = request.compiledPrompt.tier0.prefixHash;
		const sessionScope = cacheOpts?.sessionId?.trim() || "default";
		const cacheKey = `${model}:${sessionScope}:${tier0Hash}`;

		if (cacheOpts?.enabled === false || !this.client.caches) {
			return { cacheWriteTokens: 0, cacheKey };
		}

		if (!formatted.cacheablePrefix.eligibleForExplicitCache) {
			return { cacheWriteTokens: 0, cacheKey };
		}

		const ttlSeconds = cacheOpts?.ttlSeconds ?? this.defaultTtlSeconds;
		const refreshThresholdMs = (cacheOpts?.refreshThresholdSeconds ?? this.defaultRefreshThresholdSeconds) * 1000;
		const refreshDeltaTokens = cacheOpts?.explicitCacheRefreshDeltaTokens ?? this.explicitCacheRefreshDeltaTokens;
		const currentTier1Tokens = request.compiledPrompt.tier1.estimatedTokens;
		const nowMs = this.now();
		this.pruneCacheRegistry(nowMs);

		const existing = this.cacheRegistry.get(cacheKey);
		if (existing && existing.expiresAtMs > nowMs) {
			const sliced = sliceCachedPrefixContents(
				formatted.cacheablePrefix.contents,
				existing.cachedMessageCount,
				existing.lastCachedPartsCount,
			);
			const hasMatchingPrefix =
				sliced !== null &&
				computePrefixSliceHash(formatted.cacheablePrefix.systemInstruction, sliced.prefix) ===
					existing.cachedPrefixHash;
			const uncachedTier1Delta = Math.max(0, currentTier1Tokens - existing.cachedTier1Tokens);

			if (hasMatchingPrefix && sliced && uncachedTier1Delta < refreshDeltaTokens) {
				// Touch LRU order
				this.cacheRegistry.delete(cacheKey);
				this.cacheRegistry.set(cacheKey, existing);
				// Refresh TTL if approaching expiry
				if (existing.expiresAtMs - nowMs <= refreshThresholdMs) {
					try {
						const updated = await this.client.caches.update({
							name: existing.name,
							config: { ttl: `${ttlSeconds}s` },
						});
						existing.expiresAtMs = parseExpireTimeMs(updated.expireTime, nowMs + ttlSeconds * 1000);
					} catch {
						// If refresh fails while still valid, keep using the existing handle
					}
				}
				return {
					cacheName: existing.name,
					cacheWriteTokens: 0,
					cacheKey,
					uncachedPrefixRemainder: sliced.remainder,
				};
			}
		}

		// Create new explicit cachedContent checkpoint
		try {
			const displayPrefix = cacheOpts?.cacheKeyPrefix ?? "pi-st";
			const created = await this.client.caches.create({
				model,
				config: {
					displayName: `${displayPrefix}-${formatted.cacheablePrefix.prefixHash.slice(0, 16)}`,
					ttl: `${ttlSeconds}s`,
					...(formatted.cacheablePrefix.systemInstruction
						? { systemInstruction: formatted.cacheablePrefix.systemInstruction }
						: {}),
					...(formatted.cacheablePrefix.contents.length > 0 ? { contents: formatted.cacheablePrefix.contents } : {}),
				},
			});

			if (created.name) {
				const expiresAtMs = parseExpireTimeMs(created.expireTime, nowMs + ttlSeconds * 1000);
				const tokenCount = created.usageMetadata?.totalTokenCount ?? formatted.cacheablePrefix.estimatedTokens;
				const cachedMessageCount = formatted.cacheablePrefix.contents.length;
				const lastCachedPartsCount =
					cachedMessageCount > 0 ? formatted.cacheablePrefix.contents[cachedMessageCount - 1].parts.length : 0;
				this.setCacheEntry(
					cacheKey,
					{
						name: created.name,
						expiresAtMs,
						tokenCount,
						cachedMessageCount,
						lastCachedPartsCount,
						cachedTier1Tokens: currentTier1Tokens,
						cachedPrefixHash: formatted.cacheablePrefix.prefixHash,
					},
					nowMs,
				);
				return { cacheName: created.name, cacheWriteTokens: tokenCount, cacheKey, uncachedPrefixRemainder: [] };
			}
		} catch {
			// Fall back seamlessly to implicit caching
		}

		return { cacheWriteTokens: 0, cacheKey };
	}

	async *stream(request: GenerateRequest): AsyncGenerator<StreamEvent, void, unknown> {
		const minTokens = request.cache?.explicitCacheMinTokens ?? this.explicitCacheMinTokens;
		const formatted = formatForGemini(request.compiledPrompt, { explicitCacheMinTokens: minTokens });
		const resolved = await this.resolveExplicitCache(request.model, formatted, request);
		const { cacheName, cacheKey, uncachedPrefixRemainder } = resolved;
		let cacheWriteTokens = resolved.cacheWriteTokens;
		let explicitCacheUsed = Boolean(cacheName);

		const config: Record<string, unknown> = {};
		if (request.temperature !== undefined) config.temperature = request.temperature;
		if (request.topP !== undefined) config.topP = request.topP;
		if (request.topK !== undefined) config.topK = request.topK;
		if (request.maxTokens !== undefined) config.maxOutputTokens = request.maxTokens;
		if (request.stopSequences && request.stopSequences.length > 0) config.stopSequences = request.stopSequences;
		if (request.signal) config.abortSignal = request.signal;

		if (explicitCacheUsed && cacheName) {
			// Gemini rejects systemInstruction when cachedContent is set.
			config.cachedContent = cacheName;
		} else if (formatted.systemInstruction) {
			config.systemInstruction = formatted.systemInstruction;
		}

		const contents =
			explicitCacheUsed && uncachedPrefixRemainder !== undefined
				? mergeAlternatingContents(uncachedPrefixRemainder, formatted.suffixContents)
				: formatted.contents;

		let content = "";
		let reasoning = "";
		let finishReason: string | undefined;
		let latestUsage: UsageMetrics = normalizeUsage({ cacheWriteTokens });

		try {
			let responseStream: AsyncIterable<GeminiStreamChunkLike>;
			try {
				responseStream = await this.client.models.generateContentStream({
					model: request.model,
					contents,
					config,
				});
			} catch (streamInitErr) {
				if (explicitCacheUsed && isStaleCachedContentError(streamInitErr)) {
					this.cacheRegistry.delete(cacheKey);
					this.evictRemoteCache(cacheName);
					explicitCacheUsed = false;
					cacheWriteTokens = 0;
					latestUsage = normalizeUsage({ cacheWriteTokens: 0 });
					const fallbackConfig: Record<string, unknown> = { ...config };
					delete fallbackConfig.cachedContent;
					if (formatted.systemInstruction) {
						fallbackConfig.systemInstruction = formatted.systemInstruction;
					}
					responseStream = await this.client.models.generateContentStream({
						model: request.model,
						contents: formatted.contents,
						config: fallbackConfig,
					});
				} else {
					throw streamInitErr;
				}
			}

			yield {
				type: "start",
				provider: this.name,
				model: request.model,
				cacheKey,
				explicitCacheUsed,
			};

			let chunkCount = 0;
			for await (const chunk of responseStream) {
				chunkCount++;
				if (request.signal?.aborted) {
					throw new Error("Generation aborted");
				}

				const candidate = chunk.candidates?.[0];
				if (candidate?.finishReason) {
					finishReason = candidate.finishReason;
				}

				const parts = candidate?.content?.parts;
				if (parts && parts.length > 0) {
					for (const part of parts) {
						if (!part.text) continue;
						if (part.thought) {
							reasoning += part.text;
							yield { type: "reasoning_delta", text: part.text };
						} else {
							content += part.text;
							yield { type: "text_delta", text: part.text };
						}
					}
				} else if (chunk.text) {
					content += chunk.text;
					yield { type: "text_delta", text: chunk.text };
				}

				if (chunk.usageMetadata) {
					const stats = computeGeminiCacheStats(chunk.usageMetadata);
					latestUsage = normalizeUsage({
						inputTokens: stats.promptTokenCount,
						outputTokens: chunk.usageMetadata.candidatesTokenCount ?? 0,
						cacheReadTokens: stats.cachedContentTokenCount,
						cacheWriteTokens,
						totalTokens: chunk.usageMetadata.totalTokenCount,
						reasoningTokens: chunk.usageMetadata.thoughtsTokenCount,
					});
					yield { type: "usage", usage: latestUsage };
				}
			}

			if (request.signal?.aborted) {
				throw new Error("Generation aborted");
			}
			if (chunkCount === 0) {
				throw new Error("Provider returned an empty stream response");
			}
			if (finishReason === undefined) {
				throw new Error("Gemini stream ended prematurely without a terminal finishReason");
			}

			yield {
				type: "done",
				content,
				...(reasoning ? { reasoning } : {}),
				usage: latestUsage,
				...(finishReason ? { finishReason } : {}),
			};
		} catch (err) {
			const error = err instanceof Error ? err : new Error(String(err));
			yield { type: "error", error };
			throw error;
		}
	}

	async complete(request: GenerateRequest): Promise<GenerateResult> {
		return collectStreamCompletion(this.name, request.model, this.stream(request));
	}
}
