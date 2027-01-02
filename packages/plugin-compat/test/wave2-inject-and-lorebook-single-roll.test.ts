import { type CharacterCard, type ChatMessage, createScopedVariables, type Lorebook } from "@pi-sillytavern/core";
import { PromptCompiler } from "@pi-sillytavern/prompt-engine";
import { parsePreset } from "@pi-sillytavern/risu-compat";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PromptTemplatePlugin } from "../src/prompt-template/pipeline.ts";

function makeCard(): CharacterCard {
	return {
		id: "char-w2",
		spec: "chara_card_v3",
		specVersion: "3.0",
		name: "Nova",
		description: "Space navigator.",
		personality: "Sharp.",
		scenario: "Starship bridge.",
		firstMes: "Ready.",
		mesExample: "",
		systemPrompt: "Stay in character.",
		postHistoryInstructions: "",
		alternateGreetings: [],
		tags: [],
		creator: "test",
		creatorNotes: "",
		characterVersion: "1.0",
		extensions: {},
	};
}

function makeHistory(): ChatMessage[] {
	return [
		{
			id: "m1",
			role: "user",
			content: "Turn 1 user",
			swipes: [{ id: "s1", content: "Turn 1 user", createdAt: 1 }],
			swipeId: 0,
			createdAt: 1,
		},
		{
			id: "m2",
			role: "assistant",
			content: "Turn 1 assistant",
			swipes: [{ id: "s2", content: "Turn 1 assistant", createdAt: 2 }],
			swipeId: 0,
			createdAt: 2,
		},
		{
			id: "m3",
			role: "user",
			content: "Turn 2 user",
			swipes: [{ id: "s3", content: "Turn 2 user", createdAt: 3 }],
			swipeId: 0,
			createdAt: 3,
		},
		{
			id: "m4",
			role: "assistant",
			content: "Turn 2 assistant",
			swipes: [{ id: "s4", content: "Turn 2 assistant", createdAt: 4 }],
			swipeId: 0,
			createdAt: 4,
		},
	];
}

afterEach(() => {
	vi.restoreAllMocks();
});

