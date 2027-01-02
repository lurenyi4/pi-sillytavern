import { createCipheriv, createDecipheriv, createHash } from "node:crypto";
import { deflateSync, gunzipSync, inflateRawSync, inflateSync } from "node:zlib";
import type { MessageRole, Preset, PromptBlock, PromptBlockTierHint } from "@pi-sillytavern/core";
import { decodeMsgpack, encodeMsgpack } from "./binary/msgpack.ts";
import { slugifyWithHashFallback } from "./id-slug.ts";
import { asNumber, asRecord, asString } from "./parse-utils.ts";
import {
	isPresetJsonObject,
	isRisuPresetObject,
	isStrongSillyTavernPresetObject,
	isWeakSamplingSillyTavernPresetObject,
	stripUtf8Bom,
} from "./preset-detection.ts";
import { decodeRPack, encodeRPack } from "./rpack.ts";

export { isPresetJsonObject, isRisuPresetObject };

const RISU_PRESET_SECRET = "risupreset";
const ZERO_IV_12 = new Uint8Array(12);
const textDecoder = new TextDecoder("utf-8");

export const RESERVED_BUILT_IN_PRESET_ID_RE = /^builtin-/i;

/**
 * Ensures a parsed or user-imported preset ID never collides with the reserved `builtin-*` namespace.
 * Deterministically remaps any ID starting with `builtin-` (case-insensitive) to `custom-<id>`.
 */
export function ensureNonBuiltInPresetId(id: string): string {
	const trimmed = id.trim();
	if (!trimmed) return "custom-preset";
	return RESERVED_BUILT_IN_PRESET_ID_RE.test(trimmed) ? `custom-${trimmed}` : trimmed;
}

export type PresetSourceFormat = "risup" | "risupreset" | "sillytavern-openai" | "risu-json";

export interface ParsedPreset {
	format: PresetSourceFormat;
	preset: Preset;
	/** Index in the ordered prompt list where the Tier 1 chat history sits (if defined by the preset). */
	chatHistoryIndex?: number;
	/** Raw decoded preset payload preserved for inspection/export. */
	raw: Record<string, unknown>;
}

export interface EncodeRisupOptions {
	presetVersion?: number;
	encrypt?: boolean;
}

function normalizeRole(role: unknown): MessageRole {
	if (typeof role === "string") {
		const lower = role.trim().toLowerCase();
		if (lower === "user" || lower === "human") return "user";
		if (
			lower === "assistant" ||
			lower === "bot" ||
			lower === "model" ||
			lower === "char" ||
			lower === "character" ||
			lower === "ai"
		) {
			return "assistant";
		}
		if (lower === "system") return "system";
	}
	return "system";
}

function deriveRisuKey(password = RISU_PRESET_SECRET): Uint8Array {
	return new Uint8Array(createHash("sha256").update(password, "utf-8").digest());
}

/**
 * Encrypts a buffer using RisuAI's AES-256-GCM scheme (`SHA-256(password)`, 12-byte zero IV,
 * 16-byte WebCrypto-compatible auth tag appended at the end).
 */
export function encryptRisuBuffer(plaintext: Uint8Array, password = RISU_PRESET_SECRET): Uint8Array {
	const key = deriveRisuKey(password);
	const cipher = createCipheriv("aes-256-gcm", key, ZERO_IV_12);
	const encrypted = cipher.update(plaintext);
	const final = cipher.final();
	const tag = cipher.getAuthTag();
	return new Uint8Array(Buffer.concat([encrypted, final, tag]));
}

/**
 * Decrypts a buffer encrypted with RisuAI's `encryptBuffer(data, 'risupreset')` (AES-256-GCM).
 */
export function decryptRisuBuffer(ciphertextWithTag: Uint8Array, password = RISU_PRESET_SECRET): Uint8Array {
	if (ciphertextWithTag.length < 16) {
		throw new Error("Invalid encrypted RisuAI buffer: shorter than 16-byte GCM auth tag");
	}
	const key = deriveRisuKey(password);
	const ciphertext = ciphertextWithTag.subarray(0, ciphertextWithTag.length - 16);
	const authTag = ciphertextWithTag.subarray(ciphertextWithTag.length - 16);
	const decipher = createDecipheriv("aes-256-gcm", key, ZERO_IV_12);
	decipher.setAuthTag(authTag);
	const decrypted = decipher.update(ciphertext);
	const final = decipher.final();
	return new Uint8Array(Buffer.concat([decrypted, final]));
}

