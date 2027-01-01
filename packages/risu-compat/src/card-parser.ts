import { createHash } from "node:crypto";
import { inflateSync } from "node:zlib";
import type {
	CharacterAsset,
	CharacterCard,
	Lorebook,
	RegexScript,
	TavernHelperScript,
	TriggerScript,
	VariableMap,
} from "@pi-sillytavern/core";
import { crc32Parts } from "./binary/crc32.ts";
import { findZipStartOffset, hasZipEocd, isZipBuffer, readZip } from "./binary/zip.ts";
import { parseLorebook } from "./lorebook-parser.ts";
import { normalizeRegexScripts } from "./regex-engine.ts";
import { type ParsedRisumModule, parseRisum } from "./risum-parser.ts";
import { extractTavernHelperFromExtensions } from "./tavern-helper-parser.ts";
import { normalizeTriggerScripts } from "./trigger-engine.ts";

const PNG_SIGNATURE = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
const MAX_PNG_TEXT_DECOMPRESSED_BYTES = 16 * 1024 * 1024; // 16 MiB per chunk
const MAX_PNG_TOTAL_TEXT_BYTES = 32 * 1024 * 1024; // 32 MiB cumulative text chunks
const textDecoder = new TextDecoder("utf-8");
const textEncoder = new TextEncoder();

function isDecompressionLimitError(err: unknown): boolean {
	return err instanceof RangeError || (err as NodeJS.ErrnoException)?.code === "ERR_BUFFER_TOO_LARGE";
}

export type CharacterCardSourceFormat = "png-v3" | "png-v2" | "charx" | "json-v3" | "json-v2" | "json-v1";

export interface ParsedCharacterBundle {
	format: CharacterCardSourceFormat;
	card: CharacterCard;
	lorebooks: Lorebook[];
	regexScripts: RegexScript[];
	tavernHelperScripts: TavernHelperScript[];
	tavernHelperVariables: VariableMap;
	triggerScripts: TriggerScript[];
	modules: ParsedRisumModule[];
	assets: Map<string, Uint8Array>;
	/** Preserved PNG avatar bytes when parsed from PNG or `.charx` icon asset. */
	avatar?: Uint8Array;
}

export interface WriteCharacterCardPngOptions {
	/** Which PNG tEXt chunk(s) to embed: "v3" (`ccv3`), "v2" (`chara`), or "both" (default: "both"). */
	spec?: "v2" | "v3" | "both";
}

interface PngChunk {
	type: string;
	data: Uint8Array;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
	if (typeof value === "object" && value !== null && !Array.isArray(value)) {
		return value as Record<string, unknown>;
	}
	return undefined;
}

function asString(value: unknown, fallback = ""): string {
	return typeof value === "string" ? value : fallback;
}

function asStringArray(value: unknown): string[] {
	if (!Array.isArray(value)) return [];
	return value.filter((item): item is string => typeof item === "string");
}

