import { FauxProvider } from "@pi-sillytavern/ai-bridge";
import type { CharacterCard, ChatMessage } from "@pi-sillytavern/core";
import { describe, expect, it } from "vitest";
import {
	buildCacheTurnSnapshot,
	classifyCacheMiss,
	estimateMessagesTokens,
	PromptCompiler,
	SessionCacheDiagnosticsTracker,
} from "../src/index.ts";

function makeCard(): CharacterCard {
	return {
		id: "char-diag",
		spec: "chara_card_v3",
		specVersion: "3.0",
		name: "Aria",
		description: "An archivist with a long static description for cache testing.",
		personality: "Calm and precise.",
		scenario: "Orbital library.",
		firstMes: "Welcome.",
		mesExample: "",
		systemPrompt: "Always stay in character.",
		postHistoryInstructions: "",
		alternateGreetings: [],
		tags: [],
		creator: "test",
		creatorNotes: "",
		characterVersion: "1.0",
		extensions: {},
	};
}

function makeHistory(count: number): ChatMessage[] {
	const msgs: ChatMessage[] = [];
	for (let i = 0; i < count; i++) {
		const role = i % 2 === 0 ? "user" : "assistant";
		const content = `Message ${i + 1}: ${"long conversation context ".repeat(15)}`;
		msgs.push({
			id: `msg-${i + 1}`,
			role,
			content,
			swipes: [{ id: `sw-${i + 1}`, content, createdAt: 1000 + i }],
			swipeId: 0,
			createdAt: 1000 + i,
		});
	}
	return msgs;
}

