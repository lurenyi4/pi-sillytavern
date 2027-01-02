import { describe, expect, it } from "vitest";
import {
	ALL_CACHE_MISS_CAUSES,
	buildCacheTurnSnapshot,
	type CacheMissCause,
	classifyCacheMiss,
	resolveProviderCacheProfile,
	SessionCacheDiagnosticsTracker,
} from "../src/index.ts";

const LARGE_SYSTEM = "You are Aria, an archival assistant. ".repeat(140); // ~1400 tokens

function makeBaseInput(overrides: Partial<Parameters<typeof buildCacheTurnSnapshot>[0]> = {}) {
	return {
		turnIndex: 1,
		requestSentAtMs: 1_700_000_000_000,
		provider: "openai",
		model: "gpt-4o",
		rawSystemText: LARGE_SYSTEM,
		historyMessages: [
			{ role: "user", content: "Hello Aria", messageId: "m1" },
			{ role: "assistant", content: "Hello! Ready to help.", messageId: "m2" },
		],
		cacheEnabled: true,
		providerUsageReported: true,
		cacheReadTokens: 0,
		totalInputTokens: 1500,
		cacheHitRate: 0,
		...overrides,
	};
}

describe("19-cause prefix cache miss classifier", () => {
	it("classifies FIRST_TURN on turn 1 and CACHE_HIT on turn 2 with stable prefix", () => {
		const tracker = new SessionCacheDiagnosticsTracker();
		const t1 = tracker.recordTurn(makeBaseInput({ requestSentAtMs: 10_000, cacheReadTokens: 0 }));
		expect(t1.diagnosis.primary).toBe("FIRST_TURN");
		expect(t1.diagnosis.isHit).toBe(false);

		const t2 = tracker.recordTurn(
			makeBaseInput({
				requestSentAtMs: 20_000,
				historyMessages: [
					{ role: "user", content: "Hello Aria", messageId: "m1" },
					{ role: "assistant", content: "Hello! Ready to help.", messageId: "m2" },
					{ role: "user", content: "Tell me more", messageId: "m3" },
				],
				cacheReadTokens: 1400,
				totalInputTokens: 1520,
				cacheHitRate: 1400 / 1520,
			}),
		);
		expect(t2.diagnosis.primary).toBe("CACHE_HIT");
		expect(t2.diagnosis.isHit).toBe(true);
		expect(t2.diagnosis.estimatedWastedTokens).toBe(0);
	});

	it("respects provider prefix evaluation order (Anthropic tools->system->messages vs OpenAI system->tools->messages)", () => {
		const toolA = { name: "search", description: "Search docs", parameters: { a: 1, b: 2 } };
		const toolAReserialized = { parameters: { b: 2, a: 1 }, description: "Search docs", name: "search" };

		// Anthropic: tools come BEFORE system -> primary should be TOOL_RESERIALIZE, secondary SYSTEM_EDIT
		const anthPrev = buildCacheTurnSnapshot(
			makeBaseInput({
				provider: "anthropic",
				model: "claude-sonnet-4-5",
				tools: [toolA],
				breakpointValid: true,
			}),
		);
		const anthCurr = buildCacheTurnSnapshot(
			makeBaseInput({
				turnIndex: 2,
				requestSentAtMs: anthPrev.requestSentAtMs + 5_000,
				provider: "anthropic",
				model: "claude-sonnet-4-5",
				tools: [toolAReserialized],
				rawSystemText: `${LARGE_SYSTEM}\nExtra permanent rule.`,
				breakpointValid: true,
				cacheReadTokens: 0,
			}),
		);
		const anthDiag = classifyCacheMiss(anthPrev, anthCurr);
		expect(anthDiag.providerPrefixOrder).toEqual(["tools", "system", "messages"]);
		expect(anthDiag.primary).toBe("TOOL_RESERIALIZE");
		expect(anthDiag.secondary).toContain("SYSTEM_EDIT");
		expect(anthDiag.divergentSegment).toBe("tools");

		// OpenAI: system comes BEFORE tools -> primary should be SYSTEM_EDIT, secondary TOOL_RESERIALIZE
		const oaiPrev = buildCacheTurnSnapshot(makeBaseInput({ tools: [toolA] }));
		const oaiCurr = buildCacheTurnSnapshot(
			makeBaseInput({
				turnIndex: 2,
				requestSentAtMs: oaiPrev.requestSentAtMs + 5_000,
				tools: [toolAReserialized],
				rawSystemText: `${LARGE_SYSTEM}\nExtra permanent rule.`,
				cacheReadTokens: 0,
			}),
		);
		const oaiDiag = classifyCacheMiss(oaiPrev, oaiCurr);
		expect(oaiDiag.providerPrefixOrder).toEqual(["system", "tools", "messages"]);
		expect(oaiDiag.primary).toBe("SYSTEM_EDIT");
		expect(oaiDiag.secondary).toContain("TOOL_RESERIALIZE");
		expect(oaiDiag.divergentSegment).toBe("system");
	});

	it("measures TTL_EXPIRED strictly from requestSentAtMs (not response completion time)", () => {
		// Suppose Turn 1 was sent at t=0, took 250s to complete (finished at t=250s),
		// and Turn 2 was sent 60s later at t=310s. Elapsed from send time = 310s > 300s TTL!
		const prev = buildCacheTurnSnapshot(makeBaseInput({ requestSentAtMs: 0, ttlSeconds: 300 }));
		const curr = buildCacheTurnSnapshot(
			makeBaseInput({
				turnIndex: 2,
				requestSentAtMs: 310_000,
				ttlSeconds: 300,
				cacheReadTokens: 0,
			}),
		);
		const diag = classifyCacheMiss(prev, curr);
		expect(diag.primary).toBe("TTL_EXPIRED");
		expect(diag.elapsedSincePrevSendMs).toBe(310_000);
	});

	it("accounts for provider block-rounding slack in BELOW_MIN_PREFIX vs PROVIDER_EVICTION", () => {
		// OpenAI minPrefixTokens = 1024, blockRoundingSlack = 128 -> effectiveMinWithSlack = 1152.
		// A ~1080-token prefix (between 1024 and 1152) with 0 hit -> BELOW_MIN_PREFIX (NOT PROVIDER_EVICTION).
		const borderlineSystem = "word ".repeat(860); // ~1075 tokens
		const prevSmall = buildCacheTurnSnapshot(makeBaseInput({ rawSystemText: borderlineSystem, historyMessages: [] }));
		expect(prevSmall.stablePrefixTokens).toBeGreaterThanOrEqual(1024);
		expect(prevSmall.stablePrefixTokens).toBeLessThan(1024 + 128);
		const currSmall = buildCacheTurnSnapshot(
			makeBaseInput({
				turnIndex: 2,
				requestSentAtMs: prevSmall.requestSentAtMs + 5_000,
				rawSystemText: borderlineSystem,
				historyMessages: [],
				cacheReadTokens: 0,
			}),
		);
		expect(classifyCacheMiss(prevSmall, currSmall).primary).toBe("BELOW_MIN_PREFIX");

		// A ~1400-token prefix (>= 1152) with 0 hit and everything else matching -> PROVIDER_EVICTION.
		const prevLarge = buildCacheTurnSnapshot(makeBaseInput());
		const currLarge = buildCacheTurnSnapshot(
			makeBaseInput({
				turnIndex: 2,
				requestSentAtMs: prevLarge.requestSentAtMs + 5_000,
				cacheReadTokens: 0,
			}),
		);
		expect(classifyCacheMiss(prevLarge, currLarge).primary).toBe("PROVIDER_EVICTION");
	});

	it("enforces Gemini explicit vs implicit guardrails without false BREAKPOINT_MISPLACED or CACHING_DISABLED", () => {
		const geminiProfile = resolveProviderCacheProfile({
			provider: "gemini",
			model: "gemini-2.5-flash",
			explicitCacheUsed: false,
		});
		expect(geminiProfile.requiresExplicitBreakpoints).toBe(false);
		expect(geminiProfile.supportsImplicitFallback).toBe(true);

		// When explicit cachedContent is disabled (cacheEnabled: false), Turn 1 is FIRST_TURN (NOT CACHING_DISABLED),
		// an implicit cache hit STILL classifies as CACHE_HIT, a system edit classifies as SYSTEM_EDIT, and a partial
		// hit with a prefix regression classifies as the regression cause (not CACHE_HIT).
		const prev = buildCacheTurnSnapshot(
			makeBaseInput({
				provider: "gemini",
				model: "gemini-2.5-flash",
				cacheEnabled: false,
				explicitCacheUsed: false,
				cacheReadTokens: 0,
			}),
		);
		expect(classifyCacheMiss(undefined, prev).primary).toBe("FIRST_TURN");

		const curr = buildCacheTurnSnapshot(
			makeBaseInput({
				turnIndex: 2,
				requestSentAtMs: prev.requestSentAtMs + 10_000,
				provider: "gemini",
				model: "gemini-2.5-flash",
				cacheEnabled: false,
				explicitCacheUsed: false,
				cacheReadTokens: 1200,
				cacheHitRate: 0.8,
			}),
		);
		const diag = classifyCacheMiss(prev, curr);
		expect(diag.primary).toBe("CACHE_HIT");
		expect(diag.isHit).toBe(true);

		const editedZeroHit = buildCacheTurnSnapshot(
			makeBaseInput({
				turnIndex: 2,
				requestSentAtMs: prev.requestSentAtMs + 10_000,
				provider: "gemini",
				model: "gemini-2.5-flash",
				rawSystemText: `${LARGE_SYSTEM}\nChanged system rule.`,
				cacheEnabled: false,
				explicitCacheUsed: false,
				cacheReadTokens: 0,
			}),
		);
		expect(classifyCacheMiss(prev, editedZeroHit).primary).toBe("SYSTEM_EDIT");

		const editedPartialHit = buildCacheTurnSnapshot(
			makeBaseInput({
				turnIndex: 2,
				requestSentAtMs: prev.requestSentAtMs + 10_000,
				provider: "gemini",
				model: "gemini-2.5-flash",
				rawSystemText: `${LARGE_SYSTEM}\nChanged system rule.`,
				cacheEnabled: false,
				explicitCacheUsed: false,
				cacheReadTokens: 400,
				cacheHitRate: 400 / 1500,
			}),
		);
		expect(classifyCacheMiss(prev, editedPartialHit).primary).toBe("SYSTEM_EDIT");
		expect(classifyCacheMiss(prev, editedPartialHit).isHit).toBe(false);
	});

	it("classifies generic OpenAI-compatible endpoints (including provider='deepseek' with custom non-DeepSeek URL) as UNKNOWN_MINIMUM", () => {
		const customDeepSeekProfile = resolveProviderCacheProfile({
			provider: "deepseek",
			endpoint: "https://openrouter.ai/api/v1",
			model: "deepseek-chat",
		});
		expect(customDeepSeekProfile.family).toBe("openai-compatible");
		expect(customDeepSeekProfile.knownThresholds).toBe(false);
		expect(customDeepSeekProfile.minPrefixTokens).toBeNull();
		expect(customDeepSeekProfile.defaultTtlSeconds).toBeNull();

		const prev = buildCacheTurnSnapshot(
			makeBaseInput({
				provider: "my-vllm-proxy",
				endpoint: "https://vllm.example.com/v1",
				model: "qwen-2.5-72b",
				rawSystemText: "Short prompt",
				historyMessages: [],
			}),
		);
		const curr = buildCacheTurnSnapshot(
			makeBaseInput({
				turnIndex: 2,
				requestSentAtMs: prev.requestSentAtMs + 5_000,
				provider: "my-vllm-proxy",
				endpoint: "https://vllm.example.com/v1",
				model: "qwen-2.5-72b",
				rawSystemText: "Short prompt",
				historyMessages: [],
				cacheReadTokens: 0,
			}),
		);
		const diag = classifyCacheMiss(prev, curr);
		expect(diag.primary).toBe("UNKNOWN_MINIMUM");
		expect(diag.primary).not.toBe("BELOW_MIN_PREFIX");
		expect(diag.primary).not.toBe("PROVIDER_EVICTION");
	});

	it("covers every remaining cause in the 19-cause taxonomy", () => {
		const seen = new Set<CacheMissCause>([
			"CACHE_HIT",
			"FIRST_TURN",
			"TOOL_RESERIALIZE",
			"SYSTEM_EDIT",
			"TTL_EXPIRED",
			"BELOW_MIN_PREFIX",
			"PROVIDER_EVICTION",
			"UNKNOWN_MINIMUM",
		]);

		// VOLATILE_SYSTEM
		const volPrev = buildCacheTurnSnapshot(
			makeBaseInput({ rawSystemText: `${LARGE_SYSTEM} Timestamp: 2027-01-01T10:00:00Z` }),
		);
		const volCurr = buildCacheTurnSnapshot(
			makeBaseInput({
				turnIndex: 2,
				requestSentAtMs: volPrev.requestSentAtMs + 2000,
				rawSystemText: `${LARGE_SYSTEM} Timestamp: 2027-01-01T10:01:00Z`,
				cacheReadTokens: 0,
			}),
		);
		seen.add(classifyCacheMiss(volPrev, volCurr).primary);
		expect(classifyCacheMiss(volPrev, volCurr).primary).toBe("VOLATILE_SYSTEM");

		// TOOL_CHANGE
		const tcPrev = buildCacheTurnSnapshot(makeBaseInput({ tools: [{ name: "a", description: "v1" }] }));
		const tcCurr = buildCacheTurnSnapshot(
			makeBaseInput({
				turnIndex: 2,
				requestSentAtMs: tcPrev.requestSentAtMs + 2000,
				tools: [{ name: "a", description: "v2" }],
				cacheReadTokens: 0,
			}),
		);
		seen.add(classifyCacheMiss(tcPrev, tcCurr).primary);
		expect(classifyCacheMiss(tcPrev, tcCurr).primary).toBe("TOOL_CHANGE");

		// WHITESPACE_ONLY
		const wsPrev = buildCacheTurnSnapshot(makeBaseInput({ rawSystemText: `${LARGE_SYSTEM}\nLine one\nLine two` }));
		const wsCurr = buildCacheTurnSnapshot(
			makeBaseInput({
				turnIndex: 2,
				requestSentAtMs: wsPrev.requestSentAtMs + 2000,
				rawSystemText: `${LARGE_SYSTEM}\r\nLine one   \r\nLine two `,
				cacheReadTokens: 0,
			}),
		);
		seen.add(classifyCacheMiss(wsPrev, wsCurr).primary);
		expect(classifyCacheMiss(wsPrev, wsCurr).primary).toBe("WHITESPACE_ONLY");

		// HISTORY_MUTATION
		const hmPrev = buildCacheTurnSnapshot(makeBaseInput());
		const hmCurr = buildCacheTurnSnapshot(
			makeBaseInput({
				turnIndex: 2,
				requestSentAtMs: hmPrev.requestSentAtMs + 2000,
				historyMessages: [
					{ role: "user", content: "EDITED Hello Aria", messageId: "m1" },
					{ role: "assistant", content: "Hello! Ready to help.", messageId: "m2" },
				],
				cacheReadTokens: 0,
			}),
		);
		seen.add(classifyCacheMiss(hmPrev, hmCurr).primary);
		expect(classifyCacheMiss(hmPrev, hmCurr).primary).toBe("HISTORY_MUTATION");

		// COMPACTION_SHIFT
		const csPrev = buildCacheTurnSnapshot(makeBaseInput());
		const csCurr = {
			...buildCacheTurnSnapshot(
				makeBaseInput({ turnIndex: 2, requestSentAtMs: csPrev.requestSentAtMs + 2000, cacheReadTokens: 0 }),
			),
			compacted: true,
			checkpointIndex: 2,
		};
		seen.add(classifyCacheMiss(csPrev, csCurr).primary);
		expect(classifyCacheMiss(csPrev, csCurr).primary).toBe("COMPACTION_SHIFT");

		// PREFIX_REORDER
		const prPrev = buildCacheTurnSnapshot(
			makeBaseInput({ rawSystemText: undefined, systemSections: [LARGE_SYSTEM, "Section B"] }),
		);
		const prCurr = buildCacheTurnSnapshot(
			makeBaseInput({
				turnIndex: 2,
				requestSentAtMs: prPrev.requestSentAtMs + 2000,
				rawSystemText: undefined,
				systemSections: ["Section B", LARGE_SYSTEM],
				cacheReadTokens: 0,
			}),
		);
		seen.add(classifyCacheMiss(prPrev, prCurr).primary);
		expect(classifyCacheMiss(prPrev, prCurr).primary).toBe("PREFIX_REORDER");

		// BREAKPOINT_MISPLACED
		const bpPrev = buildCacheTurnSnapshot(
			makeBaseInput({ provider: "anthropic", model: "claude-sonnet-4-5", breakpointValid: true }),
		);
		const bpCurr = buildCacheTurnSnapshot(
			makeBaseInput({
				turnIndex: 2,
				requestSentAtMs: bpPrev.requestSentAtMs + 2000,
				provider: "anthropic",
				model: "claude-sonnet-4-5",
				breakpointValid: false,
				cacheReadTokens: 0,
			}),
		);
		seen.add(classifyCacheMiss(bpPrev, bpCurr).primary);
		expect(classifyCacheMiss(bpPrev, bpCurr).primary).toBe("BREAKPOINT_MISPLACED");

		// MODEL_OR_PROVIDER_SWITCH
		const msPrev = buildCacheTurnSnapshot(makeBaseInput({ model: "gpt-4o" }));
		const msCurr = buildCacheTurnSnapshot(
			makeBaseInput({
				turnIndex: 2,
				requestSentAtMs: msPrev.requestSentAtMs + 2000,
				model: "gpt-4.1",
				cacheReadTokens: 0,
			}),
		);
		seen.add(classifyCacheMiss(msPrev, msCurr).primary);
		expect(classifyCacheMiss(msPrev, msCurr).primary).toBe("MODEL_OR_PROVIDER_SWITCH");

		// PARAM_CHANGE
		const pcPrev = buildCacheTurnSnapshot(makeBaseInput({ cacheParams: { thinkingLevel: "low" } }));
		const pcCurr = buildCacheTurnSnapshot(
			makeBaseInput({
				turnIndex: 2,
				requestSentAtMs: pcPrev.requestSentAtMs + 2000,
				cacheParams: { thinkingLevel: "high" },
				cacheReadTokens: 0,
			}),
		);
		seen.add(classifyCacheMiss(pcPrev, pcCurr).primary);
		expect(classifyCacheMiss(pcPrev, pcCurr).primary).toBe("PARAM_CHANGE");

		// UNSUPPORTED_PROVIDER
		const upCurr = buildCacheTurnSnapshot(
			makeBaseInput({
				provider: "custom-no-cache",
				endpoint: "https://nocache.example.com/v1",
				cacheReadTokens: undefined,
			}),
		);
		seen.add(classifyCacheMiss(undefined, upCurr).primary);
		expect(classifyCacheMiss(undefined, upCurr).primary).toBe("UNSUPPORTED_PROVIDER");

		// CACHING_DISABLED
		const cdCurr = buildCacheTurnSnapshot(makeBaseInput({ cacheEnabled: false, cacheReadTokens: 0 }));
		seen.add(classifyCacheMiss(undefined, cdCurr).primary);
		expect(classifyCacheMiss(undefined, cdCurr).primary).toBe("CACHING_DISABLED");

		// UNCLASSIFIED
		const ucCurr = buildCacheTurnSnapshot(makeBaseInput({ providerUsageReported: false, cacheReadTokens: undefined }));
		seen.add(classifyCacheMiss(undefined, ucCurr).primary);
		expect(classifyCacheMiss(undefined, ucCurr).primary).toBe("UNCLASSIFIED");

		for (const cause of ALL_CACHE_MISS_CAUSES) {
			expect(seen.has(cause)).toBe(true);
		}
	});

	it("aggregates session summary hit rate and top miss causes", () => {
		const tracker = new SessionCacheDiagnosticsTracker();
		tracker.recordTurn(makeBaseInput({ requestSentAtMs: 1000, cacheReadTokens: 0, totalInputTokens: 1500 }));
		tracker.recordTurn(
			makeBaseInput({
				requestSentAtMs: 2000,
				cacheReadTokens: 1400,
				totalInputTokens: 1500,
				cacheHitRate: 1400 / 1500,
			}),
		);
		tracker.recordTurn(
			makeBaseInput({
				requestSentAtMs: 3000,
				rawSystemText: `${LARGE_SYSTEM} edit1`,
				cacheReadTokens: 0,
				totalInputTokens: 1500,
			}),
		);
		tracker.recordTurn(
			makeBaseInput({
				requestSentAtMs: 4000,
				rawSystemText: `${LARGE_SYSTEM} edit2`,
				cacheReadTokens: 0,
				totalInputTokens: 1500,
			}),
		);

		const summary = tracker.getSummary();
		expect(summary.totalTurns).toBe(4);
		expect(summary.hitTurns).toBe(1);
		expect(summary.missTurns).toBe(2);
		expect(summary.causeBreakdown.FIRST_TURN).toBe(1);
		expect(summary.causeBreakdown.CACHE_HIT).toBe(1);
		expect(summary.causeBreakdown.SYSTEM_EDIT).toBe(2);
		expect(summary.topMissCauses[0]?.cause).toBe("SYSTEM_EDIT");
		expect(summary.topMissCauses[0]?.count).toBe(2);
		expect(summary.sessionHitRate).toBeCloseTo(1400 / 6000, 4);
	});
});
