import { createHash } from "node:crypto";
import type { Lorebook, LorebookEntry } from "./types.ts";

export interface MatchLorebookOptions {
	/** Maximum number of recent messages to scan (0 or undefined = scan all provided messages). */
	scanDepth?: number;
	/** Optional token budget for dynamic entries. Constant entries are always included. */
	tokenBudget?: number;
	/** Enable recursive scanning of matched entry contents. */
	recursiveScanning?: boolean;
	/** Maximum recursion depth when recursiveScanning is true (default: 3). */
	maxRecursionDepth?: number;
	/** Token estimator function (default: Math.ceil(text.length / 4)). */
	tokenEstimator?: (text: string) => number;
	/** Deterministic seed for probability rolls (keeps results reproducible for caching). */
	deterministicSeed?: string;
	/** If true, ignore probability checks and treat entries with probability > 0 as 100%. */
	ignoreProbability?: boolean;
}

export interface LorebookMatchResult {
	/** Always-active / constant entries, deterministically ordered for Tier 0 static prefix. */
	constantEntries: LorebookEntry[];
	/** Keyword-triggered dynamic entries, deterministically ordered for Tier 2 volatile tail. */
	dynamicEntries: LorebookEntry[];
	/** Combined ordered list (constant entries first, then dynamic entries). */
	allMatched: LorebookEntry[];
	/** Number of recursion passes performed. */
	recursionPasses: number;
}

