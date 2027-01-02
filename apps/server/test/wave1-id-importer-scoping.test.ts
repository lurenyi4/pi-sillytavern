import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { encodeRisum, writeZip } from "@pi-sillytavern/risu-compat";
import { afterEach, describe, expect, it } from "vitest";
import { importArtifact } from "../src/importer.ts";
import { FileDataStore } from "../src/store.ts";
import { presetScriptOwnerId } from "../src/store-script-helpers.ts";

describe("Wave 1 Server ID disambiguation, importer, and preset scoping (Items 1, 5, 8)", () => {
	const tempDirs: string[] = [];

	async function createTempStore(): Promise<FileDataStore> {
		const dir = await mkdtemp(join(tmpdir(), "pi-st-wave1-imp-"));
		tempDirs.push(dir);
		const store = new FileDataStore(dir);
		await store.init();
		return store;
	}

	afterEach(async () => {
		for (const dir of tempDirs.splice(0)) {
			await rm(dir, { recursive: true, force: true });
		}
	});

	it("Item 1 [P0]: terminates cleanly when disambiguating colliding 96-char lorebook IDs in importer and store", async () => {
		const store = await createTempStore();
		const id96 = "a".repeat(96);

		// Pre-populate a 96-char lorebook owned by char-1
		await store.saveLorebook({
			id: id96,
			name: "Owner 1 Book",
			enabled: true,
			scope: "character",
			boundCharacterId: "char-1",
			entries: [],
		});

		// 1. Importer path: second character card embeds a character_book with the exact same 96-char ID
		const res = await importArtifact(
			store,
			{
				spec: "chara_card_v2",
				spec_version: "2.0",
				data: {
					id: "char-2",
					name: "Char Two",
					description: "desc",
					first_mes: "hi",
					character_book: {
						id: id96,
						name: "Owner 2 Book",
						entries: [{ keys: ["k"], content: "v", enabled: true }],
					},
				},
			},
			"char2.json",
		);
		expect(res.adoptedLorebook?.id).toBeDefined();
		expect(res.adoptedLorebook?.id).not.toBe(id96);
		expect((res.adoptedLorebook?.id ?? "").length).toBeLessThanOrEqual(96);

		// 2. Store allocateUniqueLorebookId path with 96-char colliding ID
		const allocated = await store.allocateUniqueLorebookId(id96);
		expect(allocated).not.toBe(id96);
		expect(allocated).not.toBe(res.adoptedLorebook?.id);
		expect(allocated.length).toBeLessThanOrEqual(96);

		// 3. Store adoptLegacyCharacterBooks path with 96-char colliding embedded characterBook ID
		const legacyCharPath = join(store.dataDir, "characters", "legacy-char-96.json");
		await writeFile(
			legacyCharPath,
			JSON.stringify({
				id: "legacy-char-96",
				name: "Legacy 96",
				description: "",
				personality: "",
				scenario: "",
				firstMes: "",
				mesExample: "",
				characterBook: {
					id: id96,
					name: "Legacy 96 Book",
					entries: [{ id: "e1", keys: ["a"], content: "b", enabled: true, insertionOrder: 0 }],
				},
			}),
			"utf8",
		);
		await store.adoptLegacyCharacterBooks();
		const adoptedChar = await store.getCharacter("legacy-char-96");
		expect(adoptedChar?.characterBook?.id).toBeDefined();
		expect(adoptedChar?.characterBook?.id).not.toBe(id96);
		expect((adoptedChar?.characterBook?.id ?? "").length).toBeLessThanOrEqual(96);
	});

	it("Item 5: pure non-ASCII presets and lorebooks do not overwrite each other on import", async () => {
		const store = await createTempStore();

		const p1 = await importArtifact(
			store,
			{ name: "山海", prompts: [{ identifier: "main", content: "Shanhai" }] },
			"shanhai.json",
		);
		const p2 = await importArtifact(
			store,
			{ name: "花火", prompts: [{ identifier: "main", content: "Hanabi" }] },
			"hanabi.json",
		);
		expect(p1.id).not.toBe(p2.id);
		const presets = await store.listPresets();
		expect(presets.map((p) => p.name).sort()).toEqual(["山海", "花火"]);

		const l1 = await importArtifact(
			store,
			{ name: "山海", entries: { "0": { key: ["m"], content: "Shanhai lore" } } },
			"山海.json",
		);
		const l2 = await importArtifact(
			store,
			{ name: "花火", entries: { "0": { key: ["f"], content: "Hanabi lore" } } },
			"花火.json",
		);
		expect(l1.id).not.toBe(l2.id);
		const lorebooks = await store.listLorebooks();
		expect(lorebooks.map((l) => l.name).sort()).toEqual(["山海", "花火"]);
	});

	it("Item 5: re-importing an existing preset replaces its regex and TavernHelper scripts instead of accumulating stale ones", async () => {
		const store = await createTempStore();

		const v1 = await importArtifact(
			store,
			{
				name: "Evolving Preset",
				prompts: [{ identifier: "main", content: "v1" }],
				extensions: {
					regex_scripts: [
						{ id: "old-rx", scriptName: "Old", findRegex: "/old/g", replaceString: "OLD", placement: [2] },
					],
					tavern_helper: {
						scripts: [{ id: "old-th", name: "Old TH", content: "console.log(1)", enabled: true }],
					},
				},
			},
			"preset-v1.json",
		);
		const owner = presetScriptOwnerId(v1.id);
		expect((await store.listRegexScripts(owner)).map((s) => s.id)).toEqual(["old-rx"]);
		expect((await store.listTavernScripts(owner)).map((s) => s.id)).toEqual(["old-th"]);

		// Re-import with replaced scripts
		const v2 = await importArtifact(
			store,
			{
				name: "Evolving Preset",
				prompts: [{ identifier: "main", content: "v2" }],
				extensions: {
					regex_scripts: [
						{ id: "new-rx", scriptName: "New", findRegex: "/new/g", replaceString: "NEW", placement: [2] },
					],
					tavern_helper: {
						scripts: [{ id: "new-th", name: "New TH", content: "console.log(2)", enabled: true }],
					},
				},
			},
			"preset-v2.json",
		);
		expect(v2.id).toBe(v1.id);
		expect((await store.listRegexScripts(owner)).map((s) => s.id)).toEqual(["new-rx"]);
		expect((await store.listTavernScripts(owner)).map((s) => s.id)).toEqual(["new-th"]);

		// Re-import with zero scripts clears stale scripts
		await importArtifact(
			store,
			{
				name: "Evolving Preset",
				prompts: [{ identifier: "main", content: "v3" }],
			},
			"preset-v3.json",
		);
		expect(await store.listRegexScripts(owner)).toEqual([]);
		expect(await store.listTavernScripts(owner)).toEqual([]);
	});

	it("Item 5: character ID starting with 'preset-' never collides with preset script namespace", async () => {
		const store = await createTempStore();

		const char = await store.saveCharacter({
			id: "preset-hero",
			spec: "chara_card_v3",
			specVersion: "3.0",
			name: "Preset Hero",
			description: "",
			personality: "",
			scenario: "",
			firstMes: "",
			mesExample: "",
			creatorNotes: "",
			systemPrompt: "",
			postHistoryInstructions: "",
			alternateGreetings: [],
			tags: [],
			creator: "tester",
			characterVersion: "1.0",
			extensions: {},
		});
		const preset = await store.savePreset({
			id: "hero",
			name: "Hero Preset",
			promptBlocks: [],
		});

		await store.saveRegexScripts(char.id, [
			{
				id: "char-rx",
				scriptName: "Char RX",
				findRegex: "a",
				replaceString: "b",
				trimStrings: [],
				placement: ["ai_output"],
				disabled: false,
				markdownOnly: false,
				promptOnly: false,
				runOnEdit: false,
				substituteRegex: 0,
			},
		]);
		await store.saveTavernScripts(char.id, [{ id: "char-th", name: "Char TH", content: "1+1", enabled: true }]);
		await store.saveRegexScripts(presetScriptOwnerId(preset.id), [
			{
				id: "preset-rx",
				scriptName: "Preset RX",
				findRegex: "c",
				replaceString: "d",
				trimStrings: [],
				placement: ["ai_output"],
				disabled: false,
				markdownOnly: false,
				promptOnly: false,
				runOnEdit: false,
				substituteRegex: 0,
			},
		]);
		await store.saveTavernScripts(presetScriptOwnerId(preset.id), [
			{ id: "preset-th", name: "Preset TH", content: "2+2", enabled: true },
		]);

		// When preset "hero" is NOT active, character "preset-hero"'s scripts must still be visible and scoped as character
		const charOnlyRegex = await store.listRegexScriptsForCharacter(char.id);
		expect(charOnlyRegex.map((s) => ({ id: s.id, scope: s.scope }))).toEqual([
			{ id: "char-rx", scope: "character:preset-hero" },
		]);
		const charOnlyTh = await store.listTavernScriptsForCharacter(char.id);
		expect(charOnlyTh.map((s) => ({ id: s.id, scope: s.scope }))).toEqual([
			{ id: "char-th", scope: "character:preset-hero" },
		]);

		// Deleting preset "hero" must NOT delete character "preset-hero"'s scripts
		await store.deletePreset(preset.id);
		expect((await store.listRegexScripts(char.id)).map((s) => s.id)).toEqual(["char-rx"]);
		expect((await store.listTavernScripts(char.id)).map((s) => s.id)).toEqual(["char-th"]);
	});

	it("Item 8: importing a .charx with module.risum stores each module regex script only once", async () => {
		const store = await createTempStore();
		const risumBytes = encodeRisum({
			id: "mod-srv-regex",
			name: "Server Regex Mod",
			regex: [{ comment: "Tag once", in: "hello", out: "hello[MOD]", type: "editoutput" }],
		});
		const cardJson = new TextEncoder().encode(
			JSON.stringify({
				spec: "chara_card_v3",
				spec_version: "3.0",
				data: { id: "charx-single", name: "CharX Single", description: "d", first_mes: "hi" },
			}),
		);
		const charxBytes = writeZip([
			{ name: "card.json", data: cardJson },
			{ name: "module.risum", data: risumBytes },
		]);

		const imported = await importArtifact(store, charxBytes, "charx-single.charx");
		expect(imported.regexScriptsCount).toBe(1);
		const storedRegex = await store.listRegexScripts(imported.id);
		expect(storedRegex).toHaveLength(1);
	});
});
