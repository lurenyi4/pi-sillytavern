import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { stdin as input, stdout as output } from "node:process";
import { createInterface } from "node:readline/promises";
import { DeepSeekProvider, FauxProvider, GeminiProvider, type LLMProvider } from "@pi-sillytavern/ai-bridge";
import type { CharacterCard, ChatMessage, Lorebook, Preset } from "@pi-sillytavern/core";
import { type CompiledPrompt, PromptCacheAnalyzer, PromptCompiler } from "@pi-sillytavern/prompt-engine";
import { parseCharacterCard, parsePreset } from "@pi-sillytavern/risu-compat";

export interface ReplChatOptions {
	cardPath?: string;
	presetPath?: string;
	maxContextTokens?: number;
	provider?: "faux" | "gemini" | "deepseek";
	model?: string;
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
	let lorebooks: Lorebook[] = [];
	let preset: Preset | undefined;

	if (options.cardPath) {
		const raw = await readFile(options.cardPath);
		const bundle = parseCharacterCard(new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength));
		card = bundle.card;
		lorebooks = bundle.lorebooks;
	}
	if (options.presetPath) {
		const raw = await readFile(options.presetPath);
		const parsed = parsePreset(new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength), options.presetPath);
		preset = parsed.preset;
	}

	const providerName = options.provider ?? "faux";
	let provider: LLMProvider;
	let model: string;

	if (providerName === "gemini") {
		if (!process.env.GEMINI_API_KEY) {
			throw new Error("GEMINI_API_KEY environment variable is required for --provider gemini");
		}
		provider = new GeminiProvider({ apiKey: process.env.GEMINI_API_KEY });
		model = options.model ?? "gemini-2.5-flash";
	} else if (providerName === "deepseek") {
		if (!process.env.DEEPSEEK_API_KEY) {
			throw new Error("DEEPSEEK_API_KEY environment variable is required for --provider deepseek");
		}
		provider = new DeepSeekProvider({ apiKey: process.env.DEEPSEEK_API_KEY });
		model = options.model ?? "deepseek-chat";
	} else {
		provider = new FauxProvider({
			responses: [
				(req, idx) => ({
					content: `[Faux Turn ${idx + 1}] Received prompt (${req.compiledPrompt.totalEstimatedTokens} est. tokens, Tier 0 hash ${req.compiledPrompt.tier0.prefixHash.slice(0, 10)}).`,
				}),
			],
		});
		model = options.model ?? "faux-cli";
	}

	const maxContextTokens = options.maxContextTokens ?? resolvePresetMaxContext(preset);
	const compiler = new PromptCompiler();
	const analyzer = new PromptCacheAnalyzer();
	const history: ChatMessage[] = [];
	let prevCompiled: CompiledPrompt | undefined;

	output.write(`\npi-sillytavern CLI Chat — ${card.name} (${providerName}/${model})\n`);
	output.write(`Type /exit or /quit to leave.\n\n`);
	if (card.firstMes) {
		output.write(`${card.name}: ${card.firstMes}\n\n`);
	}

	const rl = createInterface({ input, output });
	try {
		while (true) {
			const line = (await rl.question("You> ")).trim();
			if (!line) continue;
			if (line === "/exit" || line === "/quit") break;

			const compiled = compiler.compile({
				character: card,
				preset,
				lorebooks,
				history,
				userInput: line,
				...(maxContextTokens ? { options: { maxContextTokens } } : {}),
			});
			const report = prevCompiled ? analyzer.compare(prevCompiled, compiled) : undefined;

			output.write(`${card.name}> `);
			let assistantText = "";
			let cacheHitRate = 0;
			let cacheReadTokens = 0;
			let inputTokens = compiled.totalEstimatedTokens;

			for await (const evt of provider.stream({ compiledPrompt: compiled, model })) {
				if (evt.type === "text_delta") {
					assistantText += evt.text;
					output.write(evt.text);
				} else if (evt.type === "usage") {
					cacheHitRate = evt.usage.cacheHitRate;
					cacheReadTokens = evt.usage.cacheReadTokens;
					inputTokens = evt.usage.inputTokens;
				}
			}

			const expectedPct = report ? Math.round(report.expectedPrefixHitRatio * 100) : 0;
			const actualPct = Math.round(cacheHitRate * 100);
			output.write(
				`\n  [cache: ${actualPct}% (${cacheReadTokens}/${inputTokens} tok) | expected: ${expectedPct}% | T0: ${compiled.tier0.prefixHash.slice(0, 10)}]\n\n`,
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
		}
	} finally {
		rl.close();
	}
}