describe("Wave 2 Cache Diagnostics (#7, #8, #9)", () => {
	it("[#7] scopes Anthropic stablePrefixTokens to Tier 0 system blocks unless hasMessageBreakpoints is true, and hashes Tier 0 role", () => {
		const compiler = new PromptCompiler();
		const compiled = compiler.compile({
			character: makeCard(),
			history: makeHistory(8),
			userInput: "Next question",
		});

		const tier0SystemTokens = estimateMessagesTokens(compiled.tier0.blocks.filter((b) => b.role === "system"));
		expect(compiled.cacheablePrefixTokens).toBeGreaterThan(tier0SystemTokens);

		const anthropicSystemOnly = buildCacheTurnSnapshot({
			turnIndex: 1,
			requestSentAtMs: 1000,
			provider: "anthropic",
			model: "claude-sonnet-4-20250514",
			compiledPrompt: compiled,
			providerUsageReported: true,
			cacheReadTokens: 0,
		});
		expect(anthropicSystemOnly.stablePrefixTokens).toBe(tier0SystemTokens);

		const anthropicWithMsgBreakpoints = buildCacheTurnSnapshot({
			turnIndex: 1,
			requestSentAtMs: 1000,
			provider: "anthropic",
			model: "claude-sonnet-4-20250514",
			compiledPrompt: compiled,
			hasMessageBreakpoints: true,
			providerUsageReported: true,
			cacheReadTokens: 0,
		});
		expect(anthropicWithMsgBreakpoints.stablePrefixTokens).toBe(compiled.cacheablePrefixTokens);

		// Flipping a Tier 0 block's role with identical content must alter all Tier 0 hashes
		const flippedCompiled = {
			...compiled,
			tier0: {
				...compiled.tier0,
				blocks: compiled.tier0.blocks.map((b, idx) => (idx === 0 ? { ...b, role: "user" as const } : b)),
			},
		};
		const snapA = buildCacheTurnSnapshot({
			turnIndex: 1,
			requestSentAtMs: 1000,
			provider: "deepseek",
			model: "deepseek-chat",
			compiledPrompt: compiled,
			providerUsageReported: true,
			cacheReadTokens: 0,
		});
		const snapB = buildCacheTurnSnapshot({
			turnIndex: 2,
			requestSentAtMs: 2000,
			provider: "deepseek",
			model: "deepseek-chat",
			compiledPrompt: flippedCompiled,
			providerUsageReported: true,
			cacheReadTokens: 0,
		});
		expect(snapB.systemRawHash).not.toBe(snapA.systemRawHash);
		expect(snapB.systemWhitespaceNormalizedHash).not.toBe(snapA.systemWhitespaceNormalizedHash);
		expect(snapB.systemSectionHashes[0]).not.toBe(snapA.systemSectionHashes[0]);

		const diag = classifyCacheMiss(snapA, snapB);
		expect(diag.primary).toBe("SYSTEM_EDIT");
	});

	it("[#8] excludes UNCLASSIFIED and UNSUPPORTED_PROVIDER from missTurns/topMissCauses and marks Faux telemetry simulated", async () => {
		const tracker = new SessionCacheDiagnosticsTracker();

		// Turn 1: UNCLASSIFIED (provider omitted usage)
		const t1 = tracker.recordTurn({
			requestSentAtMs: 1000,
			provider: "deepseek",
			model: "deepseek-chat",
			rawSystemText: "System prompt",
			providerUsageReported: false,
		});
		expect(t1.diagnosis.primary).toBe("UNCLASSIFIED");

		// Turn 2: UNSUPPORTED_PROVIDER (custom endpoint without cache-read reporting)
		const t2 = tracker.recordTurn({
			requestSentAtMs: 2000,
			provider: "ollama-local",
			model: "llama3",
			endpoint: "http://127.0.0.1:11434/v1",
			rawSystemText: "System prompt",
			providerUsageReported: true,
			cacheReadTokens: undefined,
		});
		expect(t2.diagnosis.primary).toBe("UNSUPPORTED_PROVIDER");

		const summary = tracker.getSummary();
		expect(summary.totalTurns).toBe(2);
		expect(summary.missTurns).toBe(0);
		expect(summary.topMissCauses).toEqual([]);
		expect(summary.causeBreakdown.UNCLASSIFIED).toBe(1);
		expect(summary.causeBreakdown.UNSUPPORTED_PROVIDER).toBe(1);

		// FauxProvider usage and tracker summary must be marked simulated
		const compiler = new PromptCompiler();
		const compiled = compiler.compile({ character: makeCard(), history: [], userInput: "Hi" });
		const faux = new FauxProvider({ responses: [{ content: "Hello" }] });
		const res = await faux.complete({ compiledPrompt: compiled, model: "faux-v1" });
		expect(res.usage.simulated).toBe(true);

		const fauxTracker = new SessionCacheDiagnosticsTracker();
		const fauxRec = fauxTracker.recordTurn({
			requestSentAtMs: 3000,
			provider: "faux",
			model: "faux-v1",
			compiledPrompt: compiled,
			providerUsageReported: true,
			telemetrySimulated: res.usage.simulated,
			cacheReadTokens: res.usage.cacheReadTokens,
		});
		expect(fauxRec.snapshot.telemetrySimulated).toBe(true);
		expect(fauxRec.diagnosis.telemetrySimulated).toBe(true);
		expect(fauxTracker.getSummary().telemetrySimulated).toBe(true);
		expect(fauxTracker.getSummary().simulatedTurns).toBe(1);
	});

	it("[#9] strips per-message hash/ID arrays from historical snapshots and bounds history length", () => {
		const compiler = new PromptCompiler();
		const tracker = new SessionCacheDiagnosticsTracker({ maxHistory: 5 });

		for (let t = 1; t <= 12; t++) {
			const compiled = compiler.compile({
				character: makeCard(),
				history: makeHistory(t * 2),
				userInput: `Turn ${t}`,
			});
			tracker.recordTurn({
				requestSentAtMs: t * 1000,
				provider: "deepseek",
				model: "deepseek-chat",
				compiledPrompt: compiled,
				providerUsageReported: true,
				cacheReadTokens: t > 1 ? compiled.cacheablePrefixTokens : 0,
				totalInputTokens: compiled.totalEstimatedTokens,
			});
		}

		const history = tracker.getHistory();
		expect(history).toHaveLength(5);
		expect(tracker.getSummary().totalTurns).toBe(12);
		expect(tracker.getSummary().hitTurns).toBe(11);

		// All historical snapshots except the latest have stripped per-message arrays
		for (let i = 0; i < history.length - 1; i++) {
			expect(history[i].snapshot.historyMessageHashes).toEqual([]);
			expect(history[i].snapshot.historyMessageIds).toEqual([]);
			expect(history[i].snapshot.historyPrefixHash).toBeTruthy();
		}
		// Latest snapshot retains full per-message arrays for next-turn diffing
		const latest = history[history.length - 1].snapshot;
		expect(latest.historyMessageHashes.length).toBe(24);
		expect(latest.historyMessageIds.length).toBe(24);
	});
});
