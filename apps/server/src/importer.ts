import type { CharacterCard, Lorebook, Preset, RegexScript, TavernHelperScript } from "@pi-sillytavern/core";
import {
	ensureNonBuiltInPresetId,
	extractTavernHelperFromExtensions,
	hasZipEocd,
	isPngBuffer,
	isRisumBuffer,
	isZipBuffer,
	normalizeRegexScripts,
	type ParsedPreset,
	type ParsedRisumModule,
	parseCharacterCard,
	parseLorebook,
	parsePreset,
	parseRisumOrModuleJson,
} from "@pi-sillytavern/risu-compat";
import { type FileDataStore, type StoredModule, sanitizeId } from "./store.ts";

export class ImportValidationError extends Error {
	readonly statusCode = 400;

	constructor(message: string, options?: { cause?: unknown }) {
		super(message, options);
		this.name = "ImportValidationError";
	}
}

function runImportParser<T>(fn: () => T, fallbackMessage: string): T {
	try {
		return fn();
	} catch (err) {
		if (err instanceof ImportValidationError) {
			throw err;
		}
		const detail = err instanceof Error && err.message.trim().length > 0 ? err.message : fallbackMessage;
		throw new ImportValidationError(detail, { cause: err });
	}
}

export interface ImportResult {
	kind: "character" | "preset" | "lorebook" | "module";
	format: string;
	id: string;
	name: string;
	character?: CharacterCard;
	preset?: Preset;
	lorebooks?: Lorebook[];
	adoptedLorebook?: Lorebook;
	module?: StoredModule;
	regexScriptsCount: number;
	tavernScriptsCount?: number;
	triggerScriptsCount: number;
	assetsCount: number;
}

function getExtension(filename: string): string {
	const idx = filename.lastIndexOf(".");
	return idx >= 0 ? filename.slice(idx).toLowerCase() : "";
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
	if (typeof value === "object" && value !== null && !Array.isArray(value)) {
		return value as Record<string, unknown>;
	}
	return undefined;
}

function looksLikeRisuModuleJson(obj: Record<string, unknown>): boolean {
	return obj.type === "risuModule" || obj.type === "risu";
}

function looksLikeCharacterCardJson(obj: Record<string, unknown>): boolean {
	return (
		obj.spec === "chara_card_v2" ||
		obj.spec === "chara_card_v3" ||
		typeof obj.first_mes === "string" ||
		typeof obj.mes_example === "string" ||
		(typeof obj.data === "object" &&
			obj.data !== null &&
			!Array.isArray(obj.data) &&
			(typeof (obj.data as Record<string, unknown>).first_mes === "string" ||
				typeof (obj.data as Record<string, unknown>).description === "string"))
	);
}

function looksLikePresetJson(obj: Record<string, unknown>): boolean {
	if (looksLikeCharacterCardJson(obj) || looksLikeRisuModuleJson(obj)) {
		return false;
	}
	if (
		Array.isArray(obj.prompts) ||
		Array.isArray(obj.prompt_order) ||
		Array.isArray(obj.promptTemplate) ||
		Array.isArray(obj.promptBlocks) ||
		typeof obj.openai_max_tokens === "number" ||
		typeof obj.openai_max_context === "number" ||
		typeof obj.max_context === "number" ||
		typeof obj.chat_completion_source === "string" ||
		typeof obj.sysprompt === "string"
	) {
		return true;
	}
	const hasTemp = typeof obj.temp === "number" || typeof obj.temperature === "number";
	if (
		hasTemp &&
		(typeof obj.top_p === "number" ||
			typeof obj.top_k === "number" ||
			typeof obj.system_prompt === "string" ||
			(typeof obj.instruct === "object" && obj.instruct !== null))
	) {
		return true;
	}
	return false;
}

function looksLikeLorebookJson(obj: Record<string, unknown>): boolean {
	if (obj.spec === "chara_card_v2" || obj.spec === "chara_card_v3") return false;
	return (typeof obj.entries === "object" && obj.entries !== null) || Array.isArray(obj.lorebook);
}

