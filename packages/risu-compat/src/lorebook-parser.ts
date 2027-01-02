import {
	type Lorebook,
	type LorebookEntry,
	type LorebookMatchResult,
	type LorebookPosition,
	type LorebookSelectiveLogic,
	type MatchLorebookOptions,
	type MessageRole,
	matchLorebookEntries,
} from "@pi-sillytavern/core";
import { slugifyWithHashFallback } from "./id-slug.ts";
import { asRecord, normalizeStringArray, readNumber } from "./parse-utils.ts";

export { type LorebookMatchResult, type MatchLorebookOptions, matchLorebookEntries };

export interface ParseLorebookOptions {
	id?: string;
	name?: string;
	fallbackName?: string;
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

	const position = normalizePosition(extensions.position) ?? normalizePosition(rec.position);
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
 * Returns true for RisuAI standalone lorebook JSON exports (`{ type: "risu", data: [...] }`).
 */
export function isRisuStandaloneLorebookJson(obj: Record<string, unknown>): boolean {
	return obj.type === "risu" && Array.isArray(obj.data);
}

/**
 * Parses a RisuAI `loreBook[]`, Character Card V2/V3 `character_book`, or SillyTavern World Info JSON
 * into a normalized `@pi-sillytavern/core` `Lorebook`.
 */
export function parseLorebook(input: unknown, options: ParseLorebookOptions = {}): Lorebook {
	const parsed = typeof input === "string" ? (JSON.parse(input) as unknown) : input;

	if (Array.isArray(parsed)) {
		const entries = parseLorebookEntries(parsed);
		const name = options.name ?? options.fallbackName ?? "Lorebook";
		return {
			id: options.id ?? (options.name ? slugifyWithHashFallback(name, "lorebook", "lorebook") : "lorebook"),
			name,
			entries,
		};
	}

	const rec = asRecord(parsed);
	if (!rec) {
		const name = options.name ?? options.fallbackName ?? "Lorebook";
		return {
			id: options.id ?? (options.name ? slugifyWithHashFallback(name, "lorebook", "lorebook") : "lorebook"),
			name,
			entries: [],
		};
	}

	// Support RisuAI standalone lorebook export `{ type: "risu", data: [...] }`
	const rawEntriesSource = Array.isArray(rec.data) ? rec.data : (rec.entries ?? rec);
	const entries = parseLorebookEntries(rawEntriesSource);

	const parsedName = typeof rec.name === "string" && rec.name.trim() ? rec.name.trim() : undefined;
	const name = options.name ?? parsedName ?? options.fallbackName ?? "Lorebook";
	const id =
		options.id ??
		(typeof rec.id === "string" && rec.id.trim()
			? rec.id.trim()
			: slugifyWithHashFallback(name, "lorebook", "lorebook"));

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
