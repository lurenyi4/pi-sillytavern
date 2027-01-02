import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	AIBridgeClient,
	createEmptyUsage,
	type GenerateRequest,
	type GenerateResult,
	type LLMProvider,
	type StreamEvent,
} from "@pi-sillytavern/ai-bridge";
import { afterEach, describe, expect, it } from "vitest";
import {
	type CacheTurnDiagnostic,
	createServer,
	type PiSillyTavernServer,
	resolveDefaultWebDir,
	SettlementValidationError,
} from "../src/index.ts";

interface SseEvent {
	event: string;
	data: Record<string, unknown>;
}

function parseSseStream(raw: string): SseEvent[] {
	const events: SseEvent[] = [];
	for (const chunk of raw.split("\n\n")) {
		const trimmed = chunk.trim();
		if (!trimmed) continue;
		let event = "message";
		const dataLines: string[] = [];
		for (const line of trimmed.split("\n")) {
			if (line.startsWith("event:")) event = line.slice(6).trim();
			else if (line.startsWith("data:")) dataLines.push(line.slice(5).trim());
		}
		if (dataLines.length > 0) {
			events.push({ event, data: JSON.parse(dataLines.join("\n")) as Record<string, unknown> });
		}
	}
	return events;
}

describe("P1 Packaging & External Readback Truthfulness Counterexamples", () => {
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

	it("resolves web assets via resolveDefaultWebDir() and serves GET / and /api/health with 200 OK", async () => {
		const webDir = resolveDefaultWebDir();
		expect(existsSync(join(webDir, "public", "index.html"))).toBe(true);
		expect(existsSync(join(webDir, "public", "styles.css"))).toBe(true);

		tempDir = await mkdtemp(join(tmpdir(), "pi-st-p1-web-"));
		server = createServer({ dataDir: tempDir, port: 0, host: "127.0.0.1" });
		const { url } = await server.start();

		const indexRes = await fetch(`${url}/`);
		expect(indexRes.status).toBe(200);
		expect(indexRes.headers.get("content-type")).toContain("text/html");
		const html = await indexRes.text();
		expect(html).toContain("<title>pi-sillytavern");
		expect(html).toContain('src="/app.js"');

		const cssRes = await fetch(`${url}/styles.css`);
		expect(cssRes.status).toBe(200);
		expect(cssRes.headers.get("content-type")).toContain("text/css");

		const healthRes = await fetch(`${url}/api/health`);
		expect(healthRes.status).toBe(200);
		const health = (await healthRes.json()) as { status: string };
		expect(health.status).toBe("ok");
	});

	it("never overwrites a real provider cacheHitRate: 0 cache miss with local theoretical expectedPrefixHitRatio", async () => {
		tempDir = await mkdtemp(join(tmpdir(), "pi-st-p1-cache-miss-"));

		const zeroCacheMissProvider: LLMProvider = {
			name: "faux",
			async complete(_req: GenerateRequest): Promise<GenerateResult> {
				return {
					content: "ok",
					provider: "faux",
					model: "faux-demo",
					usage: {
						inputTokens: 400,
						outputTokens: 20,
						cacheReadTokens: 0,
						cacheWriteTokens: 0,
						totalTokens: 420,
						cacheHitRate: 0,
					},
				};
			},
			async *stream(_req: GenerateRequest): AsyncGenerator<StreamEvent, void, unknown> {
				const usage = {
					inputTokens: 400,
					outputTokens: 24,
					cacheReadTokens: 0,
					cacheWriteTokens: 0,
					totalTokens: 424,
					cacheHitRate: 0,
				};
				yield { type: "text_delta", text: "Cache miss reply." };
				yield { type: "usage", usage };
				yield { type: "done", content: "Cache miss reply.", usage };
			},
		};

		const aiClient = new AIBridgeClient([zeroCacheMissProvider]);
		server = createServer({ dataDir: tempDir, port: 0, host: "127.0.0.1", aiClient });
		const { url } = await server.start();

		const chatRes = await fetch(`${url}/api/chats`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ title: "Cache Miss Truthfulness" }),
		});
		expect(chatRes.status).toBe(201);
		const chat = (await chatRes.json()) as { id: string };

		// Turn 1
		const gen1 = await fetch(`${url}/api/chats/${chat.id}/generate`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ userInput: "First turn message." }),
		});
		expect(gen1.status).toBe(200);
		await gen1.text();

		// Turn 2: identical Tier 0 + append-only Tier 1 yields high expectedPrefixHitRatio,
		// but provider genuinely reports cacheReadTokens: 0 and cacheHitRate: 0 (cache miss).
		const gen2 = await fetch(`${url}/api/chats/${chat.id}/generate`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ userInput: "Second turn message." }),
		});
		expect(gen2.status).toBe(200);
		const events2 = parseSseStream(await gen2.text());

		const usageEvt = events2.find((e) => e.event === "usage");
		expect(usageEvt).toBeDefined();
		expect(usageEvt?.data.cacheHitRate).toBe(0);
		expect(usageEvt?.data.cacheReadTokens).toBe(0);

		const doneEvt = events2.find((e) => e.event === "done");
		expect(doneEvt).toBeDefined();
		const doneUsage = doneEvt?.data.usage as { cacheHitRate: number; cacheReadTokens: number };
		const doneCacheReport = doneEvt?.data.cacheReport as { expectedPrefixHitRatio: number };
		expect(doneUsage.cacheHitRate).toBe(0);
		expect(doneCacheReport.expectedPrefixHitRatio).toBeGreaterThan(0.5);

		const diagRes = await fetch(`${url}/api/chats/${chat.id}/cache-diagnostics`);
		expect(diagRes.status).toBe(200);
		const diag = (await diagRes.json()) as { turns: CacheTurnDiagnostic[] };
		expect(diag.turns).toHaveLength(2);
		expect(diag.turns[1].providerUsageReported).toBe(true);
		expect(diag.turns[1].cacheReadTokens).toBe(0);
		expect(diag.turns[1].cacheHitRate).toBe(0);
		expect(diag.turns[1].expectedPrefixHitRatio).toBeGreaterThan(0.5);
	});

	it("keeps providerUsageReported=false when a provider omits usage events and only emits synthesized all-zero done.usage", async () => {
		tempDir = await mkdtemp(join(tmpdir(), "pi-st-p1-missing-usage-"));

		const silentUsageProvider: LLMProvider = {
			name: "faux",
			async complete(_req: GenerateRequest): Promise<GenerateResult> {
				return {
					content: "ok",
					provider: "faux",
					model: "faux-demo",
					usage: createEmptyUsage(),
				};
			},
			async *stream(_req: GenerateRequest): AsyncGenerator<StreamEvent, void, unknown> {
				yield { type: "text_delta", text: "Reply without upstream usage metadata." };
				// Simulates DeepSeekProvider/GeminiProvider attaching createEmptyUsage() on done
				// when upstream never sent chunk.usage / usageMetadata and no "usage" event was emitted.
				yield { type: "done", content: "Reply without upstream usage metadata.", usage: createEmptyUsage() };
			},
		};

		const aiClient = new AIBridgeClient([silentUsageProvider]);
		server = createServer({ dataDir: tempDir, port: 0, host: "127.0.0.1", aiClient });
		const { url } = await server.start();

		const chatRes = await fetch(`${url}/api/chats`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ title: "Missing Provider Usage Truthfulness" }),
		});
		expect(chatRes.status).toBe(201);
		const chat = (await chatRes.json()) as { id: string };

		const genRes = await fetch(`${url}/api/chats/${chat.id}/generate`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ userInput: "Hello without provider usage telemetry." }),
		});
		expect(genRes.status).toBe(200);
		const events = parseSseStream(await genRes.text());

		expect(events.find((e) => e.event === "usage")).toBeUndefined();
		const doneEvt = events.find((e) => e.event === "done");
		expect(doneEvt).toBeDefined();
		expect(doneEvt?.data.providerUsageReported).toBe(false);

		const diagRes = await fetch(`${url}/api/chats/${chat.id}/cache-diagnostics`);
		expect(diagRes.status).toBe(200);
		const diag = (await diagRes.json()) as { turns: CacheTurnDiagnostic[] };
		expect(diag.turns).toHaveLength(1);
		expect(diag.turns[0].providerUsageReported).toBe(false);
		expect(diag.turns[0].cacheReadTokens).toBeUndefined();
		expect(diag.turns[0].cacheHitRate).toBeUndefined();
	});

	it("fails closed in settleTurn on empty, unparseable, or schema-invalid LLM output, preserving existing suggestedOptions and returning HTTP 422", async () => {
		tempDir = await mkdtemp(join(tmpdir(), "pi-st-p1-settle-fail-closed-"));

		let nextSettlementOutput = JSON.stringify({
			mvuUpdates: { hp: 85, location: "Bridge" },
			suggestedOptions: ["Inspect the nav console", "Hail the approaching vessel"],
		});

		const controllableProvider: LLMProvider = {
			name: "faux",
			async complete(req: GenerateRequest): Promise<GenerateResult> {
				const isSettlement = req.compiledPrompt.allMessages.some((m) => m.source === "settlement.system");
				return {
					content: isSettlement ? nextSettlementOutput : "Foreground prose.",
					provider: "faux",
					model: "faux-demo",
					usage: {
						inputTokens: 100,
						outputTokens: 20,
						cacheReadTokens: 0,
						cacheWriteTokens: 0,
						totalTokens: 120,
						cacheHitRate: 0,
					},
				};
			},
			async *stream(_req: GenerateRequest): AsyncGenerator<StreamEvent, void, unknown> {
				const usage = {
					inputTokens: 100,
					outputTokens: 15,
					cacheReadTokens: 0,
					cacheWriteTokens: 0,
					totalTokens: 115,
					cacheHitRate: 0,
				};
				yield { type: "text_delta", text: "Narrative turn response." };
				yield { type: "usage", usage };
				yield { type: "done", content: "Narrative turn response.", usage };
			},
		};

		const aiClient = new AIBridgeClient([controllableProvider]);
		server = createServer({ dataDir: tempDir, port: 0, host: "127.0.0.1", aiClient });
		const { url } = await server.start();

		const chatRes = await fetch(`${url}/api/chats`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ title: "Settle Fail-Closed Test" }),
		});
		const chat = (await chatRes.json()) as { id: string };

		// 1. Run a valid turn + settlement to establish persisted variables & suggestedOptions
		const gen1 = await fetch(`${url}/api/chats/${chat.id}/generate`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ userInput: "Step onto the bridge.", backgroundSettlement: true }),
		});
		expect(gen1.status).toBe(200);
		const ev1 = parseSseStream(await gen1.text());
		expect(ev1.find((e) => e.event === "settlement_complete")).toBeDefined();

		const initialOptions = ["Inspect the nav console", "Hail the approaching vessel"];
		const badOutputs = [
			"",
			"   \n  ",
			"Sure! Here is a summary of what happened.",
			"{malformed json",
			"null",
			'["not", "an", "object"]',
			"{}",
			JSON.stringify({ unrelatedKey: true }),
			JSON.stringify({ mvuUpdates: "not-an-object", suggestedOptions: ["a"] }),
			JSON.stringify({ mvuUpdates: {}, suggestedOptions: "not-an-array" }),
			JSON.stringify({ mvuUpdates: {}, suggestedOptions: [123, true] }),
			JSON.stringify({ suggestedOptions: ["  ", "\n"] }),
			JSON.stringify({ mvuUpdates: {}, suggestedOptions: ["Valid option", "   "] }),
		];

		// 2. Orchestrator-level & HTTP-level counterexamples: every invalid output must fail closed
		for (const badOutput of badOutputs) {
			nextSettlementOutput = badOutput;

			await expect(server.orchestrator.settleTurn(chat.id)).rejects.toThrow(SettlementValidationError);

			const httpRes = await fetch(`${url}/api/chats/${chat.id}/settle`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({}),
			});
			expect(httpRes.status).toBe(422);
			const errBody = (await httpRes.json()) as { error: string; code?: string };
			expect(errBody.code).toBe("INVALID_SETTLEMENT_OUTPUT");
			expect(errBody.error.length).toBeGreaterThan(0);

			// Persisted suggestedOptions and variables must remain intact
			const persisted = await server.store.getChat(chat.id);
			expect(persisted?.suggestedOptions).toEqual(initialOptions);
			expect(persisted?.variables).toMatchObject({ hp: 85, location: "Bridge" });
		}

		// 3. Background settlement during /generate must NOT emit settlement_complete or wipe options
		nextSettlementOutput = "Unparseable prose response instead of JSON";
		const gen2 = await fetch(`${url}/api/chats/${chat.id}/generate`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ userInput: "Check the sensors.", backgroundSettlement: true }),
		});
		expect(gen2.status).toBe(200);
		const ev2 = parseSseStream(await gen2.text());
		expect(ev2.find((e) => e.event === "settlement_complete")).toBeUndefined();
		expect(ev2.find((e) => e.event === "options_updated")).toBeUndefined();
		const done2 = ev2.find((e) => e.event === "done");
		expect(done2).toBeDefined();
		expect(done2?.data.settlement).toBeUndefined();
		expect(done2?.data.suggestedOptions).toBeUndefined();
		const warnings2 = (done2?.data.warnings as string[] | undefined) ?? [];
		expect(warnings2.some((w) => w.includes("Background settlement failed"))).toBe(true);

		const persistedAfterGen2 = await server.store.getChat(chat.id);
		expect(persistedAfterGen2?.suggestedOptions).toEqual(initialOptions);
		expect(persistedAfterGen2?.variables).toMatchObject({ hp: 85, location: "Bridge" });
	});
});
