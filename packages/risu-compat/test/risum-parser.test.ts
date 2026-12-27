import {
	encodeRisum,
	isRisumBuffer,
	parseRisum,
	parseRisumModuleJson,
	parseRisumOrModuleJson,
	type RisuModule,
} from "@pi-sillytavern/risu-compat";
import { describe, expect, it } from "vitest";

describe(".risum binary module parser & encoder", () => {
	it("round-trips binary .risum header, RPack JSON, and multiple assets", () => {
		const moduleDef: RisuModule = {
			id: "mod-status-bar",
			name: "Status Bar",
			description: "Renders an RPG status bar",
			namespace: "rpg.hud",
			lowLevelAccess: true,
			backgroundEmbedding: "<style>.hud { color: cyan; }</style>",
			cjs: "console.log('init');",
			trigger: [{ comment: "onOutput", type: "output", conditions: [], effect: [] }],
			lorebook: [
				{
					key: "mana, mp",
					secondkey: "spell",
					comment: "Mana System",
					content: "Mana regenerates at dawn.",
					alwaysActive: false,
					selective: true,
					insertorder: 50,
				},
				{
					key: "",
					comment: "Core Rules",
					content: "Always track HP and MP.",
					alwaysActive: true,
					insertorder: 10,
				},
			],
			regex: [
				{
					comment: "Format Status",
					in: "\\[STATUS:(.*?)\\]",
					out: "<div class='hud'>$1</div>",
					type: "editdisplay",
					flag: "gs",
					ableFlag: true,
				},
				{
					comment: "Strip Debug",
					in: "DEBUG:.*",
					out: "",
					type: "editprocess",
					flag: "gm",
					ableFlag: true,
				},
			],
			assets: [
				["icon_hp", "", "png"],
				["sound_click", "", "mp3"],
			],
		};

		const asset0 = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 10, 20, 30]);
		const asset1 = new Uint8Array([0x49, 0x44, 0x33, 99, 100, 101, 102]);

		const encoded = encodeRisum(moduleDef, [asset0, asset1]);
		expect(encoded[0]).toBe(111); // 0x6F
		expect(encoded[1]).toBe(0); // version 0
		expect(encoded[encoded.length - 1]).toBe(0); // stream terminator
		expect(isRisumBuffer(encoded)).toBe(true);

		const parsed = parseRisum(encoded);
		expect(parsed.id).toBe("mod-status-bar");
		expect(parsed.name).toBe("Status Bar");
		expect(parsed.namespace).toBe("rpg.hud");
		expect(parsed.lowLevelAccess).toBe(true);
		expect(parsed.backgroundEmbedding).toBe("<style>.hud { color: cyan; }</style>");
		expect(parsed.cjs).toBe("console.log('init');");
		expect(parsed.trigger).toHaveLength(1);

		expect(parsed.lorebookEntries).toHaveLength(2);
		expect(parsed.lorebookEntries[0].keys).toEqual(["mana", "mp"]);
		expect(parsed.lorebookEntries[0].secondaryKeys).toEqual(["spell"]);
		expect(parsed.lorebookEntries[0].selective).toBe(true);
		expect(parsed.lorebookEntries[1].constant).toBe(true);

		expect(parsed.regexScripts).toHaveLength(2);
		expect(parsed.regexScripts[0].markdownOnly).toBe(true);
		expect(parsed.regexScripts[1].promptOnly).toBe(true);
		expect(parsed.regexScripts[1].placement).toEqual(["prompt"]);

		expect(parsed.rawAssets).toHaveLength(2);
		expect(parsed.assets.get("icon_hp")).toEqual(asset0);
		expect(parsed.assets.get("sound_click")).toEqual(asset1);
	});

	it("rejects invalid magic bytes or unsupported versions", () => {
		expect(() => parseRisum(new Uint8Array([0x00, 0x00, 0, 0, 0, 0]))).toThrow(/magic byte/i);
		expect(() => parseRisum(new Uint8Array([0x6f, 0x01, 0, 0, 0, 0]))).toThrow(/version/i);
	});

	it("parses plaintext Risu module JSON (risuModule, risu, bare) and auto-detects JSON in parseRisum", () => {
		const wrappedJson = JSON.stringify({
			type: "risuModule",
			module: {
				id: "json-mod-1",
				name: "Plaintext Module",
				description: "Exported as JSON",
				lorebook: [
					{
						key: "alchemy",
						comment: "Alchemy Rules",
						content: "Equivalent exchange.",
						alwaysActive: false,
						insertorder: 20,
					},
				],
				regex: [
					{
						comment: "Trans Rule",
						in: "hello",
						out: "bonjour",
						type: "edittrans",
						flag: "gi",
						ableFlag: true,
					},
				],
			},
		});

		const fromWrapped = parseRisumModuleJson(wrappedJson);
		expect(fromWrapped.id).toBe("json-mod-1");
		expect(fromWrapped.name).toBe("Plaintext Module");
		expect(fromWrapped.lorebookEntries).toHaveLength(1);
		expect(fromWrapped.lorebookEntries[0].keys).toEqual(["alchemy"]);
		expect(fromWrapped.regexScripts).toHaveLength(1);
		expect(fromWrapped.regexScripts[0].placement).toEqual(["translation"]);

		const fromRisuType = parseRisumOrModuleJson({
			type: "risu",
			name: "Flat Risu Module",
			lorebook: [],
			regex: [],
		});
		expect(fromRisuType.name).toBe("Flat Risu Module");

		// Auto-detect UTF-8 JSON bytes in parseRisum
		const utf8Bytes = new TextEncoder().encode(wrappedJson);
		const fromBytes = parseRisum(utf8Bytes);
		expect(fromBytes.name).toBe("Plaintext Module");
		expect(parseRisumOrModuleJson(utf8Bytes).id).toBe("json-mod-1");
	});
});