const MAX_PRESET_DECOMPRESSED_BYTES = 16 * 1024 * 1024; // 16 MiB

class PresetDecompressionLimitError extends Error {
	constructor(maxBytes: number) {
		super(`Invalid preset: decompressed payload exceeds maximum allowed size (${maxBytes} bytes)`);
		this.name = "PresetDecompressionLimitError";
	}
}

function isDecompressionLimitError(err: unknown): boolean {
	return err instanceof RangeError || (err as NodeJS.ErrnoException)?.code === "ERR_BUFFER_TOO_LARGE";
}

function tryDecompress(data: Uint8Array, maxOutputLength = MAX_PRESET_DECOMPRESSED_BYTES): Uint8Array {
	// Try zlib (RFC 1950), raw deflate (RFC 1951), then gzip (RFC 1952)
	try {
		return new Uint8Array(inflateSync(data, { maxOutputLength }));
	} catch (err) {
		if (isDecompressionLimitError(err)) {
			throw new PresetDecompressionLimitError(maxOutputLength);
		}
		// fall through
	}
	try {
		return new Uint8Array(inflateRawSync(data, { maxOutputLength }));
	} catch (err) {
		if (isDecompressionLimitError(err)) {
			throw new PresetDecompressionLimitError(maxOutputLength);
		}
		// fall through
	}
	try {
		return new Uint8Array(gunzipSync(data, { maxOutputLength }));
	} catch (err) {
		if (isDecompressionLimitError(err)) {
			throw new PresetDecompressionLimitError(maxOutputLength);
		}
		return data;
	}
}

/**
 * Encodes a RisuAI preset object into the binary `.risup` format:
 * msgpack(preset) -> AES-256-GCM encrypt -> wrap `{ presetVersion, type: 'preset', preset }`
 * -> msgpack -> zlib deflate -> RPack encode.
 */
export function encodeRisup(preset: Record<string, unknown>, options: EncodeRisupOptions = {}): Uint8Array {
	const presetVersion = options.presetVersion ?? 2;
	const encrypt = options.encrypt ?? true;

	const packedPreset = encodeMsgpack(preset);
	const payload = encrypt ? encryptRisuBuffer(packedPreset) : packedPreset;
	const wrapper = encodeMsgpack({
		presetVersion,
		type: "preset",
		preset: payload,
	});
	const compressed = new Uint8Array(deflateSync(wrapper));
	return encodeRPack(compressed);
}

const POST_HISTORY_IDENTIFIERS = new Set([
	"jailbreak",
	"post_history_instructions",
	"postHistoryInstructions",
	"authors_note",
	"authorsNote",
]);

const STATIC_MARKER_IDENTIFIERS = new Set([
	"worldInfoBefore",
	"worldInfoAfter",
	"charDescription",
	"charPersonality",
	"scenario",
	"personaDescription",
	"dialogueExamples",
	"chatHistory",
]);

