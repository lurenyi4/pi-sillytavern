import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	AIBridgeClient,
	type GenerateRequest,
	type GenerateResult,
	type LLMProvider,
	type StreamEvent,
} from "@pi-sillytavern/ai-bridge";
import type { CharacterCard, ChatMessage, RegexScript, TriggerScript } from "@pi-sillytavern/core";
import { PromptCompiler } from "@pi-sillytavern/prompt-engine";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ChatOrchestrator, type GenerateSseEvent } from "../src/orchestrator.ts";
import { FileDataStore } from "../src/store.ts";

function makeCard(overrides: Partial<CharacterCard> = {}): CharacterCard {
	return {
		id: "char-wave2-checkpoint-branch",
		spec: "chara_card_v3",
		specVersion: "3.0",
		name: "Aria",
		description: "Archivist.",
		personality: "Sharp.",
		scenario: "Orbital Library.",
		firstMes: "Greetings, traveler.",
		mesExample: "",
		creatorNotes: "",
		systemPrompt: "Stay in character as Aria.",
		postHistoryInstructions: "",
		alternateGreetings: [],
		tags: [],
		creator: "tester",
		characterVersion: "1.0",
		extensions: {},
		...overrides,
	};
}

function makeMsg(id: string, role: "user" | "assistant", content: string, createdAt: number): ChatMessage {
	return {
		id,
		role,
		content,
		swipes: [{ id: `sw-${id}`, content, createdAt }],
		swipeId: 0,
		createdAt,
	};
}

async function collectEvents(gen: AsyncIterable<GenerateSseEvent>): Promise<GenerateSseEvent[]> {
	const out: GenerateSseEvent[] = [];
	for await (const evt of gen) {
		out.push(evt);
	}
	return out;
}

