import { createHash } from "node:crypto";
import type {
	Lorebook,
	LorebookEntry,
	LorebookPosition,
	LorebookSelectiveLogic,
	MessageRole,
} from "@pi-sillytavern/core";

export interface ParseLorebookOptions {
	id?: string;
	name?: string;
}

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

function asRecord(value: unknown): Record<string, unknown> | undefined {
	if (typeof value === "object" && value !== null && !Array.isArray(value)) {
		return value as Record<string, unknown>;
	}
	return undefined;
}

function normalizeStringArray(value: unknown): string[] {
	if (Array.isArray(value)) {
		return value.map((v) => (typeof v === "string" ? v.trim() : String(v ?? "").trim())).filter((v) => v.length > 0);
	}
	if (typeof value === "string") {
		return value
			.split(",")
			.map((v) => v.trim())
			.filter((v) => v.length > 0);
	}
	return [];
}

function normalizePosition(value: unknown): LorebookPosition | undefined {
	if (typeof value === "string") {
		switch (value) {
			case "before_char":
			case "after_char":
			case "before_an":
			case "after_an":
			case "at_depth":
				return value;
			default:
				return undefined;
		}
	}
	if (typeof value === "number") {
		switch (value) {
			case 0:
				return "before_char";
			case 1:
				return "after_char";
			case 2:
				return "before_an";
			case 3:
				return "after_an";
			case 4:
				return "at_depth";
			default:
				return undefined;
		}
	}
	return undefined;
}

function normalizeSelectiveLogic(value: unknown): LorebookSelectiveLogic | undefined {
	if (typeof value === "string") {
		const upper = value.toUpperCase();
		if (upper === "AND_ANY" || upper === "NOT_ALL" || upper === "NOT_ANY" || upper === "AND_ALL") {
			return upper;
		}
		return undefined;
	}
	if (typeof value === "number") {
		switch (value) {
			case 0:
				return "AND_ANY";
			case 1:
				return "NOT_ALL";
			case 2:
				return "NOT_ANY";
			case 3:
				return "AND_ALL";
			default:
				return undefined;
		}
	}
	return undefined;
}

function normalizeRole(value: unknown): MessageRole | undefined {
	if (value === "system" || value === "user" || value === "assistant") {
		return value;
	}
	if (typeof value === "number") {
		if (value === 0) return "system";
		if (value === 1) return "user";
		if (value === 2) return "assistant";
	}
	return undefined;
}

function readNumber(value: unknown): number | undefined {
	if (typeof value === "number" && Number.isFinite(value)) return value;
	if (typeof value === "string" && value.trim() !== "") {
		const parsed = Number(value);
		if (Number.isFinite(parsed)) return parsed;
	}
	return undefined;
}

