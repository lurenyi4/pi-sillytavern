import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FauxProvider, type GenerateRequest } from "@pi-sillytavern/ai-bridge";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createServer, type PiSillyTavernServer } from "../src/index.ts";

describe("Post-PR#8 Server P1 & P2 Regression Fixes", () => {
	let tmpDir: string;
	let server: PiSillyTavernServer;
	let baseUrl: string;
	let capturedRequests: GenerateRequest[];

	beforeEach(async () => {
		tmpDir = await mkdtemp(join(tmpdir(), "pi-st-post-pr8-"));
		capturedRequests = [];
		server = createServer({
			port: 0,
			host: "127.0.0.1",
			dataDir: tmpDir,
			fauxProvider: new FauxProvider({
				defaultChunkSize: 4,
				responses: [
					async (req) => {
						capturedRequests.push(req);
						await new Promise((r) => setTimeout(r, 120));
						return {
							content: "This is a slow streamed response with enough tokens to test mid-flight abort and deletion.",
						};
					},
				],
			}),
		});
		const info = await server.start();
		baseUrl = info.url;
	});

	afterEach(async () => {
		await server.stop();
		await rm(tmpDir, { recursive: true, force: true });
	});

	it("P1.3: deleting a chat during active generation aborts cleanly and never recreates an orphan .jsonl file", async () => {
		const createRes = await fetch(`${baseUrl}/api/chats`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ title: "Delete Mid-Stream" }),
		});
		expect(createRes.status).toBe(201);
		const chat = (await createRes.json()) as { id: string };

		// Start a slow generation stream
		const genPromise = fetch(`${baseUrl}/api/chats/${encodeURIComponent(chat.id)}/generate`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ userInput: "Hello slow stream", provider: "faux" }),
		}).then(async (res) => {
			await res.text().catch(() => "");
		});

		// Give the stream a moment to enter generation, then delete the chat
		await new Promise((r) => setTimeout(r, 60));
		const delRes = await fetch(`${baseUrl}/api/chats/${encodeURIComponent(chat.id)}`, { method: "DELETE" });
		expect(delRes.status).toBe(200);

		await genPromise;
		await new Promise((r) => setTimeout(r, 80));

		// Verify no orphan .jsonl file exists on disk
		const chatFiles = await readdir(join(tmpDir, "chats")).catch(() => [] as string[]);
		expect(chatFiles).not.toContain(`${chat.id}.jsonl`);

		const listRes = await fetch(`${baseUrl}/api/chats`);
		const { chats } = (await listRes.json()) as { chats: Array<{ id: string }> };
		expect(chats.map((c) => c.id)).not.toContain(chat.id);
	});

	it("P1.3: deleting a character during active generation aborts its chat and leaves no orphan .jsonl files", async () => {
		const charRes = await fetch(`${baseUrl}/api/characters`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ name: "Ephemeral Hero", firstMes: "Hi!" }),
		});
		expect(charRes.status).toBe(201);
		const { character } = (await charRes.json()) as { character: { id: string } };

		const chatRes = await fetch(`${baseUrl}/api/chats`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ characterId: character.id, title: "Hero Chat" }),
		});
		expect(chatRes.status).toBe(201);
		const chat = (await chatRes.json()) as { id: string };

		const genPromise = fetch(`${baseUrl}/api/chats/${encodeURIComponent(chat.id)}/generate`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ userInput: "Begin quest", provider: "faux" }),
		}).then(async (res) => {
			await res.text().catch(() => "");
		});

		await new Promise((r) => setTimeout(r, 60));
		const delCharRes = await fetch(`${baseUrl}/api/characters/${encodeURIComponent(character.id)}`, {
			method: "DELETE",
		});
		expect(delCharRes.status).toBe(200);

		await genPromise;
		await new Promise((r) => setTimeout(r, 80));

		const chatFiles = await readdir(join(tmpDir, "chats")).catch(() => [] as string[]);
		expect(chatFiles).not.toContain(`${chat.id}.jsonl`);
	});

	it("P1.5: /retry and /continue return HTTP 400 when targeting a non-assistant message", async () => {
		const createRes = await fetch(`${baseUrl}/api/chats`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ title: "Role Guard Test" }),
		});
		const chat = (await createRes.json()) as { id: string };

		// Generate one turn so we have a user message and an assistant message
		const genRes = await fetch(`${baseUrl}/api/chats/${encodeURIComponent(chat.id)}/generate`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ userInput: "User turn", provider: "faux" }),
		});
		await genRes.text();

		const detailRes = await fetch(`${baseUrl}/api/chats/${encodeURIComponent(chat.id)}`);
		const detail = (await detailRes.json()) as { messages: Array<{ id: string; role: string }> };
		const userMsg = detail.messages.find((m) => m.role === "user");
		expect(userMsg).toBeDefined();

		const retryRes = await fetch(
			`${baseUrl}/api/chats/${encodeURIComponent(chat.id)}/messages/${encodeURIComponent(userMsg!.id)}/retry`,
			{
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ steeringInstruction: "Make it funnier", provider: "faux" }),
			},
		);
		expect(retryRes.status).toBe(400);

		const continueRes = await fetch(`${baseUrl}/api/chats/${encodeURIComponent(chat.id)}/continue`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ continueMessageId: userMsg!.id, provider: "faux" }),
		});
		expect(continueRes.status).toBe(400);
	});

	it("P1.5: readJsonBody rejects malformed JSON and non-object JSON payloads with HTTP 400", async () => {
		for (const badBody of ["{invalid json", "null", "[]", '"just-a-string"', "123"]) {
			const res = await fetch(`${baseUrl}/api/chats`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: badBody,
			});
			expect(res.status).toBe(400);
		}
	});

	it("P1.5: PUT /api/settings with apiKeys invalidates cached provider instances", async () => {
		const spy = vi.spyOn(server.orchestrator, "invalidateProviderCache");

		const put1 = await fetch(`${baseUrl}/api/settings`, {
			method: "PUT",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ apiKeys: { gemini: "initial-key-1" } }),
		});
		expect(put1.status).toBe(200);
		expect(spy).toHaveBeenCalledTimes(1);

		const put2 = await fetch(`${baseUrl}/api/settings`, {
			method: "PUT",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ apiKeys: { gemini: "rotated-key-2" } }),
		});
		expect(put2.status).toBe(200);
		expect(spy).toHaveBeenCalledTimes(2);
	});

	it("P2.4: per-request provider override without model resolves that provider's default model", async () => {
		// Set global settings to gemini + gemini-2.5-pro
		await fetch(`${baseUrl}/api/settings`, {
			method: "PUT",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ activeProvider: "gemini", defaultModel: "gemini-2.5-pro" }),
		});

		const createRes = await fetch(`${baseUrl}/api/chats`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ title: "Provider Override Test" }),
		});
		const chat = (await createRes.json()) as { id: string };

		// Request explicitly overrides provider to "faux" without passing "model"
		const genRes = await fetch(`${baseUrl}/api/chats/${encodeURIComponent(chat.id)}/generate`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ userInput: "Hi faux", provider: "faux" }),
		});
		expect(genRes.status).toBe(200);
		await genRes.text();

		expect(capturedRequests.length).toBeGreaterThan(0);
		// Must NOT inherit "gemini-2.5-pro"; must resolve faux's default model
		expect(capturedRequests[capturedRequests.length - 1]?.model).toBe("faux-demo");
	});
});