describe("Wave 2 P1 #2 & #4: Checkpoint index space parity and branch fork / settlement revision binding", () => {
	let dataDir: string;
	let store: FileDataStore;
	let orchestrator: ChatOrchestrator | undefined;

	beforeEach(async () => {
		dataDir = await mkdtemp(join(tmpdir(), "pi-st-wave2-ckpt-branch-"));
		store = new FileDataStore(dataDir);
		await store.init();
	});

	afterEach(async () => {
		if (orchestrator) {
			await orchestrator.dispose();
			orchestrator = undefined;
		}
		await rm(dataDir, { recursive: true, force: true });
	});

	it("P1 #2a: PromptCompiler anchored by checkpointMessageId keeps exact live messages when an earlier message becomes empty", () => {
		const compiler = new PromptCompiler();
		const card = makeCard();
		const baseTime = 1700000000000;
		const history: ChatMessage[] = [
			makeMsg("m0", "user", "Early turn 0 content ".repeat(10), baseTime + 1),
			makeMsg("m1", "assistant", "Early turn 1 content ".repeat(10), baseTime + 2),
			makeMsg("m2", "user", "ANCHOR_KEEP_M2", baseTime + 3),
			makeMsg("m3", "assistant", "KEEP_M3", baseTime + 4),
			makeMsg("m4", "user", "KEEP_M4", baseTime + 5),
			makeMsg("m5", "assistant", "KEEP_M5", baseTime + 6),
		];

		// Force compaction so checkpoint lands at m2 (index 2)
		const first = compiler.compile({
			character: card,
			history,
			userInput: "Next prompt",
			options: { maxContextTokens: 160, compactToRatio: 0.75, minPreservedTurns: 4 },
		});
		expect(first.tier1.checkpointIndex).toBe(2);
		expect(first.tier1.checkpointMessageId).toBe("m2");
		expect(first.tier1.messages.map((m) => m.messageId)).toEqual(["m2", "m3", "m4", "m5"]);

		// Simulate earlier visible message m0 becoming empty after a prompt-only regex filter
		const afterPromptRegex: ChatMessage[] = history.map((m) =>
			m.id === "m0" ? { ...m, content: "", swipes: [{ id: "sw-m0", content: "", createdAt: m.createdAt }] } : m,
		);

		const second = compiler.compile({
			character: card,
			history: afterPromptRegex,
			userInput: "Follow-up prompt",
			options: {
				previousCheckpointIndex: first.tier1.checkpointIndex,
				previousCheckpointMessageId: first.tier1.checkpointMessageId,
			},
		});

		// Must keep exact live window [m2, m3, m4, m5] — zero dropped m2, zero duplicates!
		expect(second.tier1.messages.map((m) => m.messageId)).toEqual(["m2", "m3", "m4", "m5"]);
		expect(second.tier1.checkpointMessageId).toBe("m2");
		expect(second.tier1.checkpointIndex).toBe(1);
	});

	it("P1 #2b: Orchestrator preserves exact live messages when a promptOnly regex empties an earlier pre-checkpoint message", async () => {
		const card = makeCard();
		await store.saveCharacter(card);

		const capturedTier1Ids: string[][] = [];
		const usage = {
			inputTokens: 10,
			outputTokens: 5,
			cacheReadTokens: 0,
			cacheWriteTokens: 0,
			totalTokens: 15,
			cacheHitRate: 0,
		};
		const provider: LLMProvider = {
			name: "faux",
			async complete(req: GenerateRequest): Promise<GenerateResult> {
				return { provider: "faux", model: req.model, content: "Reply", usage };
			},
			async *stream(req: GenerateRequest): AsyncGenerator<StreamEvent> {
				capturedTier1Ids.push(req.compiledPrompt.tier1.messages.map((m) => m.messageId ?? ""));
				yield { type: "text_delta", text: "Compact reply." };
				yield { type: "done", content: "Compact reply.", usage };
			},
		};

		const aiClient = new AIBridgeClient([provider]);
		orchestrator = new ChatOrchestrator({ store, aiClient });

		const created = await orchestrator.createChat({ characterId: card.id });
		const chatId = created.id;
		const now = Date.now();
		// Seed 6 messages where m0 contains a removable marker
		const seeded: ChatMessage[] = [
			makeMsg("m0", "user", "[STRIP_ME] ".repeat(15), now + 1),
			makeMsg("m1", "assistant", "Early reply ".repeat(15), now + 2),
			makeMsg("m2", "user", "LIVE_ANCHOR_M2", now + 3),
			makeMsg("m3", "assistant", "LIVE_M3", now + 4),
			makeMsg("m4", "user", "LIVE_M4", now + 5),
			makeMsg("m5", "assistant", "LIVE_M5", now + 6),
		];
		for (const msg of seeded) {
			await store.chatStore.appendMessage(chatId, msg, msg.createdAt);
		}

		// Turn 1: trigger compaction with tight maxContextTokens
		const t1 = await collectEvents(
			orchestrator.generateStream(chatId, {
				userInput: "Turn 1 input",
				provider: "faux",
				model: "faux-v1",
				maxContextTokens: 180,
			}),
		);
		expect(t1.some((e) => e.event === "done")).toBe(true);
		const firstKeptIds = capturedTier1Ids[0];
		expect(firstKeptIds.length).toBeGreaterThanOrEqual(4);
		const anchorId = firstKeptIds[0];
		expect(anchorId).not.toBe("m0");

		// Now enable a promptOnly regex that empties m0 completely!
		const stripRegex: RegexScript = {
			id: "rx-strip-m0",
			scriptName: "Strip marker",
			findRegex: "/\\[STRIP_ME\\]\\s*/g",
			replaceString: "",
			trimStrings: [],
			placement: ["user_input", "ai_output"],
			disabled: false,
			markdownOnly: false,
			promptOnly: true,
			runOnEdit: false,
			substituteRegex: 0,
			scope: `character:${card.id}`,
		};
		await store.saveRegexScripts(card.id, [stripRegex]);

		// Turn 2: compile again without compacting; anchorId must NOT be dropped!
		const t2 = await collectEvents(
			orchestrator.generateStream(chatId, {
				userInput: "Turn 2 input",
				provider: "faux",
				model: "faux-v1",
				maxContextTokens: 8192,
			}),
		);
		expect(t2.some((e) => e.event === "done")).toBe(true);
		const secondKeptIds = capturedTier1Ids[1];
		expect(secondKeptIds[0]).toBe(anchorId);
		expect(new Set(secondKeptIds).size).toBe(secondKeptIds.length);
	});

	it("P1 #4a: forkChat acquires source lock and preserves fork-point chat variables without leaking later-turn mutations", async () => {
		const card = makeCard();
		await store.saveCharacter(card);

		const triggers: TriggerScript[] = [
			{
				comment: "Mutate chat variables per turn",
				type: "input",
				conditions: [],
				effect: [
					{
						type: "triggerlua",
						code: `
function onInput(triggerId)
  local last = getChat(triggerId, -1)
  if last and string.find(last.data, "TURN_ONE", 1, true) then
    setChatVar(triggerId, "stage", "1")
    setChatVar(triggerId, "turn1_only", "present")
  elseif last and string.find(last.data, "TURN_TWO", 1, true) then
    setChatVar(triggerId, "stage", "2")
    setChatVar(triggerId, "turn2_leak", "should-not-leak")
  end
end
`,
					},
				],
			},
		];
		await store.saveTriggerScripts(card.id, triggers);

		const usage = {
			inputTokens: 10,
			outputTokens: 5,
			cacheReadTokens: 0,
			cacheWriteTokens: 0,
			totalTokens: 15,
			cacheHitRate: 0,
		};
		let replyCount = 0;
		const provider: LLMProvider = {
			name: "faux",
			async complete(req: GenerateRequest): Promise<GenerateResult> {
				return { provider: "faux", model: req.model, content: "Reply", usage };
			},
			async *stream(): AsyncGenerator<StreamEvent> {
				replyCount++;
				const text = `Assistant reply #${replyCount}`;
				yield { type: "text_delta", text };
				yield { type: "done", content: text, usage };
			},
		};

		const aiClient = new AIBridgeClient([provider]);
		orchestrator = new ChatOrchestrator({ store, aiClient });

		const created = await orchestrator.createChat({ characterId: card.id });
		const chatId = created.id;

		// Turn 1 sets stage="1", turn1_only="present"
		await collectEvents(
			orchestrator.generateStream(chatId, { userInput: "TURN_ONE", provider: "faux", model: "faux-v1" }),
		);
		const afterTurn1 = await store.getChat(chatId);
		const turn1AssistantId = afterTurn1?.messages.at(-1)?.id;
		expect(turn1AssistantId).toBeDefined();

		// Turn 2 mutates stage="2", turn2_leak="should-not-leak"
		await collectEvents(
			orchestrator.generateStream(chatId, { userInput: "TURN_TWO", provider: "faux", model: "faux-v1" }),
		);
		const afterTurn2 = await store.getChat(chatId);
		expect(afterTurn2?.variables.stage).toBe("2");
		expect(afterTurn2?.variables.turn2_leak).toBe("should-not-leak");

		// Fork at Turn 1 assistant message — MUST restore Turn 1 variables and NOT leak Turn 2 mutations!
		const forkedView = await orchestrator.forkChat(chatId, turn1AssistantId);
		const forkedSession = await store.getChat(forkedView.id);
		expect(forkedSession?.variables.stage).toBe("1");
		expect(forkedSession?.variables.turn1_only).toBe("present");
		expect(forkedSession?.variables.turn2_leak).toBeUndefined();
	});

	it("P1 #4b: swiping a settled message invalidates stale metadata.settlement and prevents settling older turns from patching newer variables", async () => {
		const card = makeCard();
		await store.saveCharacter(card);

		const usage = {
			inputTokens: 10,
			outputTokens: 5,
			cacheReadTokens: 0,
			cacheWriteTokens: 0,
			totalTokens: 15,
			cacheHitRate: 0,
		};
		let completeCallCount = 0;
		const provider: LLMProvider = {
			name: "faux",
			async complete(req: GenerateRequest): Promise<GenerateResult> {
				completeCallCount++;
				const payload =
					completeCallCount === 1
						? { mvuUpdates: { hp: 50, branch: "swipe0" }, suggestedOptions: ["Check wound", "Rest"] }
						: { mvuUpdates: { hp: 10, branch: "stale-old-turn" }, suggestedOptions: ["Old option"] };
				return { provider: "faux", model: req.model, content: JSON.stringify(payload), usage };
			},
			async *stream(): AsyncGenerator<StreamEvent> {
				yield { type: "text_delta", text: "Swipe 1 alternate outcome." };
				yield { type: "done", content: "Swipe 1 alternate outcome.", usage };
			},
		};

		const aiClient = new AIBridgeClient([provider]);
		orchestrator = new ChatOrchestrator({ store, aiClient });

		const created = await orchestrator.createChat({ characterId: card.id });
		const chatId = created.id;

		// Turn 1 with swipe 0
		await collectEvents(
			orchestrator.generateStream(chatId, { userInput: "Enter battle", provider: "faux", model: "faux-v1" }),
		);
		const beforeRegen = await store.getChat(chatId);
		const turn1AsstId = beforeRegen?.messages.at(-1)?.id;
		expect(turn1AsstId).toBeDefined();
		if (!turn1AsstId) return;

		// Settle Turn 1 (swipe 0) -> binds settlement to swipeId=0 + contentHash + patches hp=50
		const settlement0 = await orchestrator.settleTurn(chatId, {
			messageId: turn1AsstId,
			provider: "faux",
			model: "faux-v1",
		});
		expect(settlement0.swipeId).toBe(0);
		expect(settlement0.contentHash).toBeTruthy();

		const settledSession = await store.getChat(chatId);
		const settledMsg = settledSession?.messages.find((m) => m.id === turn1AsstId);
		expect(settledMsg?.metadata?.settlement).toBeDefined();
		expect(settledSession?.variables.hp).toBe(50);

		// Regenerate to add swipe 1 (which invalidates stale settlement), then swipe back and forth
		await collectEvents(
			orchestrator.generateStream(chatId, {
				regenerate: true,
				swipeMessageId: turn1AsstId,
				provider: "faux",
				model: "faux-v1",
			}),
		);
		const afterRegen = await store.getChat(chatId);
		const regenMsg = afterRegen?.messages.find((m) => m.id === turn1AsstId);
		expect(regenMsg?.swipeId).toBe(1);
		expect(regenMsg?.metadata?.settlement).toBeUndefined();

		// getSessionOptions must NOT return stale latestSettlement bound to swipe 0
		const optsAfterRegen = await orchestrator.getSessionOptions(chatId);
		expect(optsAfterRegen.latestSettlement).toBeNull();

		// Re-settle swipe 1, then explicitly swipe back to swipe 0 via mutateMessage({ action: "swipe" })
		await orchestrator.settleTurn(chatId, { messageId: turn1AsstId, provider: "faux", model: "faux-v1" });
		const settledSwipe1 = await store.getChat(chatId);
		expect(settledSwipe1?.messages.find((m) => m.id === turn1AsstId)?.metadata?.settlement).toBeDefined();

		await orchestrator.mutateMessage(chatId, { action: "swipe", messageId: turn1AsstId, swipeId: 0 });
		const afterSwipe = await store.getChat(chatId);
		expect(afterSwipe?.messages.find((m) => m.id === turn1AsstId)?.metadata?.settlement).toBeUndefined();
		const optsAfterSwipe = await orchestrator.getSessionOptions(chatId);
		expect(optsAfterSwipe.latestSettlement).toBeNull();

		// Now advance to Turn 2 and update current variables to hp=99
		await collectEvents(
			orchestrator.generateStream(chatId, { userInput: "Heal to full", provider: "faux", model: "faux-v1" }),
		);
		await store.chatStore.patchVariables(chatId, { hp: 99, branch: "turn2-current" }, "chat");

		// Settling the OLD Turn 1 message must NEVER overwrite Turn 2's current chat variables!
		await orchestrator.settleTurn(chatId, { messageId: turn1AsstId, provider: "faux", model: "faux-v1" });
		const finalSession = await store.getChat(chatId);
		expect(finalSession?.variables.hp).toBe(99);
		expect(finalSession?.variables.branch).toBe("turn2-current");
	});

	it("R1 P1 #2: backgroundSettlement updates active swipe chatVariablesSnapshot so forkChat restores settled variables", async () => {
		const card = makeCard();
		await store.saveCharacter(card);

		const usage = {
			inputTokens: 10,
			outputTokens: 5,
			cacheReadTokens: 0,
			cacheWriteTokens: 0,
			totalTokens: 15,
			cacheHitRate: 0,
		};
		let streamTurn = 0;
		const provider: LLMProvider = {
			name: "faux",
			async complete(req: GenerateRequest): Promise<GenerateResult> {
				const payload =
					streamTurn === 1
						? { mvuUpdates: { hp: 80 }, suggestedOptions: ["Advance"] }
						: { mvuUpdates: { hp: 60 }, suggestedOptions: ["Retreat"] };
				return { provider: "faux", model: req.model, content: JSON.stringify(payload), usage };
			},
			async *stream(): AsyncGenerator<StreamEvent> {
				streamTurn++;
				const text = streamTurn === 1 ? "You take a glancing blow." : "You take another hit.";
				yield { type: "text_delta", text };
				yield { type: "done", content: text, usage };
			},
		};

		const aiClient = new AIBridgeClient([provider]);
		orchestrator = new ChatOrchestrator({ store, aiClient });

		const created = await orchestrator.createChat({ characterId: card.id });
		const chatId = created.id;
		await store.chatStore.patchVariables(chatId, { hp: 100 }, "chat");

		// Turn 1 with backgroundSettlement: hp starts at 100, settles to hp=80
		const t1Events = await collectEvents(
			orchestrator.generateStream(chatId, {
				userInput: "Engage guard",
				provider: "faux",
				model: "faux-v1",
				backgroundSettlement: true,
			}),
		);
		expect(t1Events.some((e) => e.event === "done")).toBe(true);
		const afterTurn1 = await store.getChat(chatId);
		const turn1Asst = afterTurn1?.messages.at(-1);
		expect(turn1Asst?.role).toBe("assistant");
		expect(afterTurn1?.variables.hp).toBe(80);
		// Active swipe snapshot must match settled hp=80, not pre-settlement hp=100
		const turn1Swipe = turn1Asst?.swipes[turn1Asst.swipeId];
		expect((turn1Swipe?.metadata?.chatVariablesSnapshot as Record<string, unknown> | undefined)?.hp).toBe(80);
		expect(turn1Swipe?.metadata?.settlement).toBeDefined();

		// Turn 2 updates hp=60 via backgroundSettlement
		const t2Events = await collectEvents(
			orchestrator.generateStream(chatId, {
				userInput: "Press attack",
				provider: "faux",
				model: "faux-v1",
				backgroundSettlement: true,
			}),
		);
		expect(t2Events.some((e) => e.event === "done")).toBe(true);
		const afterTurn2 = await store.getChat(chatId);
		expect(afterTurn2?.variables.hp).toBe(60);

		// Fork at Turn 1 assistant message: MUST yield settled hp=80 (neither pre-settlement 100 nor Turn 2's 60)
		const forkedView = await orchestrator.forkChat(chatId, turn1Asst?.id);
		const forkedSession = await store.getChat(forkedView.id);
		expect(forkedSession?.variables.hp).toBe(80);
	});
});
