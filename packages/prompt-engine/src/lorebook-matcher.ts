import type { Lorebook, LorebookEntry } from "@pi-sillytavern/core";
import { defaultTokenEstimator } from "./hash.ts";
import type { TokenEstimator } from "./types.ts";

export interface PartitionedLorebooks {
	/** Constant/always-on entries sorted deterministically for Tier 0. */
	constantEntries: LorebookEntry[];
	/** Dynamic keyword-triggered entries matched against recent context for Tier 2. */
	dynamicEntries: LorebookEntry[];
}

function escapeRegExp(literal: string): string {
	return literal.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function matchesKey(text: string, key: string, entry: LorebookEntry): boolean {
	const trimmed = key.trim();
	if (!trimmed) return false;

	const flags = entry.caseSensitive ? "" : "i";

	if (entry.useRegex) {
		try {
			const re = new RegExp(trimmed, flags);
			return re.test(text);
		} catch {
			return false;
		}
	}

	if (entry.matchWholeWords) {
		const re = new RegExp(`\\b${escapeRegExp(trimmed)}\\b`, flags);
		return re.test(text);
	}

	if (entry.caseSensitive) {
		return text.includes(trimmed);
	}
	return text.toLowerCase().includes(trimmed.toLowerCase());
}

function matchesDynamicEntry(scanText: string, entry: LorebookEntry): boolean {
	if (entry.keys.length === 0) return false;
	const primaryMatched = entry.keys.some((key) => matchesKey(scanText, key, entry));
	if (!primaryMatched) return false;

	if (!entry.selective || entry.secondaryKeys.length === 0) {
		return true;
	}

	const logic = entry.selectiveLogic ?? "AND_ANY";
	const secondaryHits = entry.secondaryKeys.map((key) => matchesKey(scanText, key, entry));

	switch (logic) {
		case "AND_ANY":
			return secondaryHits.some(Boolean);
		case "AND_ALL":
			return secondaryHits.every(Boolean);
		case "NOT_ANY":
			return !secondaryHits.some(Boolean);
		case "NOT_ALL":
			return !secondaryHits.every(Boolean);
	}
}

function compareEntriesDeterministic(a: LorebookEntry, b: LorebookEntry): number {
	if (a.insertionOrder !== b.insertionOrder) {
		return a.insertionOrder - b.insertionOrder;
	}
	return a.uid.localeCompare(b.uid);
}

/**
 * Partitions lorebook entries into:
 * - Tier 0 constant/always-on entries (never depends on conversation turns)
 * - Tier 2 dynamic keyword-triggered entries (scanned against recent messages + userInput)
 */
export function matchLorebooks(
	lorebooks: readonly Lorebook[],
	recentTexts: readonly string[],
	tokenEstimator: TokenEstimator = defaultTokenEstimator,
): PartitionedLorebooks {
	const constantEntries: LorebookEntry[] = [];
	const dynamicEntries: LorebookEntry[] = [];

	for (const book of lorebooks) {
		const scanDepth = book.scanDepth ?? 4;
		const scanWindow = scanDepth > 0 ? recentTexts.slice(-scanDepth) : recentTexts;
		const scanText = scanWindow.join("\n");

		const enabledEntries = book.entries.filter((entry) => entry.enabled && entry.content.trim().length > 0);
		enabledEntries.sort(compareEntriesDeterministic);

		let usedDynamicTokens = 0;
		const budget = book.tokenBudget;

		for (const entry of enabledEntries) {
			if (entry.constant) {
				constantEntries.push(entry);
				continue;
			}

			if (!scanText) continue;
			if (!matchesDynamicEntry(scanText, entry)) continue;

			const entryTokens = tokenEstimator(entry.content);
			if (budget !== undefined && budget > 0 && usedDynamicTokens + entryTokens > budget) {
				continue;
			}
			usedDynamicTokens += entryTokens;
			dynamicEntries.push(entry);
		}
	}

	constantEntries.sort(compareEntriesDeterministic);
	dynamicEntries.sort(compareEntriesDeterministic);

	return { constantEntries, dynamicEntries };
}
