import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FauxProvider } from "@pi-sillytavern/ai-bridge";
import type { CharacterCard, OriginalTurnRecord, TurnSettlement } from "@pi-sillytavern/core";
import { type CompiledPrompt, PromptCompiler } from "@pi-sillytavern/prompt-engine";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createServer, type PiSillyTavernServer } from "../src/index.ts";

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

describe("Part A — Clean-Room Decoupled RP Engine, Steering, Guide & Original-Turn Lookup", () => {
	let tmpDir: string;
	let server: PiSillyTavernServer;
	let baseUrl: string;
	let capturedPrompts: CompiledPrompt[];

	beforeEach(async () => {
		tmpDir = await mkdtemp(join(tmpdir(), "pi-st-part-a-"));
		capturedPrompts = [];
		const fauxProvider = new FauxProvider({
			defaultChunkSize: 64,
			responses: [
				(req, idx) => {
					capturedPrompts.push(req.compiledPrompt);
					const isSettlement = req.compiledPrompt.allMessages.some((m) => m.source === "settlement.system");
					if (isSettlement) {
						return {
							content: JSON.stringify({
								mvuUpdates: { hp: 92, mood: "focused", settled_count: idx + 1 },
								suggestedOptions: [
									"Examine the crystalline core",
									"Ask Aria about the archival logs",
									"Step onto the observation balcony",
								],
							}),
						};
					}
					const steering = req.compiledPrompt.tier2.blocks.find((b) => b.source === "retry.steering");
					const guide = req.compiledPrompt.tier2.blocks.find((b) => b.source === "session.guide");
					if (steering) {
						return { content: `Steered prose response honoring: ${steering.content}` };
					}
					if (guide) {
						return { content: `Guided prose turn ${idx + 1} (${guide.content.slice(0, 40)})` };
					}
					return { content: `Pure narrative prose for turn ${idx + 1}.` };
				},
			],
		});
		server = createServer({
			port: 0,
			host: "127.0.0.1",
			dataDir: tmpDir,
			fauxProvider,
		});
		const info = await server.start();
		baseUrl = info.url;
	});

	afterEach(async () => {
		await server.stop();
		await rm(tmpDir, { recursive: true, force: true });
	});

	it("decouples foreground prose from background MVU settlement & options without polluting Tier 1 history", async () => {
		const createRes = await fetch(`${baseUrl}/api/chats`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ title: "Decoupled RP Test" }),
		});
		expect(createRes.status).toBe(201);
		const chat = (await createRes.json()) as { id: string };

		// Turn 1 with backgroundSettlement enabled per-request
		const genRes = await fetch(`${baseUrl}/api/chats/${chat.id}/generate`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ userInput: "I enter the observation deck.", backgroundSettlement: true }),
		});
		expect(genRes.status).toBe(200);
		const events = parseSseStream(await genRes.text());

		const settlementEvt = events.find((e) => e.event === "settlement_complete");
		const optionsEvt = events.find((e) => e.event === "options_updated");
		const doneEvt = events.find((e) => e.event === "done");
		expect(settlementEvt).toBeDefined();
		expect(optionsEvt).toBeDefined();
		expect(doneEvt).toBeDefined();

		const settlement = settlementEvt!.data as unknown as TurnSettlement;
		expect(settlement.mvuUpdates).toMatchObject({ hp: 92, mood: "focused" });
		expect(settlement.suggestedOptions).toEqual([
			"Examine the crystalline core",
			"Ask Aria about the archival logs",
			"Step onto the observation balcony",
		]);

		// Verify 2 separate LLM calls: foreground prose + lightweight settlement
		expect(capturedPrompts).toHaveLength(2);
		expect(capturedPrompts[0].tier0.blocks.length).toBeGreaterThan(0);
		expect(capturedPrompts[1].tier0.blocks).toHaveLength(0);
		expect(capturedPrompts[1].tier1.messages).toHaveLength(0);
		expect(capturedPrompts[1].allMessages.some((m) => m.source === "settlement.system")).toBe(true);

		// Verify GET /api/chats/:id/options returns persisted options & settlement
		const optRes = await fetch(`${baseUrl}/api/chats/${chat.id}/options`);
		expect(optRes.status).toBe(200);
		const optJson = (await optRes.json()) as {
			suggestedOptions: string[];
			latestSettlement: TurnSettlement | null;
		};
		expect(optJson.suggestedOptions).toEqual(settlement.suggestedOptions);
		expect(optJson.latestSettlement?.turnMessageId).toBe(settlement.turnMessageId);

		// Verify chat session persisted variables & pure prose (no settlement boilerplate in messages)
		const chatViewRes = await fetch(`${baseUrl}/api/chats/${chat.id}`);
		const chatView = (await chatViewRes.json()) as {
			variables: Record<string, unknown>;
			messages: Array<{ role: string; content: string }>;
			suggestedOptions?: string[];
		};
		expect(chatView.variables.hp).toBe(92);
		expect(chatView.variables.mood).toBe("focused");
		expect(chatView.suggestedOptions).toEqual(settlement.suggestedOptions);
		const assistantMsgs = chatView.messages.filter((m) => m.role === "assistant");
		expect(assistantMsgs[assistantMsgs.length - 1].content).toBe("Pure narrative prose for turn 1.");

		// Manual POST /api/chats/:id/settle also works independently
		const settleRes = await fetch(`${baseUrl}/api/chats/${chat.id}/settle`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({}),
		});
		expect(settleRes.status).toBe(200);
		const settleBody = (await settleRes.json()) as {
			settlement: TurnSettlement;
			suggestedOptions: string[];
			variables: Record<string, unknown>;
		};
		expect(settleBody.settlement.mvuUpdates.hp).toBe(92);
		expect(settleBody.suggestedOptions.length).toBe(3);
		expect(settleBody.variables.mood).toBe("focused");
	});

	it("persists session Guide in JSONL and injects it in Tier 2 without invalidating Tier 0/1 prefix caches", async () => {
		const createRes = await fetch(`${baseUrl}/api/chats`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ title: "Guide Cache Invariance" }),
		});
		const chat = (await createRes.json()) as { id: string; guide?: string };
		expect(chat.guide).toBe("");

		// Turn 1 without guide
		const res1 = await fetch(`${baseUrl}/api/chats/${chat.id}/generate`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ userInput: "Hello Aria" }),
		});
		const ev1 = parseSseStream(await res1.text());
		const meta1 = ev1.find((e) => e.event === "meta")!.data;

		// Set persistent guide via PUT /api/chats/:id/guide
		const guideText = "Keep responses concise, poetic, and focused on orbital mechanics.";
		const putRes = await fetch(`${baseUrl}/api/chats/${chat.id}/guide`, {
			method: "PUT",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ guide: guideText }),
		});
		expect(putRes.status).toBe(200);
		expect(await putRes.json()).toEqual({ chatId: chat.id, guide: guideText });

		// Verify JSONL contains session_guide record and GET /api/chats/:id includes guide
		const rawJsonl = await readFile(join(tmpDir, "chats", `${chat.id}.jsonl`), "utf8");
		expect(rawJsonl).toContain('"type":"session_guide"');
		const getRes = await fetch(`${baseUrl}/api/chats/${chat.id}`);
		const getJson = (await getRes.json()) as { guide: string };
		expect(getJson.guide).toBe(guideText);

		// Compact JSONL and verify guide survives compaction
		await server.store.chatStore.compactSession(chat.id);
		const reloaded = await server.store.getChat(chat.id);
		expect(reloaded?.guide).toBe(guideText);

		// Turn 2 with guide active: Tier 0 hash must remain identical and Tier 1 prefix preserved!
		const res2 = await fetch(`${baseUrl}/api/chats/${chat.id}/generate`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ userInput: "Tell me about the library." }),
		});
		const ev2 = parseSseStream(await res2.text());
		const meta2 = ev2.find((e) => e.event === "meta")!.data;
		expect(meta2.prefixHash).toBe(meta1.prefixHash);
		expect(meta2.tier0Preserved).toBe(true);
		expect(meta2.tier1PrefixPreserved).toBe(true);

		const prompt2 = capturedPrompts[capturedPrompts.length - 1];
		expect(prompt2.tier2.blocks.some((b) => b.source === "session.guide" && b.content.includes(guideText))).toBe(true);
		expect(prompt2.tier0.blocks.some((b) => b.content.includes(guideText))).toBe(false);
	});

	it("supports per-step steered retry via /regenerate and /messages/:messageId/retry while preserving Tier 0/1 prefix hashes", async () => {
		const createRes = await fetch(`${baseUrl}/api/chats`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ title: "Steered Retry Test" }),
		});
		const chat = (await createRes.json()) as { id: string };

		const genRes = await fetch(`${baseUrl}/api/chats/${chat.id}/generate`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ userInput: "Describe the nebula." }),
		});
		const genEvents = parseSseStream(await genRes.text());
		const genMeta = genEvents.find((e) => e.event === "meta")!.data;
		const assistantMsg = genEvents.find((e) => e.event === "done")!.data.message as { id: string; swipes: unknown[] };

		// Steered retry via POST /api/chats/:id/regenerate
		const regenRes = await fetch(`${baseUrl}/api/chats/${chat.id}/regenerate`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ steeringInstruction: "Make it more dramatic and mention gold starlight." }),
		});
		expect(regenRes.status).toBe(200);
		const regenEvents = parseSseStream(await regenRes.text());
		const regenMeta = regenEvents.find((e) => e.event === "meta")!.data;
		const regenDone = regenEvents.find((e) => e.event === "done")!.data.message as {
			id: string;
			content: string;
			swipeId: number;
			swipes: Array<{ content: string; metadata?: Record<string, unknown> }>;
		};

		// Tier 0 + Tier 1 stable prefix hash must be byte-identical!
		expect(regenMeta.prefixHash).toBe(genMeta.prefixHash);
		expect(regenMeta.stablePrefixHash).toBe(genMeta.stablePrefixHash);
		expect(regenDone.id).toBe(assistantMsg.id);
		expect(regenDone.swipeId).toBe(1);
		expect(regenDone.swipes).toHaveLength(2);
		expect(regenDone.swipes[1].metadata?.steeringInstruction).toBe("Make it more dramatic and mention gold starlight.");
		expect(regenDone.content).toContain("Make it more dramatic and mention gold starlight.");

		// Steered retry via POST /api/chats/:id/messages/:messageId/retry
		const retryRes = await fetch(`${baseUrl}/api/chats/${chat.id}/messages/${assistantMsg.id}/retry`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ steeringInstruction: "Keep it whisper-quiet and mysterious." }),
		});
		expect(retryRes.status).toBe(200);
		const retryEvents = parseSseStream(await retryRes.text());
		const retryMeta = retryEvents.find((e) => e.event === "meta")!.data;
		const retryDone = retryEvents.find((e) => e.event === "done")!.data.message as {
			swipeId: number;
			swipes: Array<{ metadata?: Record<string, unknown> }>;
		};
		expect(retryMeta.stablePrefixHash).toBe(genMeta.stablePrefixHash);
		expect(retryDone.swipeId).toBe(2);
		expect(retryDone.swipes).toHaveLength(3);
		expect(retryDone.swipes[2].metadata?.steeringInstruction).toBe("Keep it whisper-quiet and mysterious.");
	});

	it("preserves verbatim original turns for on-demand lookup even after Tier 1 compaction", async () => {
		// Create a preset with a very tight maxContextTokens to force Tier 1 checkpoint compaction
		const presetRes = await fetch(`${baseUrl}/api/presets`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				id: "tight-compact-preset",
				name: "Tight Compact",
				promptBlocks: [],
				providerSettings: { maxContextTokens: 250 },
			}),
		});
		expect(presetRes.status).toBe(201);

		const createRes = await fetch(`${baseUrl}/api/chats`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ title: "Compaction Lookup Test", presetId: "tight-compact-preset" }),
		});
		const chat = (await createRes.json()) as { id: string };

		// Send several turns with unique verbatim tokens so early turns get compacted out of Tier 1
		const secrets = ["ALPHA_CITADEL_KEY_111", "BETA_HORIZON_222", "GAMMA_ORACLE_333", "DELTA_VAULT_444"];
		for (const secret of secrets) {
			const res = await fetch(`${baseUrl}/api/chats/${chat.id}/generate`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					userInput: `Turn payload ${secret} ${"lorem ipsum ".repeat(25)}`,
				}),
			});
			expect(res.status).toBe(200);
			await res.text();
		}

		// Confirm Tier 1 compaction actually occurred in the prompt compiler
		const lastPrompt = capturedPrompts[capturedPrompts.length - 1];
		expect(lastPrompt.tier1.checkpointIndex).toBeGreaterThan(0);

		// Lookup turn 1 (first user turn containing ALPHA_CITADEL_KEY_111) verbatim via GET /api/chats/:id/turns/:index
		const turn1Res = await fetch(`${baseUrl}/api/chats/${chat.id}/turns/1`);
		expect(turn1Res.status).toBe(200);
		const turn1Body = (await turn1Res.json()) as { totalTurns: number; turn: OriginalTurnRecord };
		expect(turn1Body.totalTurns).toBeGreaterThanOrEqual(9);
		expect(turn1Body.turn.index).toBe(1);
		expect(turn1Body.turn.turnNumber).toBe(2);
		expect(turn1Body.turn.role).toBe("user");
		expect(turn1Body.turn.content).toContain("ALPHA_CITADEL_KEY_111");
		expect(turn1Body.turn.activeSwipe?.content).toContain("ALPHA_CITADEL_KEY_111");

		// Query by range & substring via GET /api/chats/:id/turns?from=&to=&q=
		const queryRes = await fetch(`${baseUrl}/api/chats/${chat.id}/turns?from=0&to=5&q=BETA_HORIZON_222`);
		expect(queryRes.status).toBe(200);
		const queryBody = (await queryRes.json()) as { turns: OriginalTurnRecord[] };
		expect(queryBody.turns).toHaveLength(1);
		expect(queryBody.turns[0].content).toContain("BETA_HORIZON_222");

		// Out-of-range returns 404, invalid index returns 400
		expect((await fetch(`${baseUrl}/api/chats/${chat.id}/turns/999`)).status).toBe(404);
		expect((await fetch(`${baseUrl}/api/chats/${chat.id}/turns/not-a-num`)).status).toBe(400);

		// Orchestrator helper methods return identical verbatim turns
		const directTurn = await server.orchestrator.getOriginalTurn(chat.id, 1);
		expect(directTurn.turn?.content).toContain("ALPHA_CITADEL_KEY_111");
		const directSearch = await server.orchestrator.lookupOriginalTurns(chat.id, { q: "GAMMA_ORACLE_333" });
		expect(directSearch.turns).toHaveLength(1);
	});

	it("PromptCompiler places sessionGuide and steeringInstruction strictly in Tier 2", () => {
		const compiler = new PromptCompiler();
		const character: CharacterCard = {
			id: "c1",
			spec: "chara_card_v3",
			specVersion: "3.0",
			name: "Aria",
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
		const base = compiler.compile({ character, history: [], userInput: "Hello" });
		const withGuideAndSteering = compiler.compile({
			character,
			history: [],
			userInput: "Hello",
			sessionGuide: "Use nautical metaphors.",
			steeringInstruction: "Make it shorter.",
		});

		expect(withGuideAndSteering.tier0.prefixHash).toBe(base.tier0.prefixHash);
		expect(withGuideAndSteering.stablePrefixHash).toBe(base.stablePrefixHash);
		expect(withGuideAndSteering.tier2.blocks.some((b) => b.source === "session.guide")).toBe(true);
		expect(withGuideAndSteering.tier2.blocks.some((b) => b.source === "retry.steering")).toBe(true);
	});
});
