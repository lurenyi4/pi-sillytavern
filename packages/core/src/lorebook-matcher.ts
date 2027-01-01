import { createHash } from "node:crypto";
import { MAX_REGEX_INPUT_LENGTH, validateSafeRegex } from "./safe-regex.ts";
import { testSafeRegExpWithTimeout } from "./safe-regex-exec.ts";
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

type CompiledKeyMatcher =
	| { kind: "empty" }
	| { kind: "regex"; regex: RegExp; sticky: boolean; trusted?: boolean }
	| { kind: "literal_cs"; needle: string }
	| { kind: "literal_ci"; needleLower: string };

interface CompiledEntryMatchers {
	primaryRaw: readonly string[];
	secondaryRaw: readonly string[];
	caseSensitive: boolean;
	useRegex: boolean;
	wholeWords: boolean;
	primaryMatchers: readonly CompiledKeyMatcher[];
	secondaryMatchers: readonly CompiledKeyMatcher[];
}

const MAX_REGEX_CACHE_SIZE = 4096;
const REGEX_CACHE = new Map<string, RegExp | null>();
const ENTRY_MATCHER_CACHE = new WeakMap<LorebookEntry, CompiledEntryMatchers>();
const CJK_CHAR_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
const UNICODE_WORD_CHAR_RE = /[\p{L}\p{N}_]/u;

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

function getCachedRegExp(pattern: string, flags: string, trustedInternal = false): RegExp | null {
	// Strip global flag since `.test()` only needs existence and `g` makes `lastIndex` stateful.
	const normalizedFlags = flags.includes("g") ? flags.replace(/g/g, "") : flags;
	const cacheKey = `${trustedInternal ? "1" : "0"}\0${normalizedFlags}\0${pattern}`;
	const cached = REGEX_CACHE.get(cacheKey);
	if (cached !== undefined) {
		return cached;
	}
	let compiled: RegExp | null = null;
	try {
		if (trustedInternal || validateSafeRegex(pattern, normalizedFlags).safe) {
			compiled = new RegExp(pattern, normalizedFlags);
		}
	} catch {
		compiled = null;
	}
	if (REGEX_CACHE.size >= MAX_REGEX_CACHE_SIZE) {
		const oldestKey = REGEX_CACHE.keys().next().value;
		if (oldestKey !== undefined) {
			REGEX_CACHE.delete(oldestKey);
		}
	}
	REGEX_CACHE.set(cacheKey, compiled);
	return compiled;
}

function resolveWholeWords(entry: LorebookEntry): boolean {
	if (entry.matchWholeWords !== undefined) return entry.matchWholeWords;
	const ext = entry.extensions;
	if (!ext) return false;
	if (typeof ext.risu_fullWordMatching === "boolean") return ext.risu_fullWordMatching;
	if (typeof ext.fullWordMatching === "boolean") return ext.fullWordMatching;
	return false;
}

function compileKeyMatcher(
	key: string,
	caseSensitive: boolean,
	useRegex: boolean,
	wholeWords: boolean,
): CompiledKeyMatcher {
	const trimmed = key.trim();
	if (!trimmed) return { kind: "empty" };

	// Support /pattern/flags literal regex keys (SillyTavern & RisuAI convention)
	const regexLiteral = parseRegexLiteral(trimmed);
	if (regexLiteral) {
		const flags = regexLiteral.flags || (caseSensitive ? "" : "i");
		const regex = getCachedRegExp(regexLiteral.pattern, flags);
		if (!regex) return { kind: "empty" };
		return { kind: "regex", regex, sticky: regex.sticky };
	}

	const flags = caseSensitive ? "" : "i";
	if (useRegex) {
		const regex = getCachedRegExp(trimmed, flags);
		if (!regex) return { kind: "empty" };
		return { kind: "regex", regex, sticky: regex.sticky };
	}

	if (wholeWords) {
		const chars = Array.from(trimmed);
		const firstChar = chars[0] ?? "";
		const lastChar = chars[chars.length - 1] ?? "";
		const needStartBoundary = UNICODE_WORD_CHAR_RE.test(firstChar) && !CJK_CHAR_RE.test(firstChar);
		const needEndBoundary = UNICODE_WORD_CHAR_RE.test(lastChar) && !CJK_CHAR_RE.test(lastChar);
		const pattern = `${needStartBoundary ? "(?<![\\p{L}\\p{N}_])" : ""}${escapeRegExp(trimmed)}${needEndBoundary ? "(?![\\p{L}\\p{N}_])" : ""}`;
		const regex = getCachedRegExp(pattern, `${flags}u`, true);
		if (!regex) return { kind: "empty" };
		return { kind: "regex", regex, sticky: regex.sticky, trusted: true };
	}

	if (caseSensitive) {
		return { kind: "literal_cs", needle: trimmed };
	}
	return { kind: "literal_ci", needleLower: trimmed.toLowerCase() };
}