async function saveParsedRisumModule(
	store: FileDataStore,
	parsed: ParsedRisumModule,
	format: string,
): Promise<ImportResult> {
	const modId = sanitizeId(parsed.id || parsed.name || "risum-module", "mod");

	let lorebook: Lorebook | undefined;
	if (parsed.lorebookEntries.length > 0) {
		lorebook = await store.saveLorebook({
			id: sanitizeId(`${modId}-lorebook`, "lore"),
			name: `${parsed.name} Lorebook`,
			enabled: true,
			entries: parsed.lorebookEntries,
		});
	}

	const scopedModuleRegex = parsed.regexScripts.map((script) => ({
		...script,
		scope: `module:${modId}` as const,
	}));
	if (scopedModuleRegex.length > 0) {
		await store.saveRegexScripts(modId, scopedModuleRegex);
	}
	if (parsed.triggerScripts.length > 0) {
		await store.saveTriggerScripts(modId, parsed.triggerScripts);
	}

	const assetKeys: string[] = [];
	for (const [assetName, assetBytes] of parsed.assets.entries()) {
		await store.saveAsset(modId, assetName, assetBytes);
		assetKeys.push(assetName);
	}

	const savedModule = await store.saveModule({
		id: modId,
		name: parsed.name,
		description: parsed.description,
		enabled: true,
		namespace: parsed.namespace,
		lorebookId: lorebook?.id,
		regexScripts: parsed.regexScripts,
		triggerScripts: parsed.triggerScripts,
		backgroundEmbedding: parsed.backgroundEmbedding,
		assetKeys,
		createdAt: Date.now(),
	});

	return {
		kind: "module",
		format,
		id: savedModule.id,
		name: savedModule.name,
		module: savedModule,
		lorebooks: lorebook ? [lorebook] : [],
		regexScriptsCount: parsed.regexScripts.length,
		triggerScriptsCount: parsed.triggerScripts.length,
		assetsCount: assetKeys.length,
	};
}

async function resolveUniqueAdoptedLorebookId(
	store: FileDataStore,
	preferredId: string,
	ownerCharacterId: string,
): Promise<string> {
	const base = sanitizeId(preferredId, "lore");
	let candidate = base;
	let suffix = 2;
	while (true) {
		const existing = await store.getLorebook(candidate);
		if (!existing || existing.boundCharacterId === ownerCharacterId) {
			return candidate;
		}
		candidate = sanitizeId(`${base}-${suffix}`, "lore");
		suffix++;
	}
}