function mapSillyTavernPreset(raw: Record<string, unknown>, fallbackName = "SillyTavern Preset"): ParsedPreset {
	const rawPrompts = Array.isArray(raw.prompts) ? raw.prompts : [];
	const promptById = new Map<string, Record<string, unknown>>();
	const orderedIds: Array<{ identifier: string; enabled?: boolean }> = [];

	for (const item of rawPrompts) {
		const rec = asRecord(item);
		if (!rec) continue;
		const id = asString(rec.identifier);
		if (id) {
			promptById.set(id, rec);
		}
	}

	// Resolve prompt_order: SillyTavern uses character_id 100001 for default global order (or last entry)
	let hasPromptOrder = false;
	if (Array.isArray(raw.prompt_order) && raw.prompt_order.length > 0) {
		const entries = raw.prompt_order.map(asRecord).filter((r): r is Record<string, unknown> => r !== undefined);
		const selected = entries.find((e) => e.character_id === 100001) ?? entries[entries.length - 1];
		const orderList = selected && Array.isArray(selected.order) ? selected.order : undefined;
		if (orderList) {
			hasPromptOrder = true;
			for (const item of orderList) {
				const rec = asRecord(item);
				if (!rec) continue;
				const identifier = asString(rec.identifier);
				if (!identifier) continue;
				orderedIds.push({
					identifier,
					...(typeof rec.enabled === "boolean" ? { enabled: rec.enabled } : {}),
				});
			}
		}
	}

	// Append any prompts not referenced in prompt_order.
	// In SillyTavern, when `prompt_order` is present, prompts absent from `prompt_order` are inactive (disabled).
	const seenIds = new Set(orderedIds.map((o) => o.identifier));
	for (const item of rawPrompts) {
		const rec = asRecord(item);
		if (!rec) continue;
		const identifier = asString(rec.identifier);
		if (identifier && !seenIds.has(identifier)) {
			seenIds.add(identifier);
			orderedIds.push({
				identifier,
				enabled: hasPromptOrder ? false : typeof rec.enabled === "boolean" ? rec.enabled : true,
			});
		}
	}

	const promptBlocks: PromptBlock[] = [];
	let seenChatHistory = false;
	let chatHistoryIndex: number | undefined;

	for (const entry of orderedIds) {
		const rec = promptById.get(entry.identifier);
		if (entry.identifier === "chatHistory") {
			seenChatHistory = true;
			chatHistoryIndex = promptBlocks.length;
			continue;
		}
		if (!rec) continue;

		const isMarker = Boolean(rec.marker) || STATIC_MARKER_IDENTIFIERS.has(entry.identifier);
		const content = asString(rec.content);
		// Pure structural markers without content are handled natively by PromptCompiler tiers
		if (isMarker && !content.trim()) {
			continue;
		}

		const enabled = entry.enabled ?? (typeof rec.enabled === "boolean" ? rec.enabled : true);
		const injectionPosition = asNumber(rec.injection_position);
		const injectionDepth = asNumber(rec.injection_depth);

		// Cache-tier classification:
		// - Depth-injected (injection_position === 1) or blocks placed after chatHistory -> Tier 2 (volatile suffix)
		// - Static system/main/nsfw/jailbreak blocks before chatHistory -> Tier 0 (immutable static prefix)
		const isDepthInjected = injectionPosition === 1;
		const isPostHistory = seenChatHistory || POST_HISTORY_IDENTIFIERS.has(entry.identifier);
		const tier: PromptBlockTierHint = isDepthInjected || isPostHistory ? 2 : 0;

		promptBlocks.push({
			identifier: entry.identifier,
			name: asString(rec.name, entry.identifier),
			role: normalizeRole(rec.role),
			content,
			enabled,
			tier,
			...(injectionPosition !== undefined ? { injectionPosition } : {}),
			...(injectionDepth !== undefined ? { injectionDepth } : {}),
		});
	}

	const name = asString(raw.name, fallbackName);
	const rawSlug = slugifyWithHashFallback(name, "sillytavern-preset", "sillytavern-preset");
	const id = ensureNonBuiltInPresetId(rawSlug);

	// Support Text Completion / Chat Completion single system prompt fields when `prompts` array is absent
	if (promptBlocks.length === 0) {
		const sysContent = asString(raw.sysprompt) || asString(raw.system_prompt);
		if (sysContent.trim()) {
			promptBlocks.push({
				identifier: "main",
				name: "System Prompt",
				role: "system",
				content: sysContent,
				enabled: true,
				tier: 0,
			});
		}
	}

	const providerSettings: Record<string, unknown> = {};
	const maxContext = asNumber(raw.openai_max_context) ?? asNumber(raw.max_context);
	if (maxContext !== undefined) providerSettings.maxContext = maxContext;
	if (typeof raw.stream_openai === "boolean") providerSettings.stream = raw.stream_openai;
	if (typeof raw.chat_completion_source === "string") {
		providerSettings.chatCompletionSource = raw.chat_completion_source;
	}
	if (asNumber(raw.top_a) !== undefined) providerSettings.topA = raw.top_a;
	if (asNumber(raw.min_p) !== undefined) providerSettings.minP = raw.min_p;
	if (asNumber(raw.repetition_penalty) !== undefined) providerSettings.repetitionPenalty = raw.repetition_penalty;

	const temperature = asNumber(raw.temperature) ?? asNumber(raw.temp);
	const maxTokens = asNumber(raw.openai_max_tokens) ?? asNumber(raw.max_tokens) ?? asNumber(raw.max_length);

	const preset: Preset = {
		id,
		name,
		...(temperature !== undefined ? { temperature } : {}),
		...(asNumber(raw.top_p) !== undefined ? { topP: asNumber(raw.top_p) } : {}),
		...(asNumber(raw.top_k) !== undefined ? { topK: asNumber(raw.top_k) } : {}),
		...(maxTokens !== undefined ? { maxTokens } : {}),
		...(asNumber(raw.presence_penalty) !== undefined ? { presencePenalty: asNumber(raw.presence_penalty) } : {}),
		...(asNumber(raw.frequency_penalty) !== undefined ? { frequencyPenalty: asNumber(raw.frequency_penalty) } : {}),
		promptBlocks,
		...(Object.keys(providerSettings).length > 0 ? { providerSettings } : {}),
	};

	return {
		format: "sillytavern-openai",
		preset,
		...(chatHistoryIndex !== undefined ? { chatHistoryIndex } : {}),
		raw,
	};
}