describe("Wave 2 Items #10 & #11: injectPrompts depth/should_scan, ST enabled parity, and single-roll lorebook EJS", () => {
	it("[#10] propagates position/depth/shouldScan into PromptCompiler and preserves ST prompt_order enabled semantics", () => {
		const compiler = new PromptCompiler();
		const lorebook: Lorebook = {
			id: "lb-scan",
			name: "Scan Book",
			enabled: true,
			entries: [
				{
					uid: "e-secret",
					keys: ["QUANTUM_TRIGGER"],
					secondaryKeys: [],
					content: "Quantum drive specifications unlocked.",
					comment: "Quantum",
					enabled: true,
					constant: false,
					selective: false,
					insertionOrder: 10,
					position: "after_char",
				},
			],
		};

		const compiled = compiler.compile({
			character: makeCard(),
			lorebooks: [lorebook],
			history: makeHistory(),
			userInput: "Check sensors.",
			dynamicInjections: [
				{
					role: "system",
					content: "IN_CHAT_DEPTH_2_NOTE",
					source: "tavern-helper.inject.depth2",
					position: "in_chat",
					depth: 2,
					shouldScan: false,
				},
				{
					role: "system",
					content: "QUANTUM_TRIGGER",
					source: "tavern-helper.inject.scan-only",
					position: "none",
					depth: 0,
					shouldScan: true,
				},
			],
		});

		const contents = compiled.allMessages.map((m) => m.content);
		// position: "none" with shouldScan: true must NOT appear in output, yet MUST trigger lorebook
		expect(contents).not.toContain("QUANTUM_TRIGGER");
		expect(compiled.tier2.triggeredLorebookIds).toContain("e-secret");
		expect(contents.some((c) => c.includes("Quantum drive specifications unlocked."))).toBe(true);

		// position: "in_chat" with depth: 2 must be spliced 2 chat messages before the tail (userInput + m4)
		const idxDepth2 = contents.indexOf("IN_CHAT_DEPTH_2_NOTE");
		const idxTurn2User = contents.indexOf("Turn 2 user");
		const idxTurn2Asst = contents.indexOf("Turn 2 assistant");
		const idxUserInput = contents.indexOf("Check sensors.");
		expect(idxDepth2).toBeGreaterThan(idxTurn2User);
		expect(idxDepth2).toBeLessThan(idxTurn2Asst);
		expect(idxTurn2Asst).toBeLessThan(idxUserInput);

		// ST preset enabled semantics: prompts omitted from explicit prompt_order must be disabled
		const stPreset = {
			name: "ST Enabled Parity",
			prompts: [
				{ identifier: "main", name: "Main", role: "system", content: "Main body", enabled: true },
				{ identifier: "unlisted", name: "Unlisted", role: "system", content: "Should stay off" },
				{ identifier: "unlistedExplicitTrue", name: "Unlisted2", role: "system", content: "Also off", enabled: true },
				{ identifier: "chatHistory", name: "Chat History", role: "system", content: "", marker: true },
			],
			prompt_order: [
				{
					character_id: 100001,
					order: [
						{ identifier: "main", enabled: true },
						{ identifier: "chatHistory", enabled: true },
					],
				},
			],
		};
		const parsed = parsePreset(JSON.stringify(stPreset), "st.json");
		const byId = new Map(parsed.preset.promptBlocks.map((b) => [b.identifier, b]));
		expect(byId.get("main")?.enabled).toBe(true);
		expect(byId.get("unlisted")?.enabled).toBe(false);
		expect(byId.get("unlistedExplicitTrue")?.enabled).toBe(false);
	});

	it("[#11] rolls lorebook probability exactly once and leaks zero EJS side effects on discarded entries", async () => {
		const lorebook: Lorebook = {
			id: "lb-prob",
			name: "Prob Book",
			enabled: true,
			entries: [
				{
					uid: "e-prob",
					keys: ["dragon"],
					secondaryKeys: [],
					content: '<% setvar("dragon_seen", "yes"); %>A dragon appears!',
					comment: "Dragon",
					enabled: true,
					constant: false,
					selective: false,
					insertionOrder: 10,
					position: "after_char",
					probability: 50,
				},
			],
		};

		// Case 1: Roll #1 succeeds (0.1 < 0.5), Roll #2 would fail (0.9 >= 0.5) if double-rolled.
		// With single-pass pre-activated entries, entry MUST stay activated and Math.random is called once.
		const randomSpyPass = vi.spyOn(Math, "random").mockReturnValueOnce(0.1).mockReturnValueOnce(0.9);
		const varsPass = createScopedVariables();
		const pluginPass = new PromptTemplatePlugin({
			userName: "User",
			getCharacter: makeCard,
			getLorebooks: () => [lorebook],
		});
		const compiledPass = await pluginPass.compileWithTemplates({
			character: makeCard(),
			lorebooks: [lorebook],
			history: [],
			userInput: "Look, a dragon!",
			variables: varsPass,
		});
		expect(randomSpyPass).toHaveBeenCalledTimes(1);
		expect(compiledPass.tier2.triggeredLorebookIds).toContain("e-prob");
		expect(compiledPass.allMessages.some((m) => m.content.includes("A dragon appears!"))).toBe(true);
		expect(varsPass.chat.dragon_seen).toBe("yes");

		// Case 2: Roll #1 fails (0.9 >= 0.5) -> entry is discarded and EJS setvar MUST NOT execute!
		vi.restoreAllMocks();
		const randomSpyFail = vi.spyOn(Math, "random").mockReturnValue(0.9);
		const varsFail = createScopedVariables();
		const pluginFail = new PromptTemplatePlugin({
			userName: "User",
			getCharacter: makeCard,
			getLorebooks: () => [lorebook],
		});
		const compiledFail = await pluginFail.compileWithTemplates({
			character: makeCard(),
			lorebooks: [lorebook],
			history: [],
			userInput: "Look, a dragon!",
			variables: varsFail,
		});
		expect(randomSpyFail).toHaveBeenCalledTimes(1);
		expect(compiledFail.tier2.triggeredLorebookIds).not.toContain("e-prob");
		expect(compiledFail.allMessages.some((m) => m.content.includes("A dragon appears!"))).toBe(false);
		expect(varsFail.chat.dragon_seen).toBeUndefined();
	});
});
