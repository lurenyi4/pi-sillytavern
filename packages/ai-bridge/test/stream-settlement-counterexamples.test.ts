import { type CharacterCard, createScopedVariables } from "@pi-sillytavern/core";
import { PromptCompiler } from "@pi-sillytavern/prompt-engine";
import { describe, expect, it, vi } from "vitest";
import {
	collectStreamCompletion,
	type GeminiClientLike,
	GeminiProvider,
	type GeminiStreamChunkLike,
	type StreamEvent,
} from "../src/index.ts";

function makeCharacter(): CharacterCard {
	return {
		id: "char-stream-guard",
		spec: "chara_card_v3",
		specVersion: "3.0",
		name: "Vesper",
		description: "Guardian of stream settlement.",
		personality: "Strict.",
		scenario: "Observatory.",
		firstMes: "Ready.",
		mesExample: "",
		creatorNotes: "",
		systemPrompt: "Stay concise.",
		postHistoryInstructions: "",
		alternateGreetings: [],
		tags: [],
		creator: "tester",
		characterVersion: "1.0",
		extensions: {},
	};
}

async function* asAsyncIterable<T>(items: T[]): AsyncGenerator<T> {
	for (const item of items) {
		yield item;
	}
}

describe("ai-bridge fail-closed stream settlement counterexamples", () => {
	const compiler = new PromptCompiler();

	it("collectStreamCompletion throws on error events instead of returning synthetic empty GenerateResult", async () => {
		const events = asAsyncIterable<StreamEvent>([
			{ type: "start", provider: "mock", model: "mock-1" },
			{ type: "text_delta", text: "partial" },
			{ type: "error", error: new Error("upstream 502 bad gateway") },
		]);

		await expect(collectStreamCompletion("mock", "mock-1", events)).rejects.toThrow("upstream 502 bad gateway");
	});

	it("collectStreamCompletion throws when stream ends with partial deltas and no terminal done event", async () => {
		const events = asAsyncIterable<StreamEvent>([
			{ type: "start", provider: "mock", model: "mock-1" },
			{ type: "text_delta", text: "truncated output" },
		]);

		await expect(collectStreamCompletion("mock", "mock-1", events)).rejects.toThrow(/without a terminal done event/i);
	});

	it("collectStreamCompletion throws on completely empty 0-event stream", async () => {
		const events = asAsyncIterable<StreamEvent>([]);
		await expect(collectStreamCompletion("mock", "mock-1", events)).rejects.toThrow(/without a terminal done event/i);
	});

	it("GeminiProvider fails closed on 0-chunk upstream stream without emitting fake done", async () => {
		const generateContentStream = vi.fn(async () => asAsyncIterable<GeminiStreamChunkLike>([]));
		const mockClient: GeminiClientLike = {
			models: { generateContentStream },
		};
		const provider = new GeminiProvider({ client: mockClient });
		const compiled = compiler.compile({
			character: makeCharacter(),
			history: [],
			userInput: "Hello",
			variables: createScopedVariables(),
		});

		const observed: StreamEvent[] = [];
		await expect(async () => {
			for await (const evt of provider.stream({ compiledPrompt: compiled, model: "gemini-2.5-flash" })) {
				observed.push(evt);
			}
		}).rejects.toThrow(/empty stream response/i);

		expect(observed.some((e) => e.type === "done")).toBe(false);
		expect(observed.some((e) => e.type === "error")).toBe(true);

		await expect(provider.complete({ compiledPrompt: compiled, model: "gemini-2.5-flash" })).rejects.toThrow(
			/empty stream response/i,
		);
	});

	it("GeminiProvider fails closed if signal is aborted after chunks without emitting done", async () => {
		const controller = new AbortController();
		const generateContentStream = vi.fn(async () =>
			(async function* (): AsyncGenerator<GeminiStreamChunkLike> {
				yield { candidates: [{ content: { parts: [{ text: "half" }] } }] };
				controller.abort();
			})(),
		);
		const provider = new GeminiProvider({
			client: { models: { generateContentStream } },
		});
		const compiled = compiler.compile({
			character: makeCharacter(),
			history: [],
			userInput: "Abort me",
			variables: createScopedVariables(),
		});

		const observed: StreamEvent[] = [];
		await expect(async () => {
			for await (const evt of provider.stream({
				compiledPrompt: compiled,
				model: "gemini-2.5-flash",
				signal: controller.signal,
			})) {
				observed.push(evt);
			}
		}).rejects.toThrow(/Generation aborted/i);

		expect(observed.some((e) => e.type === "done")).toBe(false);
		expect(observed.some((e) => e.type === "error")).toBe(true);
	});
});
