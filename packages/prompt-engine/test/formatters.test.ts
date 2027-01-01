import { type CharacterCard, type ChatMessage, createScopedVariables } from "@pi-sillytavern/core";
import { describe, expect, it } from "vitest";
import {
	computeDeepSeekCacheStats,
	computeGeminiCacheStats,
	formatForDeepSeek,
	formatForGemini,
	PromptCompiler,
} from "../src/index.ts";

function makeCharacter(): CharacterCard {
	return {
		id: "char-1",
		spec: "chara_card_v3",
		specVersion: "3.0",
		name: "Nova",
		description: "A stellar cartographer.",
		personality: "Warm and precise.",
		scenario: "Aboard an orbital observatory.",
		firstMes: "Welcome aboard.",
		mesExample: "",
		creatorNotes: "",
		systemPrompt: "Roleplay as Nova.",
		postHistoryInstructions: "Respond naturally.",
		alternateGreetings: [],
		tags: [],
		creator: "tester",
		characterVersion: "1.0",
		extensions: {},
	};
}

function makeMessage(id: string, role: ChatMessage["role"], content: string): ChatMessage {
	return {
		id,
		role,
		content,
		swipes: [{ id: `${id}-0`, content, createdAt: 1 }],
		swipeId: 0,
		createdAt: 1,
	};
}

describe("Gemini Formatter", () => {
	const compiler = new PromptCompiler();

	it("separates systemInstruction, enforces strict user/model alternation, and reuses exact explicit cache key", () => {
		const character = makeCharacter();
		const history: ChatMessage[] = [
			makeMessage("m1", "user", "First user line"),
			makeMessage("m2", "user", "Second consecutive user line"),
			makeMessage("m3", "assistant", "Model reply"),
		];

		const compiled1 = compiler.compile({
			character,
			history,
			userInput: "Turn A question",
			variables: createScopedVariables({ chat: { step: 1 } }),
		});
		const compiled2 = compiler.compile({
			character,
			history,
			userInput: "Turn B completely different question",
			variables: createScopedVariables({ chat: { step: 2 } }),
		});

		const g1 = formatForGemini(compiled1, { explicitCacheMinTokens: 10 });
		const g2 = formatForGemini(compiled2, { explicitCacheMinTokens: 10 });

		// System instruction cleanly separated
		expect(g1.systemInstruction).toBeDefined();
		expect(g1.systemInstruction?.parts[0].text).toContain("Roleplay as Nova.");

		// Strict alternation in full contents
		for (let i = 1; i < g1.contents.length; i++) {
			expect(g1.contents[i].role).not.toBe(g1.contents[i - 1].role);
		}

		// Exact cacheablePrefix hash reuse across different Tier 2 tails
		expect(g1.cacheablePrefix.prefixHash).toBe(g2.cacheablePrefix.prefixHash);
		expect(g1.cacheablePrefix.eligibleForExplicitCache).toBe(true);
		expect(g1.suffixContents).not.toEqual(g2.suffixContents);
	});

	it("computes Gemini cache hit rate accurately", () => {
		const stats = computeGeminiCacheStats({
			promptTokenCount: 10000,
			cachedContentTokenCount: 8500,
			candidatesTokenCount: 250,
		});
		expect(stats.cachedContentTokenCount).toBe(8500);
		expect(stats.uncachedPromptTokenCount).toBe(1500);
		expect(stats.hitRate).toBeCloseTo(0.85, 5);
	});
});