function escapeRegExp(literal: string): string {
	return literal.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function readNumber(value: unknown): number | undefined {
	if (typeof value === "number" && Number.isFinite(value)) return value;
	if (typeof value === "string" && value.trim() !== "") {
		const parsed = Number(value);
		if (Number.isFinite(parsed)) return parsed;
	}
	return undefined;
}

function parseRegexLiteral(key: string): { pattern: string; flags: string } | null {
	if (!key.startsWith("/")) return null;
	const lastSlash = key.lastIndexOf("/");
	if (lastSlash <= 0) return null;
	const pattern = key.slice(1, lastSlash);
	const flags = key.slice(lastSlash + 1);
	if (!/^[gimsuyd]*$/.test(flags)) return null;
	return { pattern, flags };
}

function matchesKey(text: string, key: string, entry: LorebookEntry): boolean {
	const trimmed = key.trim();
	if (!trimmed) return false;

	// Support /pattern/flags literal regex keys (SillyTavern & RisuAI convention)
	const regexLiteral = parseRegexLiteral(trimmed);
	if (regexLiteral) {
		try {
			const flags = regexLiteral.flags || (entry.caseSensitive ? "" : "i");
			return new RegExp(regexLiteral.pattern, flags).test(text);
		} catch {
			return false;
		}
	}

	const flags = entry.caseSensitive ? "" : "i";
	if (entry.useRegex) {
		try {
			return new RegExp(trimmed, flags).test(text);
		} catch {
			return false;
		}
	}

	const wholeWords =
		entry.matchWholeWords ??
		(typeof entry.extensions?.risu_fullWordMatching === "boolean"
			? entry.extensions.risu_fullWordMatching
			: typeof entry.extensions?.fullWordMatching === "boolean"
				? entry.extensions.fullWordMatching
				: false);
	if (wholeWords) {
		return new RegExp(`\\b${escapeRegExp(trimmed)}\\b`, flags).test(text);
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
	const hits = entry.secondaryKeys.map((key) => matchesKey(scanText, key, entry));

	switch (logic) {
		case "AND_ANY":
			return hits.some(Boolean);
		case "AND_ALL":
			return hits.every(Boolean);
		case "NOT_ANY":
			return !hits.some(Boolean);
		case "NOT_ALL":
			return !hits.every(Boolean);
	}
}

function passesProbability(entry: LorebookEntry, options: MatchLorebookOptions, compositeId: string): boolean {
	if (options.ignoreProbability) return true;
	const prob =
		entry.probability ?? readNumber(entry.extensions?.risu_activationPercent ?? entry.extensions?.activationPercent);
	if (prob === undefined || prob >= 100) return true;
	if (prob <= 0) return false;

	if (options.deterministicSeed !== undefined) {
		const digest = createHash("sha256").update(`${options.deterministicSeed}:${compositeId}`).digest();
		const roll = (digest.readUInt32BE(0) / 0x100000000) * 100;
		return roll < prob;
	}

	return Math.random() * 100 < prob;
}

function compareEntriesDeterministic(a: LorebookEntry, b: LorebookEntry): number {
	if (a.insertionOrder !== b.insertionOrder) {
		return a.insertionOrder - b.insertionOrder;
	}
	return a.uid.localeCompare(b.uid);
}

const defaultTokenEstimator = (text: string): number => Math.ceil(text.length / 4);

/**
 * Matches a flat list of lorebook entries against recent messages, supporting keyword matching,
 * `/regex/flags` keys, `useRegex`, `matchWholeWords`, selective secondary keys, recursive scanning
 * chains, activation probability, token budgets, and deterministic Tier 0 / Tier 2 partitioning.
 */
export function matchLorebookEntries(
	entries: readonly LorebookEntry[],
	recentMessages: readonly string[],
	options: MatchLorebookOptions = {},
): LorebookMatchResult {
	const tokenEstimator = options.tokenEstimator ?? defaultTokenEstimator;
	const scanDepth = options.scanDepth;
	const windowMessages = scanDepth !== undefined && scanDepth > 0 ? recentMessages.slice(-scanDepth) : recentMessages;
	const baseScanText = windowMessages.join("\n");

	const enabled = entries.filter((e) => e.enabled && e.content.trim().length > 0);
	enabled.sort(compareEntriesDeterministic);

	const constantEntries: LorebookEntry[] = [];
	const candidates: LorebookEntry[] = [];

	for (const entry of enabled) {
		if (entry.constant) {
			constantEntries.push(entry);
		} else {
			candidates.push(entry);
		}
	}

	const dynamicEntries: LorebookEntry[] = [];
	const matchedUids = new Set<string>();
	let usedTokens = 0;
	const budget = options.tokenBudget;

	const maxPasses = options.recursiveScanning ? Math.max(1, (options.maxRecursionDepth ?? 3) + 1) : 1;
	let currentScanText = baseScanText;
	let recursionPasses = 0;

	if (currentScanText.length > 0) {
		for (let pass = 0; pass < maxPasses; pass++) {
			const newlyMatched: LorebookEntry[] = [];

			for (const entry of candidates) {
				if (matchedUids.has(entry.uid)) continue;
				if (!matchesDynamicEntry(currentScanText, entry)) continue;
				if (!passesProbability(entry, options, entry.uid)) continue;

				const entryTokens = tokenEstimator(entry.content);
				if (budget !== undefined && budget > 0 && usedTokens + entryTokens > budget) {
					continue;
				}

				usedTokens += entryTokens;
				matchedUids.add(entry.uid);
				dynamicEntries.push(entry);
				newlyMatched.push(entry);
			}

			if (pass > 0 && newlyMatched.length > 0) {
				recursionPasses = pass;
			}

			if (!options.recursiveScanning || newlyMatched.length === 0) {
				break;
			}

			currentScanText = `${currentScanText}\n${newlyMatched.map((e) => e.content).join("\n")}`;
		}
	}

	constantEntries.sort(compareEntriesDeterministic);
	dynamicEntries.sort(compareEntriesDeterministic);

	return {
		constantEntries,
		dynamicEntries,
		allMatched: [...constantEntries, ...dynamicEntries],
		recursionPasses,
	};
}

/**
 * Matches multiple lorebooks with per-book `scanDepth`, `tokenBudget`, and `recursiveScanning`,
 * deduplicating entries across lorebooks using composite `${lorebookId}:${uid}` keys.
 */
export function matchLorebooks(
	lorebooks: readonly Lorebook[],
	recentTexts: readonly string[],
	options: MatchLorebookOptions = {},
): LorebookMatchResult {
	const constantEntries: LorebookEntry[] = [];
	const dynamicEntries: LorebookEntry[] = [];
	const seenConstant = new Set<string>();
	const seenDynamic = new Set<string>();
	let maxRecursionPasses = 0;

	for (const book of lorebooks) {
		const bookId = book.id || book.name || "lorebook";
		const res = matchLorebookEntries(book.entries, recentTexts, {
			...options,
			scanDepth: options.scanDepth ?? book.scanDepth ?? 4,
			tokenBudget: options.tokenBudget ?? book.tokenBudget,
			recursiveScanning: options.recursiveScanning ?? book.recursiveScanning ?? false,
		});

		if (res.recursionPasses > maxRecursionPasses) {
			maxRecursionPasses = res.recursionPasses;
		}

		for (const entry of res.constantEntries) {
			const key = `${bookId}:${entry.uid}`;
			if (seenConstant.has(key)) continue;
			seenConstant.add(key);
			constantEntries.push(entry);
		}

		for (const entry of res.dynamicEntries) {
			const key = `${bookId}:${entry.uid}`;
			if (seenDynamic.has(key)) continue;
			seenDynamic.add(key);
			dynamicEntries.push(entry);
		}
	}

	constantEntries.sort(compareEntriesDeterministic);
	dynamicEntries.sort(compareEntriesDeterministic);

	return {
		constantEntries,
		dynamicEntries,
		allMatched: [...constantEntries, ...dynamicEntries],
		recursionPasses: maxRecursionPasses,
	};
}
