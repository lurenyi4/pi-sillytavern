import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import type { GenerateRequest, GenerateResult, LLMProvider, StreamEvent } from "@pi-sillytavern/ai-bridge";
import type { CompiledPrompt } from "@pi-sillytavern/prompt-engine";
import { writeCharacterCardPng } from "@pi-sillytavern/risu-compat";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runReplChat } from "../src/chat.ts";

const MINIMAL_PNG = Buffer.from(
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
	"base64",
);

function createRecordingProvider(captured: CompiledPrompt[]): LLMProvider {
	let turn = 0;
	return {
		name: "recording-cli-provider",
		async complete(req: GenerateRequest): Promise<GenerateResult> {
			captured.push(req.compiledPrompt);
			turn++;
			return {
				provider: "recording-cli-provider",
				model: req.model,
				content: `Reply ${turn}`,
				usage: {
					inputTokens: req.compiledPrompt.totalEstimatedTokens,
					outputTokens: 5,
					cacheReadTokens: 0,
					cacheWriteTokens: 0,
					totalTokens: req.compiledPrompt.totalEstimatedTokens + 5,
					cacheHitRate: 0,
				},
			};
		},
		async *stream(req: GenerateRequest): AsyncGenerator<StreamEvent, void, unknown> {
			captured.push(req.compiledPrompt);
			turn++;
			const text = `Reply ${turn}`;
			yield { type: "text_delta", text };
			yield {
				type: "done",
				content: text,
				usage: {
					inputTokens: req.compiledPrompt.totalEstimatedTokens,
					outputTokens: 5,
					cacheReadTokens: 0,
					cacheWriteTokens: 0,
					totalTokens: req.compiledPrompt.totalEstimatedTokens + 5,
					cacheHitRate: 0,
				},
			};
		},
	};
}

async function driveRepl(options: {
	cardPath?: string;
	lines: string[];
	provider: LLMProvider;
}): Promise<{ stdout: string; stderr: string }> {
	const inputStream = new PassThrough();
	const outputStream = new PassThrough();
	const errorStream = new PassThrough();
	const stdoutChunks: string[] = [];
	const stderrChunks: string[] = [];
	const queue = [...options.lines, "/exit"];

	outputStream.on("data", (chunk) => {
		const text = String(chunk);
		stdoutChunks.push(text);
		if (text.includes("You> ") && queue.length > 0) {
			const nextLine = queue.shift()!;
			queueMicrotask(() => {
				inputStream.write(`${nextLine}\n`);
			});
		}
	});
	errorStream.on("data", (chunk) => stderrChunks.push(String(chunk)));

	await runReplChat({
		cardPath: options.cardPath,
		llmProvider: options.provider,
		input: inputStream,
		output: outputStream,
		errorOutput: errorStream,
	});

	return {
		stdout: stdoutChunks.join(""),
		stderr: stderrChunks.join(""),
	};
}

describe("@pi-sillytavern/cli opening greeting history (Defect 3)", () => {
	let tmpDir: string;

	beforeEach(async () => {
		tmpDir = await mkdtemp(join(tmpdir(), "pi-st-cli-greeting-"));
	});

	afterEach(async () => {
		await rm(tmpDir, { recursive: true, force: true });
	});

	it("records card.firstMes as the initial assistant message in history so PromptCompiler includes it on all turns", async () => {
		const cardPath = join(tmpDir, "lyra.png");
		const greeting = "Welcome aboard the Starlight Express, traveler! Take a seat by the viewport.";
		const pngBytes = writeCharacterCardPng(new Uint8Array(MINIMAL_PNG), {
			id: "lyra-cli",
			spec: "chara_card_v3",
			specVersion: "3.0",
			name: "Lyra",
			description: "Conductor of the Starlight Express.",
			personality: "Warm and witty.",
			scenario: "Departure platform.",
			firstMes: greeting,
			mesExample: "",
			creatorNotes: "",
			systemPrompt: "Stay in character as Lyra.",
			postHistoryInstructions: "",
			alternateGreetings: [],
			tags: [],
			creator: "tester",
			characterVersion: "1.0",
			extensions: {},
		});
		await writeFile(cardPath, pngBytes);

		const captured: CompiledPrompt[] = [];
		const { stdout, stderr } = await driveRepl({
			cardPath,
			lines: ["Where are we headed?", "Sounds exciting!"],
			provider: createRecordingProvider(captured),
		});

		expect(stderr).toBe("");
		expect(stdout).toContain(`Lyra: ${greeting}`);
		expect(captured).toHaveLength(2);

		// Turn 1: Tier 1 history MUST already contain the opening greeting as the first assistant message
		expect(captured[0].tier1.messages).toHaveLength(1);
		expect(captured[0].tier1.messages[0].role).toBe("assistant");
		expect(captured[0].tier1.messages[0].name).toBe("Lyra");
		expect(captured[0].tier1.messages[0].content).toBe(greeting);

		// Turn 2: Tier 1 history preserves [greeting, turn1 user, turn1 assistant] in exact append-only order
		expect(captured[1].tier1.messages).toHaveLength(3);
		expect(captured[1].tier1.messages[0].content).toBe(greeting);
		expect(captured[1].tier1.messages[1].content).toBe("Where are we headed?");
		expect(captured[1].tier1.messages[2].content).toBe("Reply 1");
	});

	it("does not insert an empty greeting message when card.firstMes is blank", async () => {
		const cardPath = join(tmpDir, "silent.png");
		const pngBytes = writeCharacterCardPng(new Uint8Array(MINIMAL_PNG), {
			id: "silent-cli",
			spec: "chara_card_v3",
			specVersion: "3.0",
			name: "Silent",
			description: "Quiet character.",
			personality: "Calm",
			scenario: "Room",
			firstMes: "   ",
			mesExample: "",
			creatorNotes: "",
			systemPrompt: "Stay in character.",
			postHistoryInstructions: "",
			alternateGreetings: [],
			tags: [],
			creator: "tester",
			characterVersion: "1.0",
			extensions: {},
		});
		await writeFile(cardPath, pngBytes);

		const captured: CompiledPrompt[] = [];
		await driveRepl({
			cardPath,
			lines: ["Hello?"],
			provider: createRecordingProvider(captured),
		});

		expect(captured).toHaveLength(1);
		expect(captured[0].tier1.messages).toHaveLength(0);
	});
});
