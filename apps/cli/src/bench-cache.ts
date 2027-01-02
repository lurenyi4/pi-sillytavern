import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import {
	createProviderFromPiConfig,
	DeepSeekProvider,
	ensureFreshPiProviderAuth,
	FauxProvider,
	findPiProviderConfig,
	GeminiProvider,
	type LLMProvider,
	loadPiLocalConfig,
} from "@pi-sillytavern/ai-bridge";
import type { ChatMessage } from "@pi-sillytavern/core";
import { type CompiledPrompt, PromptCacheAnalyzer, PromptCompiler } from "@pi-sillytavern/prompt-engine";
import {
	type ParsedCharacterBundle,
	type ParsedPreset,
	parseCharacterCard,
	parsePreset,
} from "@pi-sillytavern/risu-compat";
import { compileCliCompatPrompt, prepareCliCompatState } from "./cli-compat.ts";

export interface BenchCacheOptions {
	cardPath: string;
	presetPath?: string;
	turns?: number;
	provider?: string;
	model?: string;
	piAgentDir?: string;
	maxContextTokens?: number;
	llmProvider?: LLMProvider;
}

export interface BenchTurnRow {
	turn: number;
	prefixHash: string;
	tier0Tokens: number;
	tier1Tokens: number;
	tier2Tokens: number;
	totalTokens: number;
	cacheReadTokens?: number;
	providerHitRate?: number;
	telemetrySimulated?: boolean;
	expectedHitRate: number;
	tier0Preserved: boolean;
	tier1Preserved: boolean;
	checkpointIndex: number;
	warnings: string[];
}

export interface BenchCacheResult {
	cardName: string;
	presetName?: string;
	provider: string;
	model: string;
	telemetrySimulated: boolean;
	turns: BenchTurnRow[];
	averageTurn2PlusHitRate: number;
	averageTurn2PlusExpectedHitRate: number;
	report: string;
}

const SAMPLE_PROMPTS = [
	"Tell me about the history of this place and what makes it unique.",
	"Interesting! What secrets are hidden beneath the main archive?",
	"Let's walk toward the eastern wing and inspect the glowing terminals.",
	"Can you summarize what we've discovered so far in two sentences?",
	"What should our next move be before nightfall arrives?",
	"Let's check our inventory and prepare for the journey ahead.",
];

async function loadCardFromFile(cardPath: string): Promise<ParsedCharacterBundle> {
	const raw = await readFile(cardPath);
	const bytes = new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
	return parseCharacterCard(bytes);
}

async function loadPresetFromFile(presetPath: string): Promise<ParsedPreset> {
	const raw = await readFile(presetPath);
	const bytes = new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
	return parsePreset(bytes, presetPath);
}

/**
 * Simulates a multi-turn conversation using `PromptCompiler` + `PromptCacheAnalyzer`
 * + `FauxProvider` (or live Gemini/DeepSeek if API key env var is set) and returns
 * a turn-by-turn prefix cache hit-rate report.
 */
