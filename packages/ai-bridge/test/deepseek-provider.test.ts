import type { CharacterCard, ChatMessage } from "@pi-sillytavern/core";
import { PromptCompiler } from "@pi-sillytavern/prompt-engine";
import { describe, expect, it, vi } from "vitest";
import {
	DeepSeekProvider,
	type OpenAICompatibleChunkLike,
	type OpenAICompatibleClientLike,
	type StreamEvent,
} from "../src/index.ts";

function makeCharacter(): CharacterCard {
	return {
		id: "char-ds",
		spec: "chara_card_v3",
		specVersion: "3.0",
		name: "Kael",
		description: "A tactical historian.",
		personality: "Analytical.",
		scenario: "War room map table.",
		firstMes: "Review the flanks.",
		mesExample: "",
		creatorNotes: "",
		systemPrompt: "Roleplay as Kael.",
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

describe("DeepSeekProvider", () => {
	const compiler = new PromptCompiler();

	it("streams reasoning_content separately and parses DeepSeek prompt_cache_hit_tokens", async () => {
		const create = vi.fn(async () =>
			asAsyncIterable<OpenAICompatibleChunkLike>([
				{ choices: [{ delta: { reasoning_content: "Step 1: check supply lines. " } }] },
				{ choices: [{ delta: { reasoning_content: "Step 2: hold the bridge." } }] },
				{ choices: [{ delta: { content: "Hold the stone bridge at dawn." } }] },
				{
					choices: [{ delta: {}, finish_reason: "stop" }],
					usage: {
						prompt_tokens: 2000,
						completion_tokens: 45,
						total_tokens: 2045,
						prompt_cache_hit_tokens: 1800,
						prompt_cache_miss_tokens: 200,
						completion_tokens_details: { reasoning_tokens: 30 },
					},
				},
			]),
		);

		const mockClient: OpenAICompatibleClientLike = {
			chat: { completions: { create } },
		};

		const provider = new DeepSeekProvider({ client: mockClient });
		const history: ChatMessage[] = [
			{
				id: "m1",
				role: "assistant",
				content: "<think>Old hidden chain of thought</think>Previous briefing complete.",
				swipes: [],
				swipeId: 0,
				createdAt: 1,
			},
		];

		const compiled = compiler.compile({
			character: makeCharacter(),
			history,
			userInput: "What is our next move?",
		});

		const events: StreamEvent[] = [];
		for await (const ev of provider.stream({ compiledPrompt: compiled, model: "deepseek-reasoner" })) {
			events.push(ev);
		}

		// Verify previous reasoning was stripped before sending to SDK
		const sentParams = (create.mock.calls[0] as unknown as [Record<string, any>])[0];
		const assistantMsgs = sentParams.messages.filter((m: { role: string }) => m.role === "assistant");
		expect(assistantMsgs[0].content).toBe("Previous briefing complete.");

		const reasoningDeltas = events.filter((e) => e.type === "reasoning_delta").map((e) => e.text);
		expect(reasoningDeltas.join("")).toBe("Step 1: check supply lines. Step 2: hold the bridge.");

		const done = events.find((e) => e.type === "done");
		expect(done?.type).toBe("done");
		if (done?.type === "done") {
			expect(done.content).toBe("Hold the stone bridge at dawn.");
			expect(done.reasoning).toBe("Step 1: check supply lines. Step 2: hold the bridge.");
			expect(done.usage.inputTokens).toBe(2000);
			expect(done.usage.outputTokens).toBe(45);
			expect(done.usage.cacheReadTokens).toBe(1800);
			expect(done.usage.reasoningTokens).toBe(30);
			expect(done.usage.cacheHitRate).toBeCloseTo(0.9, 5);
		}
	});

	it("parses OpenAI-compatible prompt_tokens_details.cached_tokens", async () => {
		const mockClient: OpenAICompatibleClientLike = {
			chat: {
				completions: {
					create: vi.fn(async () =>
						asAsyncIterable<OpenAICompatibleChunkLike>([
							{ choices: [{ delta: { content: "Acknowledged." }, finish_reason: "stop" }] },
							{
								choices: [],
								usage: {
									prompt_tokens: 1000,
									completion_tokens: 5,
									total_tokens: 1005,
									prompt_tokens_details: { cached_tokens: 800 },
								},
							},
						]),
					),
				},
			},
		};

		const provider = new DeepSeekProvider({ client: mockClient, providerName: "openai" });
		const compiled = compiler.compile({
			character: makeCharacter(),
			history: [],
			userInput: "Status?",
		});

		const result = await provider.complete({ compiledPrompt: compiled, model: "gpt-4.1" });
		expect(result.provider).toBe("openai");
		expect(result.content).toBe("Acknowledged.");
		expect(result.usage.cacheReadTokens).toBe(800);
		expect(result.usage.cacheHitRate).toBeCloseTo(0.8, 5);
	});

	it("wires custom fetch option into OpenAI SDK with redirect: 'manual'", async () => {
		const seenRedirects: Array<RequestRedirect | undefined> = [];
		const customFetch: typeof fetch = vi.fn(async (_input, init) => {
			seenRedirects.push(init?.redirect);
			const sse = [
				'data: {"choices":[{"delta":{"content":"Pinned response"},"finish_reason":"stop"}]}\n\n',
				"data: [DONE]\n\n",
			].join("");
			return new Response(sse, {
				status: 200,
				headers: { "content-type": "text/event-stream" },
			});
		});

		const provider = new DeepSeekProvider({
			apiKey: "test-key",
			baseURL: "https://api.example.com/v1",
			fetch: customFetch,
		});
		const compiled = compiler.compile({
			character: makeCharacter(),
			history: [],
			userInput: "Ping",
		});

		const result = await provider.complete({ compiledPrompt: compiled, model: "deepseek-chat" });
		expect(result.content).toBe("Pinned response");
		expect(customFetch).toHaveBeenCalledTimes(1);
		expect(seenRedirects).toEqual(["manual"]);
	});

	it("fails closed without retries on HTTP 3xx redirect responses", async () => {
		const compiled = compiler.compile({
			character: makeCharacter(),
			history: [],
			userInput: "Ping",
		});

		for (const status of [301, 302, 307, 308]) {
			const seenRedirects: Array<RequestRedirect | undefined> = [];
			const customFetch = vi.fn(async (_input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
				seenRedirects.push(init?.redirect);
				return new Response(null, {
					status,
					headers: { location: "http://169.254.169.254/latest/meta-data/" },
				});
			});
			const provider = new DeepSeekProvider({
				apiKey: "dummy-test-key",
				baseURL: "https://api.example.com/v1",
				fetch: customFetch as typeof fetch,
			});

			await expect(
				provider.complete({ compiledPrompt: compiled, model: "deepseek-chat" }),
				`HTTP ${status}`,
			).rejects.toThrow(new RegExp(`unexpected HTTP ${status} redirect`, "i"));
			expect(seenRedirects).toEqual(["manual"]);
			expect(customFetch).toHaveBeenCalledTimes(1);
		}
	});

	it("fails closed on HTTP 200 text/html, empty body, invalid JSON, and embedded { error } payloads", async () => {
		const compiled = compiler.compile({
			character: makeCharacter(),
			history: [],
			userInput: "Ping",
		});

		const cases: Array<{ name: string; response: () => Response; expectedError: RegExp }> = [
			{
				name: "HTTP 200 text/html",
				response: () =>
					new Response("<html><body>Login required</body></html>", {
						status: 200,
						headers: { "content-type": "text/html" },
					}),
				expectedError: /unexpected Content-Type/i,
			},
			{
				name: "HTTP 200 empty JSON body",
				response: () =>
					new Response("", {
						status: 200,
						headers: { "content-type": "application/json" },
					}),
				expectedError: /empty JSON response body/i,
			},
			{
				name: "HTTP 200 invalid JSON body",
				response: () =>
					new Response("{invalid", {
						status: 200,
						headers: { "content-type": "application/json" },
					}),
				expectedError: /invalid JSON response body/i,
			},
			{
				name: "HTTP 200 embedded { error } JSON payload",
				response: () =>
					new Response(JSON.stringify({ error: { message: "Invalid API key" } }), {
						status: 200,
						headers: { "content-type": "application/json" },
					}),
				expectedError: /Invalid API key/i,
			},
			{
				name: "HTTP 200 empty SSE stream",
				response: () =>
					new Response("", {
						status: 200,
						headers: { "content-type": "text/event-stream" },
					}),
				expectedError: /empty stream response/i,
			},
		];

		for (const tc of cases) {
			const provider = new DeepSeekProvider({
				apiKey: "dummy-test-key",
				baseURL: "https://api.example.com/v1",
				fetch: vi.fn(async () => tc.response()) as typeof fetch,
			});
			await expect(provider.complete({ compiledPrompt: compiled, model: "deepseek-chat" }), tc.name).rejects.toThrow(
				tc.expectedError,
			);
		}
	});

	it("NEVER emits prompt_cache_key or prompt_cache_retention for DeepSeek or api.deepseek.com even with cacheRetention: 'long'", async () => {
		const compiled = compiler.compile({
			character: makeCharacter(),
			history: [],
			userInput: "Check cache params",
		});

		const cases = [
			{ label: "default deepseek", providerName: "deepseek", baseURL: undefined },
			{ label: "deepseek official URL", providerName: "deepseek", baseURL: "https://api.deepseek.com/v1" },
			{
				label: "pi-imported custom provider targeting api.deepseek.com",
				providerName: "deepseek-coding-plan",
				baseURL: "https://api.deepseek.com",
			},
			{
				label: "partner OpenAI-compatible provider",
				providerName: "zhipu-coding",
				baseURL: "https://open.bigmodel.cn/api/coding/paas/v4",
			},
		];

		for (const tc of cases) {
			const create = vi.fn(async () =>
				asAsyncIterable<OpenAICompatibleChunkLike>([
					{ choices: [{ delta: { content: "OK" }, finish_reason: "stop" }] },
				]),
			);
			const provider = new DeepSeekProvider({
				providerName: tc.providerName,
				baseURL: tc.baseURL,
				client: { chat: { completions: { create } } },
			});
			expect(provider.promptCacheTtlSeconds).toBe(300);

			await provider.complete({
				compiledPrompt: compiled,
				model: "deepseek-chat",
				cache: { enabled: true, sessionId: "session-42", cacheRetention: "long" },
			});

			const sentParams = (create.mock.calls[0] as unknown as [Record<string, unknown>])[0];
			expect(sentParams.prompt_cache_key, tc.label).toBeUndefined();
			expect(sentParams.prompt_cache_retention, tc.label).toBeUndefined();
		}
	});

	it("emits prompt_cache_key and prompt_cache_retention only for official OpenAI endpoints", async () => {
		const compiled = compiler.compile({
			character: makeCharacter(),
			history: [],
			userInput: "Check OpenAI retention",
		});
		const create = vi.fn(async () =>
			asAsyncIterable<OpenAICompatibleChunkLike>([{ choices: [{ delta: { content: "OK" }, finish_reason: "stop" }] }]),
		);
		const provider = new DeepSeekProvider({
			providerName: "openai",
			baseURL: "https://api.openai.com/v1",
			client: { chat: { completions: { create } } },
		});

		await provider.complete({
			compiledPrompt: compiled,
			model: "gpt-4.1",
			cache: { enabled: true, sessionId: "session-openai-1", cacheRetention: "long" },
		});

		const sentParams = (create.mock.calls[0] as unknown as [Record<string, unknown>])[0];
		expect(sentParams.prompt_cache_key).toBe("session-openai-1");
		expect(sentParams.prompt_cache_retention).toBe("24h");
	});
});
