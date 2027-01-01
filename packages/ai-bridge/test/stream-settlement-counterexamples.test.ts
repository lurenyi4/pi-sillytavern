import { type CharacterCard, createScopedVariables } from "@pi-sillytavern/core";
import { PromptCompiler } from "@pi-sillytavern/prompt-engine";
import { describe, expect, it, vi } from "vitest";
import {
	AnthropicProvider,
	collectStreamCompletion,
	DeepSeekProvider,
	type GeminiClientLike,
	GeminiProvider,
	type GeminiStreamChunkLike,
	GoogleCloudCodeAssistProvider,
	type OpenAICompatibleChunkLike,
	OpenAIResponsesProvider,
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

	const makeSseResponse = (body: string) =>
		new Response(body, {
			status: 200,
			headers: { "content-type": "text/event-stream; charset=utf-8" },
		});

	it("AnthropicProvider fails closed on mid-stream EOF without message_stop/stop_reason and on truncated SSE JSON", async () => {
		const compiled = compiler.compile({
			character: makeCharacter(),
			history: [],
			userInput: "Truncate me",
			variables: createScopedVariables(),
		});

		// 1. Mid-stream EOF after message_start + 1 delta without message_stop or stop_reason
		const eofProvider = new AnthropicProvider({
			apiKey: "test-key",
			fetch: vi.fn(async () =>
				makeSseResponse(
					[
						'data: {"type":"message_start","message":{"usage":{"input_tokens":10,"output_tokens":1}}}\n\n',
						'data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"partial"}}\n\n',
					].join(""),
				),
			) as typeof fetch,
		});
		const eofEvents: StreamEvent[] = [];
		await expect(async () => {
			for await (const evt of eofProvider.stream({ compiledPrompt: compiled, model: "claude-sonnet-4-20250514" })) {
				eofEvents.push(evt);
			}
		}).rejects.toThrow(/prematurely|message_stop|stop_reason/i);
		expect(eofEvents.some((e) => e.type === "done")).toBe(false);
		expect(eofEvents.some((e) => e.type === "error")).toBe(true);

		// 2. Truncated / malformed JSON data: frame
		const badJsonProvider = new AnthropicProvider({
			apiKey: "test-key",
			fetch: vi.fn(async () =>
				makeSseResponse('data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"cut'),
			) as typeof fetch,
		});
		const badJsonEvents: StreamEvent[] = [];
		await expect(async () => {
			for await (const evt of badJsonProvider.stream({ compiledPrompt: compiled, model: "claude-sonnet-4-20250514" })) {
				badJsonEvents.push(evt);
			}
		}).rejects.toThrow(/malformed SSE JSON/i);
		expect(badJsonEvents.some((e) => e.type === "done")).toBe(false);
		expect(badJsonEvents.some((e) => e.type === "error")).toBe(true);
	});

	it("OpenAIResponsesProvider fails closed on mid-stream EOF without terminal event and on truncated SSE JSON", async () => {
		const compiled = compiler.compile({
			character: makeCharacter(),
			history: [],
			userInput: "Truncate me",
			variables: createScopedVariables(),
		});

		// 1. Mid-stream EOF after delta without response.completed/done/incomplete
		const eofProvider = new OpenAIResponsesProvider({
			apiKey: "test-key",
			fetch: vi.fn(async () =>
				makeSseResponse('data: {"type":"response.output_text.delta","delta":"partial"}\n\n'),
			) as typeof fetch,
		});
		const eofEvents: StreamEvent[] = [];
		await expect(async () => {
			for await (const evt of eofProvider.stream({ compiledPrompt: compiled, model: "gpt-5" })) {
				eofEvents.push(evt);
			}
		}).rejects.toThrow(/prematurely|terminal/i);
		expect(eofEvents.some((e) => e.type === "done")).toBe(false);
		expect(eofEvents.some((e) => e.type === "error")).toBe(true);

		// 2. Truncated / malformed JSON data: frame
		const badJsonProvider = new OpenAIResponsesProvider({
			apiKey: "test-key",
			fetch: vi.fn(async () =>
				makeSseResponse('data: {"type":"response.output_text.delta","delta":"cut'),
			) as typeof fetch,
		});
		const badJsonEvents: StreamEvent[] = [];
		await expect(async () => {
			for await (const evt of badJsonProvider.stream({ compiledPrompt: compiled, model: "gpt-5" })) {
				badJsonEvents.push(evt);
			}
		}).rejects.toThrow(/malformed SSE JSON/i);
		expect(badJsonEvents.some((e) => e.type === "done")).toBe(false);
		expect(badJsonEvents.some((e) => e.type === "error")).toBe(true);
	});

	it("DeepSeekProvider fails closed on mid-stream EOF without finish_reason and on truncated SSE JSON", async () => {
		const compiled = compiler.compile({
			character: makeCharacter(),
			history: [],
			userInput: "Truncate me",
			variables: createScopedVariables(),
		});

		// 1. Mid-stream EOF after delta chunk without finish_reason
		const eofProvider = new DeepSeekProvider({
			client: {
				chat: {
					completions: {
						create: vi.fn(async () =>
							asAsyncIterable<OpenAICompatibleChunkLike>([{ choices: [{ delta: { content: "partial" } }] }]),
						),
					},
				},
			},
		});
		const eofEvents: StreamEvent[] = [];
		await expect(async () => {
			for await (const evt of eofProvider.stream({ compiledPrompt: compiled, model: "deepseek-chat" })) {
				eofEvents.push(evt);
			}
		}).rejects.toThrow(/prematurely|finish_reason/i);
		expect(eofEvents.some((e) => e.type === "done")).toBe(false);
		expect(eofEvents.some((e) => e.type === "error")).toBe(true);

		// 2. Truncated / malformed SSE JSON via fetch transport
		const badJsonProvider = new DeepSeekProvider({
			apiKey: "test-key",
			baseURL: "https://api.example.com/v1",
			fetch: vi.fn(async () => makeSseResponse('data: {"choices":[{"delta":{"content":"cut\n\n')) as typeof fetch,
		});
		const badJsonEvents: StreamEvent[] = [];
		await expect(async () => {
			for await (const evt of badJsonProvider.stream({ compiledPrompt: compiled, model: "deepseek-chat" })) {
				badJsonEvents.push(evt);
			}
		}).rejects.toThrow();
		expect(badJsonEvents.some((e) => e.type === "done")).toBe(false);
		expect(badJsonEvents.some((e) => e.type === "error")).toBe(true);
	});

	it("GoogleCloudCodeAssistProvider fails closed on mid-stream EOF without finishReason and on truncated SSE JSON", async () => {
		const compiled = compiler.compile({
			character: makeCharacter(),
			history: [],
			userInput: "Truncate me",
			variables: createScopedVariables(),
		});

		// 1. Mid-stream EOF after delta without finishReason
		const eofProvider = new GoogleCloudCodeAssistProvider({
			apiKey: "oauth-token",
			projectId: "proj-1",
			fetch: vi.fn(async () =>
				makeSseResponse('data: {"response":{"candidates":[{"content":{"parts":[{"text":"partial"}]}}]}}\n\n'),
			) as typeof fetch,
		});
		const eofEvents: StreamEvent[] = [];
		await expect(async () => {
			for await (const evt of eofProvider.stream({ compiledPrompt: compiled, model: "gemini-2.5-flash" })) {
				eofEvents.push(evt);
			}
		}).rejects.toThrow(/prematurely|finishReason/i);
		expect(eofEvents.some((e) => e.type === "done")).toBe(false);
		expect(eofEvents.some((e) => e.type === "error")).toBe(true);

		// 2. Truncated / malformed JSON data: frame
		const badJsonProvider = new GoogleCloudCodeAssistProvider({
			apiKey: "oauth-token",
			projectId: "proj-1",
			fetch: vi.fn(async () =>
				makeSseResponse('data: {"response":{"candidates":[{"content":{"parts":[{"text":"cut'),
			) as typeof fetch,
		});
		const badJsonEvents: StreamEvent[] = [];
		await expect(async () => {
			for await (const evt of badJsonProvider.stream({ compiledPrompt: compiled, model: "gemini-2.5-flash" })) {
				badJsonEvents.push(evt);
			}
		}).rejects.toThrow(/malformed SSE JSON/i);
		expect(badJsonEvents.some((e) => e.type === "done")).toBe(false);
		expect(badJsonEvents.some((e) => e.type === "error")).toBe(true);
	});

	it("GeminiProvider fails closed on mid-stream EOF without finishReason and on truncated SSE JSON via fetch client", async () => {
		const compiled = compiler.compile({
			character: makeCharacter(),
			history: [],
			userInput: "Truncate me",
			variables: createScopedVariables(),
		});

		// 1. Mid-stream EOF after delta chunk without finishReason
		const eofProvider = new GeminiProvider({
			apiKey: "test-key",
			fetch: vi.fn(async () =>
				makeSseResponse('data: {"candidates":[{"content":{"parts":[{"text":"partial"}]}}]}\n\n'),
			) as typeof fetch,
		});
		const eofEvents: StreamEvent[] = [];
		await expect(async () => {
			for await (const evt of eofProvider.stream({
				compiledPrompt: compiled,
				model: "gemini-2.5-flash",
				cache: { enabled: false },
			})) {
				eofEvents.push(evt);
			}
		}).rejects.toThrow(/prematurely|finishReason/i);
		expect(eofEvents.some((e) => e.type === "done")).toBe(false);
		expect(eofEvents.some((e) => e.type === "error")).toBe(true);

		// 2. Truncated / malformed JSON data: frame in gemini-fetch-client
		const badJsonProvider = new GeminiProvider({
			apiKey: "test-key",
			fetch: vi.fn(async () =>
				makeSseResponse('data: {"candidates":[{"content":{"parts":[{"text":"cut'),
			) as typeof fetch,
		});
		const badJsonEvents: StreamEvent[] = [];
		await expect(async () => {
			for await (const evt of badJsonProvider.stream({
				compiledPrompt: compiled,
				model: "gemini-2.5-flash",
				cache: { enabled: false },
			})) {
				badJsonEvents.push(evt);
			}
		}).rejects.toThrow(/malformed SSE JSON/i);
		expect(badJsonEvents.some((e) => e.type === "done")).toBe(false);
		expect(badJsonEvents.some((e) => e.type === "error")).toBe(true);
	});
});
