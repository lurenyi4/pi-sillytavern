import { GoogleGenAI } from "@google/genai";
import {
	computeGeminiCacheStats,
	formatForGemini,
	type GeminiContent,
	type GeminiUsageMetadataLike,
	sha256Hex,
} from "@pi-sillytavern/prompt-engine";
import type { GenerateRequest, GenerateResult, LLMProvider, StreamEvent, UsageMetrics } from "../types.ts";
import { collectStreamCompletion, normalizeUsage } from "../usage.ts";

export interface GeminiStreamPartLike {
	text?: string;
	thought?: boolean;
}

export interface GeminiStreamChunkLike {
	text?: string;
	candidates?: Array<{
		finishReason?: string;
		content?: {
			parts?: GeminiStreamPartLike[];
		};
	}>;
	usageMetadata?: GeminiUsageMetadataLike;
}

export interface GeminiCachedContentLike {
	name?: string;
	expireTime?: string;
	usageMetadata?: {
		totalTokenCount?: number;
	};
}

/**
 * Minimal structural interface matching `@google/genai`'s `GoogleGenAI` client
 * so tests can inject a lightweight mock without hitting the network.
 */
export interface GeminiClientLike {
	models: {
		generateContentStream(params: Record<string, any>): Promise<AsyncIterable<GeminiStreamChunkLike>>;
	};
	caches?: {
		create(params: Record<string, any>): Promise<GeminiCachedContentLike>;
		update(params: Record<string, any>): Promise<GeminiCachedContentLike>;
	};
}

export interface GeminiProviderOptions {
	apiKey?: string;
	client?: GeminiClientLike;
	/** Default minimum tokens to trigger explicit `cachedContents` (default: 4096). */
	defaultExplicitCacheMinTokens?: number;
	/** Uncached Tier 1 token delta threshold before recreating explicit `cachedContents` (default: 4096). */
	explicitCacheRefreshDeltaTokens?: number;
	/** Default TTL in seconds for explicit caches (default: 3600). */
	defaultTtlSeconds?: number;
	/** Default refresh window in seconds before expiry (default: 300). */
	defaultRefreshThresholdSeconds?: number;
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

function sliceCachedPrefixContents(
	contents: readonly GeminiContent[],
	cachedMessageCount: number,
	lastCachedPartsCount: number,
): { prefix: GeminiContent[]; remainder: GeminiContent[] } | null {
	if (cachedMessageCount === 0) {
		return {
			prefix: [],
			remainder: contents.map((item) => ({ role: item.role, parts: [...item.parts] })),
		};
	}
	if (contents.length < cachedMessageCount) {
		return null;
	}
	const boundaryItem = contents[cachedMessageCount - 1];
	if (boundaryItem.parts.length < lastCachedPartsCount) {
		return null;
	}

	const prefix: GeminiContent[] = contents.slice(0, cachedMessageCount - 1).map((item) => ({
		role: item.role,
		parts: [...item.parts],
	}));
	prefix.push({
		role: boundaryItem.role,
		parts: boundaryItem.parts.slice(0, lastCachedPartsCount),
	});

	const remainder: GeminiContent[] = [];
	if (boundaryItem.parts.length > lastCachedPartsCount) {
		remainder.push({
			role: boundaryItem.role,
			parts: boundaryItem.parts.slice(lastCachedPartsCount),
		});
	}
	for (let i = cachedMessageCount; i < contents.length; i++) {
		remainder.push({ role: contents[i].role, parts: [...contents[i].parts] });
	}
	return { prefix, remainder };
}

function computePrefixSliceHash(
	systemInstruction: GeminiContent | undefined,
	prefixContents: readonly GeminiContent[],
): string {
	return sha256Hex(
		JSON.stringify({
			systemInstruction: systemInstruction ?? null,
			contents: prefixContents,
		}),
	);
}

function mergeAlternatingContents(head: readonly GeminiContent[], tail: readonly GeminiContent[]): GeminiContent[] {
	if (head.length === 0) {
		return tail.map((item) => ({ role: item.role, parts: [...item.parts] }));
	}
	const merged: GeminiContent[] = head.map((item) => ({
		role: item.role,
		parts: [...item.parts],
	}));
	for (const item of tail) {
		const last = merged[merged.length - 1];
		if (last && last.role === item.role) {
			last.parts = [...last.parts, ...item.parts];
		} else {
			merged.push({ role: item.role, parts: [...item.parts] });
		}
	}
	return merged;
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
export class GeminiProvider implements LLMProvider {
	readonly name = "gemini";
	private readonly client: GeminiClientLike;
	private readonly explicitCacheMinTokens: number;
	private readonly explicitCacheRefreshDeltaTokens: number;
	private readonly defaultTtlSeconds: number;
	private readonly defaultRefreshThresholdSeconds: number;
	private readonly now: () => number;
	private readonly cacheRegistry = new Map<string, ExplicitCacheEntry>();

	constructor(options: GeminiProviderOptions = {}) {
		this.client = options.client ?? (new GoogleGenAI({ apiKey: options.apiKey }) as unknown as GeminiClientLike);
		this.explicitCacheMinTokens = options.defaultExplicitCacheMinTokens ?? 4096;
		this.explicitCacheRefreshDeltaTokens = options.explicitCacheRefreshDeltaTokens ?? 4096;
		this.defaultTtlSeconds = options.defaultTtlSeconds ?? 3600;
		this.defaultRefreshThresholdSeconds = options.defaultRefreshThresholdSeconds ?? 300;
		this.now = options.now ?? (() => Date.now());
	}

	/** Exposes active explicit cache count for diagnostics/testing. */
	get activeExplicitCacheCount(): number {
		return this.cacheRegistry.size;
	}

	clearExplicitCacheRegistry(): void {
		this.cacheRegistry.clear();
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
				// Refresh TTL if approaching expiry
				if (existing.expiresAtMs - nowMs <= refreshThresholdMs) {
					try {
						const updated = await this.client.caches.update({
							name: existing.name,
							config: { ttl: `${ttlSeconds}s` },
						});
						existing.expiresAtMs = updated.expireTime ? Date.parse(updated.expireTime) : nowMs + ttlSeconds * 1000;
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
				const expiresAtMs = created.expireTime ? Date.parse(created.expireTime) : nowMs + ttlSeconds * 1000;
				const tokenCount = created.usageMetadata?.totalTokenCount ?? formatted.cacheablePrefix.estimatedTokens;
				const cachedMessageCount = formatted.cacheablePrefix.contents.length;
				const lastCachedPartsCount =
					cachedMessageCount > 0 ? formatted.cacheablePrefix.contents[cachedMessageCount - 1].parts.length : 0;
				this.cacheRegistry.set(cacheKey, {
					name: created.name,
					expiresAtMs,
					tokenCount,
					cachedMessageCount,
					lastCachedPartsCount,
					cachedTier1Tokens: currentTier1Tokens,
					cachedPrefixHash: formatted.cacheablePrefix.prefixHash,
				});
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
		const { cacheName, cacheWriteTokens, cacheKey, uncachedPrefixRemainder } = await this.resolveExplicitCache(
			request.model,
			formatted,
			request,
		);
		const explicitCacheUsed = Boolean(cacheName);

		yield {
			type: "start",
			provider: this.name,
			model: request.model,
			cacheKey,
			explicitCacheUsed,
		};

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
			const responseStream = await this.client.models.generateContentStream({
				model: request.model,
				contents,
				config,
			});

			for await (const chunk of responseStream) {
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
