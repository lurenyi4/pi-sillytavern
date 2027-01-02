import type { CharacterCard, Lorebook, Preset, RegexScript, TavernHelperScript } from "@pi-sillytavern/core";
import {
	ensureNonBuiltInPresetId,
	extractTavernHelperFromExtensions,
	hasZipEocd,
	isPngBuffer,
	isPresetJsonObject,
	isRisuModuleJsonObject,
	isRisumBuffer,
	isRisuStandaloneLorebookJson,
	isZipBuffer,
	normalizeRegexScripts,
	type ParsedPreset,
	type ParsedRisumModule,
	parseCharacterCard,
	parseLorebook,
	parsePreset,
	parseRisumOrModuleJson,
} from "@pi-sillytavern/risu-compat";
import { ensureNonReservedOwnerId, resolveUniqueId, sanitizeId } from "./id-utils.ts";
import type { FileDataStore, StoredModule } from "./store.ts";
import { presetScriptOwnerId } from "./store-script-helpers.ts";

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
	return isRisuModuleJsonObject(obj);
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
	if (looksLikeCharacterCardJson(obj) || looksLikeRisuModuleJson(obj) || isRisuStandaloneLorebookJson(obj)) {
		return false;
	}
	return isPresetJsonObject(obj);
}

function looksLikeLorebookJson(obj: Record<string, unknown>): boolean {
	if (obj.spec === "chara_card_v2" || obj.spec === "chara_card_v3") return false;
	return (
		isRisuStandaloneLorebookJson(obj) ||
		(typeof obj.entries === "object" && obj.entries !== null) ||
		Array.isArray(obj.lorebook)
	);
}

async function saveParsedRisumModule(
	store: FileDataStore,
	parsed: ParsedRisumModule,
	format: string,
): Promise<ImportResult> {
	const modId = ensureNonReservedOwnerId(sanitizeId(parsed.id || parsed.name || "risum-module", "mod"), "mod");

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
	return resolveUniqueId(preferredId, "lore", async (candidate) => {
		const existing = await store.getLorebook(candidate);
		return !existing || existing.boundCharacterId === ownerCharacterId;
	});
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

	const allRegex: RegexScript[] = [];
	const seenRegexKeys = new Set<string>();
	const addCharRegex = (script: RegexScript) => {
		const key = `${script.id}\0${script.findRegex}\0${script.replaceString}`;
		if (seenRegexKeys.has(key)) return;
		seenRegexKeys.add(key);
		allRegex.push(script);
	};
	for (const script of bundle.regexScripts) {
		addCharRegex(script);
	}
	for (const mod of bundle.modules) {
		for (const script of mod.regexScripts) {
			addCharRegex(script);
		}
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
	if (bundle.tavernHelperVariables && Object.keys(bundle.tavernHelperVariables).length > 0) {
		const existingCharVars = await store.getScopedVariables("character", savedCard.id);
		await store.saveScopedVariables("character", savedCard.id, {
			...existingCharVars,
			...bundle.tavernHelperVariables,
		});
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
	const preferredId = ensureNonBuiltInPresetId(
		sanitizeId(parsed.preset.id || parsed.preset.name || "preset", "preset"),
	);
	const safeId = await resolveUniqueId(preferredId, "preset", async (candidate) => {
		const normalized = ensureNonBuiltInPresetId(candidate);
		const existing = await store.getPreset(normalized);
		return !existing || existing.name === parsed.preset.name;
	});
	const saved = await store.savePreset({
		...parsed.preset,
		id: ensureNonBuiltInPresetId(safeId),
	});
	const presetOwner = presetScriptOwnerId(saved.id);
	const presetScope = `preset:${saved.id}` as const;
	const rawExt = asRecord(parsed.raw.extensions);
	const rawRegex = [
		...(Array.isArray(rawExt?.regex_scripts) ? rawExt.regex_scripts : []),
		...(Array.isArray(parsed.raw.regex_scripts) ? parsed.raw.regex_scripts : []),
	];
	const dedupedRegex: RegexScript[] = [];
	if (rawRegex.length > 0) {
		const incoming = normalizeRegexScripts(rawRegex).map((s) => ({ ...s, scope: presetScope }));
		const seen = new Set<string>();
		for (const script of incoming) {
			const key = `${script.id}\0${script.findRegex}`;
			if (seen.has(key)) continue;
			seen.add(key);
			dedupedRegex.push(script);
		}
	}
	if (dedupedRegex.length > 0) {
		await store.saveRegexScripts(presetOwner, dedupedRegex);
	} else {
		await store.deleteRegexScripts(presetOwner);
	}
	const extractedTh = extractTavernHelperFromExtensions(rawExt);
	if (Object.keys(extractedTh.variables).length > 0) {
		const existingPresetVars = await store.getScopedVariables("preset", saved.id);
		await store.saveScopedVariables("preset", saved.id, {
			...existingPresetVars,
			...extractedTh.variables,
		});
	}
	const dedupedTh: TavernHelperScript[] = [];
	if (extractedTh.scripts.length > 0) {
		const seenTh = new Set<string>();
		for (const script of extractedTh.scripts) {
			if (seenTh.has(script.id)) continue;
			seenTh.add(script.id);
			dedupedTh.push({ ...script, scope: presetScope });
		}
	}
	if (dedupedTh.length > 0) {
		await store.saveTavernScripts(presetOwner, dedupedTh);
	} else {
		await store.deleteTavernScripts(presetOwner);
	}
	return {
		kind: "preset",
		format: parsed.format,
		id: saved.id,
		name: saved.name,
		preset: saved,
		regexScriptsCount: dedupedRegex.length,
		tavernScriptsCount: dedupedTh.length,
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
		const uniqueLoreId = await resolveUniqueId(parsed.id || parsed.name || "lorebook", "lore", async (candidate) => {
			const existing = await store.getLorebook(candidate);
			return !existing || existing.name === parsed.name;
		});
		const saved = await store.saveLorebook({ ...parsed, id: uniqueLoreId });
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