describe("DeepSeek Formatter", () => {
	const compiler = new PromptCompiler();

	it("enforces byte-identical prefix serialization and strips reasoning tags from assistant history", () => {
		const character = makeCharacter();
		const history: ChatMessage[] = [
			makeMessage("m1", "user", "Chart the nebula."),
			makeMessage("m2", "assistant", "<think>Let me calculate coordinates...</think>Coordinates locked."),
		];

		const compiled1 = compiler.compile({
			character,
			history,
			userInput: "Engage thrusters.",
			variables: createScopedVariables({ chat: { fuel: 95 } }),
		});
		const compiled2 = compiler.compile({
			character,
			history,
			userInput: "Scan for anomalies.",
			variables: createScopedVariables({ chat: { fuel: 80 } }),
		});

		const ds1 = formatForDeepSeek(compiled1);
		const ds2 = formatForDeepSeek(compiled2);

		// Byte-identical prefix JSON & hash
		expect(ds1.stablePrefixJson).toBe(ds2.stablePrefixJson);
		expect(ds1.stablePrefixHash).toBe(ds2.stablePrefixHash);
		expect(ds1.stablePrefixMessageCount).toBe(ds2.stablePrefixMessageCount);

		// Reasoning stripped from assistant history
		const assistantMsg = ds1.messages.find((m) => m.role === "assistant");
		expect(assistantMsg?.content).toBe("Coordinates locked.");
		expect(assistantMsg?.content).not.toContain("<think>");
	});

	it("parses both DeepSeek and OpenAI cache hit token formats", () => {
		const dsStats = computeDeepSeekCacheStats({
			prompt_tokens: 5000,
			prompt_cache_hit_tokens: 4500,
			prompt_cache_miss_tokens: 500,
		});
		expect(dsStats.cacheHitTokens).toBe(4500);
		expect(dsStats.cacheMissTokens).toBe(500);
		expect(dsStats.hitRate).toBeCloseTo(0.9, 5);

		const openaiStats = computeDeepSeekCacheStats({
			prompt_tokens: 4000,
			prompt_tokens_details: { cached_tokens: 3000 },
		});
		expect(openaiStats.cacheHitTokens).toBe(3000);
		expect(openaiStats.cacheMissTokens).toBe(1000);
		expect(openaiStats.hitRate).toBeCloseTo(0.75, 5);
	});

	it("preserves depth: 4 and depth: 2 spliced positions before userInput and retry.steering in both Gemini and DeepSeek", () => {
		const character: CharacterCard = {
			...makeCharacter(),
			extensions: {
				depth_prompt: {
					prompt: "CHAR_DEPTH_4_PROMPT",
					depth: 4,
					role: "system",
				},
			},
			characterBook: {
				id: "depth-book",
				name: "Depth Book",
				entries: [
					{
						uid: "d2",
						keys: ["beacon"],
						secondaryKeys: [],
						comment: "Depth 2 entry",
						content: "LORE_DEPTH_2_ENTRY",
						constant: false,
						selective: false,
						insertionOrder: 10,
						enabled: true,
						position: "at_depth",
						depth: 2,
						role: "system",
					},
				],
			},
		};

		const history: ChatMessage[] = [
			makeMessage("m1", "user", "Turn 1 user"),
			makeMessage("m2", "assistant", "Turn 1 assistant"),
			makeMessage("m3", "user", "Turn 2 user"),
			makeMessage("m4", "assistant", "Turn 2 assistant"),
			makeMessage("m5", "user", "Turn 3 user"),
			makeMessage("m6", "assistant", "Turn 3 assistant"),
		];

		const compiled = compiler.compile({
			character,
			history,
			userInput: "Activate the beacon now.",
			steeringInstruction: "Keep it dramatic.",
		});

		// History has 6 messages + 1 userInput = 7 chat messages.
		// depth 4 -> before index 3 of chat (Turn 2 assistant), depth 2 -> before index 5 of chat (Turn 3 assistant).
		const ds = formatForDeepSeek(compiled);
		const dsTexts = ds.messages.map((m) => m.content);
		const idxDepth4 = dsTexts.findIndex((c) => c.includes("CHAR_DEPTH_4_PROMPT"));
		const idxDepth2 = dsTexts.findIndex((c) => c.includes("LORE_DEPTH_2_ENTRY"));
		const idxTurn2User = dsTexts.findIndex((c) => c === "Turn 2 user");
		const idxTurn2Asst = dsTexts.findIndex((c) => c === "Turn 2 assistant");
		const idxTurn3User = dsTexts.findIndex((c) => c === "Turn 3 user");
		const idxTurn3Asst = dsTexts.findIndex((c) => c === "Turn 3 assistant");
		const idxUserInput = dsTexts.findIndex((c) => c === "Activate the beacon now.");
		const idxSteering = dsTexts.findIndex((c) => c.includes("Keep it dramatic."));

		expect(idxTurn2User).toBeLessThan(idxDepth4);
		expect(idxDepth4).toBeLessThan(idxTurn2Asst);
		expect(idxTurn3User).toBeLessThan(idxDepth2);
		expect(idxDepth2).toBeLessThan(idxTurn3Asst);
		expect(idxDepth2).toBeLessThan(idxUserInput);
		expect(idxUserInput).toBeLessThan(idxSteering);
		// Stable prefix stops right before the first spliced Tier 2 block (CHAR_DEPTH_4_PROMPT)
		expect(ds.stablePrefixMessageCount).toBe(idxDepth4);

		// Gemini wire order & cacheablePrefix + suffixContents equivalence
		const gem = formatForGemini(compiled);
		const gemAllParts = gem.contents.flatMap((c) => c.parts.map((p) => p.text));
		const gDepth4 = gemAllParts.findIndex((t) => t.includes("CHAR_DEPTH_4_PROMPT"));
		const gDepth2 = gemAllParts.findIndex((t) => t.includes("LORE_DEPTH_2_ENTRY"));
		const gTurn2Asst = gemAllParts.findIndex((t) => t === "Turn 2 assistant");
		const gTurn3Asst = gemAllParts.findIndex((t) => t === "Turn 3 assistant");
		const gUserInput = gemAllParts.findIndex((t) => t === "Activate the beacon now.");
		const gSteering = gemAllParts.findIndex((t) => t.includes("Keep it dramatic."));

		expect(gDepth4).toBeGreaterThan(-1);
		expect(gDepth4).toBeLessThan(gTurn2Asst);
		expect(gDepth2).toBeLessThan(gTurn3Asst);
		expect(gDepth2).toBeLessThan(gUserInput);
		expect(gUserInput).toBeLessThan(gSteering);

		// Strict user/model alternation in contents, cacheablePrefix.contents, and suffixContents
		for (const seq of [gem.contents, gem.cacheablePrefix.contents, gem.suffixContents]) {
			for (let i = 1; i < seq.length; i++) {
				expect(seq[i].role).not.toBe(seq[i - 1].role);
			}
		}

		// Merging cacheablePrefix.contents + suffixContents reproduces gem.contents identically
		const reconstructed = gem.cacheablePrefix.contents.map((c) => ({ role: c.role, parts: [...c.parts] }));
		for (const item of gem.suffixContents) {
			const last = reconstructed[reconstructed.length - 1];
			if (last && last.role === item.role) {
				last.parts = [...last.parts, ...item.parts];
			} else {
				reconstructed.push({ role: item.role, parts: [...item.parts] });
			}
		}
		expect(reconstructed).toEqual(gem.contents);
	});
});
