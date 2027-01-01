import type { CharacterCard, ChatMessage, Lorebook } from "@pi-sillytavern/core";
import { PromptCompiler } from "@pi-sillytavern/prompt-engine";
import { describe, expect, it, vi } from "vitest";
import { AnthropicProvider } from "../src/index.ts";

function makeCompiledPrompt() {
	const compiler = new PromptCompiler();
	const card: CharacterCard = {
		id: "char-ant",
		spec: "chara_card_v3",
		specVersion: "3.0",
		name: "Clio",
		description: "Archivist",
		personality: "Calm",
		scenario: "Library",
		firstMes: "Hi",
		mesExample: "",
		creatorNotes: "",
		systemPrompt: "Stay in character.",
		postHistoryInstructions: "",
		alternateGreetings: [],
		tags: [],
		creator: "test",
		characterVersion: "1.0",
		extensions: {},
	};
	return compiler.compile({ character: card, history: [], userInput: "Hello" });
}

function makeChunkedSseResponse(chunks: string[], headers?: Record<string, string>): Response {
	const encoder = new TextEncoder();
	const stream = new ReadableStream<Uint8Array>({
		start(controller) {
			for (const chunk of chunks) {
				controller.enqueue(encoder.encode(chunk));
			}
			controller.close();
		},
	});
	return new Response(stream, {
		status: 200,
		headers: { "content-type": "text/event-stream; charset=utf-8", ...(headers ?? {}) },
	});
}

