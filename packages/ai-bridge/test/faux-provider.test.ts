import type { CharacterCard } from "@pi-sillytavern/core";
import { PromptCompiler } from "@pi-sillytavern/prompt-engine";
import { describe, expect, it } from "vitest";
import { AIBridgeClient, FauxProvider } from "../src/index.ts";

function makeCharacter(): CharacterCard {
	return {
		id: "char-faux",
		spec: "chara_card_v3",
		specVersion: "3.0",
		name: "Echo",
		description: "A minimalist test companion.",
		personality: "Deterministic.",
		scenario: "Unit test chamber.",
		firstMes: "Ready.",
		mesExample: "",
		creatorNotes: "",
		systemPrompt: "Respond deterministically.",
		postHistoryInstructions: "",
		alternateGreetings: [],
		tags: [],
		creator: "tester",
		characterVersion: "1.0",
		extensions: {},
	};
}

describe("FauxProvider & AIBridgeClient", () => {
	const compiler = new PromptCompiler();

	it("streams deterministic chunks and simulates prefix cache hits across turns", async () => {
		const faux = new FauxProvider({
			responses: [
				{ reasoning: "Thinking...", content: "First deterministic reply.", chunkSize: 8 },
				{ content: "Second reply hitting cache.", chunkSize: 10 },
			],
		});
		const client = new AIBridgeClient([faux]);
		expect(client.listProviders()).toEqual(["faux"]);

		const character = makeCharacter();
		const turn1 = compiler.compile({ character, history: [], userInput: "Turn 1" });
		const turn2 = compiler.compile({ character, history: [], userInput: "Turn 2" });

		const res1 = await client.complete("faux", { compiledPrompt: turn1, model: "faux-1" });
		expect(res1.content).toBe("First deterministic reply.");
		expect(res1.reasoning).toBe("Thinking...");
		expect(res1.usage.cacheReadTokens).toBe(0);
		expect(res1.usage.cacheHitRate).toBe(0);

		const res2 = await client.complete("faux", { compiledPrompt: turn2, model: "faux-1" });
		expect(res2.content).toBe("Second reply hitting cache.");
		expect(res2.usage.cacheReadTokens).toBe(turn2.cacheablePrefixTokens);
		expect(res2.usage.cacheHitRate).toBeGreaterThan(0);
		expect(faux.recordedRequests).toHaveLength(2);
	});

	it("respects AbortSignal during streaming", async () => {
		const faux = new FauxProvider({
			responses: [{ content: "This is a long response that will be aborted.", chunkSize: 5 }],
		});
		const compiled = compiler.compile({ character: makeCharacter(), history: [], userInput: "Go" });
		const controller = new AbortController();

		await expect(async () => {
			for await (const event of faux.stream({
				compiledPrompt: compiled,
				model: "faux-1",
				signal: controller.signal,
			})) {
				if (event.type === "text_delta") {
					controller.abort();
				}
			}
		}).rejects.toThrow(/aborted/i);
	});
});
