import type { GenerateResult, StreamEvent, UsageMetrics } from "./types.ts";

export function computeCacheHitRate(cacheReadTokens: number, inputTokens: number): number {
	if (inputTokens <= 0 || cacheReadTokens <= 0) return 0;
	return Math.min(1, cacheReadTokens / inputTokens);
}

export function createEmptyUsage(): UsageMetrics {
	return {
		inputTokens: 0,
		outputTokens: 0,
		cacheReadTokens: 0,
		cacheWriteTokens: 0,
		totalTokens: 0,
		cacheHitRate: 0,
	};
}

export interface NormalizeUsageInput {
	inputTokens?: number;
	outputTokens?: number;
	cacheReadTokens?: number;
	cacheWriteTokens?: number;
	totalTokens?: number;
	reasoningTokens?: number;
}

export function normalizeUsage(input: NormalizeUsageInput): UsageMetrics {
	const inputTokens = Math.max(0, input.inputTokens ?? 0);
	const outputTokens = Math.max(0, input.outputTokens ?? 0);
	const cacheReadTokens = Math.max(0, input.cacheReadTokens ?? 0);
	const cacheWriteTokens = Math.max(0, input.cacheWriteTokens ?? 0);
	const totalTokens = Math.max(0, input.totalTokens ?? inputTokens + outputTokens);
	const cacheHitRate = computeCacheHitRate(cacheReadTokens, inputTokens);

	return {
		inputTokens,
		outputTokens,
		cacheReadTokens,
		cacheWriteTokens,
		totalTokens,
		...(input.reasoningTokens !== undefined ? { reasoningTokens: Math.max(0, input.reasoningTokens) } : {}),
		cacheHitRate,
	};
}

/**
 * Shared `complete()` stream collector for all `LLMProvider` implementations.
 */
export async function collectStreamCompletion(
	provider: string,
	model: string,
	events: AsyncIterable<StreamEvent>,
): Promise<GenerateResult> {
	let content = "";
	let reasoning: string | undefined;
	let usage: UsageMetrics = createEmptyUsage();
	let finishReason: string | undefined;
	let cacheKey: string | undefined;
	let explicitCacheUsed: boolean | undefined;
	let sawDone = false;

	for await (const event of events) {
		if (event.type === "error") {
			throw event.error instanceof Error ? event.error : new Error(String(event.error));
		}
		if (event.type === "start") {
			cacheKey = event.cacheKey;
			explicitCacheUsed = event.explicitCacheUsed;
		} else if (event.type === "done") {
			sawDone = true;
			content = event.content;
			reasoning = event.reasoning;
			usage = event.usage;
			finishReason = event.finishReason;
		}
	}

	if (!sawDone) {
		throw new Error(`Stream from provider "${provider}" ended without a terminal done event`);
	}

	return {
		provider,
		model,
		content,
		...(reasoning ? { reasoning } : {}),
		usage,
		...(finishReason ? { finishReason } : {}),
		...(cacheKey ? { cacheKey } : {}),
		...(explicitCacheUsed !== undefined ? { explicitCacheUsed } : {}),
	};
}
