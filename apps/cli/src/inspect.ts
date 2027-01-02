import { readFile } from "node:fs/promises";
import { basename, extname } from "node:path";
import {
	evaluateCbs,
	isPngBuffer,
	isPresetJsonObject,
	isRisuModuleJsonObject,
	isRisumBuffer,
	isRisuStandaloneLorebookJson,
	isZipBuffer,
	parseCharacterCard,
	parseLorebook,
	parsePreset,
	parseRisum,
	parseRisumModuleJson,
} from "@pi-sillytavern/risu-compat";

export interface InspectSummary {
	kind: "character" | "preset" | "lorebook" | "module";
	format: string;
	name: string;
	specVersion?: string;
	lorebookCount: number;
	lorebookEntries: number;
	constantLorebookEntries: number;
	dynamicLorebookEntries: number;
	regexScriptsCount: number;
	assetsCount: number;
	tier0Blocks?: number;
	tier2Blocks?: number;
	warnings: string[];
	report: string;
}

function checkCbsWarnings(label: string, text: string): string[] {
	if (!text?.includes("{{")) return [];
	const res = evaluateCbs(text, { deterministicMode: true });
	if (!res.isCacheSafe && res.usedVolatileMacros.length > 0) {
		return [`Cache warning in ${label}: volatile CBS macro(s) detected: ${res.usedVolatileMacros.join(", ")}`];
	}
	return [];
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
	if (looksLikeCharacterCardJson(obj) || isRisuModuleJsonObject(obj) || isRisuStandaloneLorebookJson(obj)) {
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

/**
 * Inspects any `.png`, `.charx`, `.risum`, `.risup`, `.risupreset`, or `.json` file
 * and returns a structured summary + formatted text report.
 */
export async function inspectFile(filePath: string): Promise<InspectSummary> {
	const rawBuf = await readFile(filePath);
	const bytes = new Uint8Array(rawBuf.buffer, rawBuf.byteOffset, rawBuf.byteLength);
	const ext = extname(filePath).toLowerCase();
	const warnings: string[] = [];

	// 1. .risum module
	if (ext === ".risum" || isRisumBuffer(bytes)) {
		const mod = parseRisum(bytes);
		const constantEntries = mod.lorebookEntries.filter((e) => e.constant).length;
		const dynamicEntries = mod.lorebookEntries.length - constantEntries;
		for (const entry of mod.lorebookEntries) {
			if (entry.constant) {
				warnings.push(...checkCbsWarnings(`constant lorebook "${entry.comment || entry.uid}"`, entry.content));
			}
		}
		const lines = [
			`File: ${filePath}`,
			`Kind: RisuAI Module (.risum)`,
			`Name: ${mod.name}`,
			`Lorebook Entries: ${mod.lorebookEntries.length} (Tier 0 constant: ${constantEntries}, Tier 2 dynamic: ${dynamicEntries})`,
			`Regex Scripts: ${mod.regexScripts.length}`,
			`Assets: ${mod.assets.size}`,
			`Cache-Safety Warnings: ${warnings.length === 0 ? "None" : ""}`,
			...warnings.map((w) => `  - ${w}`),
		];
		return {
			kind: "module",
			format: "risum",
			name: mod.name,
			lorebookCount: mod.lorebookEntries.length > 0 ? 1 : 0,
			lorebookEntries: mod.lorebookEntries.length,
			constantLorebookEntries: constantEntries,
			dynamicLorebookEntries: dynamicEntries,
			regexScriptsCount: mod.regexScripts.length,
			assetsCount: mod.assets.size,
			warnings,
			report: lines.join("\n"),
		};
	}

	// 2. .risup / .risupreset
	if (ext === ".risup" || ext === ".risupreset") {
		const parsed = parsePreset(bytes);
		const enabledBlocks = parsed.preset.promptBlocks.filter((b) => b.enabled);
		const tier0Blocks = enabledBlocks.filter((b) => b.tier !== 2).length;
		const tier2Blocks = enabledBlocks.filter((b) => b.tier === 2).length;
		for (const block of enabledBlocks) {
			if (block.tier !== 2) {
				warnings.push(...checkCbsWarnings(`Tier 0 preset block "${block.name || block.identifier}"`, block.content));
			}
		}
		const lines = [
			`File: ${filePath}`,
			`Kind: Preset (${parsed.format})`,
			`Name: ${parsed.preset.name}`,
			`Prompt Blocks: ${enabledBlocks.length} enabled (Tier 0 static: ${tier0Blocks}, Tier 2 volatile: ${tier2Blocks})`,
			`Cache-Safety Warnings: ${warnings.length === 0 ? "None" : ""}`,
			...warnings.map((w) => `  - ${w}`),
		];
		return {
			kind: "preset",
			format: parsed.format,
			name: parsed.preset.name,
			lorebookCount: 0,
			lorebookEntries: 0,
			constantLorebookEntries: 0,
			dynamicLorebookEntries: 0,
			regexScriptsCount: 0,
			assetsCount: 0,
			tier0Blocks,
			tier2Blocks,
			warnings,
			report: lines.join("\n"),
		};
	}

	// 3. .png / .charx character card
	if (ext === ".png" || ext === ".charx" || isPngBuffer(bytes) || isZipBuffer(bytes)) {
		const bundle = parseCharacterCard(bytes);
		const allEntries = bundle.lorebooks.flatMap((b) => b.entries);
		const constantEntries = allEntries.filter((e) => e.constant).length;
		const dynamicEntries = allEntries.length - constantEntries;

		warnings.push(...checkCbsWarnings("description", bundle.card.description));
		warnings.push(...checkCbsWarnings("systemPrompt", bundle.card.systemPrompt));
		warnings.push(...checkCbsWarnings("personality", bundle.card.personality));
		warnings.push(...checkCbsWarnings("scenario", bundle.card.scenario));
		for (const entry of allEntries) {
			if (entry.constant) {
				warnings.push(...checkCbsWarnings(`constant lorebook "${entry.comment || entry.uid}"`, entry.content));
			}
		}

		const lines = [
			`File: ${filePath}`,
			`Kind: Character Card (${bundle.format})`,
			`Name: ${bundle.card.name}`,
			`Spec: ${bundle.card.spec} (v${bundle.card.specVersion})`,
			`Lorebooks: ${bundle.lorebooks.length} (${allEntries.length} entries: ${constantEntries} Tier 0 constant, ${dynamicEntries} Tier 2 dynamic)`,
			`Regex Scripts: ${bundle.regexScripts.length}`,
			`Assets: ${bundle.assets.size + (bundle.avatar ? 1 : 0)}`,
			`Cache-Safety Warnings: ${warnings.length === 0 ? "None" : ""}`,
			...warnings.map((w) => `  - ${w}`),
		];
		return {
			kind: "character",
			format: bundle.format,
			name: bundle.card.name,
			specVersion: `${bundle.card.spec} (${bundle.card.specVersion})`,
			lorebookCount: bundle.lorebooks.length,
			lorebookEntries: allEntries.length,
			constantLorebookEntries: constantEntries,
			dynamicLorebookEntries: dynamicEntries,
			regexScriptsCount: bundle.regexScripts.length,
			assetsCount: bundle.assets.size + (bundle.avatar ? 1 : 0),
			warnings,
			report: lines.join("\n"),
		};
	}

	// 4. JSON (RisuM Module vs Preset vs Lorebook vs Character Card)
	const rawJsonText = new TextDecoder("utf-8").decode(bytes);
	const cleanJsonText = rawJsonText.charCodeAt(0) === 0xfeff ? rawJsonText.slice(1) : rawJsonText;
	const jsonObj = JSON.parse(cleanJsonText) as Record<string, unknown>;
	if (isRisuModuleJsonObject(jsonObj)) {
		const mod = parseRisumModuleJson(jsonObj);
		const constantEntries = mod.lorebookEntries.filter((e) => e.constant).length;
		const dynamicEntries = mod.lorebookEntries.length - constantEntries;
		for (const entry of mod.lorebookEntries) {
			if (entry.constant) {
				warnings.push(...checkCbsWarnings(`constant lorebook "${entry.comment || entry.uid}"`, entry.content));
			}
		}
		const lines = [
			`File: ${filePath}`,
			`Kind: RisuAI Module (json)`,
			`Name: ${mod.name}`,
			`Lorebook Entries: ${mod.lorebookEntries.length} (Tier 0 constant: ${constantEntries}, Tier 2 dynamic: ${dynamicEntries})`,
			`Regex Scripts: ${mod.regexScripts.length}`,
			`Assets: ${mod.assets.size}`,
			`Cache-Safety Warnings: ${warnings.length === 0 ? "None" : ""}`,
			...warnings.map((w) => `  - ${w}`),
		];
		return {
			kind: "module",
			format: "risum-json",
			name: mod.name,
			lorebookCount: mod.lorebookEntries.length > 0 ? 1 : 0,
			lorebookEntries: mod.lorebookEntries.length,
			constantLorebookEntries: constantEntries,
			dynamicLorebookEntries: dynamicEntries,
			regexScriptsCount: mod.regexScripts.length,
			assetsCount: mod.assets.size,
			warnings,
			report: lines.join("\n"),
		};
	}
	if (looksLikePresetJson(jsonObj)) {
		const parsed = parsePreset(bytes, basename(filePath));
		const enabledBlocks = parsed.preset.promptBlocks.filter((b) => b.enabled);
		const tier0Blocks = enabledBlocks.filter((b) => b.tier !== 2).length;
		const tier2Blocks = enabledBlocks.filter((b) => b.tier === 2).length;
		for (const block of enabledBlocks) {
			if (block.tier !== 2) {
				warnings.push(...checkCbsWarnings(`Tier 0 preset block "${block.name || block.identifier}"`, block.content));
			}
		}
		const lines = [
			`File: ${filePath}`,
			`Kind: Preset (${parsed.format})`,
			`Name: ${parsed.preset.name}`,
			`Prompt Blocks: ${enabledBlocks.length} enabled (Tier 0 static: ${tier0Blocks}, Tier 2 volatile: ${tier2Blocks})`,
			`Cache-Safety Warnings: ${warnings.length === 0 ? "None" : ""}`,
			...warnings.map((w) => `  - ${w}`),
		];
		return {
			kind: "preset",
			format: parsed.format,
			name: parsed.preset.name,
			lorebookCount: 0,
			lorebookEntries: 0,
			constantLorebookEntries: 0,
			dynamicLorebookEntries: 0,
			regexScriptsCount: 0,
			assetsCount: 0,
			tier0Blocks,
			tier2Blocks,
			warnings,
			report: lines.join("\n"),
		};
	}

	if (looksLikeLorebookJson(jsonObj)) {
		const book = parseLorebook(jsonObj);
		const constantEntries = book.entries.filter((e) => e.constant).length;
		const dynamicEntries = book.entries.length - constantEntries;
		const lines = [
			`File: ${filePath}`,
			`Kind: Lorebook (json)`,
			`Name: ${book.name}`,
			`Entries: ${book.entries.length} (Tier 0 constant: ${constantEntries}, Tier 2 dynamic: ${dynamicEntries})`,
			`Cache-Safety Warnings: ${warnings.length === 0 ? "None" : ""}`,
		];
		return {
			kind: "lorebook",
			format: "json-lorebook",
			name: book.name,
			lorebookCount: 1,
			lorebookEntries: book.entries.length,
			constantLorebookEntries: constantEntries,
			dynamicLorebookEntries: dynamicEntries,
			regexScriptsCount: 0,
			assetsCount: 0,
			warnings,
			report: lines.join("\n"),
		};
	}

	const bundle = parseCharacterCard(bytes);
	const allEntries = bundle.lorebooks.flatMap((b) => b.entries);
	const constantEntries = allEntries.filter((e) => e.constant).length;
	const dynamicEntries = allEntries.length - constantEntries;
	warnings.push(...checkCbsWarnings("description", bundle.card.description));
	warnings.push(...checkCbsWarnings("systemPrompt", bundle.card.systemPrompt));

	const lines = [
		`File: ${filePath}`,
		`Kind: Character Card (${bundle.format})`,
		`Name: ${bundle.card.name}`,
		`Spec: ${bundle.card.spec} (v${bundle.card.specVersion})`,
		`Lorebooks: ${bundle.lorebooks.length} (${allEntries.length} entries: ${constantEntries} Tier 0 constant, ${dynamicEntries} Tier 2 dynamic)`,
		`Regex Scripts: ${bundle.regexScripts.length}`,
		`Cache-Safety Warnings: ${warnings.length === 0 ? "None" : ""}`,
		...warnings.map((w) => `  - ${w}`),
	];
	return {
		kind: "character",
		format: bundle.format,
		name: bundle.card.name,
		specVersion: `${bundle.card.spec} (${bundle.card.specVersion})`,
		lorebookCount: bundle.lorebooks.length,
		lorebookEntries: allEntries.length,
		constantLorebookEntries: constantEntries,
		dynamicLorebookEntries: dynamicEntries,
		regexScriptsCount: bundle.regexScripts.length,
		assetsCount: 0,
		warnings,
		report: lines.join("\n"),
	};
}