export async function runBenchCache(options: BenchCacheOptions): Promise<BenchCacheResult> {
	const cardBundle = await loadCardFromFile(options.cardPath);
	const parsedPreset = options.presetPath ? await loadPresetFromFile(options.presetPath) : undefined;
	const compatState = prepareCliCompatState({
		character: cardBundle.card,
		cardBundle,
		parsedPreset,
	});
	const card = compatState.cbsCharacter;
	const preset = compatState.preset;
	const turnCount = Math.max(1, options.turns ?? 5);
	const requestedProvider = options.provider ?? "faux";

	let llmProvider: LLMProvider;
	let actualProviderName: string;
	let model: string;

	if (options.llmProvider) {
		llmProvider = options.llmProvider;
		actualProviderName = options.llmProvider.name;
		model = options.model ?? "custom-bench";
	} else if (requestedProvider === "faux") {
		llmProvider = new FauxProvider({
			responses: [
				(_req, idx) => ({
					content: `Simulated assistant response for benchmark turn ${idx + 1}. Staying consistent in character as ${card.name}.`,
				}),
			],
		});
		actualProviderName = "faux";
		model = options.model ?? "faux-bench";
	} else {
		const piConfig = loadPiLocalConfig({ agentDir: options.piAgentDir });
		const piProv = findPiProviderConfig(piConfig, requestedProvider);
		if (piProv?.authType === "oauth") {
			const refreshResult = await ensureFreshPiProviderAuth(piConfig, piProv.id);
			if (refreshResult.error && !refreshResult.apiKey) {
				throw new Error(refreshResult.error);
			}
		}
		if (piProv?.configured && piProv.apiKey) {
			actualProviderName = piProv.id;
			model = options.model ?? piProv.models[0]?.id ?? "deepseek-chat";
			llmProvider = createProviderFromPiConfig(piProv, { piConfig, model });
		} else if (requestedProvider === "gemini") {
			if (!process.env.GEMINI_API_KEY) {
				throw new Error("GEMINI_API_KEY environment variable or local Pi auth is required for --provider gemini");
			}
			llmProvider = new GeminiProvider({ apiKey: process.env.GEMINI_API_KEY });
			actualProviderName = "gemini";
			model = options.model ?? "gemini-2.5-flash";
		} else if (requestedProvider === "deepseek") {
			if (!process.env.DEEPSEEK_API_KEY) {
				throw new Error("DEEPSEEK_API_KEY environment variable or local Pi auth is required for --provider deepseek");
			}
			llmProvider = new DeepSeekProvider({ apiKey: process.env.DEEPSEEK_API_KEY });
			actualProviderName = "deepseek";
			model = options.model ?? "deepseek-chat";
		} else {
			throw new Error(`Unknown or unconfigured provider "${String(requestedProvider)}".`);
		}
	}

	const compiler = new PromptCompiler();
	const analyzer = new PromptCacheAnalyzer();
	const history: ChatMessage[] = [];
	const rows: BenchTurnRow[] = [];
	let prevCompiled: CompiledPrompt | undefined;
	let previousCheckpointIndex = 0;
	let previousCheckpointMessageId: string | undefined;

	for (let t = 0; t < turnCount; t++) {
		const userInput = SAMPLE_PROMPTS[t % SAMPLE_PROMPTS.length];
		const compiled = await compileCliCompatPrompt(compiler, compatState, {
			history,
			userInput,
			previousCheckpointIndex,
			previousCheckpointMessageId,
			maxContextTokens: options.maxContextTokens,
		});
		previousCheckpointIndex = compiled.tier1.checkpointIndex;
		previousCheckpointMessageId = compiled.tier1.checkpointMessageId;

		const comparison = prevCompiled ? analyzer.compare(prevCompiled, compiled) : undefined;
		const res = await llmProvider.complete({
			compiledPrompt: compiled,
			model,
		});

		const turnSimulated = Boolean(res.usage.simulated) || actualProviderName === "faux";
		rows.push({
			turn: t + 1,
			prefixHash: compiled.tier0.prefixHash.slice(0, 12),
			tier0Tokens: compiled.tier0.estimatedTokens,
			tier1Tokens: compiled.tier1.estimatedTokens,
			tier2Tokens: compiled.tier2.estimatedTokens,
			totalTokens: res.usage.inputTokens,
			cacheReadTokens: res.usage.cacheReadTokens,
			providerHitRate: res.usage.cacheHitRate,
			...(turnSimulated ? { telemetrySimulated: true } : {}),
			expectedHitRate: comparison?.expectedPrefixHitRatio ?? 0,
			tier0Preserved: comparison?.tier0Preserved ?? true,
			tier1Preserved: comparison?.tier1PrefixPreserved ?? true,
			checkpointIndex: compiled.tier1.checkpointIndex,
			warnings: comparison?.warnings ?? compiled.warnings,
		});

		const now = Date.now();
		history.push(
			{
				id: randomUUID(),
				role: "user",
				name: "User",
				content: userInput,
				swipes: [{ id: randomUUID(), content: userInput, createdAt: now }],
				swipeId: 0,
				createdAt: now,
			},
			{
				id: randomUUID(),
				role: "assistant",
				name: card.name,
				content: res.content,
				swipes: [{ id: randomUUID(), content: res.content, createdAt: now }],
				swipeId: 0,
				createdAt: now,
			},
		);

		prevCompiled = compiled;
	}

	const turn2Plus = rows.slice(1);
	const knownTurn2Plus = turn2Plus.filter((r) => typeof r.providerHitRate === "number");
	const averageTurn2PlusHitRate =
		knownTurn2Plus.length > 0
			? knownTurn2Plus.reduce((sum, r) => sum + (r.providerHitRate ?? 0), 0) / knownTurn2Plus.length
			: 0;
	const averageTurn2PlusExpectedHitRate =
		turn2Plus.length > 0 ? turn2Plus.reduce((sum, r) => sum + r.expectedHitRate, 0) / turn2Plus.length : 0;

	const isSimulatedTelemetry = actualProviderName === "faux" || rows.some((r) => r.telemetrySimulated);
	const hitColHeader = isSimulatedTelemetry ? "Sim. Hit    " : "Provider Hit";
	const headerLines = [
		`pi-sillytavern Cache Benchmark`,
		`Card: ${card.name}${preset ? ` | Preset: ${preset.name}` : ""}`,
		`Provider: ${actualProviderName}${isSimulatedTelemetry ? " (simulated telemetry)" : ""} | Model: ${model} | Turns: ${turnCount}`,
		``,
		`Turn | Tier0 Hash   | T0   | T1   | T2   | Total | Cached | ${hitColHeader} | Expected Hit | Stable`,
		`-----+--------------+------+------+------+-------+--------+--------------+--------------+-------`,
	];

	const rowLines = rows.map((r) => {
		const pHit = (typeof r.providerHitRate === "number" ? `${(r.providerHitRate * 100).toFixed(1)}%` : "--").padStart(
			12,
		);
		const cachedStr = (typeof r.cacheReadTokens === "number" ? String(r.cacheReadTokens) : "--").padStart(6);
		const eHit = `${(r.expectedHitRate * 100).toFixed(1)}%`.padStart(12);
		const stable = r.turn === 1 ? "base" : r.tier0Preserved && r.tier1Preserved ? "YES" : "NO";
		return `${String(r.turn).padStart(4)} | ${r.prefixHash} | ${String(r.tier0Tokens).padStart(4)} | ${String(r.tier1Tokens).padStart(4)} | ${String(r.tier2Tokens).padStart(4)} | ${String(r.totalTokens).padStart(5)} | ${cachedStr} | ${pHit} | ${eHit} | ${stable}`;
	});

	const hitRateSourceLabel = isSimulatedTelemetry ? "Simulated" : "Provider";
	const footerLines = [
		``,
		`Avg Turn 2+ Prefix Hit Rate (${hitRateSourceLabel}): ${(averageTurn2PlusHitRate * 100).toFixed(1)}% | Theoretical Prefix Est.: ${(averageTurn2PlusExpectedHitRate * 100).toFixed(1)}%`,
	];

	return {
		cardName: card.name,
		presetName: preset?.name,
		provider: actualProviderName,
		model,
		telemetrySimulated: isSimulatedTelemetry,
		turns: rows,
		averageTurn2PlusHitRate,
		averageTurn2PlusExpectedHitRate,
		report: [...headerLines, ...rowLines, ...footerLines].join("\n"),
	};
}
