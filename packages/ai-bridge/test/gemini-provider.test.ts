import { type CharacterCard, createScopedVariables } from "@pi-sillytavern/core";
import { PromptCompiler } from "@pi-sillytavern/prompt-engine";
import { describe, expect, it, vi } from "vitest";
import { type GeminiClientLike, GeminiProvider, type GeminiStreamChunkLike, type StreamEvent } from "../src/index.ts";

function makeCharacter(): CharacterCard {
	return {
		id: "char-gem",
		spec: "chara_card_v3",
		specVersion: "3.0",
		name: "Sera",
		description: "A seasoned astronomer cataloging deep-space signals. ".repeat(20),
		personality: "Thoughtful and observant.",
		scenario: "Quiet dome observatory.",
		firstMes: "Look at this spectrum.",
		mesExample: "",
		creatorNotes: "",
		systemPrompt: "Stay in character as Sera.",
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

describe("GeminiProvider", () => {
	const compiler = new PromptCompiler();

	it("creates explicit cachedContents, reuses it on identical prefix, refreshes TTL near expiry, and parses thought + text + usage", async () => {
		let nowMs = 1_000_000;
		const createCache = vi.fn(async () => ({
			name: "cachedContents/abc123",
			expireTime: new Date(nowMs + 3600_000).toISOString(),
			usageMetadata: { totalTokenCount: 500 },
		}));
		const updateCache = vi.fn(async () => ({
			name: "cachedContents/abc123",
			expireTime: new Date(nowMs + 3600_000).toISOString(),
		}));
		const generateContentStream = vi.fn(async () =>
			asAsyncIterable<GeminiStreamChunkLike>([
				{
					candidates: [{ content: { parts: [{ text: "Analyzing starlight...", thought: true }] } }],
				},
				{
					candidates: [
						{ content: { parts: [{ text: "The signal repeats every 4.2 seconds." }] }, finishReason: "STOP" },
					],
					usageMetadata: {
						promptTokenCount: 600,
						cachedContentTokenCount: 500,
						candidatesTokenCount: 18,
						thoughtsTokenCount: 12,
						totalTokenCount: 630,
					},
				},
			]),
		);

		const mockClient: GeminiClientLike = {
			models: { generateContentStream },
			caches: { create: createCache, update: updateCache },
		};

		const provider = new GeminiProvider({
			client: mockClient,
			defaultExplicitCacheMinTokens: 50,
			defaultTtlSeconds: 3600,
			defaultRefreshThresholdSeconds: 300,
			now: () => nowMs,
		});

		const character = makeCharacter();
		const turn1 = compiler.compile({
			character,
			history: [],
			userInput: "First question",
			variables: createScopedVariables({ chat: { step: 1 } }),
		});
		const turn2 = compiler.compile({
			character,
			history: [],
			userInput: "Second question with different Tier 2 tail",
			variables: createScopedVariables({ chat: { step: 2 } }),
		});

		// Turn 1: creates explicit cache
		const events1: StreamEvent[] = [];
		for await (const ev of provider.stream({ compiledPrompt: turn1, model: "gemini-2.5-pro" })) {
			events1.push(ev);
		}
		expect(createCache).toHaveBeenCalledTimes(1);
		expect(updateCache).toHaveBeenCalledTimes(0);
		expect(provider.activeExplicitCacheCount).toBe(1);

		// Verify systemInstruction was NOT duplicated when cachedContent is set
		const call1Params = (generateContentStream.mock.calls[0] as unknown as [Record<string, any>])[0];
		expect(call1Params.config.cachedContent).toBe("cachedContents/abc123");
		expect(call1Params.config.systemInstruction).toBeUndefined();

		const done1 = events1.find((e) => e.type === "done");
		expect(done1?.type).toBe("done");
		if (done1?.type === "done") {
			expect(done1.reasoning).toBe("Analyzing starlight...");
			expect(done1.content).toBe("The signal repeats every 4.2 seconds.");
			expect(done1.usage.cacheWriteTokens).toBe(500);
			expect(done1.usage.cacheReadTokens).toBe(500);
			expect(done1.usage.reasoningTokens).toBe(12);
			expect(done1.usage.cacheHitRate).toBeCloseTo(500 / 600, 5);
		}

		// Turn 2: same prefix -> reuses explicit cache without calling caches.create again
		const result2 = await provider.complete({ compiledPrompt: turn2, model: "gemini-2.5-pro" });
		expect(createCache).toHaveBeenCalledTimes(1);
		expect(updateCache).toHaveBeenCalledTimes(0);
		expect(result2.explicitCacheUsed).toBe(true);
		expect(result2.usage.cacheWriteTokens).toBe(0);

		// Advance clock close to expiry (within 300s threshold) -> triggers TTL refresh
		nowMs += 3400_000;
		await provider.complete({ compiledPrompt: turn2, model: "gemini-2.5-pro" });
		expect(createCache).toHaveBeenCalledTimes(1);
		expect(updateCache).toHaveBeenCalledTimes(1);
	});

	it("falls back seamlessly to implicit caching if explicit cache creation fails", async () => {
		const generateContentStream = vi.fn(async () =>
			asAsyncIterable<GeminiStreamChunkLike>([
				{
					candidates: [{ content: { parts: [{ text: "Implicit fallback reply." }] }, finishReason: "STOP" }],
					usageMetadata: {
						promptTokenCount: 400,
						cachedContentTokenCount: 300,
						candidatesTokenCount: 10,
					},
				},
			]),
		);

		const mockClient: GeminiClientLike = {
			models: { generateContentStream },
			caches: {
				create: vi.fn(async () => {
					throw new Error("Model does not support explicit caching");
				}),
				update: vi.fn(async () => ({})),
			},
		};

		const provider = new GeminiProvider({
			client: mockClient,
			defaultExplicitCacheMinTokens: 10,
		});

		const compiled = compiler.compile({
			character: makeCharacter(),
			history: [],
			userInput: "Hello",
		});

		const result = await provider.complete({ compiledPrompt: compiled, model: "gemini-2.5-flash" });
		expect(result.explicitCacheUsed).toBe(false);
		expect(result.content).toBe("Implicit fallback reply.");
		expect(result.usage.cacheReadTokens).toBe(300);
		expect(result.usage.cacheHitRate).toBeCloseTo(0.75, 5);

		const params = (generateContentStream.mock.calls[0] as unknown as [Record<string, any>])[0];
		expect(params.config.cachedContent).toBeUndefined();
		expect(params.config.systemInstruction).toBeDefined();
	});

	it("reuses a single explicit cachedContent across 3 growing Tier 1 turns and sends only uncached delta + Tier 2", async () => {
		const nowMs = 2_000_000;
		let cacheCounter = 0;
		const createCache = vi.fn(async () => ({
			name: `cachedContents/checkpoint-${++cacheCounter}`,
			expireTime: new Date(nowMs + 3600_000).toISOString(),
			usageMetadata: { totalTokenCount: 400 },
		}));
		const updateCache = vi.fn(async () => ({}));
		const generateContentStream = vi.fn(async () =>
			asAsyncIterable<GeminiStreamChunkLike>([
				{
					candidates: [{ content: { parts: [{ text: "Acknowledged." }] }, finishReason: "STOP" }],
					usageMetadata: {
						promptTokenCount: 500,
						cachedContentTokenCount: 400,
						candidatesTokenCount: 5,
					},
				},
			]),
		);

		const provider = new GeminiProvider({
			client: {
				models: { generateContentStream },
				caches: { create: createCache, update: updateCache },
			},
			defaultExplicitCacheMinTokens: 50,
			explicitCacheRefreshDeltaTokens: 500,
			now: () => nowMs,
		});

		const character = makeCharacter();
		const makeMsg = (id: string, role: "user" | "assistant", content: string) => ({
			id,
			role,
			content,
			swipes: [{ id: `${id}-s0`, content, createdAt: 1 }],
			swipeId: 0,
			createdAt: 1,
		});

		// Turn 1: initial Tier 1 history
		const history1 = [makeMsg("m1", "user", "Turn 1 user question"), makeMsg("m2", "assistant", "Turn 1 model reply")];
		const compiled1 = compiler.compile({ character, history: history1, userInput: "Turn 2 user question" });
		const res1 = await provider.complete({ compiledPrompt: compiled1, model: "gemini-2.5-pro" });
		expect(res1.explicitCacheUsed).toBe(true);
		expect(createCache).toHaveBeenCalledTimes(1);

		// Turn 2: Tier 1 grows by 2 messages (within refresh delta)
		const history2 = [
			...history1,
			makeMsg("m3", "user", "Turn 2 user question"),
			makeMsg("m4", "assistant", "Turn 2 model reply"),
		];
		const compiled2 = compiler.compile({ character, history: history2, userInput: "Turn 3 user question" });
		const res2 = await provider.complete({ compiledPrompt: compiled2, model: "gemini-2.5-pro" });
		expect(res2.explicitCacheUsed).toBe(true);
		expect(res2.usage.cacheWriteTokens).toBe(0);
		expect(createCache).toHaveBeenCalledTimes(1);

		// Turn 3: Tier 1 grows by 2 more messages (still within refresh delta)
		const history3 = [
			...history2,
			makeMsg("m5", "user", "Turn 3 user question"),
			makeMsg("m6", "assistant", "Turn 3 model reply"),
		];
		const compiled3 = compiler.compile({ character, history: history3, userInput: "Turn 4 user question" });
		const res3 = await provider.complete({ compiledPrompt: compiled3, model: "gemini-2.5-pro" });
		expect(res3.explicitCacheUsed).toBe(true);
		expect(res3.usage.cacheWriteTokens).toBe(0);
		expect(createCache).toHaveBeenCalledTimes(1);

		// Verify cachedContent handle reused on all 3 turns
		const call1 = (generateContentStream.mock.calls[0] as unknown as [Record<string, any>])[0];
		const call2 = (generateContentStream.mock.calls[1] as unknown as [Record<string, any>])[0];
		const call3 = (generateContentStream.mock.calls[2] as unknown as [Record<string, any>])[0];
		expect(call1.config.cachedContent).toBe("cachedContents/checkpoint-1");
		expect(call2.config.cachedContent).toBe("cachedContents/checkpoint-1");
		expect(call3.config.cachedContent).toBe("cachedContents/checkpoint-1");

		// Verify Turn 2 and Turn 3 contents contain ONLY uncached delta turns + Tier 2 (NOT Turn 1 cached messages)
		const call2Text = JSON.stringify(call2.contents);
		expect(call2Text).not.toContain("Turn 1 user question");
		expect(call2Text).not.toContain("Turn 1 model reply");
		expect(call2Text).toContain("Turn 2 user question");
		expect(call2Text).toContain("Turn 2 model reply");
		expect(call2Text).toContain("Turn 3 user question");

		const call3Text = JSON.stringify(call3.contents);
		expect(call3Text).not.toContain("Turn 1 user question");
		expect(call3Text).not.toContain("Turn 1 model reply");
		expect(call3Text).toContain("Turn 2 user question");
		expect(call3Text).toContain("Turn 3 model reply");
		expect(call3Text).toContain("Turn 4 user question");

		// Turn 4: exceeding explicitCacheRefreshDeltaTokens triggers a new checkpoint
		const largeHistory = [
			...history3,
			makeMsg("m7", "user", "Large delta message ".repeat(120)),
			makeMsg("m8", "assistant", "Large delta response ".repeat(120)),
		];
		const compiled4 = compiler.compile({ character, history: largeHistory, userInput: "Turn 5 user question" });
		await provider.complete({ compiledPrompt: compiled4, model: "gemini-2.5-pro" });
		expect(createCache).toHaveBeenCalledTimes(2);
		const call4 = (generateContentStream.mock.calls[3] as unknown as [Record<string, any>])[0];
		expect(call4.config.cachedContent).toBe("cachedContents/checkpoint-2");
	});

	it("isolates explicit caches per sessionId and preserves prefix hits when adjacent same-role turns merge", async () => {
		const nowMs = 3_000_000;
		let cacheCounter = 0;
		const createCache = vi.fn(async () => ({
			name: `cachedContents/session-${++cacheCounter}`,
			expireTime: new Date(nowMs + 3600_000).toISOString(),
			usageMetadata: { totalTokenCount: 400 },
		}));
		const generateContentStream = vi.fn(async () =>
			asAsyncIterable<GeminiStreamChunkLike>([
				{
					candidates: [{ content: { parts: [{ text: "OK" }] }, finishReason: "STOP" }],
					usageMetadata: { promptTokenCount: 500, cachedContentTokenCount: 420, candidatesTokenCount: 2 },
				},
			]),
		);

		const provider = new GeminiProvider({
			client: {
				models: { generateContentStream },
				caches: { create: createCache, update: vi.fn(async () => ({})) },
			},
			defaultExplicitCacheMinTokens: 50,
			explicitCacheRefreshDeltaTokens: 500,
			now: () => nowMs,
		});

		const character = makeCharacter();
		const makeMsg = (id: string, role: "user" | "assistant", content: string) => ({
			id,
			role,
			content,
			swipes: [{ id: `${id}-s0`, content, createdAt: 1 }],
			swipeId: 0,
			createdAt: 1,
		});

		// Session A turn 1 (ends on user message in Tier 1)
		const historyA1 = [makeMsg("a1", "user", "Session A first user line")];
		const compiledA1 = compiler.compile({ character, history: historyA1, userInput: "Followup A" });
		await provider.complete({
			compiledPrompt: compiledA1,
			model: "gemini-2.5-pro",
			cache: { sessionId: "chat-a" },
		});
		expect(createCache).toHaveBeenCalledTimes(1);

		// Session B turn 1 (same model + character, different sessionId -> separate cache entry)
		const historyB1 = [makeMsg("b1", "user", "Session B completely different topic")];
		const compiledB1 = compiler.compile({ character, history: historyB1, userInput: "Followup B" });
		await provider.complete({
			compiledPrompt: compiledB1,
			model: "gemini-2.5-pro",
			cache: { sessionId: "chat-b" },
		});
		expect(createCache).toHaveBeenCalledTimes(2);
		expect(provider.activeExplicitCacheCount).toBe(2);

		// Session A turn 2: append another adjacent USER message in Tier 1 (merges into contents[0].parts!)
		// Must STILL reuse Session A's cachedContent handle without busting the cache!
		const historyA2 = [...historyA1, makeMsg("a2", "user", "Session A second consecutive user line")];
		const compiledA2 = compiler.compile({ character, history: historyA2, userInput: "Followup A2" });
		const resA2 = await provider.complete({
			compiledPrompt: compiledA2,
			model: "gemini-2.5-pro",
			cache: { sessionId: "chat-a" },
		});
		expect(createCache).toHaveBeenCalledTimes(2);
		expect(resA2.explicitCacheUsed).toBe(true);
		expect(resA2.usage.cacheWriteTokens).toBe(0);

		const callA2 = (generateContentStream.mock.calls[2] as unknown as [Record<string, any>])[0];
		expect(callA2.config.cachedContent).toBe("cachedContents/session-1");
		const callA2Text = JSON.stringify(callA2.contents);
		expect(callA2Text).not.toContain("Session A first user line");
		expect(callA2Text).toContain("Session A second consecutive user line");
		expect(callA2Text).toContain("Followup A2");
	});

	it("evicts stale cachedContent and retries once without cachedContent on remote 404/NOT_FOUND error", async () => {
		const nowMs = 4_000_000;
		const createCache = vi.fn(async () => ({
			name: "cachedContents/evicted-remotely",
			expireTime: new Date(nowMs + 3600_000).toISOString(),
			usageMetadata: { totalTokenCount: 400 },
		}));
		let callCount = 0;
		const generateContentStream = vi.fn(async (params: Record<string, any>) => {
			callCount++;
			if (callCount === 1) {
				expect(params.config.cachedContent).toBe("cachedContents/evicted-remotely");
				const err = Object.assign(new Error("CachedContent not found (404)"), { status: 404 });
				throw err;
			}
			expect(params.config.cachedContent).toBeUndefined();
			expect(params.config.systemInstruction).toBeDefined();
			return asAsyncIterable<GeminiStreamChunkLike>([
				{
					candidates: [{ content: { parts: [{ text: "Recovered without stale cache." }] }, finishReason: "STOP" }],
					usageMetadata: { promptTokenCount: 450, candidatesTokenCount: 8 },
				},
			]);
		});

		const provider = new GeminiProvider({
			client: {
				models: { generateContentStream },
				caches: { create: createCache, update: vi.fn(async () => ({})) },
			},
			defaultExplicitCacheMinTokens: 50,
			now: () => nowMs,
		});

		const compiled = compiler.compile({
			character: makeCharacter(),
			history: [],
			userInput: "Retry test",
		});

		const result = await provider.complete({ compiledPrompt: compiled, model: "gemini-2.5-pro" });
		expect(result.content).toBe("Recovered without stale cache.");
		expect(result.explicitCacheUsed).toBe(false);
		expect(generateContentStream).toHaveBeenCalledTimes(2);
		expect(provider.activeExplicitCacheCount).toBe(0);
	});

	it("bounds cacheRegistry size via LRU + TTL eviction", async () => {
		let nowMs = 5_000_000;
		let counter = 0;
		const createCache = vi.fn(async () => ({
			name: `cachedContents/lru-${++counter}`,
			expireTime: new Date(nowMs + 3600_000).toISOString(),
			usageMetadata: { totalTokenCount: 300 },
		}));
		const generateContentStream = vi.fn(async () =>
			asAsyncIterable<GeminiStreamChunkLike>([
				{
					candidates: [{ content: { parts: [{ text: "OK" }] }, finishReason: "STOP" }],
					usageMetadata: { promptTokenCount: 350, candidatesTokenCount: 2 },
				},
			]),
		);

		const provider = new GeminiProvider({
			client: {
				models: { generateContentStream },
				caches: { create: createCache, update: vi.fn(async () => ({})) },
			},
			defaultExplicitCacheMinTokens: 50,
			maxCacheEntries: 2,
			now: () => nowMs,
		});

		const compiled = compiler.compile({ character: makeCharacter(), history: [], userInput: "Hi" });

		await provider.complete({ compiledPrompt: compiled, model: "gemini-2.5-pro", cache: { sessionId: "s1" } });
		await provider.complete({ compiledPrompt: compiled, model: "gemini-2.5-pro", cache: { sessionId: "s2" } });
		expect(provider.activeExplicitCacheCount).toBe(2);

		// Touch s1 so s2 becomes the LRU entry
		await provider.complete({ compiledPrompt: compiled, model: "gemini-2.5-pro", cache: { sessionId: "s1" } });
		expect(createCache).toHaveBeenCalledTimes(2);

		// Inserting s3 should evict s2, keeping activeExplicitCacheCount <= 2
		await provider.complete({ compiledPrompt: compiled, model: "gemini-2.5-pro", cache: { sessionId: "s3" } });
		expect(provider.activeExplicitCacheCount).toBe(2);
		expect(createCache).toHaveBeenCalledTimes(3);

		// Advance past TTL -> expired entries are pruned on next call
		nowMs += 4000_000;
		await provider.complete({ compiledPrompt: compiled, model: "gemini-2.5-pro", cache: { sessionId: "s4" } });
		expect(provider.activeExplicitCacheCount).toBe(1);
	});

	it("routes generateContentStream and explicit cache create/update/delete through injected fetch with redirect: manual", async () => {
		let nowMs = 2_000_000;
		const calls: Array<{ url: string; method: string; headers: Record<string, string>; redirect?: string }> = [];

		const mockFetch = vi.fn(async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
			const method = (init?.method ?? "GET").toUpperCase();
			const hdrs: Record<string, string> = {};
			if (init?.headers) {
				new Headers(init.headers).forEach((v, k) => {
					hdrs[k.toLowerCase()] = v;
				});
			}
			calls.push({ url, method, headers: hdrs, redirect: init?.redirect });

			if (method === "POST" && url.endsWith("/v1beta/cachedContents")) {
				return new Response(
					JSON.stringify({
						name: "cachedContents/fetch-cache-1",
						expireTime: new Date(nowMs + 3600_000).toISOString(),
						usageMetadata: { totalTokenCount: 420 },
					}),
					{ status: 200, headers: { "content-type": "application/json" } },
				);
			}
			if (method === "PATCH" && url.includes("/v1beta/cachedContents/fetch-cache-1")) {
				return new Response(
					JSON.stringify({
						name: "cachedContents/fetch-cache-1",
						expireTime: new Date(nowMs + 3600_000).toISOString(),
					}),
					{ status: 200, headers: { "content-type": "application/json" } },
				);
			}
			if (method === "DELETE" && url.endsWith("/v1beta/cachedContents/fetch-cache-1")) {
				return new Response(null, { status: 200 });
			}
			if (method === "POST" && url.includes(":streamGenerateContent?alt=sse")) {
				const sse = [
					'data: {"candidates":[{"content":{"parts":[{"text":"Checking orbit...","thought":true}]}}]}\n\n',
					'data: {"candidates":[{"content":{"parts":[{"text":"Signal locked."}]},"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":500,"cachedContentTokenCount":420,"candidatesTokenCount":6,"thoughtsTokenCount":4,"totalTokenCount":510}}\n\n',
				].join("");
				return new Response(sse, { status: 200, headers: { "content-type": "text/event-stream; charset=utf-8" } });
			}
			return new Response("Not Found", { status: 404 });
		});

		const provider = new GeminiProvider({
			apiKey: "test-gemini-key",
			baseURL: "https://gemini-proxy.example",
			headers: { "X-Trace-Id": "trace-42" },
			fetch: mockFetch as typeof fetch,
			defaultExplicitCacheMinTokens: 50,
			defaultTtlSeconds: 3600,
			defaultRefreshThresholdSeconds: 300,
			now: () => nowMs,
		});

		const compiled = compiler.compile({ character: makeCharacter(), history: [], userInput: "Analyze signal" });

		// Turn 1: creates explicit cache + streams response
		const res1 = await provider.complete({
			compiledPrompt: compiled,
			model: "gemini-2.5-pro",
			cache: { sessionId: "f1" },
		});
		expect(res1.content).toBe("Signal locked.");
		expect(res1.reasoning).toBe("Checking orbit...");
		expect(res1.explicitCacheUsed).toBe(true);
		expect(res1.usage.cacheWriteTokens).toBe(420);
		expect(res1.usage.cacheReadTokens).toBe(420);
		expect(res1.usage.reasoningTokens).toBe(4);

		// Turn 2 near expiry: refreshes TTL via PATCH + streams response
		nowMs += 3400_000;
		const res2 = await provider.complete({
			compiledPrompt: compiled,
			model: "gemini-2.5-pro",
			cache: { sessionId: "f1" },
		});
		expect(res2.content).toBe("Signal locked.");
		expect(res2.explicitCacheUsed).toBe(true);

		// Explicit eviction triggers DELETE through injected fetch
		await provider.evictExplicitCache();

		expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual([
			"POST https://gemini-proxy.example/v1beta/cachedContents",
			"POST https://gemini-proxy.example/v1beta/models/gemini-2.5-pro:streamGenerateContent?alt=sse",
			"PATCH https://gemini-proxy.example/v1beta/cachedContents/fetch-cache-1?updateMask=ttl",
			"POST https://gemini-proxy.example/v1beta/models/gemini-2.5-pro:streamGenerateContent?alt=sse",
			"DELETE https://gemini-proxy.example/v1beta/cachedContents/fetch-cache-1",
		]);
		for (const call of calls) {
			expect(call.headers["x-goog-api-key"]).toBe("test-gemini-key");
			expect(call.headers["x-trace-id"]).toBe("trace-42");
			expect(call.redirect).toBe("manual");
		}
	});

	it("rejects HTTP 3xx redirects when using injected fetch transport", async () => {
		const mockFetch = vi.fn(async (): Promise<Response> => {
			return new Response(null, { status: 302, headers: { location: "http://127.0.0.1/internal" } });
		});

		const provider = new GeminiProvider({
			apiKey: "test-gemini-key",
			baseURL: "https://evil-gemini.example",
			fetch: mockFetch as typeof fetch,
		});

		const compiled = compiler.compile({ character: makeCharacter(), history: [], userInput: "Hi" });
		await expect(
			provider.complete({ compiledPrompt: compiled, model: "gemini-2.5-flash", cache: { enabled: false } }),
		).rejects.toThrow(/redirect/i);
		expect(mockFetch).toHaveBeenCalledTimes(1);
	});
});
