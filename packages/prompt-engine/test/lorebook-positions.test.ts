import type { CharacterCard, ChatMessage, Lorebook } from "@pi-sillytavern/core";
import { describe, expect, it } from "vitest";
import { PromptCompiler } from "../src/compiler.js";

function makeCard(overrides: Partial<CharacterCard> = {}): CharacterCard {
	return {
		id: "char-1",
		spec: "chara_card_v3",
		specVersion: "3.0",
		name: "Lyra",
		description: "Lyra is a sky-ship navigator.",
		personality: "Curious",
		scenario: "Aboard the airship.",
		firstMes: "Welcome aboard!",
		mesExample: "",
		creatorNotes: "",
		systemPrompt: "Stay in character.",
		postHistoryInstructions: "",
		alternateGreetings: [],
		tags: [],
		creator: "",
		characterVersion: "",
		extensions: {},
		...overrides,
	};
}

function makeMessages(): ChatMessage[] {
	return [
		{ id: "m1", role: "user", content: "Tell me about the crystal core.", createdAt: 1, swipeId: 0, swipes: [] },
		{
			id: "m2",
			role: "assistant",
			content: "The crystal core powers our engines.",
			createdAt: 2,
			swipeId: 0,
			swipes: [],
		},
		{ id: "m3", role: "user", content: "Where is the crystal core hidden?", createdAt: 3, swipeId: 0, swipes: [] },
	];
}

