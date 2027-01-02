import { describe, expect, it } from "vitest";
import { writeZip } from "../src/binary/zip.ts";
import { parseCharacterCard } from "../src/card-parser.ts";
import { parseLorebook } from "../src/lorebook-parser.ts";
import { parsePreset } from "../src/preset-parser.ts";
import { encodeRisum } from "../src/risum-parser.ts";

describe("Wave 1 risu-compat non-ASCII IDs & CHARX module regex (Items 5 & 8)", () => {
	it("Item 5: generates distinct deterministic hash slugs for pure non-ASCII SillyTavern, Risu, and native presets", () => {
		const st1 = parsePreset(JSON.stringify({ name: "山海", prompts: [{ identifier: "main", content: "A" }] }));
		const st2 = parsePreset(JSON.stringify({ name: "花火", prompts: [{ identifier: "main", content: "B" }] }));
		const st1Again = parsePreset(JSON.stringify({ name: "山海", prompts: [{ identifier: "main", content: "A2" }] }));

		expect(st1.preset.id).not.toBe("sillytavern-preset");
		expect(st2.preset.id).not.toBe("sillytavern-preset");
		expect(st1.preset.id).not.toBe(st2.preset.id);
		expect(st1.preset.id).toBe(st1Again.preset.id);

		const risu1 = parsePreset(JSON.stringify({ name: "山海", mainPrompt: "A", apiType: "openai" }));
		const risu2 = parsePreset(JSON.stringify({ name: "花火", mainPrompt: "B", apiType: "openai" }));
		expect(risu1.preset.id).not.toBe("risu-preset");
		expect(risu2.preset.id).not.toBe("risu-preset");
		expect(risu1.preset.id).not.toBe(risu2.preset.id);

		const native1 = parsePreset(JSON.stringify({ name: "山海", promptBlocks: [{ identifier: "main", content: "A" }] }));
		const native2 = parsePreset(JSON.stringify({ name: "花火", promptBlocks: [{ identifier: "main", content: "B" }] }));
		expect(native1.preset.id).not.toBe("imported-preset");
		expect(native2.preset.id).not.toBe("imported-preset");
		expect(native1.preset.id).not.toBe(native2.preset.id);
	});

	it("Item 5: generates distinct deterministic hash slugs for pure non-ASCII standalone lorebooks", () => {
		const book1 = parseLorebook({ name: "山海", entries: { "0": { key: ["mountain"], content: "Shanhai" } } });
		const book2 = parseLorebook({ name: "花火", entries: { "0": { key: ["firework"], content: "Hanabi" } } });
		const book1Again = parseLorebook({ name: "山海", entries: {} });

		expect(book1.id).not.toBe("lorebook");
		expect(book1.id).not.toBe("-");
		expect(book2.id).not.toBe("lorebook");
		expect(book2.id).not.toBe("-");
		expect(book1.id).not.toBe(book2.id);
		expect(book1.id).toBe(book1Again.id);

		const arrBook1 = parseLorebook([{ key: ["a"], content: "A" }], { name: "山海" });
		const arrBook2 = parseLorebook([{ key: ["b"], content: "B" }], { name: "花火" });
		expect(arrBook1.id).not.toBe("lorebook");
		expect(arrBook1.id).not.toBe(arrBook2.id);
	});

	it("Item 8: parseCharacterCard includes embedded CHARX module regex scripts once in bundle.regexScripts", () => {
		const risumBytes = encodeRisum({
			id: "mod-once",
			name: "Once Module",
			regex: [{ comment: "Tag", in: "hello", out: "hello[MOD]", type: "editoutput" }],
		});
		const cardJson = new TextEncoder().encode(
			JSON.stringify({
				spec: "chara_card_v3",
				spec_version: "3.0",
				data: { name: "CharX Hero", description: "desc", first_mes: "hi" },
			}),
		);
		const charxBytes = writeZip([
			{ name: "card.json", data: cardJson },
			{ name: "module.risum", data: risumBytes },
		]);

		const bundle = parseCharacterCard(charxBytes, "hero.charx");
		expect(bundle.regexScripts.length).toBe(1);
		expect(bundle.modules.length).toBe(1);
		expect(bundle.modules[0].regexScripts.length).toBe(1);
	});
});
