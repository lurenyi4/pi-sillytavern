import { defaultTokenEstimator } from "@pi-sillytavern/prompt-engine";
import type { GenerateRequest, GenerateResult, LLMProvider, StreamEvent, UsageMetrics } from "../types.ts";
import { createEmptyUsage, normalizeUsage } from "../usage.ts";

export interface FauxResponseSpec {
	content: string;
	reasoning?: string;
	finishReason?: string;
	chunkSize?: number;
	usage?: Partial<UsageMetrics>;
}

export type FauxResponseStep =
	| string
	| FauxResponseSpec
	| ((request: GenerateRequest, callIndex: number) => FauxResponseSpec | Promise<FauxResponseSpec>);

export interface FauxProviderOptions {
	responses?: FauxResponseStep[];
	defaultChunkSize?: number;
}

function splitChunks(text: string, chunkSize: number): string[] {
	if (!text) return [];
	if (chunkSize <= 0 || chunkSize >= text.length) return [text];
	const chunks: string[] = [];
	for (let i = 0; i < text.length; i += chunkSize) {
		chunks.push(text.slice(i, i + chunkSize));
	}
	return chunks;
}

/**
 * Deterministic offline LLM provider inspired by `pi-ai`'s `faux.ts`.
 *
 * Automatically simulates prefix cache hits whenever a request's Tier 0
 * `prefixHash` or Tier 0+1 `stablePrefixHash` was seen on an earlier call.
 */
export class FauxProvider implements LLMProvider {
	readonly name = "faux";
	readonly recordedRequests: GenerateRequest[] = [];
	private readonly responses: FauxResponseStep[];
	private readonly defaultChunkSize: number;
	private readonly seenTier0Hashes = new Set<string>();
	private readonly seenStablePrefixHashes = new Set<string>();
	private callIndex = 0;

	constructor(options: FauxProviderOptions = {}) {
		this.responses = options.responses ? [...options.responses] : [];
		this.defaultChunkSize = options.defaultChunkSize ?? 12;
	}

	enqueue(step: FauxResponseStep): void {
		this.responses.push(step);
	}

	async *stream(request: GenerateRequest): AsyncGenerator<StreamEvent, void, unknown> {
		const idx = this.callIndex++;
		this.recordedRequests.push(request);

		const step = this.responses[idx] ?? this.responses[this.responses.length - 1] ?? "Faux response.";
		const spec: FauxResponseSpec =
			typeof step === "string" ? { content: step } : typeof step === "function" ? await step(request, idx) : step;

		const cacheKey = `${request.model}:${request.compiledPrompt.stablePrefixHash}`;

		yield {
			type: "start",
			provider: this.name,
			model: request.model,
			cacheKey,
			explicitCacheUsed: false,
		};

		const chunkSize = spec.chunkSize ?? this.defaultChunkSize;

		if (spec.reasoning) {
			for (const chunk of splitChunks(spec.reasoning, chunkSize)) {
				if (request.signal?.aborted) {
					const error = new Error("Generation aborted");
					yield { type: "error", error };
					throw error;
				}
				yield { type: "reasoning_delta", text: chunk };
			}
		}

		for (const chunk of splitChunks(spec.content, chunkSize)) {
			if (request.signal?.aborted) {
				const error = new Error("Generation aborted");
				yield { type: "error", error };
				throw error;
			}
			yield { type: "text_delta", text: chunk };
		}

		// Simulate prefix cache hits deterministically
		const tier0Hash = request.compiledPrompt.tier0.prefixHash;
		const stableHash = request.compiledPrompt.stablePrefixHash;
		let simulatedCacheRead = 0;
		if (this.seenStablePrefixHashes.has(stableHash)) {
			simulatedCacheRead = request.compiledPrompt.cacheablePrefixTokens;
		} else if (this.seenTier0Hashes.has(tier0Hash)) {
			simulatedCacheRead = request.compiledPrompt.tier0.estimatedTokens;
		}
		this.seenTier0Hashes.add(tier0Hash);
		this.seenStablePrefixHashes.add(stableHash);

		const inputTokens = spec.usage?.inputTokens ?? request.compiledPrompt.totalEstimatedTokens;
		const outputTokens = spec.usage?.outputTokens ?? defaultTokenEstimator(spec.content);
		const reasoningTokens =
			spec.usage?.reasoningTokens ?? (spec.reasoning ? defaultTokenEstimator(spec.reasoning) : undefined);

		const usage = normalizeUsage({
			inputTokens,
			outputTokens,
			cacheReadTokens: spec.usage?.cacheReadTokens ?? simulatedCacheRead,
			cacheWriteTokens: spec.usage?.cacheWriteTokens ?? 0,
			reasoningTokens,
		});

		yield { type: "usage", usage };
		yield {
			type: "done",
			content: spec.content,
			...(spec.reasoning ? { reasoning: spec.reasoning } : {}),
			usage,
			finishReason: spec.finishReason ?? "stop",
		};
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