function mapRisuPreset(
	raw: Record<string, unknown>,
	format: PresetSourceFormat,
	fallbackName = "RisuAI Preset",
): ParsedPreset {
	const name = asString(raw.name, fallbackName);
	const rawSlug = slugifyWithHashFallback(name, "risu-preset", "risu-preset");
	const id = ensureNonBuiltInPresetId(rawSlug);

	const promptBlocks: PromptBlock[] = [];
	let chatHistoryIndex: number | undefined;
	let seenChatHistory = false;

	const mainPrompt = asString(raw.mainPrompt);
	const jailbreak = asString(raw.jailbreak);
	const globalNote = asString(raw.globalNote);

	let hasMainInTemplate = false;
	let hasGlobalNoteInTemplate = false;
	let hasJailbreakInTemplate = false;

	if (Array.isArray(raw.promptTemplate) && raw.promptTemplate.length > 0) {
		for (let i = 0; i < raw.promptTemplate.length; i++) {
			const item = asRecord(raw.promptTemplate[i]);
			if (!item) continue;
			const type = asString(item.type);
			const type2 = asString(item.type2);
			if (type === "chat") {
				seenChatHistory = true;
				chatHistoryIndex = promptBlocks.length;
				continue;
			}

			let text = asString(item.text);
			if (type === "main" || (type === "plain" && type2 === "main")) {
				hasMainInTemplate = true;
				if (!text.trim()) text = mainPrompt;
			} else if (type === "globalNote" || type === "authornote" || (type === "plain" && type2 === "globalNote")) {
				hasGlobalNoteInTemplate = true;
				if (!text.trim()) text = globalNote;
			} else if (type === "jailbreak" || (type === "plain" && type2 === "jailbreak")) {
				hasJailbreakInTemplate = true;
				if (!text.trim()) text = jailbreak;
			}

			if (!text.trim()) continue;
			const tier: PromptBlockTierHint =
				seenChatHistory || type === "jailbreak" || type2 === "jailbreak" || type === "postEverything" ? 2 : 0;
			promptBlocks.push({
				identifier: asString(item.name, `${type || "block"}-${i}`),
				name: asString(item.name, type || `Block ${i + 1}`),
				role: normalizeRole(item.role),
				content: text,
				enabled: true,
				tier,
			});
		}
	}

	if (!hasMainInTemplate && mainPrompt.trim()) {
		promptBlocks.unshift({
			identifier: "main",
			name: "Main Prompt",
			role: "system",
			content: mainPrompt,
			enabled: true,
			tier: 0,
		});
		if (chatHistoryIndex !== undefined) {
			chatHistoryIndex += 1;
		}
	}

	if (!hasGlobalNoteInTemplate && globalNote.trim()) {
		promptBlocks.push({
			identifier: "globalNote",
			name: "Global Note",
			role: "system",
			content: globalNote,
			enabled: true,
			tier: 2,
		});
	}

	// RisuAI stores temperature * 100 in some legacy presets (e.g. 80 = 0.8), and penalties * 100
	const rawTemp = asNumber(raw.temperature);
	const temperature = rawTemp !== undefined ? (rawTemp > 5 ? rawTemp / 100 : rawTemp) : undefined;
	const rawFreq = asNumber(raw.frequencyPenalty);
	const frequencyPenalty = rawFreq !== undefined ? (Math.abs(rawFreq) > 5 ? rawFreq / 100 : rawFreq) : undefined;
	const rawPres = asNumber(raw.presencePenalty);
	const presencePenalty = rawPres !== undefined ? (Math.abs(rawPres) > 5 ? rawPres / 100 : rawPres) : undefined;

	const providerSettings: Record<string, unknown> = {};
	if (asNumber(raw.maxContext) !== undefined) providerSettings.maxContext = raw.maxContext;
	if (typeof raw.aiModel === "string") providerSettings.aiModel = raw.aiModel;
	if (typeof raw.subModel === "string") providerSettings.subModel = raw.subModel;

	const preset: Preset = {
		id,
		name,
		...(temperature !== undefined ? { temperature } : {}),
		...(asNumber(raw.top_p) !== undefined ? { topP: asNumber(raw.top_p) } : {}),
		...(asNumber(raw.top_k) !== undefined ? { topK: asNumber(raw.top_k) } : {}),
		...(asNumber(raw.maxResponse) !== undefined ? { maxTokens: asNumber(raw.maxResponse) } : {}),
		...(frequencyPenalty !== undefined ? { frequencyPenalty } : {}),
		...(presencePenalty !== undefined ? { presencePenalty } : {}),
		...(!hasJailbreakInTemplate && jailbreak.trim() ? { postHistoryInstructions: jailbreak } : {}),
		promptBlocks,
		...(Object.keys(providerSettings).length > 0 ? { providerSettings } : {}),
	};

	return {
		format,
		preset,
		...(chatHistoryIndex !== undefined ? { chatHistoryIndex } : {}),
		raw,
	};
}

