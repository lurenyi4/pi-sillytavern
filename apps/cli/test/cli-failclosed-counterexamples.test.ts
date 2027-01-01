import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import type { GenerateRequest, GenerateResult, LLMProvider, StreamEvent } from "@pi-sillytavern/ai-bridge";
import { collectStreamCompletion } from "@pi-sillytavern/ai-bridge";
import { writeCharacterCardPng } from "@pi-sillytavern/risu-compat";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runBenchCache, runCli, runReplChat } from "../src/index.ts";

const MINIMAL_PNG = Buffer.from(
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
	"base64",
);

describe("@pi-sillytavern/cli fail-closed provider & REPL stream counterexamples", () => {
	let tmpDir: string;
	let cardPath: string;
	const origGemini = process.env.GEMINI_API_KEY;
	const origDeepSeek = process.env.DEEPSEEK_API_KEY;

	beforeEach(async () => {
		tmpDir = await mkdtemp(join(tmpdir(), "pi-st-cli-failclosed-"));
		cardPath = join(tmpDir, "card.png");
		const pngBytes = writeCharacterCardPng(new Uint8Array(MINIMAL_PNG), {
			id: "failclosed-char",
			spec: "chara_card_v3",
			specVersion: "3.0",
			name: "Guard",
			description: "Fail-closed test character.",
			personality: "Strict.",
			scenario: "Terminal.",
			firstMes: "Ready.",
			mesExample: "",
			creatorNotes: "",
			systemPrompt: "Stay concise.",
			postHistoryInstructions: "",
			alternateGreetings: [],
			tags: [],
			creator: "test",
			characterVersion: "1.0",
			extensions: {},
		});
		await writeFile(cardPath, pngBytes);
		delete process.env.GEMINI_API_KEY;
		delete process.env.DEEPSEEK_API_KEY;
	});

	afterEach(async () => {
		if (origGemini === undefined) delete process.env.GEMINI_API_KEY;
		else process.env.GEMINI_API_KEY = origGemini;
		if (origDeepSeek === undefined) delete process.env.DEEPSEEK_API_KEY;
		else process.env.DEEPSEEK_API_KEY = origDeepSeek;
		await rm(tmpDir, { recursive: true, force: true });
	});

	it("bench-cache fails closed instead of falling back to FauxProvider when API keys are missing", async () => {
		await expect(runBenchCache({ cardPath, turns: 2, provider: "gemini" })).rejects.toThrow(/GEMINI_API_KEY/);
		await expect(runBenchCache({ cardPath, turns: 2, provider: "deepseek" })).rejects.toThrow(/DEEPSEEK_API_KEY/);
	});

	it("runCli rejects unknown --provider values with exit code 1 for both bench-cache and chat", async () => {
		const errBench: string[] = [];
		const codeBench = await runCli(["bench-cache", "--card", cardPath, "--provider", "openai-typo"], {
			write: () => {},
			error: (s) => errBench.push(s),
		});
		expect(codeBench).toBe(1);
		expect(errBench.join("\n")).toContain('Unknown provider "openai-typo"');

		const errChat: string[] = [];
		const codeChat = await runCli(["chat", "--provider", "invalid-provider"], {
			write: () => {},
			error: (s) => errChat.push(s),
		});
		expect(codeChat).toBe(1);
		expect(errChat.join("\n")).toContain('Unknown provider "invalid-provider"');
	});

	it("runReplChat does not commit empty assistant turns or mutate history/prevCompiled on stream error or missing done", async () => {
		const recordedHistoryLengths: number[] = [];
		let callCount = 0;

		const flakyProvider: LLMProvider = {
			name: "flaky",
			async *stream(req: GenerateRequest): AsyncGenerator<StreamEvent, void, unknown> {
				callCount++;
				// Tier 1 messages correspond to committed chat history
				recordedHistoryLengths.push(req.compiledPrompt.tier1.messages.length);
				if (callCount === 1) {
					// Turn 1: yields an error event without throwing
					yield { type: "start", provider: "flaky", model: req.model };
					yield { type: "error", error: new Error("simulated provider error event") };
					return;
				}
				if (callCount === 2) {
					// Turn 2: yields partial text and exits without a terminal done event
					yield { type: "start", provider: "flaky", model: req.model };
					yield { type: "text_delta", text: "truncated" };
					return;
				}
				// Turn 3: succeeds cleanly
				yield { type: "start", provider: "flaky", model: req.model };
				yield { type: "text_delta", text: "Clean reply." };
				yield {
					type: "done",
					content: "Clean reply.",
					usage: {
						inputTokens: 50,
						outputTokens: 5,
						cacheReadTokens: 0,
						cacheWriteTokens: 0,
						totalTokens: 55,
						cacheHitRate: 0,
					},
				};
			},
			async complete(req: GenerateRequest): Promise<GenerateResult> {
				return collectStreamCompletion(this.name, req.model, this.stream(req));
			},
		};

		const inputStream = new PassThrough();
		const stdoutChunks: string[] = [];
		const stderrChunks: string[] = [];
		const pendingLines = ["first attempt", "second attempt", "third attempt", "/exit"];
		const outputStream = new PassThrough();
		outputStream.on("data", (chunk) => {
			const text = String(chunk);
			stdoutChunks.push(text);
			if (text.includes("You> ") && pendingLines.length > 0) {
				const nextLine = pendingLines.shift()!;
				queueMicrotask(() => {
					inputStream.write(`${nextLine}\n`);
				});
			}
		});
		const errorStream = new PassThrough();
		errorStream.on("data", (chunk) => stderrChunks.push(String(chunk)));

		await runReplChat({
			llmProvider: flakyProvider,
			input: inputStream,
			output: outputStream,
			errorOutput: errorStream,
		});

		expect(callCount).toBe(3);
		// History starts with the 1 opening greeting (card.firstMes); none of the failed turns (1 and 2) should have polluted history before turn 3!
		expect(recordedHistoryLengths).toEqual([1, 1, 1]);
		const stderrText = stderrChunks.join("");
		expect(stderrText).toContain("simulated provider error event");
		expect(stderrText).toContain("without a terminal done event");
		expect(stdoutChunks.join("")).toContain("Clean reply.");
	});
});
