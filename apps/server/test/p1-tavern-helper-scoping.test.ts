import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { encodeRisup, writeCharacterCardPng, writeZip } from "@pi-sillytavern/risu-compat";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { importArtifact } from "../src/importer.ts";
import { ChatOrchestrator } from "../src/orchestrator.ts";
import { createServer } from "../src/server.ts";
import { FileDataStore } from "../src/store.ts";

// Minimal valid 1x1 PNG bytes for writeCharacterCardPng
const TINY_PNG = Buffer.from(
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
	"base64",
);

function makeCardJsonWithTavernHelper(name: string, varVal: string) {
	return {
		spec: "chara_card_v3",
		spec_version: "3.0",
		data: {
			name,
			description: "Adventurer",
			first_mes: "Hello!",
			extensions: {
				tavern_helper: {
					variables: { cardStat: varVal, gold: 42 },
					scripts: [
						{
							id: `${name.toLowerCase()}-th-1`,
							name: `${name} HUD`,
							content: "console.log('char hud');",
							enabled: true,
						},
					],
				},
			},
		},
	};
}

function makePresetJsonWithTavernHelper(name: string, marker: string) {
	return {
		name,
		chat_completion_source: "openai",
		temperature: 0.8,
		prompts: [{ identifier: "main", name: "Main", role: "system", content: `System ${name}`, enabled: true }],
		prompt_order: [{ character_id: 100001, order: [{ identifier: "main", enabled: true }] }],
		extensions: {
			regex_scripts: [
				{
					id: `${marker}-rx`,
					scriptName: `${name} Regex`,
					findRegex: `/TAG_${marker}/g`,
					replaceString: `REPLACED_${marker}`,
					placement: [2],
					disabled: false,
					markdownOnly: true,
					promptOnly: false,
				},
			],
			tavern_helper: {
				variables: { presetMode: marker, tier: 2 },
				scripts: [
					{
						id: `${marker}-th`,
						name: `${name} Script`,
						content: `console.log('${marker}');`,
						enabled: true,
					},
				],
			},
		},
	};
}