describe("AnthropicProvider auth headers, SSE EOF flush, and negative/boundary guards", () => {
	it("sends Authorization: Bearer for authType='oauth' and x-api-key for authType='api_key', respecting custom auth headers", async () => {
		const compiled = makeCompiledPrompt();
		const capturedHeaders: Array<Record<string, string>> = [];
		const mockFetch = vi.fn(async (_input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
			capturedHeaders.push({ ...(init?.headers as Record<string, string>) });
			return makeChunkedSseResponse([
				'data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"ok"}}\n\n',
				'data: {"type":"message_stop"}\n\n',
			]);
		});

		const oauthProvider = new AnthropicProvider({
			apiKey: "oauth-token-123",
			authType: "oauth",
			fetch: mockFetch as typeof fetch,
		});
		await oauthProvider.complete({ compiledPrompt: compiled, model: "claude-sonnet-4-20250514" });
		expect(capturedHeaders[0]?.Authorization).toBe("Bearer oauth-token-123");
		expect(capturedHeaders[0]?.["x-api-key"]).toBeUndefined();

		const apiKeyProvider = new AnthropicProvider({
			apiKey: "sk-ant-key-456",
			authType: "api_key",
			fetch: mockFetch as typeof fetch,
		});
		await apiKeyProvider.complete({ compiledPrompt: compiled, model: "claude-sonnet-4-20250514" });
		expect(capturedHeaders[1]?.["x-api-key"]).toBe("sk-ant-key-456");
		expect(capturedHeaders[1]?.Authorization).toBeUndefined();

		const customAuthProvider = new AnthropicProvider({
			apiKey: "oauth-token-ignored",
			authType: "oauth",
			headers: { Authorization: "Bearer custom-override" },
			fetch: mockFetch as typeof fetch,
		});
		await customAuthProvider.complete({ compiledPrompt: compiled, model: "claude-sonnet-4-20250514" });
		expect(capturedHeaders[2]?.Authorization).toBe("Bearer custom-override");
		expect(capturedHeaders[2]?.["x-api-key"]).toBeUndefined();
	});

	it("rejects 3xx redirect responses fail-closed", async () => {
		const compiled = makeCompiledPrompt();
		const mockFetch = vi.fn(
			async () => new Response(null, { status: 302, headers: { location: "https://evil.example/v1/messages" } }),
		);
		const provider = new AnthropicProvider({ apiKey: "k", fetch: mockFetch as typeof fetch });
		await expect(provider.complete({ compiledPrompt: compiled, model: "claude-sonnet-4-20250514" })).rejects.toThrow(
			/unexpected HTTP 302 redirect/i,
		);
	});

	it("rejects HTTP 200 responses with non-SSE Content-Type", async () => {
		const compiled = makeCompiledPrompt();
		const mockFetch = vi.fn(
			async () =>
				new Response(JSON.stringify({ ok: true }), {
					status: 200,
					headers: { "content-type": "application/json" },
				}),
		);
		const provider = new AnthropicProvider({ apiKey: "k", fetch: mockFetch as typeof fetch });
		await expect(provider.complete({ compiledPrompt: compiled, model: "claude-sonnet-4-20250514" })).rejects.toThrow(
			/unexpected Content-Type/i,
		);
	});

	it("rejects empty SSE streams with zero events", async () => {
		const compiled = makeCompiledPrompt();
		const mockFetch = vi.fn(async () => makeChunkedSseResponse([": keepalive\n\n"]));
		const provider = new AnthropicProvider({ apiKey: "k", fetch: mockFetch as typeof fetch });
		await expect(provider.complete({ compiledPrompt: compiled, model: "claude-sonnet-4-20250514" })).rejects.toThrow(
			/empty stream response/i,
		);
	});

	it("propagates SSE error events with extracted error message", async () => {
		const compiled = makeCompiledPrompt();
		const mockFetch = vi.fn(async () =>
			makeChunkedSseResponse([
				'data: {"type":"error","error":{"type":"overloaded_error","message":"Overloaded upstream"}}\n\n',
			]),
		);
		const provider = new AnthropicProvider({ apiKey: "k", fetch: mockFetch as typeof fetch });
		await expect(provider.complete({ compiledPrompt: compiled, model: "claude-sonnet-4-20250514" })).rejects.toThrow(
			/Overloaded upstream/,
		);
	});

	it("reassembles chunk-split data lines and flushes a final data event at EOF without trailing newline", async () => {
		const compiled = makeCompiledPrompt();
		const mockFetch = vi.fn(async () =>
			makeChunkedSseResponse([
				'data: {"type":"content_block_delta","del',
				'ta":{"type":"text_delta","text":"Split "}}\n',
				'data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"EOF"}}\n',
				'data: {"type":"message_stop"}',
			]),
		);
		const provider = new AnthropicProvider({ apiKey: "k", fetch: mockFetch as typeof fetch });
		const res = await provider.complete({ compiledPrompt: compiled, model: "claude-sonnet-4-20250514" });
		expect(res.content).toBe("Split EOF");
	});

	it("aborts cleanly on mid-stream AbortSignal and cancels the underlying stream reader", async () => {
		const compiled = makeCompiledPrompt();
		const controller = new AbortController();
		let canceled = false;
		const encoder = new TextEncoder();

		const stream = new ReadableStream<Uint8Array>({
			start(streamCtrl) {
				streamCtrl.enqueue(
					encoder.encode('data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"Part1"}}\n\n'),
				);
			},
			pull(streamCtrl) {
				controller.abort();
				streamCtrl.enqueue(
					encoder.encode('data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"Part2"}}\n\n'),
				);
			},
			cancel() {
				canceled = true;
			},
		});

		const mockFetch = vi.fn(
			async () =>
				new Response(stream, {
					status: 200,
					headers: { "content-type": "text/event-stream" },
				}),
		);
		const provider = new AnthropicProvider({ apiKey: "k", fetch: mockFetch as typeof fetch });
		await expect(
			provider.complete({
				compiledPrompt: compiled,
				model: "claude-sonnet-4-20250514",
				signal: controller.signal,
			}),
		).rejects.toThrow(/aborted/i);
		expect(canceled).toBe(true);
	});

	it("keeps Tier 2 depth-spliced and postHistoryInstructions system blocks in messages in wire order without mutating body.system across turns", async () => {
		const compiler = new PromptCompiler();
		const card: CharacterCard = {
			id: "char-ant-cache",
			spec: "chara_card_v3",
			specVersion: "3.0",
			name: "Clio",
			description: "Archivist of the Grand Library",
			personality: "Calm",
			scenario: "Grand Library",
			firstMes: "Welcome.",
			mesExample: "",
			creatorNotes: "",
			systemPrompt: "TIER0_STATIC_SYSTEM_PROMPT",
			postHistoryInstructions: "TIER2_POST_HISTORY_V1",
			alternateGreetings: [],
			tags: [],
			creator: "test",
			characterVersion: "1.0",
			extensions: {},
		};
		const lorebook: Lorebook = {
			id: "lb-depth",
			name: "Depth Lorebook",
			enabled: true,
			scanDepth: 4,
			tokenBudget: 1024,
			recursiveScanning: false,
			entries: [
				{
					uid: "entry-depth-1",
					keys: ["relic"],
					secondaryKeys: [],
					comment: "Relic Lore",
					content: "TIER2_DEPTH1_RELIC_LORE",
					enabled: true,
					constant: false,
					selective: false,
					selectiveLogic: "AND_ANY",
					insertionOrder: 10,
					position: "at_depth",
					depth: 1,
					probability: 100,
					caseSensitive: false,
					useRegex: false,
					matchWholeWords: false,
				},
			],
		};
		const history: ChatMessage[] = [
			{
				id: "m1",
				role: "user" as const,
				content: "Tell me about the library.",
				swipes: [],
				swipeId: 0,
				createdAt: 1,
			},
			{
				id: "m2",
				role: "assistant" as const,
				content: "<think>hidden</think>It is ancient.",
				swipes: [],
				swipeId: 0,
				createdAt: 2,
			},
		];

		const turn1 = compiler.compile({
			character: card,
			lorebooks: [lorebook],
			history,
			userInput: "Show me the relic.",
			variables: { global: {}, character: {}, chat: { hp: 100 }, preset: {}, message: {} },
		});
		const turn2 = compiler.compile({
			character: { ...card, postHistoryInstructions: "TIER2_POST_HISTORY_V2" },
			lorebooks: [
				{
					...lorebook,
					entries: [{ ...lorebook.entries[0], content: "TIER2_DEPTH1_RELIC_LORE_UPDATED" }],
				},
			],
			history,
			userInput: "Show me the relic again.",
			variables: { global: {}, character: {}, chat: { hp: 42 }, preset: {}, message: {} },
		});

		const capturedBodies: Array<Record<string, unknown>> = [];
		const mockFetch = vi.fn(async (_input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
			capturedBodies.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
			return makeChunkedSseResponse([
				'data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"ok"}}\n\n',
				'data: {"type":"message_stop"}\n\n',
			]);
		});

		const provider = new AnthropicProvider({ apiKey: "sk-ant-test", fetch: mockFetch as typeof fetch });
		await provider.complete({ compiledPrompt: turn1, model: "claude-sonnet-4-20250514" });
		await provider.complete({ compiledPrompt: turn2, model: "claude-sonnet-4-20250514" });

		expect(capturedBodies).toHaveLength(2);
		const body1 = capturedBodies[0];
		const body2 = capturedBodies[1];

		// body.system must be cached ephemeral array containing ONLY Tier 0 static system text
		expect(Array.isArray(body1.system)).toBe(true);
		const sys1 = body1.system as Array<{ type: string; text: string; cache_control?: { type: string } }>;
		const sys2 = body2.system as Array<{ type: string; text: string; cache_control?: { type: string } }>;
		expect(sys1[0]?.cache_control).toEqual({ type: "ephemeral" });
		expect(sys1[0]?.text).toContain("TIER0_STATIC_SYSTEM_PROMPT");
		expect(sys1[0]?.text).not.toContain("TIER2_DEPTH1_RELIC_LORE");
		expect(sys1[0]?.text).not.toContain("TIER2_POST_HISTORY_V1");
		expect(sys1[0]?.text).not.toContain("hp");

		// body.system MUST remain byte-identical across turns when Tier 2 changes
		expect(sys2).toEqual(sys1);

		// Tier 2 depth-spliced lorebook, MVU variables, and postHistoryInstructions stay in messages in wire order
		const msgs1 = body1.messages as Array<{ role: string; content: string }>;
		expect(msgs1[0]?.role).toBe("user");
		expect(msgs1[0]?.content).toContain("Tell me about the library.");
		expect(msgs1[1]?.role).toBe("assistant");
		expect(msgs1[1]?.content).toBe("It is ancient.");
		expect(msgs1[1]?.content).not.toContain("<think>");

		// After assistant turn (m2), postHistoryInstructions, depth-1 spliced lorebook, and user input appear in wire order
		const tailMsg1 = msgs1[2];
		expect(tailMsg1?.role).toBe("user");
		const postHistIdx = tailMsg1.content.indexOf("[System Note]\nTIER2_POST_HISTORY_V1");
		const depthIdx = tailMsg1.content.indexOf("[System Note]\nTIER2_DEPTH1_RELIC_LORE");
		const userIdx = tailMsg1.content.indexOf("Show me the relic.");
		expect(postHistIdx).toBeGreaterThanOrEqual(0);
		expect(depthIdx).toBeGreaterThan(postHistIdx);
		expect(userIdx).toBeGreaterThan(depthIdx);
		expect(tailMsg1.content).toContain("hp");
	});
});
