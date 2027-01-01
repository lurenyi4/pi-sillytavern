import type { CharacterCard } from "@pi-sillytavern/core";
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
				'data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"EOF"}}',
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
});
