import type { CharacterCard } from "@pi-sillytavern/core";
import { PromptCompiler } from "@pi-sillytavern/prompt-engine";
import { describe, expect, it, vi } from "vitest";
import { DEFAULT_GEMINI_PROMPT_CACHE_TTL_SECONDS, GeminiProvider, type GeminiStreamChunkLike } from "../src/index.ts";

function makeCharacter(): CharacterCard {
	return {
		id: "char-gem-evict",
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

describe("GeminiProvider explicit cachedContent eviction & quota/permission fallback", () => {
	const compiler = new PromptCompiler();

	it("calls caches.delete on LRU eviction, explicit evictExplicitCache, and exposes promptCacheTtlSeconds", async () => {
		const nowMs = 1_000_000;
		let seq = 0;
		const deletedNames: string[] = [];
		const createCache = vi.fn(async () => ({
			name: `cachedContents/item-${++seq}`,
			expireTime: new Date(nowMs + 3600_000).toISOString(),
			usageMetadata: { totalTokenCount: 300 },
		}));
		const deleteCache = vi.fn(async (params: Record<string, any>) => {
			deletedNames.push(String(params.name));
		});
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
				caches: {
					create: createCache,
					update: vi.fn(async () => ({})),
					delete: deleteCache,
				},
			},
			defaultExplicitCacheMinTokens: 50,
			maxCacheEntries: 2,
			now: () => nowMs,
		});

		expect(provider.promptCacheTtlSeconds).toBe(DEFAULT_GEMINI_PROMPT_CACHE_TTL_SECONDS);

		const compiled = compiler.compile({ character: makeCharacter(), history: [], userInput: "Hi" });

		await provider.complete({ compiledPrompt: compiled, model: "gemini-2.5-pro", cache: { sessionId: "s1" } });
		await provider.complete({ compiledPrompt: compiled, model: "gemini-2.5-pro", cache: { sessionId: "s2" } });
		// Inserting s3 evicts LRU s1 and invokes caches.delete("cachedContents/item-1")
		await provider.complete({ compiledPrompt: compiled, model: "gemini-2.5-pro", cache: { sessionId: "s3" } });
		expect(deletedNames).toContain("cachedContents/item-1");

		// Explicit eviction clears remaining entries and awaits remote delete
		await provider.evictExplicitCache();
		expect(provider.activeExplicitCacheCount).toBe(0);
		expect(deletedNames).toContain("cachedContents/item-2");
		expect(deletedNames).toContain("cachedContents/item-3");
	});

	it("evicts stale cachedContent and retries once uncached on 403 PERMISSION_DENIED and 429 RESOURCE_EXHAUSTED", async () => {
		const compiled = compiler.compile({ character: makeCharacter(), history: [], userInput: "Ping" });

		for (const errCase of [
			{ status: 403, message: "PERMISSION_DENIED: cachedContent access denied" },
			{ status: 429, message: "RESOURCE_EXHAUSTED: cachedContent quota exceeded" },
		]) {
			const createCache = vi.fn(async () => ({
				name: "cachedContents/quota-test",
				expireTime: new Date(Date.now() + 3600_000).toISOString(),
				usageMetadata: { totalTokenCount: 250 },
			}));
			const generateContentStream = vi
				.fn()
				.mockRejectedValueOnce(Object.assign(new Error(errCase.message), { status: errCase.status }))
				.mockResolvedValueOnce(
					asAsyncIterable<GeminiStreamChunkLike>([
						{
							candidates: [{ content: { parts: [{ text: "Uncached fallback succeeded" }] }, finishReason: "STOP" }],
							usageMetadata: { promptTokenCount: 300, candidatesTokenCount: 4 },
						},
					]),
				);

			const deleteCache = vi.fn(async () => ({}));
			const provider = new GeminiProvider({
				client: {
					models: { generateContentStream },
					caches: { create: createCache, update: vi.fn(async () => ({})), delete: deleteCache },
				},
				defaultExplicitCacheMinTokens: 50,
			});

			const result = await provider.complete({ compiledPrompt: compiled, model: "gemini-2.5-pro" });
			expect(result.content).toBe("Uncached fallback succeeded");
			expect(result.explicitCacheUsed).toBe(false);
			expect(provider.activeExplicitCacheCount).toBe(0);
			expect(deleteCache).toHaveBeenCalledWith({ name: "cachedContents/quota-test" });
			expect(generateContentStream).toHaveBeenCalledTimes(2);

			const retryCall = (generateContentStream.mock.calls[1] as unknown as [Record<string, any>])[0];
			expect(retryCall.config.cachedContent).toBeUndefined();
			expect(retryCall.config.systemInstruction).toBeDefined();
		}
	});
});
