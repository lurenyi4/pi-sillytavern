import type { LorebookEntry, RegexScript, TriggerScript } from "@pi-sillytavern/core";
import { parseLorebookEntries } from "./lorebook-parser.ts";
import { normalizeRegexScripts, type RisuCustomScript } from "./regex-engine.ts";
import { decodeRPack, encodeRPack } from "./rpack.ts";
import { normalizeTriggerScripts } from "./trigger-engine.ts";

const RISUM_MAGIC = 111; // 0x6F
const RISUM_VERSION = 0;
const textDecoder = new TextDecoder("utf-8");
const textEncoder = new TextEncoder();

export interface RisuModule {
	name: string;
	description?: string;
	id: string;
	lorebook?: unknown[];
	regex?: RisuCustomScript[];
	cjs?: string;
	trigger?: unknown[];
	backgroundEmbedding?: string;
	assets?: Array<[string, string, string]>;
	namespace?: string;
	lowLevelAccess?: boolean;
	hideIcon?: boolean;
	customModuleToggle?: string;
	[key: string]: unknown;
}

export interface ParsedRisumModule {
	id: string;
	name: string;
	description: string;
	namespace?: string;
	lowLevelAccess: boolean;
	backgroundEmbedding?: string;
	cjs?: string;
	trigger: unknown[];
	triggerScripts: TriggerScript[];
	lorebookEntries: LorebookEntry[];
	regexScripts: RegexScript[];
	/** Decoded binary assets keyed by module asset name (or `asset_<index>`). */
	assets: Map<string, Uint8Array>;
	/** Decoded binary assets in original stream order. */
	rawAssets: Uint8Array[];
	/** Raw parsed RisuModule object preserved verbatim. */
	raw: RisuModule;
}

/**
 * Checks whether a buffer starts with the `.risum` binary header (`[0x6F, 0x00]`).
 */
export function isRisumBuffer(data: Uint8Array): boolean {
	return data.length >= 6 && data[0] === RISUM_MAGIC && data[1] === RISUM_VERSION;
}

function buildParsedRisumModule(mod: RisuModule, rawAssets: Uint8Array[]): ParsedRisumModule {
	const assets = new Map<string, Uint8Array>();
	const assetDefs = Array.isArray(mod.assets) ? mod.assets : [];

	for (let i = 0; i < rawAssets.length; i++) {
		const meta = assetDefs[i];
		const assetName =
			Array.isArray(meta) && typeof meta[0] === "string" && meta[0].trim() ? meta[0].trim() : `asset_${i}`;
		assets.set(assetName, rawAssets[i]);
	}

	const lorebookEntries = Array.isArray(mod.lorebook) ? parseLorebookEntries(mod.lorebook) : [];
	const regexScripts = Array.isArray(mod.regex) ? normalizeRegexScripts(mod.regex) : [];
	const triggerScripts = Array.isArray(mod.trigger) ? normalizeTriggerScripts(mod.trigger) : [];

	return {
		id: typeof mod.id === "string" && mod.id ? mod.id : "risu-module",
		name: typeof mod.name === "string" ? mod.name : "Unnamed Module",
		description: typeof mod.description === "string" ? mod.description : "",
		...(typeof mod.namespace === "string" ? { namespace: mod.namespace } : {}),
		lowLevelAccess: Boolean(mod.lowLevelAccess),
		...(typeof mod.backgroundEmbedding === "string" ? { backgroundEmbedding: mod.backgroundEmbedding } : {}),
		...(typeof mod.cjs === "string" ? { cjs: mod.cjs } : {}),
		trigger: Array.isArray(mod.trigger) ? mod.trigger : [],
		triggerScripts,
		lorebookEntries,
		regexScripts,
		assets,
		rawAssets,
		raw: mod,
	};
}

function isLikelyJsonBuffer(data: Uint8Array): boolean {
	let i = 0;
	// Skip optional UTF-8 BOM
	if (data.length >= 3 && data[0] === 0xef && data[1] === 0xbb && data[2] === 0xbf) {
		i = 3;
	}
	while (i < data.length && (data[i] === 0x20 || data[i] === 0x09 || data[i] === 0x0a || data[i] === 0x0d)) {
		i++;
	}
	return i < data.length && data[i] === 0x7b; // '{'
}

/**
 * Returns true iff a parsed JSON object is shaped like a RisuAI module
 * (excluding standalone RisuAI lorebook exports `{ type: "risu", data: [...] }`).
 */
export function isRisuModuleJsonObject(obj: Record<string, unknown>): boolean {
	if (obj.type === "risuModule") return true;
	if (obj.type === "risu") {
		if (Array.isArray(obj.data)) return false;
		return (
			(typeof obj.module === "object" && obj.module !== null && !Array.isArray(obj.module)) ||
			(typeof obj.data === "object" && obj.data !== null && !Array.isArray(obj.data)) ||
			Array.isArray(obj.lorebook) ||
			Array.isArray(obj.regex) ||
			Array.isArray(obj.trigger) ||
			typeof obj.name === "string"
		);
	}
	return false;
}

/**
 * Parses a plaintext RisuAI module JSON string or object:
 * - `{ type: "risuModule", module: { ... } }`
 * - `{ type: "risu", module: { ... } }`
 * - `{ type: "risu", name: ..., lorebook: ..., regex: ..., trigger: ... }`
 * - bare `RisuModule` object
 */
