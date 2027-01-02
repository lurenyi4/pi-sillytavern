import type { CharacterCard, ChatMessage, Preset } from "@pi-sillytavern/core";
import { describe, expect, it } from "vitest";
import { computeDeepSeekCacheStats, PromptCompiler } from "../src/index.ts";

function makeCard(): CharacterCard {
	return {
		id: "card-wave3",
		spec: "chara_card_v3",
		specVersion: "3.0",
		name: "Aria",
		description: "A calm archivist.",
		personality: "Observant",
		scenario: "Library",
		firstMes: "Welcome.",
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

function makeMessage(id: string, role: "user" | "assistant", content: string): ChatMessage {
	return {
		id,
		role,
		content,
		swipes: [{ id: `${id}-s0`, content, createdAt: 1 }],
		swipeId: 0,
		createdAt: 1,
	};
}

describe("Wave 3 P1: PromptCompiler ordering, depth-first tier resolution, and DeepSeek cache stats", () => {
	it("P1-1: preserves author order for non-trailing Tier 2 assistant blocks and only treats trailing assistant blocks as prefill", () => {
		const compiler = new PromptCompiler();
		const preset: Preset = {
			id: "preset-order",
			name: "Post-History Order Test",
			promptBlocks: [
				{
					identifier: "asst-first",
					name: "Assistant A",
					role: "assistant",
					content: "A",
					enabled: true,
					tier: 2,
				},
				{
					identifier: "user-mid",
					name: "User U",
					role: "user",
					content: "U",
					enabled: true,
					tier: 2,
				},
				{
					identifier: "asst-prefill",
					name: "Assistant PREFILL",
					role: "assistant",
					content: "PREFILL",
					enabled: true,
					tier: 2,
				},
			],
		};

		const compiled = compiler.compile({
			character: makeCard(),
			preset,
			history: [makeMessage("m1", "user", "Hello"), makeMessage("m2", "assistant", "Hi there")],
			userInput: "Next turn",
			steeringInstruction: "Keep it brief",
		});

		const tail = compiled.allMessages
			.filter((m) => m.tier === 2)
			.map((m) => `${m.role}:${m.content.replace("[User Steering Instruction]\n", "STEERING:")}`);

		const idxA = tail.indexOf("assistant:A");
		const idxU = tail.indexOf("user:U");
		const idxSteering = tail.indexOf("system:STEERING:Keep it brief");
		const idxPrefill = tail.indexOf("assistant:PREFILL");

		expect(idxA).toBeGreaterThan(-1);
		expect(idxU).toBeGreaterThan(idxA);
		expect(idxSteering).toBeGreaterThan(idxU);
		expect(idxPrefill).toBeGreaterThan(idxSteering);
	});

	it("P1-2: depth-splices native preset block with injectionPosition: 1, injectionDepth: 1 even when optional tier is omitted", () => {
		const compiler = new PromptCompiler();
		const preset: Preset = {
			id: "preset-depth-no-tier",
			name: "Depth Without Tier",
			promptBlocks: [
				{
					identifier: "depth-inject",
					name: "Depth Inject",
					role: "system",
					content: "INJECT_AT_DEPTH_1",
					enabled: true,
					injectionPosition: 1,
					injectionDepth: 1,
				},
			],
		};

		const compiled = compiler.compile({
			character: makeCard(),
			preset,
			history: [makeMessage("m1", "user", "Turn 1 user"), makeMessage("m2", "assistant", "Turn 1 assistant")],
			userInput: "Turn 2 user",
		});

		expect(compiled.tier0.blocks.some((b) => b.content.includes("INJECT_AT_DEPTH_1"))).toBe(false);
		expect(compiled.tier2.blocks.some((b) => b.content.includes("INJECT_AT_DEPTH_1"))).toBe(true);

		const contents = compiled.allMessages.map((m) => m.content);
		const idxAsst1 = contents.indexOf("Turn 1 assistant");
		const idxInject = contents.indexOf("INJECT_AT_DEPTH_1");
		const idxUser2 = contents.indexOf("Turn 2 user");

		expect(idxInject).toBeGreaterThan(idxAsst1);
		expect(idxInject).toBeLessThan(idxUser2);
	});

	it("P1-7A: computeDeepSeekCacheStats returns undefined (never 0) when cache-read fields are omitted, while preserving explicit 0", () => {
		const omitted = computeDeepSeekCacheStats({
			prompt_tokens: 500,
			completion_tokens: 50,
			total_tokens: 550,
		});
		expect(omitted.promptTokens).toBe(500);
		expect(omitted.cacheHitTokens).toBeUndefined();
		expect(omitted.hitRate).toBeUndefined();

		const explicitZero = computeDeepSeekCacheStats({
			prompt_tokens: 500,
			prompt_cache_hit_tokens: 0,
			prompt_cache_miss_tokens: 500,
		});
		expect(explicitZero.cacheHitTokens).toBe(0);
		expect(explicitZero.hitRate).toBe(0);

		const explicitHit = computeDeepSeekCacheStats({
			prompt_tokens: 500,
			prompt_tokens_details: { cached_tokens: 250 },
		});
		expect(explicitHit.cacheHitTokens).toBe(250);
		expect(explicitHit.hitRate).toBe(0.5);
	});
});