function normalizeSingleEntry(raw: unknown, index: number): LorebookEntry | null {
	const rec = asRecord(raw);
	if (!rec) return null;

	// Skip RisuAI folder markers
	if (rec.mode === "folder") return null;

	// Merge extensions (RisuAI historically uses `extentions` typo alongside `extensions`)
	const extA = asRecord(rec.extensions) ?? {};
	const extB = asRecord(rec.extentions) ?? {};
	const extensions: Record<string, unknown> = { ...extB, ...extA };

	// Preserve RisuAI-specific metadata fields inside extensions if present
	if (typeof rec.mode === "string" && rec.mode !== "normal" && extensions.risuMode === undefined) {
		extensions.risuMode = rec.mode;
	}
	if (typeof rec.folder === "string" && extensions.folder === undefined) {
		extensions.folder = rec.folder;
	}
	if (typeof rec.bookVersion === "number" && extensions.bookVersion === undefined) {
		extensions.bookVersion = rec.bookVersion;
	}

	const keys = normalizeStringArray(rec.keys ?? rec.key);
	const secondaryKeys = normalizeStringArray(rec.secondary_keys ?? rec.keysecondary ?? rec.secondkey);

	const uidRaw = rec.uid ?? rec.id ?? index;
	const uid = String(uidRaw);

	const comment = typeof rec.comment === "string" ? rec.comment : typeof rec.name === "string" ? rec.name : "";
	const content = typeof rec.content === "string" ? rec.content : "";

	const constant = Boolean(rec.constant ?? rec.alwaysActive ?? false);
	const selective = Boolean(rec.selective ?? secondaryKeys.length > 0);
	const selectiveLogic = normalizeSelectiveLogic(
		rec.selectiveLogic ?? rec.selective_logic ?? extensions.selectiveLogic,
	);

	const insertionOrder =
		readNumber(rec.insertion_order) ??
		readNumber(rec.insertionOrder) ??
		readNumber(rec.insertorder) ??
		readNumber(rec.order) ??
		readNumber(rec.priority) ??
		100;

	let enabled = true;
	if (typeof rec.enabled === "boolean") {
		enabled = rec.enabled;
	} else if (typeof rec.disable === "boolean") {
		enabled = !rec.disable;
	}

	const position = normalizePosition(rec.position ?? extensions.position);
	const depth = readNumber(rec.depth ?? extensions.depth);
	const role = normalizeRole(rec.role ?? extensions.role);

	const caseSensitive =
		typeof rec.case_sensitive === "boolean"
			? rec.case_sensitive
			: typeof rec.caseSensitive === "boolean"
				? rec.caseSensitive
				: typeof extensions.case_sensitive === "boolean"
					? extensions.case_sensitive
					: undefined;

	const matchWholeWords =
		typeof rec.match_whole_words === "boolean"
			? rec.match_whole_words
			: typeof rec.matchWholeWords === "boolean"
				? rec.matchWholeWords
				: typeof rec.risu_fullWordMatching === "boolean"
					? rec.risu_fullWordMatching
					: typeof rec.fullWordMatching === "boolean"
						? rec.fullWordMatching
						: typeof extensions.match_whole_words === "boolean"
							? extensions.match_whole_words
							: typeof extensions.risu_fullWordMatching === "boolean"
								? extensions.risu_fullWordMatching
								: typeof extensions.fullWordMatching === "boolean"
									? extensions.fullWordMatching
									: undefined;

	const useRegex =
		typeof rec.use_regex === "boolean"
			? rec.use_regex
			: typeof rec.useRegex === "boolean"
				? rec.useRegex
				: typeof extensions.use_regex === "boolean"
					? extensions.use_regex
					: undefined;

	const rawProb = readNumber(
		rec.probability ??
			rec.risu_activationPercent ??
			rec.activationPercent ??
			extensions.probability ??
			extensions.risu_activationPercent ??
			extensions.activationPercent,
	);
	const useProbability = rec.useProbability ?? extensions.useProbability;
	const probability = useProbability === false ? 100 : rawProb;

	const entry: LorebookEntry = {
		uid,
		keys,
		secondaryKeys,
		comment,
		content,
		constant,
		selective,
		insertionOrder,
		enabled,
		...(selectiveLogic !== undefined ? { selectiveLogic } : {}),
		...(position !== undefined ? { position } : {}),
		...(depth !== undefined ? { depth } : {}),
		...(role !== undefined ? { role } : {}),
		...(caseSensitive !== undefined ? { caseSensitive } : {}),
		...(matchWholeWords !== undefined ? { matchWholeWords } : {}),
		...(useRegex !== undefined ? { useRegex } : {}),
		...(probability !== undefined ? { probability } : {}),
		...(Object.keys(extensions).length > 0 ? { extensions } : {}),
	};

	return entry;
}

/**
 * Parses an array or map of lorebook entries from RisuAI, Character Card V2/V3, or SillyTavern World Info formats.
 */
