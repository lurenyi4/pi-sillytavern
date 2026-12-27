import { computeDeepSeekCacheStats, type DeepSeekUsageLike, formatForDeepSeek } from "@pi-sillytavern/prompt-engine";
import OpenAI from "openai";
import type { GenerateRequest, GenerateResult, LLMProvider, StreamEvent, UsageMetrics } from "../types.ts";
import { createEmptyUsage, normalizeUsage } from "../usage.ts";

export interface OpenAICompatibleChunkLike {
	choices?: Array<{
		delta?: {
			content?: string | null;
			reasoning_content?: string | null;
		};
		finish_reason?: string | null;
	}>;
	usage?: DeepSeekUsageLike | null;
}

export interface OpenAICompatibleClientLike {
	chat: {
		completions: {
			create(
				params: Record<string, any>,
				options?: { signal?: AbortSignal },
			): Promise<AsyncIterable<OpenAICompatibleChunkLike>>;
		};
	};
}

export interface DeepSeekProviderOptions {
	apiKey?: string;
	baseURL?: string;
	providerName?: string;
	client?: OpenAICompatibleClientLike;
}

const DEFAULT_DEEPSEEK_BASE_URL = "https://api.deepseek.com";

/**
 * DeepSeek & OpenAI-compatible streaming provider (`openai` SDK).
 *
 * Features:
 * - Supports `deepseek-chat`, `deepseek-reasoner`, and OpenAI-compatible endpoints.
 * - Streams `delta.reasoning_content` as separate `reasoning_delta` events.
 * - Parses both DeepSeek (`prompt_cache_hit_tokens` / `prompt_cache_miss_tokens`)
 *   and OpenAI (`prompt_tokens_details.cached_tokens`) into normalized `UsageMetrics`.
 */
export class DeepSeekProvider implements LLMProvider {
	readonly name: string;
	private readonly client: OpenAICompatibleClientLike;

	constructor(options: DeepSeekProviderOptions = {}) {
		this.name = options.providerName ?? "deepseek";
		this.client =
			options.client ??
			(new OpenAI({
				apiKey: options.apiKey ?? process.env.DEEPSEEK_API_KEY ?? "",
				baseURL: options.baseURL ?? DEFAULT_DEEPSEEK_BASE_URL,
			}) as unknown as OpenAICompatibleClientLike);
	}

	async *stream(request: GenerateRequest): AsyncGenerator<StreamEvent, void, unknown> {
		const formatted = formatForDeepSeek(request.compiledPrompt);
		const cacheKey = `${request.model}:${formatted.stablePrefixHash}`;

		yield {
			type: "start",
			provider: this.name,
			model: request.model,
			cacheKey,
			explicitCacheUsed: false,
		};

		const params: Record<string, unknown> = {
			model: request.model,
			messages: formatted.messages,
			stream: true,
			stream_options: { include_usage: true },
		};

		// Note: deepseek-reasoner ignores temperature/top_p on some versions, but callers may still pass them.
		if (request.temperature !== undefined) params.temperature = request.temperature;
		if (request.topP !== undefined) params.top_p = request.topP;
		if (request.maxTokens !== undefined) params.max_tokens = request.maxTokens;
		if (request.stopSequences && request.stopSequences.length > 0) params.stop = request.stopSequences;

		let content = "";
		let reasoning = "";
		let finishReason: string | undefined;
		let latestUsage: UsageMetrics = createEmptyUsage();

		try {
			const responseStream = await this.client.chat.completions.create(params, {
				...(request.signal ? { signal: request.signal } : {}),
			});

			for await (const chunk of responseStream) {
				if (request.signal?.aborted) {
					throw new Error("Generation aborted");
				}

				const choice = chunk.choices?.[0];
				if (choice?.finish_reason) {
					finishReason = choice.finish_reason;
				}

				const delta = choice?.delta;
				if (delta?.reasoning_content) {
					reasoning += delta.reasoning_content;
					yield { type: "reasoning_delta", text: delta.reasoning_content };
				}
				if (delta?.content) {
					content += delta.content;
					yield { type: "text_delta", text: delta.content };
				}

				if (chunk.usage) {
					const stats = computeDeepSeekCacheStats(chunk.usage);
					latestUsage = normalizeUsage({
						inputTokens: stats.promptTokens,
						outputTokens: chunk.usage.completion_tokens ?? 0,
						cacheReadTokens: stats.cacheHitTokens,
						cacheWriteTokens: 0,
						totalTokens: chunk.usage.total_tokens,
						reasoningTokens: chunk.usage.completion_tokens_details?.reasoning_tokens,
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
		let content = "";
		let reasoning: string | undefined;
		let usage: UsageMetrics = createEmptyUsage();
		let finishReason: string | undefined;
		let cacheKey: string | undefined;

		for await (const event of this.stream(request)) {
			if (event.type === "start") {
				cacheKey = event.cacheKey;
			} else if (event.type === "done") {
				content = event.content;
				reasoning = event.reasoning;
				usage = event.usage;
				finishReason = event.finishReason;
			}
		}

		return {
			provider: this.name,
			model: request.model,
			content,
			...(reasoning ? { reasoning } : {}),
			usage,
			...(finishReason ? { finishReason } : {}),
			...(cacheKey ? { cacheKey } : {}),
		};
	}
}
