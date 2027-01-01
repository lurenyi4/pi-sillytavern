import {
	extractTavernHelperData,
	extractTavernHelperFromExtensions,
	parseCharacterCard,
} from "@pi-sillytavern/risu-compat";
import { describe, expect, it } from "vitest";

describe("Tavern Helper parser & Chinese character card import", () => {
	it("extracts tuple-array format [['scripts', [...]], ['variables', {...}]] including nested v4 folders", () => {
		const raw = [
			[
				"scripts",
				[
					{
						type: "script",
						id: "script-1",
						name: "MVU Bridge",
						content: "import 'https://testingcf.jsdelivr.net/gh/example/mvu.js';",
						enabled: true,
						info: "Loads MVU runtime",
					},
					{
						type: "folder",
						id: "folder-1",
						name: "UI Scripts",
						scripts: [
							{
								type: "script",
								id: "script-2",
								name: "Status Helper",
								content: "console.log('ready');",
								enabled: false,
							},
						],
					},
				],
			],
			["variables", { kuro_affection: 50, scene: "library" }],
		];

		const extracted = extractTavernHelperData(raw);
		expect(extracted.scripts).toHaveLength(2);
		expect(extracted.scripts[0].id).toBe("script-1");
		expect(extracted.scripts[0].name).toBe("MVU Bridge");
		expect(extracted.scripts[0].enabled).toBe(true);
		expect(extracted.scripts[1].id).toBe("script-2");
		expect(extracted.scripts[1].enabled).toBe(false);
		expect(extracted.variables).toEqual({ kuro_affection: 50, scene: "library" });
	});

	it("extracts object format { scripts, variables } from extensions.tavern_helper", () => {
		const extracted = extractTavernHelperFromExtensions({
			tavern_helper: {
				scripts: [
					{
						id: "s-obj",
						name: "Object Format Script",
						content: "TavernHelper.eventEmit('ready');",
						enabled: true,
					},
				],
				variables: { gold: 120 },
			},
		});

		expect(extracted.scripts).toHaveLength(1);
		expect(extracted.scripts[0].id).toBe("s-obj");
		expect(extracted.variables).toEqual({ gold: 120 });
	});

	it("assigns distinct deterministic IDs to non-ASCII Chinese character cards and extracts regex + tavern_helper", () => {
		const cardA = {
			spec: "chara_card_v2",
			spec_version: "2.0",
			data: {
				name: "《绯色库洛录》",
				description: "绯色物语",
				first_mes: "[[KURO_OPENING]]",
				alternate_greetings: ["<KURO>HP: 100</KURO>"],
				extensions: {
					regex_scripts: [
						{
							id: "rx-open",
							scriptName: "Opening",
							findRegex: "/\\[\\[KURO_OPENING\\]\\]/g",
							replaceString: "<div>OPEN</div>",
							placement: [2],
							disabled: false,
							markdownOnly: true,
						},
					],
					tavern_helper: [
						[
							"scripts",
							[
								{
									type: "script",
									id: "th-kuro",
									name: "库洛脚本",
									content: "import 'https://example.com/kuro.js';",
									enabled: true,
								},
							],
						],
						["variables", { chapter: 1 }],
					],
				},
			},
		};
		const cardB = {
			spec: "chara_card_v2",
			spec_version: "2.0",
			data: {
				name: "《银翼默示录》",
				description: "银翼物语",
				first_mes: "你好",
			},
		};

		const parsedA = parseCharacterCard(Buffer.from(JSON.stringify(cardA), "utf-8"), "kuro.json");
		const parsedB = parseCharacterCard(Buffer.from(JSON.stringify(cardB), "utf-8"), "silver.json");

		expect(parsedA.card.id).not.toBe("character");
		expect(parsedB.card.id).not.toBe("character");
		expect(parsedA.card.id).not.toBe(parsedB.card.id);
		expect(parsedA.regexScripts).toHaveLength(1);
		expect(parsedA.tavernHelperScripts).toHaveLength(1);
		expect(parsedA.tavernHelperScripts[0].id).toBe("th-kuro");
		expect(parsedA.tavernHelperVariables).toEqual({ chapter: 1 });
	});

	it("handles depth-10000 nested Tavern Helper folders and cyclic folder graphs without RangeError (P1-2)", () => {
		// Build depth-10000 nested folder JSON payload
		const deepFolderJson =
			`${'{"type":"folder","scripts":['.repeat(10_000)}{"type":"script","id":"too-deep","name":"Deep","content":"console.log(1)"}` +
			`${"]}".repeat(10_000)}`;
		const cardJson = `{"spec":"chara_card_v2","spec_version":"2.0","data":{"name":"DeepFolderCard","description":"","first_mes":"","extensions":{"tavern_helper":[["scripts",[{"type":"script","id":"shallow-ok","name":"Shallow","content":"console.log(0)"},${deepFolderJson}]]]}}}`;

		const start = performance.now();
		const parsed = parseCharacterCard(cardJson, "deep-folder.json");
		const elapsed = performance.now() - start;

		expect(elapsed).toBeLessThan(200);
		expect(parsed.tavernHelperScripts).toHaveLength(1);
		expect(parsed.tavernHelperScripts[0].id).toBe("shallow-ok");

		// In-memory cyclic folder graph must also terminate cleanly without stack overflow
		const cyclicFolder: Record<string, unknown> = { type: "folder", name: "Loop", scripts: [] };
		(cyclicFolder.scripts as unknown[]).push(
			{ type: "script", id: "inside-loop", name: "Inside", content: "console.log(2)" },
			cyclicFolder,
		);
		const cyclicExtracted = extractTavernHelperData([["scripts", [cyclicFolder]]]);
		expect(cyclicExtracted.scripts).toHaveLength(1);
		expect(cyclicExtracted.scripts[0].id).toBe("inside-loop");
	});
});
