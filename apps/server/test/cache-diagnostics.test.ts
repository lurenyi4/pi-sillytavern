import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	DeepSeekProvider,
	GeminiProvider,
	GoogleCloudCodeAssistProvider,
	OpenAIResponsesProvider,
	type PiLocalConfigSnapshot,
} from "@pi-sillytavern/ai-bridge";
import { PromptCompiler, SessionCacheDiagnosticsTracker } from "@pi-sillytavern/prompt-engine";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { recordServerTurnCacheDiagnosis } from "../src/cache-diagnostics-helper.ts";
import { ChatOrchestrator } from "../src/orchestrator.ts";
import { FileDataStore, type ServerSettings } from "../src/store.ts";

const EMPTY_PI_CONFIG: PiLocalConfigSnapshot = {
	agentDir: "/tmp/pi-agent-empty",
	detected: false,
	hasAuthFile: false,
	hasModelsFile: false,
	hasSettingsFile: false,
	providers: {},
	warnings: [],
	loadedAt: 0,
};

function makeSettings(overrides: Partial<ServerSettings> = {}): ServerSettings {
	return {
		provider: "faux",
		model: "faux-demo",
		geminiExplicitCache: true,
		maxContextTokens: 8192,
		...overrides,
	} as ServerSettings;
}

function makeLargeCompiledPrompt(systemSuffix = "") {
	const compiler = new PromptCompiler();
	const largeDesc = `${"You are Aria, an archival assistant preserving lore and prefix stability. ".repeat(60)}${systemSuffix}`;
	return compiler.compile({
		character: {
			id: "char-diag",
			spec: "chara_card_v2",
			specVersion: "2.0",
			name: "Aria",
			description: largeDesc,
			personality: "Calm and analytical",
			scenario: "Orbital Library",
			firstMes: "Welcome to the archive.",
			mesExample: "",
			systemPrompt: largeDesc,
			postHistoryInstructions: "",
			creatorNotes: "",
			alternateGreetings: [],
			tags: [],
			creator: "test",
			characterVersion: "1.0",
			extensions: {},
		},
		history: [
			{
				id: "m1",
				role: "user",
				content: "Hello Aria.",
				swipes: [],
				swipeId: 0,
				createdAt: 1,
			},
			{
				id: "m2",
				role: "assistant",
				content: "Welcome back.",
				swipes: [],
				swipeId: 0,
				createdAt: 2,
			},
		],
		userInput: "Tell me more about the archive.",
	});
}

describe("Server live cache miss diagnostics wiring", () => {
	let dataDir: string;
	let store: FileDataStore;
	let orchestrator: ChatOrchestrator;

	beforeEach(async () => {
		dataDir = mkdtempSync(join(tmpdir(), "pi-st-cache-diag-"));
		store = new FileDataStore(dataDir);
		await store.init();
		orchestrator = new ChatOrchestrator({ store });
		await orchestrator.ensureDemoCharacter();
	});

	afterEach(() => {
		orchestrator.dispose();
		rmSync(dataDir, { recursive: true, force: true });
	});

	async function runTurn(chatId: string, userInput: string, options: { model?: string } = {}) {
		let doneEvent: Record<string, unknown> | undefined;
		for await (const evt of orchestrator.generateStream(chatId, { userInput, ...options })) {
			if (evt.event === "done") {
				doneEvent = evt.data as unknown as Record<string, unknown>;
			}
		}
		return doneEvent;
	}

	it("classifies FIRST_TURN -> CACHE_HIT -> HISTORY_MUTATION -> MODEL_OR_PROVIDER_SWITCH on live turns", async () => {
		const chars = await store.listCharacters();
		const chat = await orchestrator.createChat({ characterId: chars[0].id });

		// Turn 1: FIRST_TURN
		const d1 = await runTurn(chat.id, "Hello Aria, tell me about the Orbital Library.");
		expect((d1?.cacheDiagnosis as { primary?: string })?.primary).toBe("FIRST_TURN");

		// Turn 2: CACHE_HIT
		const d2 = await runTurn(chat.id, "How do you preserve cache stability?");
		expect((d2?.cacheDiagnosis as { primary?: string })?.primary).toBe("CACHE_HIT");

		// Turn 3: mutate an earlier user message -> HISTORY_MUTATION
		const loaded = await store.getChat(chat.id);
		const firstUserMsg = loaded?.messages.find((m) => m.role === "user");
		expect(firstUserMsg).toBeDefined();
		if (firstUserMsg) {
			const updatedContent = "REWRITTEN earlier prompt breaking Tier 1!";
			await store.chatStore.updateMessage(chat.id, firstUserMsg.id, {
				content: updatedContent,
				swipes: firstUserMsg.swipes.map((sw, idx) =>
					idx === firstUserMsg.swipeId ? { ...sw, content: updatedContent } : sw,
				),
			});
		}
		const d3 = await runTurn(chat.id, "Continuing after editing history.");
		const diag3 = d3?.cacheDiagnosis as { primary?: string; divergentSegment?: string };
		expect(diag3?.primary).toBe("HISTORY_MUTATION");
		expect(diag3?.divergentSegment).toBe("messages");

		// Turn 4: switch model mid-session -> MODEL_OR_PROVIDER_SWITCH
		const d4 = await runTurn(chat.id, "Now switching model.", { model: "faux-demo-v2" });
		const diag4 = d4?.cacheDiagnosis as { primary?: string };
		expect(diag4?.primary).toBe("MODEL_OR_PROVIDER_SWITCH");

		// Verify getCacheDiagnostics exposes per-turn diagnoses and session summary
		const apiDiag = orchestrator.getCacheDiagnostics(chat.id);
		expect(apiDiag.turns).toHaveLength(4);
		expect(apiDiag.latest?.diagnosis?.primary).toBe("MODEL_OR_PROVIDER_SWITCH");
		expect(apiDiag.summary.totalTurns).toBe(4);
		expect(apiDiag.summary.hitTurns).toBe(1);
		expect(apiDiag.summary.causeBreakdown.FIRST_TURN).toBe(1);
		expect(apiDiag.summary.causeBreakdown.CACHE_HIT).toBe(1);
		expect(apiDiag.summary.causeBreakdown.HISTORY_MUTATION).toBe(1);
		expect(apiDiag.summary.topMissCauses.length).toBeGreaterThan(0);
	});
});

