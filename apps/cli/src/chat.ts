import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { stderr as defaultStderr, stdin as defaultStdin, stdout as defaultStdout } from "node:process";
import { createInterface } from "node:readline/promises";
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
import type { CharacterCard, ChatMessage, Preset } from "@pi-sillytavern/core";
import { type CompiledPrompt, PromptCacheAnalyzer, PromptCompiler } from "@pi-sillytavern/prompt-engine";
import {
	type ParsedCharacterBundle,
	type ParsedPreset,
	parseCharacterCard,
	parsePreset,
} from "@pi-sillytavern/risu-compat";
import { compileCliCompatPrompt, prepareCliCompatState } from "./cli-compat.ts";

export interface ReplChatOptions {
	cardPath?: string;
	presetPath?: string;
	maxContextTokens?: number;
	provider?: string;
	model?: string;
	piAgentDir?: string;
	llmProvider?: LLMProvider;
	input?: NodeJS.ReadableStream;
	output?: NodeJS.WritableStream;
	errorOutput?: NodeJS.WritableStream;
}

function resolvePresetMaxContext(preset?: Preset): number | undefined {
	const ps = preset?.providerSettings;
	if (!ps || typeof ps !== "object") return undefined;
	const raw = ps.maxContext ?? ps.max_context ?? ps.maxContextTokens;
	return typeof raw === "number" && Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : undefined;
}

function createDefaultReplCharacter(): CharacterCard {
	return {
		id: "cli-default",
		spec: "chara_card_v3",
		specVersion: "3.0",
		name: "Aria",
		description: "Aria is a helpful, concise terminal companion running on pi-sillytavern.",
		personality: "Clear, sharp, friendly.",
		scenario: "Interactive CLI chat session.",
		firstMes: "Hello! Type a message to chat, or `/exit` to quit.",
		mesExample: "",
		creatorNotes: "",
		systemPrompt: "You are Aria, a helpful roleplay and coding companion.",
		postHistoryInstructions: "",
		alternateGreetings: [],
		tags: [],
		creator: "pi-sillytavern",
		characterVersion: "1.0.0",
		extensions: {},
	};
}

/**
 * Interactive terminal REPL chat using `node:readline/promises`
 * with streaming output and per-turn cache hit stats.
 */
