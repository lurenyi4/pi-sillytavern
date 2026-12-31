import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	AIBridgeClient,
	collectStreamCompletion,
	type GenerateRequest,
	type GenerateResult,
	type LLMProvider,
	type StreamEvent,
} from "@pi-sillytavern/ai-bridge";
import { afterEach, describe, expect, it } from "vitest";
import { createServer, type PiSillyTavernServer } from "../src/index.ts";

describe("ChatOrchestrator fail-closed stream settlement (sibling sweep)", () => {
	let tempDir: string | null = null;
	let server: PiSillyTavernServer | null = null;

	afterEach(async () => {
		if (server) {
			await server.stop();
			server = null;
		}
		if (tempDir) {
			await rm(tempDir, { recursive: true, force: true });
			tempDir = null;
		}
	});

	it("rolls back the user message and emits SSE error when provider stream terminates without a done event", async () => {
		const truncatedProvider: LLMProvider = {
			name: "faux",
			async *stream(_req: GenerateRequest): AsyncGenerator<StreamEvent, void, unknown> {
				yield { type: "start", provider: "faux", model: "faux-truncated" };
				yield { type: "text_delta", text: "Partial truncated output..." };
				// Intentionally exit without emitting `done` or `error`
			},
			async complete(req: GenerateRequest): Promise<GenerateResult> {
				return collectStreamCompletion(this.name, req.model, this.stream(req));
			},
		};

		tempDir = await mkdtemp(join(tmpdir(), "pi-st-stream-guard-"));
		server = createServer({
			dataDir: tempDir,
			port: 0,
			host: "127.0.0.1",
			aiClient: new AIBridgeClient([truncatedProvider]),
		});
		const { url: baseUrl } = await server.start();

		const chatRes = await fetch(`${baseUrl}/api/chats`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ title: "Truncated Stream Chat" }),
		});
		expect(chatRes.status).toBe(201);
		const created = (await chatRes.json()) as { id: string; messages: unknown[] };
		const initialMsgCount = created.messages.length;

		const genRes = await fetch(`${baseUrl}/api/chats/${created.id}/generate`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				userInput: "Should be rolled back on truncated stream",
				provider: "faux",
				model: "faux-truncated",
			}),
		});
		expect(genRes.status).toBe(200);
		const sseText = await genRes.text();

		expect(sseText).not.toContain("event: done");
		expect(sseText).toContain("event: error");
		expect(sseText).toMatch(/without a terminal done event/i);

		const reloadRes = await fetch(`${baseUrl}/api/chats/${created.id}`);
		expect(reloadRes.status).toBe(200);
		const reloaded = (await reloadRes.json()) as { messages: unknown[] };
		expect(reloaded.messages).toHaveLength(initialMsgCount);
	});
});