export function parseLorebookEntries(input: unknown): LorebookEntry[] {
	let rawList: unknown[] = [];
	if (Array.isArray(input)) {
		rawList = input;
	} else {
		const rec = asRecord(input);
		if (rec) {
			if (Array.isArray(rec.entries)) {
				rawList = rec.entries;
			} else if (asRecord(rec.entries)) {
				rawList = Object.values(rec.entries as Record<string, unknown>);
			} else {
				// Direct map of uid -> entry (SillyTavern World Info bare map)
				rawList = Object.values(rec);
			}
		}
	}

	const entries: LorebookEntry[] = [];
	for (let i = 0; i < rawList.length; i++) {
		const normalized = normalizeSingleEntry(rawList[i], i);
		if (normalized) {
			entries.push(normalized);
		}
	}
	return entries;
}

/**
 * Parses a RisuAI `loreBook[]`, Character Card V2/V3 `character_book`, or SillyTavern World Info JSON
 * into a normalized `@pi-sillytavern/core` `Lorebook`.
 */
export function parseLorebook(input: unknown, options: ParseLorebookOptions = {}): Lorebook {
	const parsed = typeof input === "string" ? (JSON.parse(input) as unknown) : input;

	if (Array.isArray(parsed)) {
		const entries = parseLorebookEntries(parsed);
		return {
			id: options.id ?? "lorebook",
			name: options.name ?? "Lorebook",
			entries,
		};
	}

	const rec = asRecord(parsed);
	if (!rec) {
		return {
			id: options.id ?? "lorebook",
			name: options.name ?? "Lorebook",
			entries: [],
		};
	}

	// Support RisuAI standalone lorebook export `{ type: "risu", data: [...] }`
	const rawEntriesSource = Array.isArray(rec.data) ? rec.data : (rec.entries ?? rec);
	const entries = parseLorebookEntries(rawEntriesSource);

	const name = options.name ?? (typeof rec.name === "string" && rec.name.trim() ? rec.name.trim() : "Lorebook");
	const id =
		options.id ??
		(typeof rec.id === "string" && rec.id.trim()
			? rec.id.trim()
			: name.toLowerCase().replace(/[^a-z0-9]+/g, "-") || "lorebook");

	const description = typeof rec.description === "string" ? rec.description : undefined;
	const scanDepth = readNumber(rec.scan_depth ?? rec.scanDepth);
	const tokenBudget = readNumber(rec.token_budget ?? rec.tokenBudget);
	const recursiveScanning =
		typeof rec.recursive_scanning === "boolean"
			? rec.recursive_scanning
			: typeof rec.recursiveScanning === "boolean"
				? rec.recursiveScanning
				: undefined;
	const extensions = asRecord(rec.extensions);

	return {
		id,
		name,
		entries,
		...(description !== undefined ? { description } : {}),
		...(scanDepth !== undefined ? { scanDepth } : {}),
		...(tokenBudget !== undefined ? { tokenBudget } : {}),
		...(recursiveScanning !== undefined ? { recursiveScanning } : {}),
		...(extensions !== undefined ? { extensions } : {}),
	};
}

function escapeRegExp(literal: string): string {
	return literal.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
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

function passesProbability(entry: LorebookEntry, options: MatchLorebookOptions): boolean {
	if (options.ignoreProbability) return true;
	const prob =
		entry.probability ?? readNumber(entry.extensions?.risu_activationPercent ?? entry.extensions?.activationPercent);
	if (prob === undefined || prob >= 100) return true;
	if (prob <= 0) return false;

	if (options.deterministicSeed !== undefined) {
		const digest = createHash("sha256").update(`${options.deterministicSeed}:${entry.uid}`).digest();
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
 * Matches lorebook entries against recent messages, supporting keyword matching, regex keys,
 * selective secondary keys, recursive scanning, probability, token budgets, and deterministic
 * cache-friendly partitioning (constant Tier 0 entries vs. dynamic Tier 2 entries).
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
				if (!passesProbability(entry, options)) continue;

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