export async function runReplChat(options: ReplChatOptions = {}): Promise<void> {
	let card: CharacterCard = createDefaultReplCharacter();
	let cardBundle: ParsedCharacterBundle | undefined;
	let parsedPreset: ParsedPreset | undefined;

	if (options.cardPath) {
		const raw = await readFile(options.cardPath);
		cardBundle = parseCharacterCard(new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength));
		card = cardBundle.card;
	}
	if (options.presetPath) {
		const raw = await readFile(options.presetPath);
		parsedPreset = parsePreset(new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength), options.presetPath);
	}
	const compatState = prepareCliCompatState({
		character: card,
		cardBundle,
		parsedPreset,
	});
	const preset = compatState.preset;
	card = compatState.cbsCharacter;

	const input = options.input ?? defaultStdin;
	const output = options.output ?? defaultStdout;
	const errorOutput = options.errorOutput ?? defaultStderr;

	const piConfig = loadPiLocalConfig({ agentDir: options.piAgentDir });
	const inheritedPiProvider = !options.provider && piConfig.defaultProvider ? piConfig.defaultProvider : undefined;
	const providerName = options.provider ?? inheritedPiProvider ?? "faux";
	let provider: LLMProvider;
	let model: string;

	if (options.llmProvider) {
		provider = options.llmProvider;
		model = options.model ?? "custom-cli";
	} else if (providerName === "faux") {
		provider = new FauxProvider({
			responses: [
				(req, idx) => ({
					content: `[Faux Turn ${idx + 1}] Received prompt (${req.compiledPrompt.totalEstimatedTokens} est. tokens, Tier 0 hash ${req.compiledPrompt.tier0.prefixHash.slice(0, 10)}).`,
				}),
			],
		});
		model = options.model ?? "faux-cli";
	} else {
		const piProv = findPiProviderConfig(piConfig, providerName);
		if (piProv?.authType === "oauth") {
			const refreshResult = await ensureFreshPiProviderAuth(piConfig, piProv.id);
			if (refreshResult.error && !refreshResult.apiKey) {
				throw new Error(refreshResult.error);
			}
		}
		if (piProv?.configured && piProv.apiKey) {
			model =
				options.model ??
				(inheritedPiProvider && piConfig.defaultModel ? piConfig.defaultModel : piProv.models[0]?.id) ??
				(providerName === "gemini" ? "gemini-2.5-flash" : "deepseek-chat");
			provider = createProviderFromPiConfig(piProv, { piConfig, model });
		} else if (providerName === "gemini") {
			if (!process.env.GEMINI_API_KEY) {
				throw new Error("GEMINI_API_KEY environment variable or local Pi auth is required for --provider gemini");
			}
			provider = new GeminiProvider({ apiKey: process.env.GEMINI_API_KEY });
			model = options.model ?? "gemini-2.5-flash";
		} else if (providerName === "deepseek") {
			if (!process.env.DEEPSEEK_API_KEY) {
				throw new Error("DEEPSEEK_API_KEY environment variable or local Pi auth is required for --provider deepseek");
			}
			provider = new DeepSeekProvider({ apiKey: process.env.DEEPSEEK_API_KEY });
			model = options.model ?? "deepseek-chat";
		} else {
			throw new Error(
				`Provider "${String(providerName)}" is not configured in local Pi (${piConfig.agentDir}) or environment variables.`,
			);
		}
	}

	const maxContextTokens = options.maxContextTokens ?? resolvePresetMaxContext(preset);
	const compiler = new PromptCompiler();
	const analyzer = new PromptCacheAnalyzer();
	const history: ChatMessage[] = [];
	let prevCompiled: CompiledPrompt | undefined;
	let previousCheckpointIndex = 0;
	let previousCheckpointMessageId: string | undefined;

	output.write(`\npi-sillytavern CLI Chat — ${card.name} (${providerName}/${model})\n`);
	output.write(`Type /exit or /quit to leave.\n\n`);
	if (card.firstMes.trim()) {
		const greetingNow = Date.now();
		history.push({
			id: randomUUID(),
			role: "assistant",
			name: card.name,
			content: card.firstMes,
			swipes: [{ id: randomUUID(), content: card.firstMes, createdAt: greetingNow }],
			swipeId: 0,
			createdAt: greetingNow,
		});
		output.write(`${card.name}: ${card.firstMes}\n\n`);
	}

	const rl = createInterface({ input, output });
	try {
		while (true) {
			let rawLine: string;
			try {
				rawLine = await rl.question("You> ");
			} catch (err) {
				if ((err as NodeJS.ErrnoException)?.code === "ERR_USE_AFTER_CLOSE") {
					break;
				}
				throw err;
			}
			const line = rawLine.trim();
			if (!line) continue;
			if (line === "/exit" || line === "/quit") break;

			const compiled = await compileCliCompatPrompt(compiler, compatState, {
				history,
				userInput: line,
				previousCheckpointIndex,
				previousCheckpointMessageId,
				maxContextTokens,
			});
			const report = prevCompiled ? analyzer.compare(prevCompiled, compiled) : undefined;

			output.write(`${card.name}> `);
			let assistantText = "";
			let cacheHitRate: number | undefined;
			let cacheReadTokens: number | undefined;
			let inputTokens = compiled.totalEstimatedTokens;
			let sawDone = false;
			let streamError: Error | undefined;

			try {
				for await (const evt of provider.stream({ compiledPrompt: compiled, model })) {
					if (evt.type === "text_delta") {
						assistantText += evt.text;
						output.write(evt.text);
					} else if (evt.type === "usage") {
						cacheHitRate = evt.usage.cacheHitRate;
						cacheReadTokens = evt.usage.cacheReadTokens;
						inputTokens = evt.usage.inputTokens;
					} else if (evt.type === "done") {
						sawDone = true;
						if (!assistantText && evt.content) {
							assistantText = evt.content;
							output.write(evt.content);
						}
						if (evt.usage) {
							cacheHitRate = evt.usage.cacheHitRate;
							cacheReadTokens = evt.usage.cacheReadTokens;
							inputTokens = evt.usage.inputTokens;
						}
					} else if (evt.type === "error") {
						streamError = evt.error instanceof Error ? evt.error : new Error(String(evt.error));
						break;
					}
				}
			} catch (err) {
				streamError = err instanceof Error ? err : new Error(String(err));
			}

			if (!streamError && !sawDone) {
				streamError = new Error("Provider stream ended without a terminal done event");
			}

			if (streamError) {
				output.write("\n");
				errorOutput.write(`Error: ${streamError.message}\n\n`);
				continue;
			}

			const expectedPct = report ? Math.round(report.expectedPrefixHitRatio * 100) : 0;
			const hasCacheStats = typeof cacheHitRate === "number" && typeof cacheReadTokens === "number";
			const actualLabel = hasCacheStats ? `${Math.round((cacheHitRate as number) * 100)}%` : "--%";
			const cachedLabel = hasCacheStats ? String(cacheReadTokens) : "--";
			output.write(
				`\n  [cache: ${actualLabel} (${cachedLabel}/${inputTokens} tok) | expected: ${expectedPct}% | T0: ${compiled.tier0.prefixHash.slice(0, 10)}]\n\n`,
			);

			const now = Date.now();
			history.push(
				{
					id: randomUUID(),
					role: "user",
					name: "User",
					content: line,
					swipes: [{ id: randomUUID(), content: line, createdAt: now }],
					swipeId: 0,
					createdAt: now,
				},
				{
					id: randomUUID(),
					role: "assistant",
					name: card.name,
					content: assistantText,
					swipes: [{ id: randomUUID(), content: assistantText, createdAt: now }],
					swipeId: 0,
					createdAt: now,
				},
			);
			prevCompiled = compiled;
			previousCheckpointIndex = compiled.tier1.checkpointIndex;
			previousCheckpointMessageId = compiled.tier1.checkpointMessageId;
		}
	} finally {
		rl.close();
	}
}