function sameStringArray(a: readonly string[], b: readonly string[]): boolean {
	if (a.length !== b.length) return false;
	for (let i = 0; i < a.length; i++) {
		if (a[i] !== b[i]) return false;
	}
	return true;
}

function getCompiledEntryMatchers(entry: LorebookEntry): CompiledEntryMatchers {
	const caseSensitive = Boolean(entry.caseSensitive);
	const useRegex = Boolean(entry.useRegex);
	const wholeWords = resolveWholeWords(entry);

	const cached = ENTRY_MATCHER_CACHE.get(entry);
	if (
		cached &&
		cached.caseSensitive === caseSensitive &&
		cached.useRegex === useRegex &&
		cached.wholeWords === wholeWords &&
		sameStringArray(cached.primaryRaw, entry.keys) &&
		sameStringArray(cached.secondaryRaw, entry.secondaryKeys)
	) {
		return cached;
	}

	const primaryMatchers = entry.keys.map((key) => compileKeyMatcher(key, caseSensitive, useRegex, wholeWords));
	const secondaryMatchers = entry.secondaryKeys.map((key) =>
		compileKeyMatcher(key, caseSensitive, useRegex, wholeWords),
	);
	const compiled: CompiledEntryMatchers = {
		primaryRaw: [...entry.keys],
		secondaryRaw: [...entry.secondaryKeys],
		caseSensitive,
		useRegex,
		wholeWords,
		primaryMatchers,
		secondaryMatchers,
	};
	ENTRY_MATCHER_CACHE.set(entry, compiled);
	return compiled;
}

function matchesCompiledKey(scanText: string, scanTextLower: string, matcher: CompiledKeyMatcher): boolean {
	switch (matcher.kind) {
		case "literal_ci":
			return scanTextLower.includes(matcher.needleLower);
		case "literal_cs":
			return scanText.includes(matcher.needle);
		case "regex":
			if (matcher.sticky) matcher.regex.lastIndex = 0;
			if (matcher.trusted) {
				return matcher.regex.test(scanText);
			}
			if (scanText.length > MAX_REGEX_INPUT_LENGTH) {
				return false;
			}
			try {
				return testSafeRegExpWithTimeout(matcher.regex, scanText);
			} catch {
				return false;
			}
		case "empty":
			return false;
	}
}

function matchesDynamicEntry(scanText: string, scanTextLower: string, entry: LorebookEntry): boolean {
	if (entry.keys.length === 0) return false;
	const compiled = getCompiledEntryMatchers(entry);

	let primaryMatched = false;
	for (let i = 0; i < compiled.primaryMatchers.length; i++) {
		if (matchesCompiledKey(scanText, scanTextLower, compiled.primaryMatchers[i])) {
			primaryMatched = true;
			break;
		}
	}
	if (!primaryMatched) return false;

	if (!entry.selective || compiled.secondaryMatchers.length === 0) {
		return true;
	}

	const secondary = compiled.secondaryMatchers;
	const logic = entry.selectiveLogic ?? "AND_ANY";

	switch (logic) {
		case "AND_ANY": {
			for (let i = 0; i < secondary.length; i++) {
				if (matchesCompiledKey(scanText, scanTextLower, secondary[i])) return true;
			}
			return false;
		}
		case "AND_ALL": {
			for (let i = 0; i < secondary.length; i++) {
				if (!matchesCompiledKey(scanText, scanTextLower, secondary[i])) return false;
			}
			return true;
		}
		case "NOT_ANY": {
			for (let i = 0; i < secondary.length; i++) {
				if (matchesCompiledKey(scanText, scanTextLower, secondary[i])) return false;
			}
			return true;
		}
		case "NOT_ALL": {
			for (let i = 0; i < secondary.length; i++) {
				if (!matchesCompiledKey(scanText, scanTextLower, secondary[i])) return true;
			}
			return false;
		}
	}
}

