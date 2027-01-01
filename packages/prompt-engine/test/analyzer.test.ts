import { type CharacterCard, type ChatMessage, createScopedVariables } from "@pi-sillytavern/core";
import { describe, expect, it } from "vitest";
import { PromptCacheAnalyzer, PromptCompiler } from "../src/index.ts";

function makeCharacter(systemPrompt = "You are Aria, an alchemist."): CharacterCard {
	return {
		id: "char-aria",
		spec: "chara_card_v3",
		specVersion: "3.0",
		name: "Aria",
		description: "Master alchemist of the brass citadel. ".repeat(15),
		personality: "Methodical and witty.",
		scenario: "Inside the alembic workshop.",
		firstMes: "Welcome.",
		mesExample: "",
		creatorNotes: "",
		systemPrompt,
		postHistoryInstructions: "Stay concise.",
		alternateGreetings: [],
		tags: [],
		creator: "tester",
		characterVersion: "1.0",
		extensions: {},
	};
}

function makeMsg(id: string, role: ChatMessage["role"], content: string): ChatMessage {
	return {
		id,
		role,
		content,
		swipes: [{ id: `${id}-0`, content, createdAt: 1 }],
		swipeId: 0,
		createdAt: 1,
	};
}

describe("PromptCacheAnalyzer", () => {
	const compiler = new PromptCompiler();
	const analyzer = new PromptCacheAnalyzer();

	it("reports Tier 0 & Tier 1 preservation and high hit ratio when only Tier 2 changes", () => {
		const character = makeCharacter();
		const history: ChatMessage[] = [
			makeMsg("m1", "user", "Let's brew a potion of clarity."),
			makeMsg("m2", "assistant", "Hand me the silverleaf essence and distilled rainwater."),
		];

		const prev = compiler.compile({
			character,
			history,
			variables: createScopedVariables({ chat: { step: 1 } }),
			userInput: "Here is the silverleaf.",
		});

		const curr = compiler.compile({
			character,
			history,
			variables: createScopedVariables({ chat: { step: 2 } }),
			userInput: "Now add three drops of amber oil.",
		});

		const report = analyzer.compare(prev, curr);
		expect(report.tier0Preserved).toBe(true);
		expect(report.tier1PrefixPreserved).toBe(true);
		expect(report.divergenceTier).toBe(2);
		expect(report.firstDivergenceByte).not.toBeNull();
		expect(report.expectedPrefixHitRatio).toBeGreaterThan(0.7);
		expect(report.warnings).toHaveLength(0);
	});

	it("detects Tier 0 static prefix invalidation and emits a warning", () => {
		const history: ChatMessage[] = [makeMsg("m1", "user", "Hi")];

		const prev = compiler.compile({
			character: makeCharacter("System prompt v1"),
			history,
		});
		const curr = compiler.compile({
			character: makeCharacter("System prompt v2 (mutated!)"),
			history,
		});

		const report = analyzer.compare(prev, curr);
		expect(report.tier0Preserved).toBe(false);
		expect(report.tier1PrefixPreserved).toBe(false);
		expect(report.divergenceTier).toBe(0);
		expect(report.warnings.some((w) => w.includes("Tier 0 static prefix changed"))).toBe(true);
	});

	it("detects retroactive Tier 1 history mutation and emits a warning", () => {
		const character = makeCharacter();
		const prev = compiler.compile({
			character,
			history: [makeMsg("m1", "user", "Original turn 1"), makeMsg("m2", "assistant", "Original reply 1")],
		});
		const curr = compiler.compile({
			character,
			history: [makeMsg("m1", "user", "Retroactively edited turn 1!"), makeMsg("m2", "assistant", "Original reply 1")],
		});

		const report = analyzer.compare(prev, curr);
		expect(report.tier0Preserved).toBe(true);
		expect(report.tier1PrefixPreserved).toBe(false);
		expect(report.divergenceTier).toBe(1);
		expect(report.warnings.some((w) => w.includes("retroactively modified"))).toBe(true);
	});

	it("reports when a depth injection shifts the cacheable prefix boundary earlier into Tier 1 history", () => {
		const baseChar = makeCharacter();
		const history: ChatMessage[] = [
			makeMsg("m1", "user", "Turn 1"),
			makeMsg("m2", "assistant", "Reply 1"),
			makeMsg("m3", "user", "Turn 2"),
			makeMsg("m4", "assistant", "Reply 2"),
		];

		const prev = compiler.compile({
			character: baseChar,
			history,
			userInput: "Turn 3",
		});

		const withDepthChar: CharacterCard = {
			...baseChar,
			extensions: {
				depth_prompt: {
					prompt: "Spliced depth prompt",
					depth: 3,
					role: "system",
				},
			},
		};
		const curr = compiler.compile({
			character: withDepthChar,
			history,
			userInput: "Turn 3",
		});

		expect(curr.stablePrefixEndIndex).toBeLessThan(prev.stablePrefixEndIndex);
		const report = analyzer.compare(prev, curr);
		expect(report.tier0Preserved).toBe(true);
		expect(report.tier1PrefixPreserved).toBe(false);
		expect(report.firstDivergenceMessageIndex).toBe(curr.stablePrefixEndIndex);
		expect(report.warnings.some((w) => w.includes("Depth injection shifted the cacheable prefix boundary"))).toBe(true);
	});
});