function decodePresetPayloadBytes(bytes: Uint8Array): Record<string, unknown> {
	// 1. Try AES-256-GCM decrypt -> msgpack (or JSON)
	if (bytes.length >= 16) {
		try {
			const decrypted = decryptRisuBuffer(bytes);
			try {
				const unpacked = decodeMsgpack(decrypted);
				const rec = asRecord(unpacked);
				if (rec) return rec;
			} catch {
				const parsed = JSON.parse(textDecoder.decode(decrypted)) as unknown;
				const rec = asRecord(parsed);
				if (rec) return rec;
			}
		} catch {
			// Not encrypted with default key; fall through to plaintext msgpack/JSON
		}
	}

	// 2. Try plaintext msgpack
	try {
		const unpacked = decodeMsgpack(bytes);
		const rec = asRecord(unpacked);
		if (rec) return rec;
	} catch {
		// fall through
	}

	// 3. Try plaintext UTF-8 JSON
	const parsed = JSON.parse(textDecoder.decode(bytes)) as unknown;
	const rec = asRecord(parsed);
	if (!rec) {
		throw new Error("Decoded preset payload is not an object");
	}
	return rec;
}

function mapNativePreset(raw: Record<string, unknown>, fallbackName = "Imported Preset"): ParsedPreset {
	const name = asString(raw.name, fallbackName);
	const rawId = asString(raw.id);
	const baseId =
		rawId && !RESERVED_BUILT_IN_PRESET_ID_RE.test(rawId.trim())
			? rawId
			: slugifyWithHashFallback(name, "imported-preset", "imported-preset");
	const id = ensureNonBuiltInPresetId(baseId);
	const rawBlocks = Array.isArray(raw.promptBlocks) ? raw.promptBlocks : [];
	const promptBlocks: PromptBlock[] = [];
	for (let i = 0; i < rawBlocks.length; i++) {
		const rec = asRecord(rawBlocks[i]);
		if (!rec) continue;
		const tierVal = rec.tier === 0 || rec.tier === 2 ? rec.tier : undefined;
		promptBlocks.push({
			identifier: asString(rec.identifier, `block-${i}`),
			name: asString(rec.name, `Block ${i + 1}`),
			role: normalizeRole(rec.role),
			content: asString(rec.content),
			enabled: typeof rec.enabled === "boolean" ? rec.enabled : true,
			...(tierVal !== undefined ? { tier: tierVal } : {}),
			...(asNumber(rec.injectionPosition) !== undefined ? { injectionPosition: asNumber(rec.injectionPosition) } : {}),
			...(asNumber(rec.injectionDepth) !== undefined ? { injectionDepth: asNumber(rec.injectionDepth) } : {}),
		});
	}
	const providerSettings = asRecord(raw.providerSettings);
	const preset: Preset = {
		id,
		name,
		...(asNumber(raw.temperature) !== undefined ? { temperature: asNumber(raw.temperature) } : {}),
		...(asNumber(raw.topP) !== undefined ? { topP: asNumber(raw.topP) } : {}),
		...(asNumber(raw.topK) !== undefined ? { topK: asNumber(raw.topK) } : {}),
		...(asNumber(raw.maxTokens) !== undefined ? { maxTokens: asNumber(raw.maxTokens) } : {}),
		...(asNumber(raw.presencePenalty) !== undefined ? { presencePenalty: asNumber(raw.presencePenalty) } : {}),
		...(asNumber(raw.frequencyPenalty) !== undefined ? { frequencyPenalty: asNumber(raw.frequencyPenalty) } : {}),
		...(Array.isArray(raw.stopSequences)
			? { stopSequences: raw.stopSequences.filter((s): s is string => typeof s === "string") }
			: {}),
		...(typeof raw.systemPrompt === "string" ? { systemPrompt: raw.systemPrompt } : {}),
		...(typeof raw.postHistoryInstructions === "string"
			? { postHistoryInstructions: raw.postHistoryInstructions }
			: {}),
		promptBlocks,
		...(providerSettings ? { providerSettings: { ...providerSettings, builtIn: undefined } } : {}),
	};
	return {
		format: "risu-json",
		preset,
		raw,
	};
}