function passesProbability(entry: LorebookEntry, options: MatchLorebookOptions, compositeId: string): boolean {
	if (options.ignoreProbability) return true;
	const prob =
		entry.probability ??
		(entry.extensions
			? readNumber(entry.extensions.risu_activationPercent ?? entry.extensions.activationPercent)
			: undefined);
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

	const constantEntries: LorebookEntry[] = [];
	const candidates: LorebookEntry[] = [];

	for (let i = 0; i < entries.length; i++) {
		const entry = entries[i];
		if (!entry.enabled || entry.content.trim().length === 0) continue;
		if (entry.constant) {
			constantEntries.push(entry);
		} else if (entry.keys.length > 0) {
			candidates.push(entry);
		}
	}

	constantEntries.sort(compareEntriesDeterministic);
	candidates.sort(compareEntriesDeterministic);

	const dynamicEntries: LorebookEntry[] = [];
	const matchedUids = new Set<string>();
	let usedTokens = 0;
	const budget = options.tokenBudget;

	const maxPasses = options.recursiveScanning ? Math.max(1, (options.maxRecursionDepth ?? 3) + 1) : 1;
	let currentScanText = baseScanText;
	let recursionPasses = 0;

	if (currentScanText.length > 0 && candidates.length > 0) {
		let currentScanTextLower = currentScanText.toLowerCase();

		for (let pass = 0; pass < maxPasses; pass++) {
			const newlyMatched: LorebookEntry[] = [];

			for (let i = 0; i < candidates.length; i++) {
				const entry = candidates[i];
				if (matchedUids.has(entry.uid)) continue;
				if (!matchesDynamicEntry(currentScanText, currentScanTextLower, entry)) continue;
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

			if (!options.recursiveScanning || newlyMatched.length === 0 || pass + 1 >= maxPasses) {
				break;
			}

			const appended = newlyMatched.map((e) => e.content).join("\n");
			currentScanText = `${currentScanText}\n${appended}`;
			currentScanTextLower = `${currentScanTextLower}\n${appended.toLowerCase()}`;
		}
	}

	if (recursionPasses > 0) {
		dynamicEntries.sort(compareEntriesDeterministic);
	}

	return {
		constantEntries,
		dynamicEntries,
		allMatched: [...constantEntries, ...dynamicEntries],
		recursionPasses,
	};
}

/**
 * Matches multiple lorebooks in a unified pass with per-book `scanDepth`, shared + per-book
 * `tokenBudget`, cross-lorebook `recursiveScanning`, and composite `${lorebookId}:${uid}`
 * deduplication and deterministic probability seeds.
 */
export function matchLorebooks(
	lorebooks: readonly Lorebook[],
	recentTexts: readonly string[],
	options: MatchLorebookOptions = {},
): LorebookMatchResult {
	const tokenEstimator = options.tokenEstimator ?? defaultTokenEstimator;
	const sharedBudget = options.tokenBudget;

	const constantEntries: LorebookEntry[] = [];
	const seenConstant = new Set<string>();

	interface MultiBookCandidate {
		bookId: string;
		compositeId: string;
		entry: LorebookEntry;
		baseScanText: string;
		baseScanTextLower: string;
		bookBudget?: number;
		recursiveEnabled: boolean;
	}

	const candidates: MultiBookCandidate[] = [];
	const seenCandidate = new Set<string>();
	let anyRecursive = false;

	for (const book of lorebooks) {
		if (book.enabled === false) continue;
		const bookId = book.id || book.name || "lorebook";
		const scanDepth = options.scanDepth ?? book.scanDepth ?? 4;
		const windowMessages = scanDepth > 0 ? recentTexts.slice(-scanDepth) : recentTexts;
		const baseScanText = windowMessages.join("\n");
		const baseScanTextLower = baseScanText.toLowerCase();
		const recursiveEnabled = options.recursiveScanning ?? book.recursiveScanning ?? false;
		if (recursiveEnabled) anyRecursive = true;

		for (const entry of book.entries) {
			if (!entry.enabled || entry.content.trim().length === 0) continue;
			const compositeId = `${bookId}:${entry.uid}`;
			if (entry.constant) {
				if (seenConstant.has(compositeId)) continue;
				seenConstant.add(compositeId);
				constantEntries.push(entry);
			} else if (entry.keys.length > 0) {
				if (seenCandidate.has(compositeId)) continue;
				seenCandidate.add(compositeId);
				candidates.push({
					bookId,
					compositeId,
					entry,
					baseScanText,
					baseScanTextLower,
					bookBudget: book.tokenBudget,
					recursiveEnabled,
				});
			}
		}
	}

	constantEntries.sort(compareEntriesDeterministic);
	candidates.sort((a, b) => {
		const cmp = compareEntriesDeterministic(a.entry, b.entry);
		return cmp !== 0 ? cmp : a.bookId.localeCompare(b.bookId);
	});

	const dynamicEntries: LorebookEntry[] = [];
	const matchedKeys = new Set<string>();
	let sharedUsedTokens = 0;
	const bookUsedTokens = new Map<string, number>();

	const maxPasses = anyRecursive ? Math.max(1, (options.maxRecursionDepth ?? 3) + 1) : 1;
	let recursiveSuffix = "";
	let recursiveSuffixLower = "";
	let recursionPasses = 0;

	if (candidates.length > 0) {
		for (let pass = 0; pass < maxPasses; pass++) {
			const newlyMatched: LorebookEntry[] = [];

			for (let i = 0; i < candidates.length; i++) {
				const candidate = candidates[i];
				if (matchedKeys.has(candidate.compositeId)) continue;
				if (pass > 0 && !candidate.recursiveEnabled) continue;

				const scanText =
					pass === 0
						? candidate.baseScanText
						: candidate.baseScanText.length > 0
							? `${candidate.baseScanText}\n${recursiveSuffix}`
							: recursiveSuffix;
				if (scanText.length === 0) continue;

				const scanTextLower =
					pass === 0
						? candidate.baseScanTextLower
						: candidate.baseScanTextLower.length > 0
							? `${candidate.baseScanTextLower}\n${recursiveSuffixLower}`
							: recursiveSuffixLower;

				if (!matchesDynamicEntry(scanText, scanTextLower, candidate.entry)) continue;
				if (!passesProbability(candidate.entry, options, candidate.compositeId)) continue;

				const entryTokens = tokenEstimator(candidate.entry.content);
				if (sharedBudget !== undefined && sharedBudget > 0 && sharedUsedTokens + entryTokens > sharedBudget) {
					continue;
				}
				const currentBookUsed = bookUsedTokens.get(candidate.bookId) ?? 0;
				if (
					candidate.bookBudget !== undefined &&
					candidate.bookBudget > 0 &&
					currentBookUsed + entryTokens > candidate.bookBudget
				) {
					continue;
				}

				sharedUsedTokens += entryTokens;
				bookUsedTokens.set(candidate.bookId, currentBookUsed + entryTokens);
				matchedKeys.add(candidate.compositeId);
				dynamicEntries.push(candidate.entry);
				newlyMatched.push(candidate.entry);
			}

			if (pass > 0 && newlyMatched.length > 0) {
				recursionPasses = pass;
			}

			if (!anyRecursive || newlyMatched.length === 0 || pass + 1 >= maxPasses) {
				break;
			}

			const appended = newlyMatched.map((e) => e.content).join("\n");
			recursiveSuffix = recursiveSuffix.length > 0 ? `${recursiveSuffix}\n${appended}` : appended;
			recursiveSuffixLower =
				recursiveSuffixLower.length > 0 ? `${recursiveSuffixLower}\n${appended.toLowerCase()}` : appended.toLowerCase();
		}
	}

	if (recursionPasses > 0) {
		dynamicEntries.sort(compareEntriesDeterministic);
	}

	return {
		constantEntries,
		dynamicEntries,
		allMatched: [...constantEntries, ...dynamicEntries],
		recursionPasses,
	};
}
