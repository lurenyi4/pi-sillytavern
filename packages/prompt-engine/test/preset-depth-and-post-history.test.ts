import type { CharacterCard, ChatMessage, Preset } from "@pi-sillytavern/core";
import { describe, expect, it } from "vitest";
import { PromptCompiler } from "../src/index.ts";

function makeCard(overrides: Partial<CharacterCard> = {}): CharacterCard {
	return {
		id: "char-preset-depth",
		spec: "chara_card_v3",
		specVersion: "3.0",
		name: "Aria",
		description: "Archivist of the Orbital Library.",
		personality: "Observant",
		scenario: "Quiet observation deck.",
		firstMes: "Welcome.",
		mesExample: "",
		creatorNotes: "",
		systemPrompt: "Stay strictly in character.",
		postHistoryInstructions: "CHAR_POST_HISTORY_RULE",
		alternateGreetings: [],
		tags: [],
		creator: "tester",
		characterVersion: "1.0",
		extensions: {},
		...overrides,
	};
}

function makeHistory(): ChatMessage[] {
	return [
		{
			id: "m1",
			role: "user",
			content: "History turn 1 user.",
			swipes: [{ id: "m1-s0", content: "History turn 1 user.", createdAt: 1 }],
			swipeId: 0,
			createdAt: 1,
		},
		{
			id: "m2",
			role: "assistant",
			content: "History turn 1 assistant.",
			swipes: [{ id: "m2-s0", content: "History turn 1 assistant.", createdAt: 2 }],
			swipeId: 0,
			createdAt: 2,
		},
		{
			id: "m3",
			role: "user",
			content: "History turn 2 user.",
			swipes: [{ id: "m3-s0", content: "History turn 2 user.", createdAt: 3 }],
			swipeId: 0,
			createdAt: 3,
		},
		{
			id: "m4",
			role: "assistant",
			content: "History turn 2 assistant.",
			swipes: [{ id: "m4-s0", content: "History turn 2 assistant.", createdAt: 4 }],
			swipeId: 0,
			createdAt: 4,
		},
	];
}