describe("P1 #5: Card & preset TavernHelper variable/script scoping + P1 #1 importer parity", () => {
	let dataDir: string;
	let store: FileDataStore;

	beforeEach(async () => {
		dataDir = await mkdtemp(join(tmpdir(), "pi-st-p1-th-scoping-"));
		store = new FileDataStore(dataDir);
		await store.init();
	});

	afterEach(async () => {
		await rm(dataDir, { recursive: true, force: true });
	});

	it("persists bundle.tavernHelperVariables for .json, .png, and .charx card imports and backfills legacy cards", async () => {
		// 1. JSON card import
		const jsonRes = await importArtifact(store, makeCardJsonWithTavernHelper("JsonHero", "from-json"), "hero.json");
		expect(jsonRes.kind).toBe("character");
		expect(await store.getScopedVariables("character", jsonRes.id)).toEqual({ cardStat: "from-json", gold: 42 });

		// 2. PNG card import
		const pngBytes = writeCharacterCardPng(TINY_PNG, {
			id: "png-hero",
			spec: "chara_card_v3",
			specVersion: "3.0",
			name: "PngHero",
			description: "Adventurer",
			personality: "",
			scenario: "",
			firstMes: "Hello!",
			mesExample: "",
			creatorNotes: "",
			systemPrompt: "",
			postHistoryInstructions: "",
			alternateGreetings: [],
			tags: [],
			creator: "",
			characterVersion: "1.0",
			extensions: {
				tavern_helper: {
					variables: { cardStat: "from-png", gold: 42 },
					scripts: [{ id: "pnghero-th-1", name: "PngHero HUD", content: "console.log('png');", enabled: true }],
				},
			},
		});
		const pngRes = await importArtifact(store, pngBytes, "png-hero.png");
		expect(pngRes.kind).toBe("character");
		expect(await store.getScopedVariables("character", pngRes.id)).toEqual({ cardStat: "from-png", gold: 42 });

		// 3. CharX card import
		const charxBytes = writeZip([
			{
				name: "card.json",
				data: new TextEncoder().encode(JSON.stringify(makeCardJsonWithTavernHelper("CharxHero", "from-charx"))),
			},
		]);
		const charxRes = await importArtifact(store, charxBytes, "charx-hero.charx");
		expect(charxRes.kind).toBe("character");
		expect(await store.getScopedVariables("character", charxRes.id)).toEqual({ cardStat: "from-charx", gold: 42 });

		// 4. Legacy character backfill via adoptLegacyCharacterExtensions
		await store.saveCharacter({
			id: "legacy-char",
			spec: "chara_card_v3",
			specVersion: "3.0",
			name: "Legacy",
			description: "",
			personality: "",
			scenario: "",
			firstMes: "Hi",
			mesExample: "",
			creatorNotes: "",
			systemPrompt: "",
			postHistoryInstructions: "",
			alternateGreetings: [],
			tags: [],
			creator: "",
			characterVersion: "1",
			extensions: {
				tavern_helper: { variables: { legacyKey: "restored" }, scripts: [] },
			},
		});
		await store.adoptLegacyCharacterExtensions("legacy-char");
		expect(await store.getScopedVariables("character", "legacy-char")).toEqual({ legacyKey: "restored" });
	});

	it("persists preset variables & isolates preset regex/TavernHelper scripts from global scope, executes active preset only, and cleans up on deletePreset", async () => {
		const cardRes = await importArtifact(store, makeCardJsonWithTavernHelper("ScopedChar", "ok"), "char.json");
		const presetARes = await importArtifact(
			store,
			makePresetJsonWithTavernHelper("Preset Alpha", "ALPHA"),
			"alpha.json",
		);
		const presetBRes = await importArtifact(store, makePresetJsonWithTavernHelper("Preset Beta", "BETA"), "beta.json");

		// Also verify .risup binary preset persists TavernHelper variables & scoped scripts
		const risupBytes = encodeRisup({
			name: "Risu Binary Preset",
			mainPrompt: "Binary main",
			temperature: 80,
			extensions: {
				tavern_helper: {
					variables: { risupVar: "binary-ok" },
					scripts: [{ id: "risup-th-1", name: "Risup TH", content: "console.log('risup');", enabled: true }],
				},
			},
		});
		const risupRes = await importArtifact(store, risupBytes, "binary.risup");
		expect(risupRes.kind).toBe("preset");
		expect(await store.getScopedVariables("preset", risupRes.id)).toEqual({ risupVar: "binary-ok" });

		// Preset variables persisted
		expect(await store.getScopedVariables("preset", presetARes.id)).toEqual({ presetMode: "ALPHA", tier: 2 });
		expect(await store.getScopedVariables("preset", presetBRes.id)).toEqual({ presetMode: "BETA", tier: 2 });

		// Global scope MUST remain completely clean (zero preset pollution)
		expect(await store.listRegexScripts("global")).toHaveLength(0);
		expect(await store.listTavernScripts("global")).toHaveLength(0);

		// Active preset A includes A's scripts and excludes B's scripts
		const regexForA = await store.listRegexScriptsForCharacter(cardRes.id, undefined, presetARes.id);
		expect(regexForA.some((s) => s.id === "ALPHA-rx" && s.scope === `preset:${presetARes.id}`)).toBe(true);
		expect(regexForA.some((s) => s.id === "BETA-rx")).toBe(false);

		const thForA = await store.listTavernScriptsForCharacter(cardRes.id, presetARes.id);
		expect(thForA.some((s) => s.id === "ALPHA-th" && s.scope === `preset:${presetARes.id}`)).toBe(true);
		expect(thForA.some((s) => s.id === "BETA-th")).toBe(false);

		// ChatOrchestrator renders active preset's TavernHelper scripts and excludes inactive preset's scripts
		const orchestrator = new ChatOrchestrator({ store });
		try {
			const chatWithA = await orchestrator.createChat({ characterId: cardRes.id, presetId: presetARes.id });
			expect(chatWithA.tavernScripts?.some((s) => s.id === "ALPHA-th")).toBe(true);
			expect(chatWithA.tavernScripts?.some((s) => s.id === "BETA-th")).toBe(false);
		} finally {
			orchestrator.dispose();
		}

		// deletePreset cleans up preset variables, regex scripts, and TavernHelper scripts
		expect(await store.deletePreset(presetARes.id)).toBe(true);
		expect(await store.getScopedVariables("preset", presetARes.id)).toEqual({});
		expect(await store.listRegexScriptsForCharacter(cardRes.id, undefined, presetARes.id)).not.toContainEqual(
			expect.objectContaining({ id: "ALPHA-rx" }),
		);
		expect(await store.listTavernScriptsForCharacter(cardRes.id, presetARes.id)).not.toContainEqual(
			expect.objectContaining({ id: "ALPHA-th" }),
		);
	});

	it("supports REST CRUD on preset:<id> scope for /api/regex-scripts and /api/tavern-scripts without flattening to global", async () => {
		const srv = createServer({ dataDir, port: 0 });
		const { url: base } = await srv.start();
		try {
			// Create preset-scoped regex script
			const createRx = await fetch(`${base}/api/regex-scripts`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					scope: "preset:my-preset",
					scriptName: "Preset Rule",
					findRegex: "/foo/g",
					replaceString: "bar",
				}),
			});
			expect(createRx.status).toBe(201);
			const { script: createdRx } = (await createRx.json()) as { script: { id: string; scope: string } };
			expect(createdRx.scope).toBe("preset:my-preset");

			// Global list must remain clean; presetId query must include it
			const globalRx = (await (await fetch(`${base}/api/regex-scripts`)).json()) as { scripts: unknown[] };
			expect(globalRx.scripts).toHaveLength(0);
			const presetRx = (await (await fetch(`${base}/api/regex-scripts?presetId=my-preset`)).json()) as {
				scripts: Array<{ id: string; scope: string }>;
			};
			expect(presetRx.scripts).toHaveLength(1);
			expect(presetRx.scripts[0]?.scope).toBe("preset:my-preset");

			// PATCH and DELETE preset-scoped regex script
			const patchRx = await fetch(
				`${base}/api/regex-scripts/${encodeURIComponent("preset:my-preset")}/${createdRx.id}`,
				{
					method: "PATCH",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({ scriptName: "Updated Preset Rule" }),
				},
			);
			expect(patchRx.status).toBe(200);
			const delRx = await fetch(`${base}/api/regex-scripts/${encodeURIComponent("preset:my-preset")}/${createdRx.id}`, {
				method: "DELETE",
			});
			expect(delRx.status).toBe(200);

			// Create, GET, PATCH, DELETE preset-scoped TavernHelper script
			const createTh = await fetch(`${base}/api/tavern-scripts`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					scope: "preset:my-preset",
					name: "Preset Helper",
					content: "console.log('preset helper');",
				}),
			});
			expect(createTh.status).toBe(201);
			const { script: createdTh } = (await createTh.json()) as { script: { id: string; scope: string } };
			expect(createdTh.scope).toBe("preset:my-preset");

			const globalTh = (await (await fetch(`${base}/api/tavern-scripts`)).json()) as { scripts: unknown[] };
			expect(globalTh.scripts).toHaveLength(0);
			const presetTh = (await (await fetch(`${base}/api/tavern-scripts?presetId=my-preset`)).json()) as {
				scripts: Array<{ id: string; scope: string }>;
			};
			expect(presetTh.scripts).toHaveLength(1);

			const patchTh = await fetch(
				`${base}/api/tavern-scripts/${encodeURIComponent("preset:my-preset")}/${createdTh.id}`,
				{
					method: "PATCH",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({ enabled: false }),
				},
			);
			expect(patchTh.status).toBe(200);
			const delTh = await fetch(
				`${base}/api/tavern-scripts/${encodeURIComponent("preset:my-preset")}/${createdTh.id}`,
				{
					method: "DELETE",
				},
			);
			expect(delTh.status).toBe(200);
		} finally {
			await srv.stop();
		}
	});

	it("P1 #1 importArtifact parity: detects minimal RisuAI JSON preset without promptTemplate as preset", async () => {
		const res = await importArtifact(
			store,
			`\uFEFF${JSON.stringify({
				mainPrompt: "Imported minimal Risu prompt",
				maxResponse: 512,
				temperature: 85,
				top_p: 0.9,
			})}`,
			"minimal-risu-import.json",
		);
		expect(res.kind).toBe("preset");
		expect(res.format).toBe("risu-json");
		expect(res.preset?.name).toBe("minimal-risu-import");
		expect(res.preset?.temperature).toBeCloseTo(0.85, 5);
		expect(res.preset?.maxTokens).toBe(512);
	});
});