function asNumber(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

export function isPngBuffer(data: Uint8Array): boolean {
	if (data.length < PNG_SIGNATURE.length) return false;
	for (let i = 0; i < PNG_SIGNATURE.length; i++) {
		if (data[i] !== PNG_SIGNATURE[i]) return false;
	}
	return true;
}

function isJpegBuffer(data: Uint8Array): boolean {
	return data.length >= 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff;
}

function parsePngChunks(data: Uint8Array): PngChunk[] {
	if (!isPngBuffer(data)) {
		throw new Error("Invalid PNG buffer: missing PNG signature");
	}
	const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
	const chunks: PngChunk[] = [];
	let offset = PNG_SIGNATURE.length;

	while (offset + 12 <= data.length) {
		const length = view.getUint32(offset, false);
		const typeBytes = data.subarray(offset + 4, offset + 8);
		const type = String.fromCharCode(typeBytes[0], typeBytes[1], typeBytes[2], typeBytes[3]);
		const dataStart = offset + 8;
		const dataEnd = dataStart + length;

		if (dataEnd + 4 > data.length) {
			throw new Error(`Invalid PNG chunk "${type}": truncated payload`);
		}

		chunks.push({
			type,
			data: data.slice(dataStart, dataEnd),
		});

		offset = dataEnd + 4;
		if (type === "IEND") break;
	}

	return chunks;
}

function parseTextChunk(
	chunk: PngChunk,
	maxOutputLength = MAX_PNG_TEXT_DECOMPRESSED_BYTES,
): { keyword: string; text: string; byteLength: number } | null {
	if (chunk.type === "tEXt") {
		const nulIdx = chunk.data.indexOf(0);
		if (nulIdx === -1) return null;
		const keyword = Buffer.from(chunk.data.subarray(0, nulIdx)).toString("latin1");
		const textBytes = chunk.data.subarray(nulIdx + 1);
		if (textBytes.length > maxOutputLength) {
			throw new Error(
				`Invalid PNG tEXt chunk "${keyword}": text payload exceeds maximum allowed size (${maxOutputLength} bytes)`,
			);
		}
		const text = Buffer.from(textBytes).toString("latin1");
		return { keyword, text, byteLength: textBytes.length };
	}

	if (chunk.type === "zTXt") {
		const nulIdx = chunk.data.indexOf(0);
		if (nulIdx === -1 || nulIdx + 2 > chunk.data.length) return null;
		const keyword = Buffer.from(chunk.data.subarray(0, nulIdx)).toString("latin1");
		const compressionMethod = chunk.data[nulIdx + 1];
		if (compressionMethod !== 0) return null;
		const compressedBytes = chunk.data.subarray(nulIdx + 2);
		let inflated: Uint8Array;
		try {
			inflated =
				compressedBytes.length === 0
					? new Uint8Array(0)
					: new Uint8Array(inflateSync(compressedBytes, { maxOutputLength: Math.max(1, maxOutputLength) }));
		} catch (err) {
			if (isDecompressionLimitError(err)) {
				throw new Error(
					`Invalid PNG zTXt chunk "${keyword}": decompressed text exceeds maximum allowed size (${maxOutputLength} bytes)`,
				);
			}
			throw err;
		}
		return { keyword, text: Buffer.from(inflated).toString("latin1"), byteLength: inflated.length };
	}

	if (chunk.type === "iTXt") {
		const nul1 = chunk.data.indexOf(0);
		if (nul1 === -1 || nul1 + 3 > chunk.data.length) return null;
		const keyword = Buffer.from(chunk.data.subarray(0, nul1)).toString("latin1");
		const compressionFlag = chunk.data[nul1 + 1];
		// Skip compressionMethod at nul1 + 2
		const nul2 = chunk.data.indexOf(0, nul1 + 3);
		if (nul2 === -1) return null;
		const nul3 = chunk.data.indexOf(0, nul2 + 1);
		if (nul3 === -1) return null;
		const textBytes = chunk.data.subarray(nul3 + 1);
		if (compressionFlag === 1) {
			let inflated: Uint8Array;
			try {
				inflated =
					textBytes.length === 0
						? new Uint8Array(0)
						: new Uint8Array(inflateSync(textBytes, { maxOutputLength: Math.max(1, maxOutputLength) }));
			} catch (err) {
				if (isDecompressionLimitError(err)) {
					throw new Error(
						`Invalid PNG iTXt chunk "${keyword}": decompressed text exceeds maximum allowed size (${maxOutputLength} bytes)`,
					);
				}
				throw err;
			}
			return { keyword, text: textDecoder.decode(inflated), byteLength: inflated.length };
		}
		if (textBytes.length > maxOutputLength) {
			throw new Error(
				`Invalid PNG iTXt chunk "${keyword}": text payload exceeds maximum allowed size (${maxOutputLength} bytes)`,
			);
		}
		return { keyword, text: textDecoder.decode(textBytes), byteLength: textBytes.length };
	}

	return null;
}

function encodePngChunk(type: string, data: Uint8Array): Uint8Array {
	const typeBytes = new Uint8Array([
		type.charCodeAt(0) & 0xff,
		type.charCodeAt(1) & 0xff,
		type.charCodeAt(2) & 0xff,
		type.charCodeAt(3) & 0xff,
	]);
	const crc = crc32Parts([typeBytes, data]);
	const out = new Uint8Array(4 + 4 + data.length + 4);
	const view = new DataView(out.buffer);
	view.setUint32(0, data.length, false);
	out.set(typeBytes, 4);
	out.set(data, 8);
	view.setUint32(8 + data.length, crc, false);
	return out;
}

function encodeTextChunk(keyword: string, text: string): Uint8Array {
	const keywordBytes = Buffer.from(keyword, "latin1");
	const textBytes = Buffer.from(text, "latin1");
	const payload = new Uint8Array(keywordBytes.length + 1 + textBytes.length);
	payload.set(keywordBytes, 0);
	payload[keywordBytes.length] = 0;
	payload.set(textBytes, keywordBytes.length + 1);
	return encodePngChunk("tEXt", payload);
}

function normalizeRisuAssetUri(rawUri: string): string {
	const trimmed = rawUri.trim();
	if (/^\d+$/.test(trimmed)) {
		return `__asset:${trimmed}`;
	}
	return trimmed;
}

function inferAssetExt(uri: string, fallback = "png"): string {
	const clean = uri.split("?")[0].split("#")[0];
	const dot = clean.lastIndexOf(".");
	if (dot !== -1 && dot < clean.length - 1) {
		const ext = clean.slice(dot + 1).toLowerCase();
		if (/^[a-z0-9]{1,8}$/.test(ext)) return ext;
	}
	return fallback;
}

function normalizeRisuV2Assets(risuai: Record<string, unknown> | undefined): CharacterAsset[] {
	if (!risuai) return [];
	const out: CharacterAsset[] = [];

	if (Array.isArray(risuai.emotions)) {
		for (let i = 0; i < risuai.emotions.length; i++) {
			const item = risuai.emotions[i];
			if (Array.isArray(item) && item.length >= 2) {
				const name = typeof item[0] === "string" ? item[0].trim() : `emotion_${i}`;
				const rawUri = typeof item[1] === "string" ? item[1] : String(item[1] ?? "");
				if (!rawUri) continue;
				const uri = normalizeRisuAssetUri(rawUri);
				const ext = typeof item[2] === "string" && item[2].trim() ? item[2].trim() : inferAssetExt(uri, "png");
				out.push({ type: "emotion", name, uri, ext });
			}
		}
	}

	if (Array.isArray(risuai.additionalAssets)) {
		for (let i = 0; i < risuai.additionalAssets.length; i++) {
			const item = risuai.additionalAssets[i];
			if (Array.isArray(item) && item.length >= 2) {
				const name = typeof item[0] === "string" ? item[0].trim() : `asset_${i}`;
				const rawUri = typeof item[1] === "string" ? item[1] : String(item[1] ?? "");
				if (!rawUri) continue;
				const uri = normalizeRisuAssetUri(rawUri);
				const ext = typeof item[2] === "string" && item[2].trim() ? item[2].trim() : inferAssetExt(uri, "png");
				out.push({ type: "x_risu_asset", name, uri, ext });
			}
		}
	}

	return out;
}

function mergeNormalizedAssets(
	baseAssets: CharacterAsset[] | undefined,
	extraAssets: CharacterAsset[],
): CharacterAsset[] | undefined {
	if ((!baseAssets || baseAssets.length === 0) && extraAssets.length === 0) return undefined;
	const merged: CharacterAsset[] = [];
	const seen = new Set<string>();
	for (const asset of [...(baseAssets ?? []), ...extraAssets]) {
		const key = `${asset.type}\0${asset.name}\0${asset.uri}`;
		if (seen.has(key)) continue;
		seen.add(key);
		merged.push(asset);
	}
	return merged.length > 0 ? merged : undefined;
}

function normalizeAssets(rawAssets: unknown): CharacterAsset[] | undefined {
	if (!Array.isArray(rawAssets)) return undefined;
	const out: CharacterAsset[] = [];
	for (const item of rawAssets) {
		const rec = asRecord(item);
		if (!rec) continue;
		out.push({
			type: asString(rec.type, "x_custom"),
			uri: asString(rec.uri),
			name: asString(rec.name),
			ext: asString(rec.ext),
		});
	}
	return out.length > 0 ? out : undefined;
}

function normalizeCardObject(raw: unknown): {
	card: CharacterCard;
	detectedSpec: "v1" | "v2" | "v3";
	lorebooks: Lorebook[];
	regexScripts: RegexScript[];
	tavernHelperScripts: TavernHelperScript[];
	tavernHelperVariables: VariableMap;
	triggerScripts: TriggerScript[];
} {
	const root = asRecord(raw);
	if (!root) {
		throw new Error("Invalid character card JSON: expected an object");
	}

	const specField = asString(root.spec);
	const dataObj = asRecord(root.data);

	let detectedSpec: "v1" | "v2" | "v3";
	let src: Record<string, unknown>;
	if (specField === "chara_card_v3" && dataObj) {
		detectedSpec = "v3";
		src = dataObj;
	} else if ((specField === "chara_card_v2" || dataObj !== undefined) && dataObj) {
		detectedSpec = "v2";
		src = dataObj;
	} else {
		detectedSpec = "v1";
		src = root;
	}

	const rootExtensions = asRecord(root.extensions) ?? {};
	const srcExtensions = asRecord(src.extensions) ?? {};
	const extensions: Record<string, unknown> =
		src === root ? { ...srcExtensions } : { ...rootExtensions, ...srcExtensions };
	if (extensions.extraWorldbooks === undefined && Array.isArray(extensions.extra_worldbooks)) {
		extensions.extraWorldbooks = extensions.extra_worldbooks.filter((v): v is string => typeof v === "string");
	}
	const name = asString(src.name, asString(root.name, "Unnamed Character"));
	const asciiSlug = name
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-|-$/g, "");
	const fallbackHashedId =
		name.trim().length > 0
			? `char-${createHash("sha256").update(name.trim(), "utf8").digest("hex").slice(0, 10)}`
			: "character";
	const id = asString(src.id) || asString(root.id) || asciiSlug || fallbackHashedId;

	const lorebooks: Lorebook[] = [];
	let characterBook: Lorebook | undefined;
	const rawCharacterBook = src.character_book ?? root.character_book;
	if (rawCharacterBook !== undefined && rawCharacterBook !== null) {
		characterBook = parseLorebook(rawCharacterBook, {
			id: `${id}-book`,
			fallbackName: `${name} Lorebook`,
		});
		lorebooks.push(characterBook);
	}

	const regexScripts: RegexScript[] = [];
	const triggerScripts: TriggerScript[] = [];
	const risuai = asRecord(extensions.risuai);
	if (risuai && Array.isArray(risuai.customScripts)) {
		regexScripts.push(...normalizeRegexScripts(risuai.customScripts));
	}
	const rawRegexSources: unknown[] = [];
	if (src !== root && Array.isArray(rootExtensions.regex_scripts)) {
		rawRegexSources.push(...rootExtensions.regex_scripts);
	}
	if (Array.isArray(srcExtensions.regex_scripts)) {
		rawRegexSources.push(...srcExtensions.regex_scripts);
	}
	if (Array.isArray(src.regex_scripts)) {
		rawRegexSources.push(...src.regex_scripts);
	}
	if (rawRegexSources.length > 0) {
		const seenRegexKeys = new Set(regexScripts.map((r) => `${r.id}\0${r.findRegex}`));
		for (const script of normalizeRegexScripts(rawRegexSources)) {
			const key = `${script.id}\0${script.findRegex}`;
			if (seenRegexKeys.has(key)) continue;
			seenRegexKeys.add(key);
			regexScripts.push(script);
		}
	}
	const tavernHelperExtracted = extractTavernHelperFromExtensions(extensions);
	const tavernHelperScripts = tavernHelperExtracted.scripts;
	const tavernHelperVariables = tavernHelperExtracted.variables;
	if (risuai && Array.isArray(risuai.triggerscript)) {
		triggerScripts.push(...normalizeTriggerScripts(risuai.triggerscript));
	}
	if (risuai && Array.isArray(risuai.triggers)) {
		triggerScripts.push(...normalizeTriggerScripts(risuai.triggers));
	}

	const risuV2Assets = normalizeRisuV2Assets(risuai);
	const assets = mergeNormalizedAssets(normalizeAssets(src.assets), risuV2Assets);
	if (risuai) {
		const normalizedRisuExt: Record<string, unknown> = { ...risuai };
		if (src.defaultVariables !== undefined && normalizedRisuExt.defaultVariables === undefined) {
			normalizedRisuExt.defaultVariables = src.defaultVariables;
		}
		if (src.backgroundHTML !== undefined && normalizedRisuExt.backgroundHTML === undefined) {
			normalizedRisuExt.backgroundHTML = src.backgroundHTML;
		}
		extensions.risuai = normalizedRisuExt;
	} else if (src.defaultVariables !== undefined || src.backgroundHTML !== undefined) {
		extensions.risuai = {
			...(src.defaultVariables !== undefined ? { defaultVariables: src.defaultVariables } : {}),
			...(src.backgroundHTML !== undefined ? { backgroundHTML: src.backgroundHTML } : {}),
		};
	}
	const groupOnlyGreetings = asStringArray(src.group_only_greetings);
	const source = asStringArray(src.source);
	const nickname = asString(src.nickname) || undefined;
	const creationDate = asNumber(src.creation_date);
	const modificationDate = asNumber(src.modification_date);

	const card: CharacterCard = {
		id,
		spec: detectedSpec === "v3" ? "chara_card_v3" : "chara_card_v2",
		specVersion: asString(root.spec_version, detectedSpec === "v3" ? "3.0" : "2.0"),
		name,
		...(nickname !== undefined ? { nickname } : {}),
		description: asString(src.description),
		personality: asString(src.personality),
		scenario: asString(src.scenario),
		firstMes: asString(src.first_mes),
		mesExample: asString(src.mes_example),
		creatorNotes: asString(src.creator_notes),
		systemPrompt: asString(src.system_prompt),
		postHistoryInstructions: asString(src.post_history_instructions),
		alternateGreetings: asStringArray(src.alternate_greetings),
		...(groupOnlyGreetings.length > 0 ? { groupOnlyGreetings } : {}),
		tags: asStringArray(src.tags),
		creator: asString(src.creator),
		characterVersion: asString(src.character_version),
		...(characterBook !== undefined ? { characterBook } : {}),
		...(assets !== undefined ? { assets } : {}),
		...(creationDate !== undefined ? { creationDate } : {}),
		...(modificationDate !== undefined ? { modificationDate } : {}),
		...(source.length > 0 ? { source } : {}),
		extensions,
	};

	return { card, detectedSpec, lorebooks, regexScripts, tavernHelperScripts, tavernHelperVariables, triggerScripts };
}

