import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { GenerateRequest, GenerateResult, LLMProvider, StreamEvent } from "@pi-sillytavern/ai-bridge";
import { encodeRisum, writeCharacterCardPng } from "@pi-sillytavern/risu-compat";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { inspectFile, runBenchCache, runCli } from "../src/index.ts";

const MINIMAL_PNG = Buffer.from(
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
	"base64",
);

describe("@pi-sillytavern/cli commands", () => {
	let tmpDir: string;

	beforeEach(async () => {
		tmpDir = await mkdtemp(join(tmpdir(), "pi-st-cli-test-"));
	});

	afterEach(async () => {
		await rm(tmpDir, { recursive: true, force: true });
	});

	it("inspects PNG V3 character cards, detects volatile CBS warnings, and inspects .risum & ST JSON presets", async () => {
		const pngPath = join(tmpDir, "aria.png");
		const pngBytes = writeCharacterCardPng(new Uint8Array(MINIMAL_PNG), {
			id: "aria-v3",
			spec: "chara_card_v3",
			specVersion: "3.0",
			name: "Aria",
			description: "Archivist of the Orbital Library. Current time: {{time}}",
			personality: "Analytical",
			scenario: "Observation deck",
			firstMes: "Hello!",
			mesExample: "",
			creatorNotes: "",
			systemPrompt: "Stay in character.",
			postHistoryInstructions: "",
			alternateGreetings: [],
			tags: ["demo"],
			creator: "test",
			characterVersion: "1.0",
			characterBook: {
				id: "aria-book",
				name: "Aria Book",
				entries: [
					{
						uid: "e1",
						keys: ["library"],
						secondaryKeys: [],
						comment: "Constant Core",
						content: "The library orbits Earth.",
						constant: true,
						selective: false,
						insertionOrder: 1,
						enabled: true,
					},
				],
			},
			extensions: {},
		});
		await writeFile(pngPath, pngBytes);

		const pngSummary = await inspectFile(pngPath);
		expect(pngSummary.kind).toBe("character");
		expect(pngSummary.name).toBe("Aria");
		expect(pngSummary.lorebookCount).toBe(1);
		expect(pngSummary.constantLorebookEntries).toBe(1);
		expect(pngSummary.warnings.length).toBeGreaterThan(0);
		expect(pngSummary.warnings[0]).toContain("time");

		// Test CLI stdout wiring for `pi-st inspect`
		const out: string[] = [];
		const err: string[] = [];
		const exitCode = await runCli(["inspect", pngPath], {
			write: (s) => out.push(s),
			error: (s) => err.push(s),
		});
		expect(exitCode).toBe(0);
		expect(err).toHaveLength(0);
		expect(out.join("\n")).toContain("Name: Aria");

		// Test .risum inspection
		const risumPath = join(tmpDir, "mod.risum");
		const risumBytes = encodeRisum({
			id: "mod-1",
			name: "Orbital HUD Module",
			description: "Adds status HUD",
			regex: [{ comment: "Trim", in: "foo", out: "bar", type: "editdisplay" }],
			lorebook: [{ key: "hud", comment: "HUD Info", content: "HUD active", alwaysActive: true }],
		});
		await writeFile(risumPath, risumBytes);
		const risumSummary = await inspectFile(risumPath);
		expect(risumSummary.kind).toBe("module");
		expect(risumSummary.name).toBe("Orbital HUD Module");
		expect(risumSummary.regexScriptsCount).toBe(1);
		expect(risumSummary.lorebookEntries).toBe(1);

		// Test ST JSON preset inspection
		const presetPath = join(tmpDir, "preset.json");
		await writeFile(
			presetPath,
			JSON.stringify({
				name: "DeepSeek Roleplay Preset",
				prompts: [
					{ identifier: "main", name: "System", role: "system", content: "Be concise.", enabled: true },
					{ identifier: "chatHistory", name: "Chat History", marker: true, enabled: true },
				],
			}),
		);
		const presetSummary = await inspectFile(presetPath);
		expect(presetSummary.kind).toBe("preset");
		expect(presetSummary.name).toBe("DeepSeek Roleplay Preset");
		expect(presetSummary.tier0Blocks).toBeGreaterThanOrEqual(1);
	});

	it("runs bench-cache across multiple turns with stable Tier 0 prefix and >80% hit rate", async () => {
		const cardPath = join(tmpDir, "bench-card.png");
		const staticLore = "Detailed static world lore that stays locked in Tier 0. ".repeat(35);
		const pngBytes = writeCharacterCardPng(new Uint8Array(MINIMAL_PNG), {
			id: "bench-char",
			spec: "chara_card_v3",
			specVersion: "3.0",
			name: "Chronos",
			description: `Chronos is the keeper of the archive. ${staticLore}`,
			personality: "Steadfast and articulate.",
			scenario: "Inside the Starlit Archive.",
			firstMes: "Welcome.",
			mesExample: "",
			creatorNotes: "",
			systemPrompt: "You are Chronos. Keep responses concise and in character.",
			postHistoryInstructions: "",
			alternateGreetings: [],
			tags: [],
			creator: "test",
			characterVersion: "1.0",
			extensions: {},
		});
		await writeFile(cardPath, pngBytes);

		const result = await runBenchCache({
			cardPath,
			turns: 4,
			provider: "faux",
		});

		expect(result.cardName).toBe("Chronos");
		expect(result.turns).toHaveLength(4);
		const baseHash = result.turns[0].prefixHash;
		for (const row of result.turns.slice(1)) {
			expect(row.prefixHash).toBe(baseHash);
			expect(row.tier0Preserved).toBe(true);
			expect(row.tier1Preserved).toBe(true);
		}
		expect(result.averageTurn2PlusHitRate).toBeGreaterThan(0.8);
		expect(result.report).toContain("Avg Turn 2+ Prefix Hit Rate");

		// Verify CLI invocation
		const out: string[] = [];
		const code = await runCli(["bench-cache", "--card", cardPath, "--turns", "3", "--provider", "faux"], {
			write: (s) => out.push(s),
			error: () => {},
		});
		expect(code).toBe(0);
		expect(out.join("\n")).toContain("pi-sillytavern Cache Benchmark");
	});

	it("preserves sticky hysteresis previousCheckpointIndex across long-context bench-cache turns", async () => {
		const cardPath = join(tmpDir, "long-ctx-card.png");
		const presetPath = join(tmpDir, "tight-ctx-preset.json");
		const pngBytes = writeCharacterCardPng(new Uint8Array(MINIMAL_PNG), {
			id: "long-ctx-char",
			spec: "chara_card_v3",
			specVersion: "3.0",
			name: "Vega",
			description: "Keeper of long conversations.",
			personality: "Concise.",
			scenario: "Archive.",
			firstMes: "Ready.",
			mesExample: "",
			creatorNotes: "",
			systemPrompt: "Stay in character.",
			postHistoryInstructions: "",
			alternateGreetings: [],
			tags: [],
			creator: "test",
			characterVersion: "1.0",
			extensions: {},
		});
		await writeFile(cardPath, pngBytes);
		// Small max_context so Tier 1 compaction triggers during an 8-turn benchmark
		await writeFile(
			presetPath,
			JSON.stringify({
				name: "Tight Context Preset",
				max_context: 300,
				openai_max_tokens: 64,
				prompts: [
					{ identifier: "main", name: "System", role: "system", content: "Be concise.", enabled: true },
					{ identifier: "chatHistory", name: "Chat History", marker: true, enabled: true },
				],
			}),
		);

		const result = await runBenchCache({
			cardPath,
			presetPath,
			turns: 10,
			provider: "faux",
			maxContextTokens: 250,
		});

		expect(result.turns).toHaveLength(10);
		// Compaction must have advanced checkpointIndex at least once
		const maxCheckpoint = Math.max(...result.turns.map((r) => r.checkpointIndex));
		expect(maxCheckpoint).toBeGreaterThan(0);

		// Once compacted, sticky hysteresis should hold checkpointIndex steady across at least one subsequent turn
		let stickyTransitions = 0;
		for (let i = 1; i < result.turns.length; i++) {
			const prev = result.turns[i - 1];
			const curr = result.turns[i];
			expect(curr.checkpointIndex).toBeGreaterThanOrEqual(prev.checkpointIndex);
			if (prev.checkpointIndex > 0 && curr.checkpointIndex === prev.checkpointIndex) {
				stickyTransitions++;
				expect(curr.tier1Preserved).toBe(true);
			}
		}
		expect(stickyTransitions).toBeGreaterThan(0);
	});

	it("reports real 0% provider cache miss truthfully in bench-cache without masking by expectedHitRate", async () => {
		const cardPath = join(tmpDir, "zero-miss-card.png");
		const staticLore = "Detailed static world lore that stays locked in Tier 0. ".repeat(35);
		const pngBytes = writeCharacterCardPng(new Uint8Array(MINIMAL_PNG), {
			id: "zero-miss-char",
			spec: "chara_card_v3",
			specVersion: "3.0",
			name: "ZeroMiss",
			description: `Keeper of truth. ${staticLore}`,
			personality: "Direct.",
			scenario: "Archive.",
			firstMes: "Hello.",
			mesExample: "",
			creatorNotes: "",
			systemPrompt: "Stay in character.",
			postHistoryInstructions: "",
			alternateGreetings: [],
			tags: [],
			creator: "test",
			characterVersion: "1.0",
			extensions: {},
		});
		await writeFile(cardPath, pngBytes);

		const zeroHitProvider: LLMProvider = {
			name: "mock-zero-cache",
			async complete(req: GenerateRequest): Promise<GenerateResult> {
				const inputTokens = req.compiledPrompt.totalEstimatedTokens;
				return {
					content: "Consistent reply with zero provider cache read.",
					provider: "mock-zero-cache",
					model: "mock-v1",
					usage: {
						inputTokens,
						outputTokens: 12,
						cacheReadTokens: 0,
						cacheWriteTokens: 0,
						totalTokens: inputTokens + 12,
						cacheHitRate: 0,
					},
				};
			},
			async *stream(_req: GenerateRequest): AsyncGenerator<StreamEvent, void, unknown> {
				// unused in bench-cache
			},
		};

		const result = await runBenchCache({
			cardPath,
			turns: 4,
			llmProvider: zeroHitProvider,
			model: "mock-v1",
		});

		expect(result.turns).toHaveLength(4);
		for (const row of result.turns.slice(1)) {
			expect(row.providerHitRate).toBe(0);
			expect(row.cacheReadTokens).toBe(0);
			expect(row.expectedHitRate).toBeGreaterThan(0.8);
		}
		expect(result.averageTurn2PlusHitRate).toBe(0);
		expect(result.averageTurn2PlusExpectedHitRate).toBeGreaterThan(0.8);
		expect(result.report).toContain("Avg Turn 2+ Prefix Hit Rate (Provider): 0.0%");
		expect(result.report).toContain("Theoretical Prefix Est.:");
	});
});
