import { computeDeepSeekCacheStats, type DeepSeekUsageLike, formatForDeepSeek } from "@pi-sillytavern/prompt-engine";
import OpenAI from "openai";
import type { GenerateRequest, GenerateResult, LLMProvider, StreamEvent, UsageMetrics } from "../types.ts";
import { collectStreamCompletion, createEmptyUsage, normalizeUsage } from "../usage.ts";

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
	/** Optional custom fetch implementation (e.g. SSRF-safe pinned-IP fetch). */
	fetch?: typeof fetch;
}

const DEFAULT_DEEPSEEK_BASE_URL = "https://api.deepseek.com";
const JSON_CONTENT_TYPE_RE = /^application\/(?:[\w.+-]+\+)?json\b/i;
const SSE_CONTENT_TYPE_RE = /^text\/event-stream\b/i;

function extractJsonErrorMessage(parsed: unknown): string | undefined {
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
	const errField = (parsed as Record<string, unknown>).error;
	if (errField === undefined || errField === null || errField === false) return undefined;
	if (typeof errField === "string") {
		return errField.trim() || "Provider returned error payload";
	}
	if (typeof errField === "object") {
		const msg = (errField as Record<string, unknown>).message;
		if (typeof msg === "string" && msg.trim().length > 0) return msg.trim();
	}
	return "Provider returned error payload";
}

function createFailClosedErrorResponse(message: string): Response {
	return new Response(JSON.stringify({ error: { message } }), {
		status: 502,
		statusText: "Bad Gateway",
		headers: {
			"content-type": "application/json",
			"x-should-retry": "false",
		},
	});
}

function createStrictProviderFetch(baseFetch: typeof fetch): typeof fetch {
	return (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]): Promise<Response> => {
		const res = await baseFetch(input, {
			...init,
			redirect: "manual",
		});
		if (res.status >= 300 && res.status < 400) {
			await res.body?.cancel().catch(() => {});
			return createFailClosedErrorResponse(`Provider returned unexpected HTTP ${res.status} redirect`);
		}
		if (!res.ok) {
			return res;
		}
		const contentType = (res.headers.get("content-type") ?? "").trim();
		if (SSE_CONTENT_TYPE_RE.test(contentType)) {
			return res;
		}
		if (JSON_CONTENT_TYPE_RE.test(contentType)) {
			const rawBody = await res.text();
			if (rawBody.trim().length === 0) {
				return createFailClosedErrorResponse("Provider returned HTTP 200 with empty JSON response body");
			}
			let parsed: unknown;
			try {
				parsed = JSON.parse(rawBody);
			} catch {
				return createFailClosedErrorResponse("Provider returned HTTP 200 with invalid JSON response body");
			}
			const embeddedError = extractJsonErrorMessage(parsed);
			if (embeddedError) {
				return createFailClosedErrorResponse(`Provider returned HTTP 200 error payload: ${embeddedError}`);
			}
			return new Response(rawBody, {
				status: res.status,
				statusText: res.statusText,
				headers: res.headers,
			});
		}
		return createFailClosedErrorResponse(
			`Provider returned HTTP ${res.status} with unexpected Content-Type "${contentType || "missing"}"`,
		);
	}) as typeof fetch;
}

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
		const wrappedFetch = createStrictProviderFetch(options.fetch ?? globalThis.fetch);
		this.client =
			options.client ??
			(new OpenAI({
				apiKey: options.apiKey ?? process.env.DEEPSEEK_API_KEY ?? "",
				baseURL: options.baseURL ?? DEFAULT_DEEPSEEK_BASE_URL,
				fetch: wrappedFetch as unknown as NonNullable<ConstructorParameters<typeof OpenAI>[0]>["fetch"],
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
		let chunkCount = 0;

		try {
			const responseStream = await this.client.chat.completions.create(params, {
				...(request.signal ? { signal: request.signal } : {}),
			});

			for await (const chunk of responseStream) {
				chunkCount++;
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

			if (request.signal?.aborted) {
				throw new Error("Generation aborted");
			}
			if (chunkCount === 0) {
				throw new Error("Provider returned an empty stream response");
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