export function parseRisumModuleJson(input: string | Record<string, unknown>): ParsedRisumModule {
	const parsed = typeof input === "string" ? (JSON.parse(input) as unknown) : input;
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
		throw new Error("Invalid RisuAI module JSON: expected an object");
	}
	const rec = parsed as Record<string, unknown>;

	let mod: RisuModule;
	if ((rec.type === "risuModule" || rec.type === "risu") && typeof rec.module === "object" && rec.module !== null) {
		mod = rec.module as RisuModule;
	} else if (rec.type === "risu" || rec.type === "risuModule") {
		if (rec.type === "risu" && Array.isArray(rec.data)) {
			throw new Error(
				'Invalid RisuAI module JSON: payload is a standalone RisuAI lorebook ({ type: "risu", data: [...] }), not a module',
			);
		}
		if (typeof rec.data === "object" && rec.data !== null && !Array.isArray(rec.data)) {
			mod = rec.data as RisuModule;
		} else {
			mod = rec as unknown as RisuModule;
		}
	} else if (
		typeof rec.name === "string" &&
		(Array.isArray(rec.lorebook) ||
			Array.isArray(rec.regex) ||
			Array.isArray(rec.trigger) ||
			typeof rec.id === "string")
	) {
		mod = rec as unknown as RisuModule;
	} else {
		throw new Error(`Invalid RisuAI module JSON: unrecognized type "${String(rec.type)}"`);
	}

	return buildParsedRisumModule(mod, []);
}

/**
 * Auto-detects and parses either a binary `.risum` buffer or plaintext RisuAI module JSON.
 */
export function parseRisumOrModuleJson(input: Uint8Array | string | Record<string, unknown>): ParsedRisumModule {
	if (typeof input === "string") {
		return parseRisumModuleJson(input);
	}
	if (input instanceof Uint8Array) {
		if (isRisumBuffer(input)) {
			return parseRisumBinary(input);
		}
		if (isLikelyJsonBuffer(input)) {
			return parseRisumModuleJson(textDecoder.decode(input));
		}
		return parseRisumBinary(input);
	}
	return parseRisumModuleJson(input);
}

function parseRisumBinary(data: Uint8Array): ParsedRisumModule {
	if (data.length < 6) {
		throw new Error("Invalid .risum file: buffer too short");
	}
	if (data[0] !== RISUM_MAGIC) {
		throw new Error(`Invalid .risum magic byte: expected ${RISUM_MAGIC} (0x6F), got ${data[0]}`);
	}
	if (data[1] !== RISUM_VERSION) {
		throw new Error(`Unsupported .risum version: expected ${RISUM_VERSION}, got ${data[1]}`);
	}

	const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
	let offset = 2;

	const mainLen = view.getUint32(offset, true);
	offset += 4;

	if (offset + mainLen > data.length) {
		throw new Error(`Invalid .risum file: main payload length ${mainLen} exceeds buffer size`);
	}

	const mainBytes = decodeRPack(data.subarray(offset, offset + mainLen));
	offset += mainLen;

	const mainJson = JSON.parse(textDecoder.decode(mainBytes)) as {
		type?: string;
		module?: RisuModule;
	};

	if (mainJson.type !== "risuModule" || !mainJson.module || typeof mainJson.module !== "object") {
		throw new Error(`Invalid .risum payload: expected type "risuModule", got "${String(mainJson.type)}"`);
	}

	const rawAssets: Uint8Array[] = [];
	while (offset < data.length) {
		const marker = data[offset++];
		if (marker === 0) {
			break;
		}
		if (marker !== 1) {
			throw new Error(`Invalid .risum asset stream marker: expected 1 or 0, got ${marker} at offset ${offset - 1}`);
		}
		if (offset + 4 > data.length) {
			throw new Error("Invalid .risum file: truncated asset length header");
		}
		const assetLen = view.getUint32(offset, true);
		offset += 4;
		if (offset + assetLen > data.length) {
			throw new Error(`Invalid .risum file: asset length ${assetLen} exceeds buffer size`);
		}
		const assetBytes = decodeRPack(data.subarray(offset, offset + assetLen));
		offset += assetLen;
		rawAssets.push(assetBytes);
	}

	return buildParsedRisumModule(mainJson.module, rawAssets);
}

/**
 * Parses a RisuAI binary `.risum` module buffer (or plaintext RisuAI module JSON)
 * into normalized `@pi-sillytavern/core` lorebook entries, regex scripts, assets, and module metadata.
 */
export function parseRisum(data: Uint8Array | string): ParsedRisumModule {
	if (typeof data === "string") {
		return parseRisumModuleJson(data);
	}
	if (!isRisumBuffer(data) && isLikelyJsonBuffer(data)) {
		return parseRisumModuleJson(textDecoder.decode(data));
	}
	return parseRisumBinary(data);
}

/**
 * Encodes a `RisuModule` and optional binary assets into RisuAI's exact binary `.risum` format.
 */
export function encodeRisum(module: RisuModule, assets: readonly Uint8Array[] = []): Uint8Array {
	const mainJsonBytes = textEncoder.encode(JSON.stringify({ type: "risuModule", module }));
	const encodedMain = encodeRPack(mainJsonBytes);
	const encodedAssets = assets.map((asset) => encodeRPack(asset));

	// 2 header bytes + 4 mainLen + encodedMain + sum(1 + 4 + assetLen) + 1 terminator byte
	let totalLen = 2 + 4 + encodedMain.length + 1;
	for (const asset of encodedAssets) {
		totalLen += 1 + 4 + asset.length;
	}

	const out = new Uint8Array(totalLen);
	const view = new DataView(out.buffer);
	let offset = 0;

	out[offset++] = RISUM_MAGIC;
	out[offset++] = RISUM_VERSION;
	view.setUint32(offset, encodedMain.length, true);
	offset += 4;
	out.set(encodedMain, offset);
	offset += encodedMain.length;

	for (const asset of encodedAssets) {
		out[offset++] = 1;
		view.setUint32(offset, asset.length, true);
		offset += 4;
		out.set(asset, offset);
		offset += asset.length;
	}

	out[offset++] = 0;
	return out;
}
