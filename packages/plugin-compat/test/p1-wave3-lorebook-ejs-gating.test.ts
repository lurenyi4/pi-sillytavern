import { type CharacterCard, createScopedVariables, type Lorebook, type Preset } from "@pi-sillytavern/core";
import { describe, expect, it } from "vitest";
import { PromptTemplatePlugin } from "../src/index.ts";

function makeCard(): CharacterCard {
	return {
		id: "card-ejs-gate",
		spec: "chara_card_v3",
		specVersion: "3.0",
		name: "Lyra",
		description: "A spellcaster.",
		personality: "Sharp",
		scenario: "Tower",
		firstMes: "Hello.",
		mesExample: "",
		creatorNotes: "",
		systemPrompt: "Stay in character.",
		postHistoryInstructions: "",
		alternateGreetings: [],
		tags: [],
		creator: "test",
		characterVersion: "1.0",
		extensions: {},
	};
}

describe("Wave 3 P1-3 & P1-2: Keyword-gated lorebook EJS gating & depth-injected preset blocks", () => {
	it("never executes EJS or emits @INJECT for unactivated keyword-gated lorebook entries, and runs them normally when activated", async () => {
		const plugin = new PromptTemplatePlugin({ userName: "Traveler" });
		const lorebook: Lorebook = {
			id: "lb-gated",
			name: "Gated Lorebook",
			enabled: true,
			entries: [
				{
					uid: "entry-constant",
					keys: [],
					secondaryKeys: [],
					comment: "Always On",
					content: "<% setvar('always_ran', 'yes') %>Constant lore.",
					constant: true,
					selective: false,
					insertionOrder: 10,
					enabled: true,
				},
				{
					uid: "entry-dragon",
					keys: ["dragon"],
					secondaryKeys: [],
					comment: "Dragon Lore",
					content:
						"<% setvar('leaked', 'yes') %>@INJECT(role=system, position=after_prompt)\nDRAGON_INJECTION_ACTIVE\n@END_INJECT\nDragon breath burns.",
					constant: false,
					selective: false,
					insertionOrder: 20,
					enabled: true,
				},
			],
		};

		// 1. Keyword NOT present in history or userInput -> gated entry must NOT run EJS or emit @INJECT
		const varsUnmatched = createScopedVariables();
		const compiledUnmatched = await plugin.compileWithTemplates({
			character: makeCard(),
			lorebooks: [lorebook],
			history: [],
			userInput: "Let us inspect the quiet garden.",
			variables: varsUnmatched,
		});

		expect(varsUnmatched.chat.always_ran).toBe("yes");
		expect(varsUnmatched.chat.leaked).toBeUndefined();
		expect(compiledUnmatched.fullCanonical).not.toContain("DRAGON_INJECTION_ACTIVE");
		expect(compiledUnmatched.fullCanonical).not.toContain("Dragon breath burns.");

		// 2. Keyword IS present -> gated entry activates, mutates variable, and emits @INJECT
		const varsMatched = createScopedVariables();
		const compiledMatched = await plugin.compileWithTemplates({
			character: makeCard(),
			lorebooks: [lorebook],
			history: [],
			userInput: "A red dragon descends from the clouds!",
			variables: varsMatched,
		});

		expect(varsMatched.chat.always_ran).toBe("yes");
		expect(varsMatched.chat.leaked).toBe("yes");
		expect(compiledMatched.fullCanonical).toContain("DRAGON_INJECTION_ACTIVE");
		expect(compiledMatched.fullCanonical).toContain("Dragon breath burns.");
	});

	it("preserves depth injection for preset blocks with injectionPosition: 1, injectionDepth: 1 and omitted tier", async () => {
		const plugin = new PromptTemplatePlugin({ userName: "Traveler" });
		const preset: Preset = {
			id: "preset-ejs-depth",
			name: "Preset Depth",
			promptBlocks: [
				{
					identifier: "depth-1",
					name: "Depth 1 Block",
					role: "system",
					content: "DEPTH_ONE_INJECT",
					enabled: true,
					injectionPosition: 1,
					injectionDepth: 1,
				},
			],
		};

		const compiled = await plugin.compileWithTemplates({
			character: makeCard(),
			preset,
			history: [
				{
					id: "h1",
					role: "assistant",
					content: "Earlier assistant reply",
					swipes: [{ id: "h1-s0", content: "Earlier assistant reply", createdAt: 1 }],
					swipeId: 0,
					createdAt: 1,
				},
			],
			userInput: "Current user turn",
		});

		expect(compiled.tier0.blocks.some((b) => b.content.includes("DEPTH_ONE_INJECT"))).toBe(false);
		const contents = compiled.allMessages.map((m) => m.content);
		expect(contents.indexOf("DEPTH_ONE_INJECT")).toBeGreaterThan(contents.indexOf("Earlier assistant reply"));
		expect(contents.indexOf("DEPTH_ONE_INJECT")).toBeLessThan(contents.indexOf("Current user turn"));
	});
});
