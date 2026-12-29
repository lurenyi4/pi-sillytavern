import { type Lorebook, type LorebookEntry, matchLorebooks as matchCoreLorebooks } from "@pi-sillytavern/core";
import { defaultTokenEstimator } from "./hash.ts";
import type { TokenEstimator } from "./types.ts";

export interface PartitionedLorebooks {
	/** Constant/always-on entries sorted deterministically for Tier 0. */
	constantEntries: LorebookEntry[];
	/** Dynamic keyword-triggered entries matched against recent context for Tier 2. */
	dynamicEntries: LorebookEntry[];
}

/**
 * Partitions lorebook entries into:
 * - Tier 0 constant/always-on entries (never depends on conversation turns)
 * - Tier 2 dynamic keyword-triggered entries (scanned against recent messages + userInput)
 *
 * Delegates to the unified `@pi-sillytavern/core` lorebook matcher (regex keys, recursive chains,
 * activation probability, selective logic, and composite `lorebookId:uid` deduplication).
 */
export function matchLorebooks(
	lorebooks: readonly Lorebook[],
	recentTexts: readonly string[],
	tokenEstimator: TokenEstimator = defaultTokenEstimator,
	deterministicSeed?: string,
): PartitionedLorebooks {
	const result = matchCoreLorebooks(lorebooks, recentTexts, {
		tokenEstimator,
		...(deterministicSeed !== undefined ? { deterministicSeed } : {}),
	});
	return {
		constantEntries: result.constantEntries,
		dynamicEntries: result.dynamicEntries,
	};
}