function tryParseJsonPreset(text: string, filename?: string): ParsedPreset | null {
	const trimmed = stripUtf8Bom(text).trim();
	if (!trimmed.startsWith("{")) return null;
	try {
		const parsed = JSON.parse(trimmed) as unknown;
		const rec = asRecord(parsed);
		if (!rec) return null;
		const fallbackName = filename?.replace(/\.[^.]+$/, "") || undefined;
		if (Array.isArray(rec.promptBlocks)) {
			return mapNativePreset(rec, fallbackName);
		}
		if (isStrongSillyTavernPresetObject(rec)) {
			return mapSillyTavernPreset(rec, fallbackName);
		}
		if (isRisuPresetObject(rec)) {
			return mapRisuPreset(rec, "risu-json", fallbackName);
		}
		if (isWeakSamplingSillyTavernPresetObject(rec)) {
			return mapSillyTavernPreset(rec, fallbackName);
		}
		return mapRisuPreset(rec, "risu-json", fallbackName);
	} catch {
		return null;
	}
}

/**
 * Parses a RisuAI `.risup`, `.risupreset`, RisuAI JSON preset, or SillyTavern OpenAI/Chat Completion Preset JSON
 * into a normalized `@pi-sillytavern/core` `Preset` with cache-tier classification.
 */
export function parsePreset(input: Uint8Array | string, filename?: string): ParsedPreset {
	if (typeof input === "string") {
		const jsonResult = tryParseJsonPreset(input, filename);
		if (jsonResult) return jsonResult;
		throw new Error("Invalid preset JSON string");
	}

	// Plaintext JSON buffer?
	const maybeJson = tryParseJsonPreset(textDecoder.decode(input), filename);
	if (maybeJson) {
		return maybeJson;
	}

	const lowerName = filename?.toLowerCase() ?? "";

	// Try .risup pipeline: RPack decode -> zlib decompress -> msgpack wrapper -> decrypt -> msgpack preset
	if (!lowerName.endsWith(".risupreset")) {
		try {
			const rpacked = decodeRPack(input);
			const decompressed = tryDecompress(rpacked);
			const wrapper = asRecord(decodeMsgpack(decompressed));
			if (wrapper && wrapper.type === "preset") {
				const innerBytes = wrapper.preset ?? wrapper.pres;
				if (innerBytes instanceof Uint8Array) {
					const presetObj = decodePresetPayloadBytes(innerBytes);
					return mapRisuPreset(presetObj, "risup");
				}
				const innerRec = asRecord(innerBytes);
				if (innerRec) {
					return mapRisuPreset(innerRec, "risup");
				}
			}
		} catch (err) {
			if (err instanceof PresetDecompressionLimitError) {
				throw err;
			}
			// Fall through to .risupreset pipeline
		}
	}

	// .risupreset pipeline: direct AES-GCM/msgpack or zlib+msgpack
	const decompressedDirect = tryDecompress(input);
	const presetObj = decodePresetPayloadBytes(decompressedDirect);
	return mapRisuPreset(presetObj, "risupreset");
}
