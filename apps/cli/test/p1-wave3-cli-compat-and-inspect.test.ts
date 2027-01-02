import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import type { GenerateRequest, GenerateResult, LLMProvider, StreamEvent } from "@pi-sillytavern/ai-bridge";
import { afterEach, describe, expect, it } from "vitest";
import { inspectFile, runBenchCache, runReplChat } from "../src/index.ts";

let tempDir: string | undefined;

afterEach(async () => {
	if (tempDir) {
		await rm(tempDir, { recursive: true, force: true });
		tempDir = undefined;
	}
});

describe("Wave 3 P1-5 & P1-7B: CLI inspect Risu lorebook parity and CLI chat/bench compat preprocessing", () => {
	it("P1-5 sibling: inspectFile classifies Risu standalone lorebook as lorebook and RisuM JSON as module", async () => {
		tempDir = await mkdtemp(join(tmpdir(), "pi-st-cli-wave3-inspect-"));
		const lorePath = join(tempDir, "risu-lore.json");
		await writeFile(
			lorePath,
			JSON.stringify({
				type: "risu",
				name: "Risu Lorebook",
				data: [{ key: "wyvern", content: "Wyverns have two legs.", insertorder: 100 }],
			}),
			"utf8",
		);
		const loreSummary = await inspectFile(lorePath);
		expect(loreSummary.kind).toBe("lorebook");
		expect(loreSummary.lorebookEntries).toBe(1);

		const modPath = join(tempDir, "risu-mod.json");
		await writeFile(
			modPath,
			JSON.stringify({
				type: "risuModule",
				module: {
					id: "mod-1",
					name: "Inspectable Module",
					lorebook: [{ key: "griffin", content: "Eagle and lion.", insertorder: 50 }],
					regex: [],
					trigger: [],
				},
			}),
			"utf8",
		);
		const modSummary = await inspectFile(modPath);
		expect(modSummary.kind).toBe("module");
		expect(modSummary.name).toBe("Inspectable Module");
		expect(modSummary.lorebookEntries).toBe(1);
	});

	it("P1-7B: runReplChat and runBenchCache apply CBS, lorebooks, and prompt-only regex scripts and display unknown cache-read as --%", async () => {
		tempDir = await mkdtemp(join(tmpdir(), "pi-st-cli-wave3-compat-"));
		const cardPath = join(tempDir, "compat-card.json");
		await writeFile(
			cardPath,
			JSON.stringify({
				spec: "chara_card_v2",
				spec_version: "2.0",
				data: {
					name: "Astra",
					description: "Companion {{char}} greeting {{user}} on {{date}}.",
					personality: "Witty",
					scenario: "Starship",
					first_mes: "Hello {{user}}, I am {{char}}.",
					mes_example: "",
					system_prompt: "You are {{char}}.",
					character_book: {
						name: "Ship Codex",
						entries: [
							{
								id: 1,
								keys: ["warp"],
								content: "WARP_LORE_ACTIVE",
								enabled: true,
								constant: false,
								insertion_order: 100,
							},
						],
					},
					extensions: {
						regex_scripts: [
							{
								id: "r1",
								scriptName: "Prompt Rewrite",
								findRegex: "/SECRET_WORD/g",
								replaceString: "REDACTED_WORD",
								placement: [1],
								disabled: false,
								promptOnly: true,
								markdownOnly: false,
							},
						],
					},
				},
			}),
			"utf8",
		);

		const seenPrompts: string[] = [];
		const capturingProvider: LLMProvider = {
			name: "faux",
			async *stream(req: GenerateRequest): AsyncGenerator<StreamEvent, void, unknown> {
				seenPrompts.push(req.compiledPrompt.fullCanonical);
				yield { type: "start", provider: "faux", model: req.model };
				yield { type: "text_delta", text: "Acknowledged." };
				yield {
					type: "usage",
					usage: {
						inputTokens: req.compiledPrompt.totalEstimatedTokens,
						outputTokens: 5,
						cacheWriteTokens: 0,
						totalTokens: req.compiledPrompt.totalEstimatedTokens + 5,
					},
				};
				yield {
					type: "done",
					content: "Acknowledged.",
					usage: {
						inputTokens: req.compiledPrompt.totalEstimatedTokens,
						outputTokens: 5,
						cacheWriteTokens: 0,
						totalTokens: req.compiledPrompt.totalEstimatedTokens + 5,
					},
					finishReason: "stop",
				};
			},
			async complete(req: GenerateRequest): Promise<GenerateResult> {
				seenPrompts.push(req.compiledPrompt.fullCanonical);
				return {
					provider: "faux",
					model: req.model,
					content: "Bench reply.",
					usage: {
						inputTokens: req.compiledPrompt.totalEstimatedTokens,
						outputTokens: 5,
						cacheWriteTokens: 0,
						totalTokens: req.compiledPrompt.totalEstimatedTokens + 5,
					},
					finishReason: "stop",
				};
			},
		};

		const input = new PassThrough();
		const output = new PassThrough();
		const errorOutput = new PassThrough();
		let outText = "";
		output.on("data", (chunk) => {
			outText += String(chunk);
		});

		const chatPromise = runReplChat({
			cardPath,
			llmProvider: capturingProvider,
			input,
			output,
			errorOutput,
		});
		input.write("Engage warp with SECRET_WORD\n/exit\n");
		input.end();
		await chatPromise;

		expect(seenPrompts).toHaveLength(1);
		expect(seenPrompts[0]).toContain("Companion Astra greeting User");
		expect(seenPrompts[0]).not.toContain("1970-01-01");
		expect(seenPrompts[0]).toContain("WARP_LORE_ACTIVE");
		expect(seenPrompts[0]).toContain("REDACTED_WORD");
		expect(seenPrompts[0]).not.toContain("SECRET_WORD");
		expect(outText).toContain("Hello User, I am Astra.");
		expect(outText).toContain("[cache: --% (--/");

		// Verify runBenchCache also applies compat CBS & preserves undefined cacheReadTokens
		const benchRes = await runBenchCache({
			cardPath,
			turns: 2,
			llmProvider: capturingProvider,
		});
		expect(benchRes.turns).toHaveLength(2);
		expect(benchRes.turns[0].cacheReadTokens).toBeUndefined();
		expect(benchRes.turns[0].providerHitRate).toBeUndefined();
		expect(seenPrompts[1]).toContain("Companion Astra greeting User");
		expect(seenPrompts[1]).not.toContain("{{char}}");
	});
});
