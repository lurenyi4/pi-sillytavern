import { type CharacterCard, MAX_REGEX_INPUT_LENGTH, type Preset } from "@pi-sillytavern/core";
import type { PromptMessage } from "@pi-sillytavern/prompt-engine";
import { describe, expect, it } from "vitest";
import { InMemoryTavernHost, TavernHelper } from "../src/index.ts";
import { applyInjectDirectives, type InjectDirective } from "../src/prompt-template/decorators.ts";

function createMinimalTavernHelper(): TavernHelper {
	const character: CharacterCard = {
		id: "char-1",
		spec: "chara_card_v3",
		specVersion: "3.0",
		name: "Aria",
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
	};
	const preset: Preset = {
		id: "preset-1",
		name: "Default",
		temperature: 0.7,
		promptBlocks: [],
	};
	const host = new InMemoryTavernHost({ character, preset, userName: "User" });
	return new TavernHelper(host);
}

describe("Sibling untrusted-regex timeout guards (plugin-compat)", () => {
	it("aborts adversarial /a+b/ in applyInjectDirectives (targeted & Tier-2 regex-only) in < 500ms", () => {
		const evil = "a".repeat(100_000);
		const blocks: PromptMessage[] = [{ role: "system", content: evil, tier: 2, source: "lore.target", name: "target" }];

		// Targeted @INJECT regex=/a+b/
		const targetedDirectives: InjectDirective[] = [
			{
				pos: "replace",
				target: "target",
				regex: "/a+b/",
				role: "system",
				order: 0,
				tier: 2,
				content: "REPLACED",
			},
		];
		const t0 = Date.now();
		const resTargeted = applyInjectDirectives(blocks, targetedDirectives);
		expect(Date.now() - t0).toBeLessThan(500);
		expect(resTargeted.blocks[0].content).toBe(evil);

		// Regex-only Tier-2 @INJECT regex=/a+b/
		const untargetedDirectives: InjectDirective[] = [
			{
				pos: "after_prompt",
				regex: "/a+b/",
				role: "system",
				order: 0,
				tier: 2,
				content: "REPLACED",
			},
		];
		const t1 = Date.now();
		const resUntargeted = applyInjectDirectives(blocks, untargetedDirectives);
		expect(Date.now() - t1).toBeLessThan(500);
		expect(resUntargeted.blocks[0].content).toBe(evil);

		// Oversized input > MAX_REGEX_INPUT_LENGTH is skipped cleanly without running regex
		const oversizedBlocks: PromptMessage[] = [
			{ role: "system", content: "a".repeat(MAX_REGEX_INPUT_LENGTH + 10), tier: 2, source: "lore.big", name: "big" },
		];
		const t2 = Date.now();
		const resOversized = applyInjectDirectives(oversizedBlocks, [{ ...targetedDirectives[0], target: "big" }]);
		expect(Date.now() - t2).toBeLessThan(500);
		expect(resOversized.blocks[0].content.length).toBe(MAX_REGEX_INPUT_LENGTH + 10);

		// Legitimate @INJECT regex replacement still works
		const legitBlocks: PromptMessage[] = [
			{ role: "system", content: "hello aaab world", tier: 2, source: "lore.target", name: "target" },
		];
		const legitRes = applyInjectDirectives(legitBlocks, targetedDirectives);
		expect(legitRes.blocks[0].content).toBe("hello REPLACED world");
	});

	it("aborts adversarial /a+b/ in TavernHelper.substitudeMacros (string & fn replacer) in < 500ms", () => {
		const evil = "a".repeat(100_000);
		const helper = createMinimalTavernHelper();

		// String replacer
		const unregisterStr = helper.registerMacroLike(/a+b/, "REPLACED");
		const t0 = Date.now();
		const outStr = helper.substitudeMacros(evil);
		expect(Date.now() - t0).toBeLessThan(500);
		expect(outStr).toBe(evil);
		expect(helper.substitudeMacros("prefix aaab suffix")).toBe("prefix REPLACED suffix");
		unregisterStr();

		// Function replacer
		const unregisterFn = helper.registerMacroLike(/a+b/, (m) => `[${m}]`);
		const t1 = Date.now();
		const outFn = helper.substitudeMacros(evil);
		expect(Date.now() - t1).toBeLessThan(500);
		expect(outFn).toBe(evil);
		expect(helper.substitudeMacros("prefix aaab suffix")).toBe("prefix [aaab] suffix");
		unregisterFn();
	});
});