async function saveParsedCharacterBundle(
	store: FileDataStore,
	bundle: ReturnType<typeof parseCharacterCard>,
): Promise<ImportResult> {
	let savedCard = await store.saveCharacter(bundle.card);

	const embeddedBook = bundle.card.characterBook;
	const savedLorebooks: Lorebook[] = [];
	let adoptedLorebook: Lorebook | undefined;

	if (embeddedBook) {
		const preferredId = embeddedBook.id || `${savedCard.id}-book`;
		const adoptedId = await resolveUniqueAdoptedLorebookId(store, preferredId, savedCard.id);
		adoptedLorebook = await store.saveLorebook({
			...embeddedBook,
			id: adoptedId,
			scope: "character",
			boundCharacterId: savedCard.id,
			enabled: embeddedBook.enabled ?? true,
		});
		savedLorebooks.push(adoptedLorebook);
		savedCard = await store.saveCharacter({
			...savedCard,
			characterBook: adoptedLorebook,
			extensions: {
				...savedCard.extensions,
				world: adoptedLorebook.id,
			},
		});
	}

	const embeddedBookId = embeddedBook?.id;
	const extraBoundIds: string[] = [];
	for (const book of bundle.lorebooks) {
		if (embeddedBookId && book.id === embeddedBookId) {
			continue;
		}
		const uniqueId = await resolveUniqueAdoptedLorebookId(store, book.id || `${savedCard.id}-extra-lore`, savedCard.id);
		const savedExtra = await store.saveLorebook({
			...book,
			id: uniqueId,
			scope: "character",
			boundCharacterId: savedCard.id,
			enabled: book.enabled ?? true,
		});
		savedLorebooks.push(savedExtra);
		extraBoundIds.push(savedExtra.id);
	}

	if (extraBoundIds.length > 0) {
		const existingExtras = Array.isArray(savedCard.extensions?.extraWorldbooks)
			? (savedCard.extensions.extraWorldbooks as unknown[]).filter((v): v is string => typeof v === "string")
			: [];
		const mergedExtras = Array.from(new Set([...existingExtras, ...extraBoundIds]));
		savedCard = await store.saveCharacter({
			...savedCard,
			extensions: {
				...savedCard.extensions,
				extraWorldbooks: mergedExtras,
			},
		});
	}

	const allRegex: RegexScript[] = [...bundle.regexScripts];
	for (const mod of bundle.modules) {
		allRegex.push(...mod.regexScripts);
	}
	const scopedCharRegex = allRegex.map((script) => ({
		...script,
		scope: `character:${savedCard.id}` as const,
	}));
	if (scopedCharRegex.length > 0) {
		await store.saveRegexScripts(savedCard.id, scopedCharRegex);
	}
	const scopedTavernScripts: TavernHelperScript[] = (bundle.tavernHelperScripts ?? []).map((script) => ({
		...script,
		scope: `character:${savedCard.id}` as const,
	}));
	if (scopedTavernScripts.length > 0) {
		await store.saveTavernScripts(savedCard.id, scopedTavernScripts);
	}
	if (bundle.triggerScripts.length > 0) {
		await store.saveTriggerScripts(savedCard.id, bundle.triggerScripts);
	}

	let assetsCount = 0;
	for (const [assetPath, assetBytes] of bundle.assets.entries()) {
		await store.saveAsset(savedCard.id, assetPath, assetBytes);
		assetsCount++;
	}
	if (bundle.avatar) {
		await store.saveAsset(savedCard.id, "avatar.png", bundle.avatar);
		assetsCount++;
	}

	return {
		kind: "character",
		format: bundle.format,
		id: savedCard.id,
		name: savedCard.name,
		character: savedCard,
		lorebooks: savedLorebooks,
		...(adoptedLorebook ? { adoptedLorebook } : {}),
		regexScriptsCount: allRegex.length,
		tavernScriptsCount: scopedTavernScripts.length,
		triggerScriptsCount: bundle.triggerScripts.length,
		assetsCount,
	};
}

async function saveImportedPreset(store: FileDataStore, parsed: ParsedPreset): Promise<ImportResult> {
	const safeId = ensureNonBuiltInPresetId(sanitizeId(parsed.preset.id || parsed.preset.name || "preset", "preset"));
	const saved = await store.savePreset({
		...parsed.preset,
		id: safeId,
	});
	const rawExt = asRecord(parsed.raw.extensions);
	const rawRegex = [
		...(Array.isArray(rawExt?.regex_scripts) ? rawExt.regex_scripts : []),
		...(Array.isArray(parsed.raw.regex_scripts) ? parsed.raw.regex_scripts : []),
	];
	let regexScriptsCount = 0;
	if (rawRegex.length > 0) {
		const incoming = normalizeRegexScripts(rawRegex).map((s) => ({ ...s, scope: "global" as const }));
		const existing = await store.listRegexScripts("global");
		const seen = new Set(existing.map((s) => `${s.id}\0${s.findRegex}`));
		const merged = [...existing];
		for (const script of incoming) {
			const key = `${script.id}\0${script.findRegex}`;
			if (seen.has(key)) continue;
			seen.add(key);
			merged.push(script);
			regexScriptsCount++;
		}
		if (regexScriptsCount > 0) {
			await store.saveRegexScripts("global", merged);
		}
	}
	const extractedTh = extractTavernHelperFromExtensions(rawExt);
	let tavernScriptsCount = 0;
	if (extractedTh.scripts.length > 0) {
		const existingTh = await store.listTavernScripts("global");
		const seenTh = new Set(existingTh.map((s) => s.id));
		const mergedTh = [...existingTh];
		for (const script of extractedTh.scripts) {
			if (seenTh.has(script.id)) continue;
			seenTh.add(script.id);
			mergedTh.push({ ...script, scope: "global" as const });
			tavernScriptsCount++;
		}
		if (tavernScriptsCount > 0) {
			await store.saveTavernScripts("global", mergedTh);
		}
	}
	return {
		kind: "preset",
		format: parsed.format,
		id: saved.id,
		name: saved.name,
		preset: saved,
		regexScriptsCount,
		tavernScriptsCount,
		triggerScriptsCount: 0,
		assetsCount: 0,
	};
}