describe("PromptCompiler lorebook position, depth_prompt, and transformLorebookContent", () => {
	it("places before_char, after_char, before_an, after_an, and at_depth entries accurately", () => {
		const compiler = new PromptCompiler();
		const book: Lorebook = {
			id: "lb-pos",
			name: "Position Book",
			enabled: true,
			scope: "character",
			entries: [
				{
					uid: "e-before-char",
					keys: ["crystal"],
					secondaryKeys: [],
					comment: "Before Char",
					content: "BEFORE_CHAR_MARKER",
					constant: true,
					selective: false,
					insertionOrder: 10,
					enabled: true,
					position: "before_char",
				},
				{
					uid: "e-after-char",
					keys: ["crystal"],
					secondaryKeys: [],
					comment: "After Char",
					content: "AFTER_CHAR_MARKER",
					constant: true,
					selective: false,
					insertionOrder: 20,
					enabled: true,
					position: "after_char",
				},
				{
					uid: "e-before-an",
					keys: ["crystal"],
					secondaryKeys: [],
					comment: "Before AN",
					content: "BEFORE_AN_MARKER",
					constant: false,
					selective: false,
					insertionOrder: 30,
					enabled: true,
					position: "before_an",
				},
				{
					uid: "e-after-an",
					keys: ["crystal"],
					secondaryKeys: [],
					comment: "After AN",
					content: "AFTER_AN_MARKER",
					constant: false,
					selective: false,
					insertionOrder: 40,
					enabled: true,
					position: "after_an",
				},
				{
					uid: "e-at-depth",
					keys: ["crystal"],
					secondaryKeys: [],
					comment: "At Depth",
					content: "AT_DEPTH_MARKER",
					constant: false,
					selective: false,
					insertionOrder: 50,
					enabled: true,
					position: "at_depth",
					depth: 1,
					role: "system",
				},
			],
		};

		const compiled = compiler.compile({
			character: makeCard(),
			history: makeMessages(),
			lorebooks: [book],
			authorsNote: "AUTHOR_NOTE_MARKER",
			options: { skipEmbeddedCharacterBook: true },
		});

		const tier0Text = compiled.tier0.canonicalText;
		expect(tier0Text.indexOf("BEFORE_CHAR_MARKER")).toBeGreaterThanOrEqual(0);
		expect(tier0Text.indexOf("Lyra is a sky-ship navigator.")).toBeGreaterThan(tier0Text.indexOf("BEFORE_CHAR_MARKER"));
		expect(tier0Text.indexOf("AFTER_CHAR_MARKER")).toBeGreaterThan(tier0Text.indexOf("Lyra is a sky-ship navigator."));

		const allText = compiled.allMessages.map((m) => m.content).join("\n---\n");
		expect(allText.indexOf("BEFORE_AN_MARKER")).toBeGreaterThanOrEqual(0);
		expect(allText.indexOf("BEFORE_AN_MARKER")).toBeLessThan(allText.indexOf("AUTHOR_NOTE_MARKER"));
		expect(allText.indexOf("AFTER_AN_MARKER")).toBeGreaterThan(allText.indexOf("AUTHOR_NOTE_MARKER"));

		const depthBlock = compiled.allMessages.find((m) => m.content.includes("AT_DEPTH_MARKER"));
		expect(depthBlock).toBeDefined();
		expect(depthBlock?.role).toBe("system");
	});

	it("injects character.extensions.depth_prompt at configured depth and role", () => {
		const compiler = new PromptCompiler();
		const card = makeCard({
			extensions: {
				depth_prompt: {
					prompt: "DEPTH_PROMPT_NOTE",
					depth: 1,
					role: "assistant",
				},
			},
		});

		const compiled = compiler.compile({
			character: card,
			history: makeMessages(),
			lorebooks: [],
		});

		const idx = compiled.allMessages.findIndex((m) => m.content.includes("DEPTH_PROMPT_NOTE"));
		expect(idx).toBeGreaterThanOrEqual(0);
		expect(compiled.allMessages[idx]?.role).toBe("assistant");
	});

	it("applies transformLorebookContent only to activated entries and preserves Tier 0 hash across dynamic depth triggers", () => {
		const compiler = new PromptCompiler();
		const transformedUids: string[] = [];
		const book: Lorebook = {
			id: "lb-rx",
			name: "Regex Book",
			enabled: true,
			entries: [
				{
					uid: "active-1",
					keys: ["crystal"],
					secondaryKeys: [],
					comment: "Active",
					content: "RAW_TOKEN",
					constant: false,
					selective: false,
					insertionOrder: 10,
					enabled: true,
					position: "at_depth",
					depth: 0,
				},
				{
					uid: "inactive-2",
					keys: ["never-matched-xyz"],
					secondaryKeys: [],
					comment: "Inactive",
					content: "UNUSED_TOKEN",
					constant: false,
					selective: false,
					insertionOrder: 20,
					enabled: true,
				},
			],
		};

		const c1 = compiler.compile({
			character: makeCard(),
			history: [{ id: "m0", role: "user", content: "Hello", createdAt: 1, swipeId: 0, swipes: [] }],
			lorebooks: [book],
			options: {
				skipEmbeddedCharacterBook: true,
				transformLorebookContent: (content, entry) => {
					transformedUids.push(entry.uid);
					return content.replace("RAW_TOKEN", "TRANSFORMED_TOKEN");
				},
			},
		});

		const c2 = compiler.compile({
			character: makeCard(),
			history: makeMessages(),
			lorebooks: [book],
			options: {
				skipEmbeddedCharacterBook: true,
				transformLorebookContent: (content, entry) => {
					transformedUids.push(entry.uid);
					return content.replace("RAW_TOKEN", "TRANSFORMED_TOKEN");
				},
			},
		});

		expect(transformedUids).toEqual(["active-1"]);
		expect(c2.allMessages.some((m) => m.content.includes("TRANSFORMED_TOKEN"))).toBe(true);
		expect(c2.allMessages.some((m) => m.content.includes("RAW_TOKEN"))).toBe(false);
		expect(c1.tier0.prefixHash).toBe(c2.tier0.prefixHash);
	});

	it("measures at_depth relative to chat messages (tier1 + userInput), not tier2TailBlocks", () => {
		const compiler = new PromptCompiler();
		const book: Lorebook = {
			id: "lb-depth-exact",
			name: "Depth Exact",
			enabled: true,
			entries: [
				{
					uid: "d0",
					keys: ["crystal"],
					secondaryKeys: [],
					comment: "Depth 0",
					content: "DEPTH_ZERO_ENTRY",
					constant: false,
					selective: false,
					insertionOrder: 10,
					enabled: true,
					position: "at_depth",
					depth: 0,
					role: "system",
				},
				{
					uid: "d2",
					keys: ["crystal"],
					secondaryKeys: [],
					comment: "Depth 2",
					content: "DEPTH_TWO_ENTRY",
					constant: false,
					selective: false,
					insertionOrder: 20,
					enabled: true,
					position: "at_depth",
					depth: 2,
					role: "system",
				},
			],
		};

		const compiled = compiler.compile({
			character: makeCard({ postHistoryInstructions: "POST_HISTORY_MARKER" }),
			history: makeMessages(), // m1, m2, m3 (3 history chat messages)
			userInput: "CURRENT_USER_INPUT_CRYSTAL",
			authorsNote: "AUTHORS_NOTE_MARKER",
			sessionGuide: "SESSION_GUIDE_MARKER",
			variables: { global: {}, character: {}, preset: {}, chat: { hp: 100 }, message: {} },
			steeringInstruction: "STEERING_MARKER",
			lorebooks: [book],
			options: { skipEmbeddedCharacterBook: true },
		});

		const idxM1 = compiled.allMessages.findIndex((m) => m.content.includes("Tell me about the crystal core."));
		const idxM2 = compiled.allMessages.findIndex((m) => m.content.includes("The crystal core powers our engines."));
		const idxM3 = compiled.allMessages.findIndex((m) => m.content.includes("Where is the crystal core hidden?"));
		const idxUserInput = compiled.allMessages.findIndex((m) => m.source === "userInput");
		const idxPostHistory = compiled.allMessages.findIndex((m) => m.source === "postHistoryInstructions");
		const idxSteering = compiled.allMessages.findIndex((m) => m.source === "retry.steering");
		const idxD0 = compiled.allMessages.findIndex((m) => m.content === "DEPTH_ZERO_ENTRY");
		const idxD2 = compiled.allMessages.findIndex((m) => m.content === "DEPTH_TWO_ENTRY");

		// Chat messages are [m1, m2, m3, userInput] (4 chat messages).
		// depth: 0 MUST be immediately after userInput, followed by postHistoryInstructions and steeringInstruction
		expect(idxUserInput).toBeGreaterThan(idxM3);
		expect(idxD0).toBe(idxUserInput + 1);
		expect(idxPostHistory).toBe(idxD0 + 1);
		expect(idxSteering).toBe(idxPostHistory + 1);

		// depth: 2 MUST be 2 chat messages from the end (before m3, after m2) even with variables/authorsNote/postHistory in tier2TailBlocks
		expect(idxD2).toBeGreaterThan(idxM1);
		expect(idxD2).toBeGreaterThan(idxM2);
		expect(idxD2).toBe(idxM3 - 1);
	});
});
