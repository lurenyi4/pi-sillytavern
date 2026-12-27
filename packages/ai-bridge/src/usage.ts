import type { UsageMetrics } from "./types.ts";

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