describe("recordServerTurnCacheDiagnosis live-server guardrail regressions", () => {
	it("P1-1 & P1-2: DeepSeekProvider with providerName='deepseek' and custom non-DeepSeek baseURL resolves to openai-compatible / UNKNOWN_MINIMUM (never TTL_EXPIRED or DeepSeek PROVIDER_EVICTION)", () => {
		const tracker = new SessionCacheDiagnosticsTracker();
		const baseURL = "https://openrouter.ai/api/v1";
		const provider = new DeepSeekProvider({ apiKey: "test-key", providerName: "deepseek", baseURL });
		const settings = makeSettings({ provider: "deepseek", model: "deepseek-chat", baseURL });
		const compiled = makeLargeCompiledPrompt();

		const turn1 = recordServerTurnCacheDiagnosis({
			tracker,
			provider,
			providerName: "deepseek",
			model: "deepseek-chat",
			settings,
			piConfig: EMPTY_PI_CONFIG,
			compiled,
			sessionId: "sess-proxy-1",
			requestSentAtMs: 1_000_000,
			providerUsageReported: true,
			finalUsage: {
				inputTokens: compiled.totalEstimatedTokens,
				outputTokens: 20,
				cacheReadTokens: 0,
				cacheWriteTokens: 0,
				totalTokens: compiled.totalEstimatedTokens + 20,
				cacheHitRate: 0,
			},
		});
		expect(turn1.primary).toBe("FIRST_TURN");
		expect(turn1.details.family).toBe("openai-compatible");

		// >300s elapsed (450s) with intact prefix and 0 cacheReadTokens -> must be UNKNOWN_MINIMUM
		const turn2 = recordServerTurnCacheDiagnosis({
			tracker,
			provider,
			providerName: "deepseek",
			model: "deepseek-chat",
			settings,
			piConfig: EMPTY_PI_CONFIG,
			compiled,
			sessionId: "sess-proxy-1",
			requestSentAtMs: 1_450_000,
			providerUsageReported: true,
			finalUsage: {
				inputTokens: compiled.totalEstimatedTokens,
				outputTokens: 20,
				cacheReadTokens: 0,
				cacheWriteTokens: 0,
				totalTokens: compiled.totalEstimatedTokens + 20,
				cacheHitRate: 0,
			},
		});
		const history = tracker.getHistory();
		expect(history[1]?.snapshot.profile.family).toBe("openai-compatible");
		expect(history[1]?.snapshot.profile.knownThresholds).toBe(false);
		expect(history[1]?.snapshot.ttlSeconds).toBeUndefined();
		expect(history[1]?.snapshot.profile.defaultTtlSeconds).toBeNull();
		expect(turn2.primary).toBe("UNKNOWN_MINIMUM");
		expect(turn2.primary).not.toBe("TTL_EXPIRED");
		expect(turn2.primary).not.toBe("PROVIDER_EVICTION");
	});

	it("P1-1 & P1-3: GeminiProvider with geminiExplicitCache=false (implicit mode) classifies Turn 1 as FIRST_TURN, >3600s intact miss NOT as TTL_EXPIRED, and system edit as SYSTEM_EDIT", () => {
		const tracker = new SessionCacheDiagnosticsTracker();
		const provider = new GeminiProvider({ apiKey: "test-key" });
		const settings = makeSettings({ provider: "gemini", model: "gemini-2.5-flash", geminiExplicitCache: false });
		const compiled1 = makeLargeCompiledPrompt();

		const turn1 = recordServerTurnCacheDiagnosis({
			tracker,
			provider,
			providerName: "gemini",
			model: "gemini-2.5-flash",
			settings,
			piConfig: EMPTY_PI_CONFIG,
			compiled: compiled1,
			sessionId: "sess-gemini-implicit",
			requestSentAtMs: 1_000_000,
			explicitCacheUsed: false,
			providerUsageReported: true,
			finalUsage: {
				inputTokens: compiled1.totalEstimatedTokens,
				outputTokens: 20,
				cacheReadTokens: 0,
				cacheWriteTokens: 0,
				totalTokens: compiled1.totalEstimatedTokens + 20,
				cacheHitRate: 0,
			},
		});
		expect(turn1.primary).toBe("FIRST_TURN");
		expect(turn1.primary).not.toBe("CACHING_DISABLED");

		// >3600s elapsed (4000s) with intact prefix -> must NOT classify as TTL_EXPIRED or CACHING_DISABLED
		const turn2 = recordServerTurnCacheDiagnosis({
			tracker,
			provider,
			providerName: "gemini",
			model: "gemini-2.5-flash",
			settings,
			piConfig: EMPTY_PI_CONFIG,
			compiled: compiled1,
			sessionId: "sess-gemini-implicit",
			requestSentAtMs: 5_000_000,
			explicitCacheUsed: false,
			providerUsageReported: true,
			finalUsage: {
				inputTokens: compiled1.totalEstimatedTokens,
				outputTokens: 20,
				cacheReadTokens: 0,
				cacheWriteTokens: 0,
				totalTokens: compiled1.totalEstimatedTokens + 20,
				cacheHitRate: 0,
			},
		});
		const historyAfterTurn2 = tracker.getHistory();
		expect(historyAfterTurn2[1]?.snapshot.ttlSeconds).toBeUndefined();
		expect(historyAfterTurn2[1]?.snapshot.profile.defaultTtlSeconds).toBeNull();
		expect(turn2.primary).not.toBe("TTL_EXPIRED");
		expect(turn2.primary).not.toBe("CACHING_DISABLED");
		expect(turn2.primary).toBe("PROVIDER_EVICTION");

		// System edit on Turn 3 -> must classify as SYSTEM_EDIT (NOT CACHING_DISABLED)
		const compiledEdited = makeLargeCompiledPrompt("\nNew permanent lore rule added.");
		const turn3 = recordServerTurnCacheDiagnosis({
			tracker,
			provider,
			providerName: "gemini",
			model: "gemini-2.5-flash",
			settings,
			piConfig: EMPTY_PI_CONFIG,
			compiled: compiledEdited,
			sessionId: "sess-gemini-implicit",
			requestSentAtMs: 5_010_000,
			explicitCacheUsed: false,
			providerUsageReported: true,
			finalUsage: {
				inputTokens: compiledEdited.totalEstimatedTokens,
				outputTokens: 20,
				cacheReadTokens: 0,
				cacheWriteTokens: 0,
				totalTokens: compiledEdited.totalEstimatedTokens + 20,
				cacheHitRate: 0,
			},
		});
		expect(turn3.primary).toBe("SYSTEM_EDIT");
		expect(turn3.primary).not.toBe("CACHING_DISABLED");
	});

	it("P1-1: GoogleCloudCodeAssistProvider preserves ttlSeconds=undefined through recordServerTurnCacheDiagnosis", () => {
		const tracker = new SessionCacheDiagnosticsTracker();
		const provider = new GoogleCloudCodeAssistProvider({ apiKey: "oauth-token" });
		const settings = makeSettings({
			provider: "google-gemini-cli",
			model: "gemini-2.5-pro",
			geminiExplicitCache: true,
		});
		const compiled = makeLargeCompiledPrompt();

		recordServerTurnCacheDiagnosis({
			tracker,
			provider,
			providerName: "google-gemini-cli",
			model: "gemini-2.5-pro",
			settings,
			piConfig: EMPTY_PI_CONFIG,
			compiled,
			sessionId: "sess-cca",
			requestSentAtMs: 1_000_000,
			explicitCacheUsed: false,
			providerUsageReported: true,
			finalUsage: {
				inputTokens: compiled.totalEstimatedTokens,
				outputTokens: 20,
				cacheReadTokens: 0,
				cacheWriteTokens: 0,
				totalTokens: compiled.totalEstimatedTokens + 20,
				cacheHitRate: 0,
			},
		});

		const turn2 = recordServerTurnCacheDiagnosis({
			tracker,
			provider,
			providerName: "google-gemini-cli",
			model: "gemini-2.5-pro",
			settings,
			piConfig: EMPTY_PI_CONFIG,
			compiled,
			sessionId: "sess-cca",
			requestSentAtMs: 5_000_000, // >3600s elapsed
			explicitCacheUsed: false,
			providerUsageReported: true,
			finalUsage: {
				inputTokens: compiled.totalEstimatedTokens,
				outputTokens: 20,
				cacheReadTokens: 0,
				cacheWriteTokens: 0,
				totalTokens: compiled.totalEstimatedTokens + 20,
				cacheHitRate: 0,
			},
		});
		const history = tracker.getHistory();
		expect(history[0]?.snapshot.ttlSeconds).toBeUndefined();
		expect(history[1]?.snapshot.ttlSeconds).toBeUndefined();
		expect(history[1]?.snapshot.profile.defaultTtlSeconds).toBeNull();
		expect(turn2.primary).not.toBe("TTL_EXPIRED");
	});

	it("P1-1: OpenAIResponsesProvider with cacheRetention='long' preserves 86400s TTL through recordServerTurnCacheDiagnosis", () => {
		const tracker = new SessionCacheDiagnosticsTracker();
		const provider = new OpenAIResponsesProvider({ apiKey: "test-key", providerName: "openai" });
		const settings = makeSettings({ provider: "openai", model: "gpt-4o" });
		const compiled = makeLargeCompiledPrompt();

		recordServerTurnCacheDiagnosis({
			tracker,
			provider,
			providerName: "openai",
			model: "gpt-4o",
			settings,
			piConfig: EMPTY_PI_CONFIG,
			compiled,
			sessionId: "sess-oai-long",
			requestSentAtMs: 1_000_000,
			cacheRetention: "long",
			providerUsageReported: true,
			finalUsage: {
				inputTokens: compiled.totalEstimatedTokens,
				outputTokens: 20,
				cacheReadTokens: 0,
				cacheWriteTokens: 0,
				totalTokens: compiled.totalEstimatedTokens + 20,
				cacheHitRate: 0,
			},
		});

		// 600s elapsed (>300s default, <86400s long retention) -> must NOT classify as TTL_EXPIRED
		const turn2 = recordServerTurnCacheDiagnosis({
			tracker,
			provider,
			providerName: "openai",
			model: "gpt-4o",
			settings,
			piConfig: EMPTY_PI_CONFIG,
			compiled,
			sessionId: "sess-oai-long",
			requestSentAtMs: 1_600_000,
			cacheRetention: "long",
			providerUsageReported: true,
			finalUsage: {
				inputTokens: compiled.totalEstimatedTokens,
				outputTokens: 20,
				cacheReadTokens: 0,
				cacheWriteTokens: 0,
				totalTokens: compiled.totalEstimatedTokens + 20,
				cacheHitRate: 0,
			},
		});
		const history = tracker.getHistory();
		expect(history[0]?.snapshot.ttlSeconds).toBe(86400);
		expect(history[1]?.snapshot.ttlSeconds).toBe(86400);
		expect(turn2.primary).not.toBe("TTL_EXPIRED");
		expect(turn2.primary).toBe("PROVIDER_EVICTION");

		// >86400s elapsed -> DOES classify as TTL_EXPIRED
		const turn3 = recordServerTurnCacheDiagnosis({
			tracker,
			provider,
			providerName: "openai",
			model: "gpt-4o",
			settings,
			piConfig: EMPTY_PI_CONFIG,
			compiled,
			sessionId: "sess-oai-long",
			requestSentAtMs: 1_600_000 + 90_000_000,
			cacheRetention: "long",
			providerUsageReported: true,
			finalUsage: {
				inputTokens: compiled.totalEstimatedTokens,
				outputTokens: 20,
				cacheReadTokens: 0,
				cacheWriteTokens: 0,
				totalTokens: compiled.totalEstimatedTokens + 20,
				cacheHitRate: 0,
			},
		});
		expect(turn3.primary).toBe("TTL_EXPIRED");
		expect(turn3.details.ttlSeconds).toBe(86400);
	});
});