describe("PromptCompiler Tier 2 preset depth and post-history placement (Defect 1)", () => {
	const compiler = new PromptCompiler();

	it("honors injectionDepth on Tier 2 preset blocks and places post-history, jailbreak, and assistant prefill after userInput", () => {
		const preset: Preset = {
			id: "preset-st-depth",
			name: "ST Depth + Jailbreak + Prefill",
			promptBlocks: [
				{
					identifier: "main",
					name: "Main",
					role: "system",
					content: "STATIC_MAIN_PROMPT",
					enabled: true,
					tier: 0,
					injectionPosition: 0,
					injectionDepth: 4,
				},
				{
					identifier: "depth-2-note",
					name: "Depth 2 Note",
					role: "system",
					content: "PRESET_DEPTH_2_NOTE",
					enabled: true,
					tier: 2,
					injectionPosition: 1,
					injectionDepth: 2,
				},
				{
					identifier: "native-depth-1-note",
					name: "Native Depth 1 Note",
					role: "system",
					content: "PRESET_NATIVE_DEPTH_1_NOTE",
					enabled: true,
					tier: 2,
					injectionDepth: 1,
				},
				{
					identifier: "depth-0-note",
					name: "Depth 0 Note",
					role: "system",
					content: "PRESET_DEPTH_0_NOTE",
					enabled: true,
					tier: 2,
					injectionPosition: 1,
					injectionDepth: 0,
				},
				{
					identifier: "jailbreak",
					name: "Jailbreak",
					role: "system",
					content: "PRESET_JAILBREAK_POST_HISTORY",
					enabled: true,
					tier: 2,
					// SillyTavern relative blocks often carry injectionPosition: 0 and default injectionDepth: 4
					injectionPosition: 0,
					injectionDepth: 4,
				},
				{
					identifier: "prefill",
					name: "Assistant Prefill",
					role: "assistant",
					content: "PRESET_ASSISTANT_PREFILL",
					enabled: true,
					tier: 2,
					injectionPosition: 0,
				},
			],
		};

		const compiled = compiler.compile({
			character: makeCard(),
			preset,
			history: makeHistory(),
			userInput: "CURRENT_USER_TURN",
			steeringInstruction: "ONE_SHOT_STEERING",
		});

		const idx = (needle: string) => compiled.allMessages.findIndex((m) => m.content.includes(needle));

		const idxM3 = idx("History turn 2 user.");
		const idxM4 = idx("History turn 2 assistant.");
		const idxUserInput = idx("CURRENT_USER_TURN");
		const idxDepth2 = idx("PRESET_DEPTH_2_NOTE");
		const idxDepth1 = idx("PRESET_NATIVE_DEPTH_1_NOTE");
		const idxDepth0 = idx("PRESET_DEPTH_0_NOTE");
		const idxCharPostHist = idx("CHAR_POST_HISTORY_RULE");
		const idxJailbreak = idx("PRESET_JAILBREAK_POST_HISTORY");
		const idxSteering = idx("ONE_SHOT_STEERING");
		const idxPrefill = idx("PRESET_ASSISTANT_PREFILL");

		// Chat messages are [m1, m2, m3, m4, userInput] (5 messages).
		// depth: 2 sits 2 chat messages from the end (before m4, after m3).
		expect(idxDepth2).toBeGreaterThan(idxM3);
		expect(idxDepth2).toBeLessThan(idxM4);

		// depth: 1 sits 1 chat message from the end (before userInput, after m4).
		expect(idxDepth1).toBeGreaterThan(idxM4);
		expect(idxDepth1).toBeLessThan(idxUserInput);

		// depth: 0 sits immediately after userInput.
		expect(idxDepth0).toBe(idxUserInput + 1);

		// Character postHistoryInstructions, relative Tier 2 jailbreak (injectionPosition: 0 must NOT be depth-4 spliced!),
		// retry steering, and assistant prefill all sit AFTER userInput, with assistant prefill last.
		expect(idxCharPostHist).toBeGreaterThan(idxDepth0);
		expect(idxJailbreak).toBeGreaterThan(idxCharPostHist);
		expect(idxSteering).toBeGreaterThan(idxJailbreak);
		expect(idxPrefill).toBe(compiled.allMessages.length - 1);
		expect(compiled.allMessages[idxPrefill]?.role).toBe("assistant");
	});

	it("preserves Tier 0 static prefix hash when Tier 2 preset depth/jailbreak/prefill blocks change", () => {
		const makePresetVariant = (suffix: string): Preset => ({
			id: "preset-cache-check",
			name: "Cache Check",
			promptBlocks: [
				{ identifier: "main", name: "Main", role: "system", content: "IMMUTABLE_T0", enabled: true, tier: 0 },
				{
					identifier: "depth1",
					name: "Depth 1",
					role: "system",
					content: `DYNAMIC_D1_${suffix}`,
					enabled: true,
					tier: 2,
					injectionPosition: 1,
					injectionDepth: 1,
				},
				{
					identifier: "jb",
					name: "JB",
					role: "system",
					content: `DYNAMIC_JB_${suffix}`,
					enabled: true,
					tier: 2,
				},
				{
					identifier: "prefill",
					name: "Prefill",
					role: "assistant",
					content: `PREFILL_${suffix}`,
					enabled: true,
					tier: 2,
				},
			],
		});

		const turnA = compiler.compile({
			character: makeCard(),
			preset: makePresetVariant("A"),
			history: makeHistory(),
			userInput: "Turn A",
		});
		const turnB = compiler.compile({
			character: makeCard(),
			preset: makePresetVariant("B"),
			history: makeHistory(),
			userInput: "Turn B",
		});

		expect(turnA.tier0.prefixHash).toBe(turnB.tier0.prefixHash);
		expect(turnA.tier0.canonicalText).toBe(turnB.tier0.canonicalText);
		// Every Tier 2 preset block is tracked in tier2.blocks with the exact same object references as allMessages
		for (const needle of ["DYNAMIC_D1_A", "DYNAMIC_JB_A", "PREFILL_A", "CHAR_POST_HISTORY_RULE"]) {
			const inAll = turnA.allMessages.find((m) => m.content.includes(needle));
			const inTier2 = turnA.tier2.blocks.find((m) => m.content.includes(needle));
			expect(inAll).toBeDefined();
			expect(inTier2).toBe(inAll);
		}
	});
});