/**
 * Unified auto-detecting importer accepting `.png`, `.charx`, `.risum`, `.risup`,
 * `.risupreset`, and SillyTavern/RisuAI `.json` cards, presets, modules, and lorebooks.
 */
export async function importArtifact(
	store: FileDataStore,
	data: Uint8Array | string | Record<string, unknown>,
	filename = "",
): Promise<ImportResult> {
	const ext = getExtension(filename);

	// Normalize input to bytes when binary or JSON text
	const bytes =
		data instanceof Uint8Array
			? data
			: typeof data === "string"
				? new TextEncoder().encode(data)
				: new TextEncoder().encode(JSON.stringify(data));

	// 1. `.risum` binary (or plaintext JSON) module
	if (ext === ".risum" || isRisumBuffer(bytes)) {
		const parsed = runImportParser(() => parseRisumOrModuleJson(bytes), "Invalid RisuM module file");
		return saveParsedRisumModule(store, parsed, isRisumBuffer(bytes) ? "risum" : "risum-json");
	}

	// 2. `.risup` / `.risupreset` encrypted/compressed preset
	if (ext === ".risup" || ext === ".risupreset") {
		const parsed = runImportParser(() => parsePreset(bytes, filename || undefined), "Invalid RisuP preset file");
		return saveImportedPreset(store, parsed);
	}

	// 3. `.png` or `.charx` (ZIP / JPEG polyglot) character cards
	if (ext === ".png" || ext === ".charx" || isPngBuffer(bytes) || isZipBuffer(bytes) || hasZipEocd(bytes)) {
		const bundle = runImportParser(
			() => parseCharacterCard(bytes, filename || undefined),
			"Invalid character card file",
		);
		return saveParsedCharacterBundle(store, bundle);
	}

	// 4. JSON payload (auto-detect RisuAI module vs preset vs lorebook vs card)
	let jsonObj: unknown;
	if (typeof data === "object" && !(data instanceof Uint8Array)) {
		jsonObj = data;
	} else {
		const rawText = new TextDecoder("utf-8").decode(bytes);
		const cleanText = rawText.charCodeAt(0) === 0xfeff ? rawText.slice(1) : rawText;
		try {
			jsonObj = JSON.parse(cleanText) as unknown;
		} catch (err) {
			throw new ImportValidationError(
				"Invalid or unsupported import file: expected a PNG/CharX character card, RisuM module, RisuP preset, or valid JSON file",
				{ cause: err },
			);
		}
	}
	const record = asRecord(jsonObj);
	if (!record) {
		throw new ImportValidationError("Unsupported import payload: expected binary card/module/preset or JSON object");
	}

	if (looksLikeRisuModuleJson(record)) {
		const parsed = runImportParser(() => parseRisumOrModuleJson(record), "Invalid RisuM module JSON");
		return saveParsedRisumModule(store, parsed, "risum-json");
	}

	if (looksLikePresetJson(record)) {
		const parsed = runImportParser(() => parsePreset(bytes, filename || undefined), "Invalid preset JSON");
		return saveImportedPreset(store, parsed);
	}

	if (looksLikeLorebookJson(record)) {
		const parsed = runImportParser(
			() =>
				parseLorebook(record, {
					name: filename ? filename.replace(/\.json$/i, "") : undefined,
				}),
			"Invalid lorebook JSON",
		);
		const saved = await store.saveLorebook(parsed);
		return {
			kind: "lorebook",
			format: "json-lorebook",
			id: saved.id,
			name: saved.name,
			lorebooks: [saved],
			regexScriptsCount: 0,
			triggerScriptsCount: 0,
			assetsCount: 0,
		};
	}

	// Default JSON fallback: Character Card V1/V2/V3
	const bundle = runImportParser(() => parseCharacterCard(bytes, filename || undefined), "Invalid character card JSON");
	return saveParsedCharacterBundle(store, bundle);
}