function decodeBase64ToUtf8(raw: string): string {
	const normalized = raw.trim().replace(/-/g, "+").replace(/_/g, "/");
	const decoded = Buffer.from(normalized, "base64").toString("utf-8");
	return decoded.charCodeAt(0) === 0xfeff ? decoded.slice(1) : decoded;
}

function stripUtf8Bom(text: string): string {
	return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

function parsePngCard(bytes: Uint8Array): ParsedCharacterBundle {
	const chunks = parsePngChunks(bytes);
	let ccv3Text: string | null = null;
	let charaText: string | null = null;
	const assets = new Map<string, Uint8Array>();

	let totalTextBytes = 0;

	for (const chunk of chunks) {
		if (chunk.type !== "tEXt" && chunk.type !== "iTXt" && chunk.type !== "zTXt") continue;
		const remaining = MAX_PNG_TOTAL_TEXT_BYTES - totalTextBytes;
		if (remaining <= 0) {
			throw new Error(
				`Invalid PNG: cumulative text chunk size exceeds maximum allowed (${MAX_PNG_TOTAL_TEXT_BYTES} bytes)`,
			);
		}
		const parsed = parseTextChunk(chunk, Math.min(MAX_PNG_TEXT_DECOMPRESSED_BYTES, remaining));
		if (!parsed) continue;
		totalTextBytes += parsed.byteLength;
		const lowerKey = parsed.keyword.toLowerCase();
		if (lowerKey === "ccv3") {
			ccv3Text = parsed.text;
		} else if (lowerKey === "chara") {
			charaText = parsed.text;
		} else if (lowerKey.startsWith("chara-ext-asset_")) {
			const rawSuffix = parsed.keyword.slice("chara-ext-asset_".length);
			const assetId = rawSuffix.startsWith(":") ? rawSuffix.slice(1) : rawSuffix;
			if (assetId) {
				assets.set(`__asset:${assetId}`, new Uint8Array(Buffer.from(parsed.text.trim(), "base64")));
			}
		}
	}

	const chosenPayload = ccv3Text ?? charaText;
	if (!chosenPayload) {
		throw new Error("PNG does not contain a 'ccv3' or 'chara' character card chunk");
	}

	const decodedJson = decodeBase64ToUtf8(chosenPayload);
	let raw: unknown;
	try {
		raw = JSON.parse(decodedJson) as unknown;
	} catch (err) {
		const detail = err instanceof Error ? err.message : String(err);
		throw new Error(`Invalid PNG character card metadata JSON: ${detail}`);
	}
	const { card, lorebooks, regexScripts, tavernHelperScripts, tavernHelperVariables, triggerScripts } =
		normalizeCardObject(raw);

	return {
		format: ccv3Text ? "png-v3" : "png-v2",
		card,
		lorebooks,
		regexScripts,
		tavernHelperScripts,
		tavernHelperVariables,
		triggerScripts,
		modules: [],
		assets,
		avatar: new Uint8Array(bytes),
	};
}

function parseCharxCard(bytes: Uint8Array): ParsedCharacterBundle {
	const entries = readZip(bytes);
	const cardJsonBytes = entries.get("card.json");
	if (!cardJsonBytes) {
		throw new Error("Invalid .charx archive: missing card.json");
	}

	let rawCard: unknown;
	try {
		rawCard = JSON.parse(stripUtf8Bom(textDecoder.decode(cardJsonBytes))) as unknown;
	} catch (err) {
		const detail = err instanceof Error ? err.message : String(err);
		throw new Error(`Invalid .charx card.json: ${detail}`);
	}
	const { card, lorebooks, regexScripts, tavernHelperScripts, tavernHelperVariables, triggerScripts } =
		normalizeCardObject(rawCard);

	const modules: ParsedRisumModule[] = [];
	const assets = new Map<string, Uint8Array>();

	const moduleBytes = entries.get("module.risum");
	if (moduleBytes) {
		const parsedModule = parseRisum(moduleBytes);
		modules.push(parsedModule);

		if (parsedModule.lorebookEntries.length > 0) {
			lorebooks.push({
				id: `${parsedModule.id}-lorebook`,
				name: `${parsedModule.name} Lorebook`,
				entries: parsedModule.lorebookEntries,
			});
		}
		if (parsedModule.regexScripts.length > 0) {
			regexScripts.push(...parsedModule.regexScripts);
		}
		if (parsedModule.triggerScripts.length > 0) {
			triggerScripts.push(...parsedModule.triggerScripts);
		}
		for (const [assetName, assetData] of parsedModule.assets) {
			assets.set(`module/${assetName}`, assetData);
		}
	}

	let avatar: Uint8Array | undefined;
	for (const [entryPath, entryData] of entries) {
		if (entryPath === "card.json" || entryPath === "module.risum") continue;
		assets.set(entryPath, entryData);
	}

	// Detect icon/avatar from card.assets `embeded://` URI if present
	if (card.assets) {
		const iconAsset = card.assets.find((a) => a.type === "icon");
		if (iconAsset?.uri) {
			const cleanPath = iconAsset.uri.replace(/^embeded:\/\//i, "").replace(/^embedded:\/\//i, "");
			const found = assets.get(cleanPath);
			if (found) {
				avatar = found;
			}
		}
	}

	// Preserve leading JPEG bytes as avatar for JPEG+ZIP polyglot .charx files when no icon asset was found
	if (!avatar && isJpegBuffer(bytes)) {
		const zipStart = findZipStartOffset(bytes);
		if (zipStart > 0) {
			avatar = bytes.slice(0, zipStart);
		}
	}

	return {
		format: "charx",
		card,
		lorebooks,
		regexScripts,
		tavernHelperScripts,
		tavernHelperVariables,
		triggerScripts,
		modules,
		assets,
		...(avatar !== undefined ? { avatar } : {}),
	};
}

/**
 * Auto-detects and parses a Character Card from PNG (V2/V3), `.charx` (ZIP or JPEG polyglot), or JSON (V1/V2/V3).
 */
export function parseCharacterCard(input: Uint8Array | string, filename?: string): ParsedCharacterBundle {
	if (typeof input === "string") {
		let raw: unknown;
		try {
			raw = JSON.parse(stripUtf8Bom(input)) as unknown;
		} catch (err) {
			const detail = err instanceof Error ? err.message : String(err);
			throw new Error(`Invalid character card JSON: ${detail}`);
		}
		const { card, detectedSpec, lorebooks, regexScripts, tavernHelperScripts, tavernHelperVariables, triggerScripts } =
			normalizeCardObject(raw);
		return {
			format: detectedSpec === "v3" ? "json-v3" : detectedSpec === "v2" ? "json-v2" : "json-v1",
			card,
			lorebooks,
			regexScripts,
			tavernHelperScripts,
			tavernHelperVariables,
			triggerScripts,
			modules: [],
			assets: new Map(),
		};
	}

	if (isPngBuffer(input)) {
		return parsePngCard(input);
	}

	if (isZipBuffer(input) || (isJpegBuffer(input) && hasZipEocd(input)) || filename?.toLowerCase().endsWith(".charx")) {
		return parseCharxCard(input);
	}

	if (filename?.toLowerCase().endsWith(".png")) {
		throw new Error("Invalid PNG character card: file does not have a valid PNG signature");
	}

	// Fallback: UTF-8 JSON buffer
	const jsonText = stripUtf8Bom(textDecoder.decode(input));
	let raw: unknown;
	try {
		raw = JSON.parse(jsonText) as unknown;
	} catch (err) {
		const detail = err instanceof Error ? err.message : String(err);
		throw new Error(`Invalid character card JSON: ${detail}`);
	}
	const { card, detectedSpec, lorebooks, regexScripts, tavernHelperScripts, tavernHelperVariables, triggerScripts } =
		normalizeCardObject(raw);
	return {
		format: detectedSpec === "v3" ? "json-v3" : detectedSpec === "v2" ? "json-v2" : "json-v1",
		card,
		lorebooks,
		regexScripts,
		tavernHelperScripts,
		tavernHelperVariables,
		triggerScripts,
		modules: [],
		assets: new Map(),
	};
}

function serializeCardSpecPayload(card: CharacterCard, version: "v2" | "v3"): Record<string, unknown> {
	const data: Record<string, unknown> = {
		name: card.name,
		description: card.description,
		personality: card.personality,
		scenario: card.scenario,
		first_mes: card.firstMes,
		mes_example: card.mesExample,
		creator_notes: card.creatorNotes,
		system_prompt: card.systemPrompt,
		post_history_instructions: card.postHistoryInstructions,
		alternate_greetings: card.alternateGreetings,
		tags: card.tags,
		creator: card.creator,
		character_version: card.characterVersion,
		extensions: card.extensions,
	};

	if (card.characterBook) {
		data.character_book = {
			name: card.characterBook.name,
			...(card.characterBook.description !== undefined ? { description: card.characterBook.description } : {}),
			...(card.characterBook.scanDepth !== undefined ? { scan_depth: card.characterBook.scanDepth } : {}),
			...(card.characterBook.tokenBudget !== undefined ? { token_budget: card.characterBook.tokenBudget } : {}),
			...(card.characterBook.recursiveScanning !== undefined
				? { recursive_scanning: card.characterBook.recursiveScanning }
				: {}),
			extensions: card.characterBook.extensions ?? {},
			entries: card.characterBook.entries.map((entry, idx) => ({
				id: idx,
				keys: entry.keys,
				secondary_keys: entry.secondaryKeys,
				comment: entry.comment,
				content: entry.content,
				constant: entry.constant,
				selective: entry.selective,
				insertion_order: entry.insertionOrder,
				enabled: entry.enabled,
				...(entry.position !== undefined ? { position: entry.position } : {}),
				...(entry.caseSensitive !== undefined ? { case_sensitive: entry.caseSensitive } : {}),
				...(entry.useRegex !== undefined ? { use_regex: entry.useRegex } : {}),
				extensions: {
					...(entry.extensions ?? {}),
					...(entry.depth !== undefined ? { depth: entry.depth } : {}),
					...(entry.selectiveLogic !== undefined ? { selectiveLogic: entry.selectiveLogic } : {}),
					...(entry.probability !== undefined ? { probability: entry.probability } : {}),
				},
			})),
		};
	}

	if (version === "v3") {
		if (card.nickname !== undefined) data.nickname = card.nickname;
		if (card.groupOnlyGreetings !== undefined) data.group_only_greetings = card.groupOnlyGreetings;
		if (card.assets !== undefined) data.assets = card.assets;
		if (card.creationDate !== undefined) data.creation_date = card.creationDate;
		if (card.modificationDate !== undefined) data.modification_date = card.modificationDate;
		if (card.source !== undefined) data.source = card.source;

		return {
			spec: "chara_card_v3",
			spec_version: card.specVersion || "3.0",
			data,
		};
	}

	return {
		spec: "chara_card_v2",
		spec_version: "2.0",
		data,
	};
}

/**
 * Embeds a `CharacterCard` into a PNG image buffer as CRC32-checked `tEXt` chunk(s) (`ccv3` and/or `chara`),
 * replacing any existing `chara`/`ccv3` metadata chunks while preserving image data.
 */
export function writeCharacterCardPng(
	pngBytes: Uint8Array,
	card: CharacterCard,
	options: WriteCharacterCardPngOptions = {},
): Uint8Array {
	const chunks = parsePngChunks(pngBytes);
	const mode = options.spec ?? "both";

	const injectedChunks: Uint8Array[] = [];
	if (mode === "v2" || mode === "both") {
		const v2Base64 = Buffer.from(textEncoder.encode(JSON.stringify(serializeCardSpecPayload(card, "v2")))).toString(
			"base64",
		);
		injectedChunks.push(encodeTextChunk("chara", v2Base64));
	}
	if (mode === "v3" || mode === "both") {
		const v3Base64 = Buffer.from(textEncoder.encode(JSON.stringify(serializeCardSpecPayload(card, "v3")))).toString(
			"base64",
		);
		injectedChunks.push(encodeTextChunk("ccv3", v3Base64));
	}

	const outputParts: Uint8Array[] = [PNG_SIGNATURE];
	let inserted = false;

	for (const chunk of chunks) {
		// Strip existing chara / ccv3 text chunks
		if (chunk.type === "tEXt" || chunk.type === "iTXt" || chunk.type === "zTXt") {
			const parsed = parseTextChunk(chunk);
			const lower = parsed?.keyword.toLowerCase();
			if (lower === "chara" || lower === "ccv3") {
				continue;
			}
		}

		if (chunk.type === "IEND" && !inserted) {
			outputParts.push(...injectedChunks);
			inserted = true;
		}
		outputParts.push(encodePngChunk(chunk.type, chunk.data));
	}

	if (!inserted) {
		outputParts.push(...injectedChunks);
	}

	let totalLen = 0;
	for (const part of outputParts) {
		totalLen += part.length;
	}
	const out = new Uint8Array(totalLen);
	let offset = 0;
	for (const part of outputParts) {
		out.set(part, offset);
		offset += part.length;
	}
	return out;
}
