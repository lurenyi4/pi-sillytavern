import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CharacterCard } from "@pi-sillytavern/core";
import { PromptCompiler } from "@pi-sillytavern/prompt-engine";
import { afterEach, describe, expect, it } from "vitest";
import { runBenchCache } from "../src/bench-cache.ts";
import { compileCliCompatPrompt, prepareCliCompatState } from "../src/cli-compat.ts";

const createdDirs: string[] = [];

afterEach(async () => {
	while (createdDirs.length > 0) {
		const dir = createdDirs.pop();
		if (dir) {
			await rm(dir, { recursive: true, force: true });
		}
	}
});

describe("Wave 2 CLI: #12 EJS parity & #8 simulated Faux telemetry", () => {
	it("[#12] compileCliCompatPrompt executes EJS templates identically to server PromptTemplatePlugin", async () => {
		const card: CharacterCard = {
			id: "cli-ejs-card",
			spec: "chara_card_v3",
			specVersion: "3.0",
			name: "EJS Bot",
			description: "A test card with EJS lorebook.",
			personality: "Helpful.",
			scenario: "Lab.",
			firstMes: "Hello.",
			mesExample: "",
			systemPrompt: "System prompt.",
			postHistoryInstructions: "",
			alternateGreetings: [],
			tags: [],
			creator: "test",
			creatorNotes: "",
			characterVersion: "1.0",
			extensions: {},
			characterBook: {
				id: "cli-ejs-book",
				name: "EJS Book",
				enabled: true,
				entries: [
					{
						uid: "ejs-1",
						keys: ["status"],
						secondaryKeys: [],
						content: '<% setvar("hp", 42); %>HP=<%= getvar("hp") %>',
						comment: "Status",
						enabled: true,
						constant: false,
						selective: false,
						insertionOrder: 10,
						position: "after_char",
					},
				],
			},
		};

		const state = prepareCliCompatState({ character: card });
		const compiled = await compileCliCompatPrompt(new PromptCompiler(), state, {
			history: [],
			userInput: "Check status now",
		});

		const allText = compiled.allMessages.map((m) => m.content).join("\n");
		expect(allText).toContain("HP=42");
		expect(allText).not.toContain("<%");
		expect(state.variables.chat.hp).toBe(42);
	});

	it("[#8] runCacheBenchmark explicitly marks Faux telemetry as simulated", async () => {
		const dir = await mkdtemp(join(tmpdir(), "pi-st-cli-w2-"));
		createdDirs.push(dir);
		const cardPath = join(dir, "card.json");
		await writeFile(
			cardPath,
			JSON.stringify({
				spec: "chara_card_v2",
				spec_version: "2.0",
				data: {
					name: "BenchChar",
					description: "Long description ".repeat(20),
					personality: "Calm",
					scenario: "Archive",
					first_mes: "Hello",
					mes_example: "",
				},
			}),
		);

		const result = await runBenchCache({
			cardPath,
			provider: "faux",
			turns: 2,
		});

		expect(result.telemetrySimulated).toBe(true);
		expect(result.turns.every((t) => t.telemetrySimulated === true)).toBe(true);
		expect(result.report).toContain("(simulated telemetry)");
		expect(result.report).toContain("Avg Turn 2+ Prefix Hit Rate (Simulated):");
		expect(result.report).not.toContain("Avg Turn 2+ Prefix Hit Rate (Provider):");
	});
});
