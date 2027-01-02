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
import type { CharacterCard, TriggerScript } from "@pi-sillytavern/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ChatOrchestrator, type GenerateSseEvent } from "../src/orchestrator.ts";
import { FileDataStore } from "../src/store.ts";

function makeCard(overrides: Partial<CharacterCard> = {}): CharacterCard {
	return {
		id: "char-wave2-concurrency",
		spec: "chara_card_v3",
		specVersion: "3.0",
		name: "Lyra",
		description: "Archivist.",
		personality: "Methodical.",
		scenario: "Vault.",
		firstMes: "Welcome to the vault.",
		mesExample: "",
		creatorNotes: "",
		systemPrompt: "Stay in character as Lyra.",
		postHistoryInstructions: "",
		alternateGreetings: [],
		tags: [],
		creator: "tester",
		characterVersion: "1.0",
		extensions: {},
		...overrides,
	};
}

async function collectEvents(gen: AsyncIterable<GenerateSseEvent>): Promise<GenerateSseEvent[]> {
	const out: GenerateSseEvent[] = [];
	for await (const evt of gen) {
		out.push(evt);
	}
	return out;
}

describe("Wave 2 P1 #1 & #3: Shared variable scope concurrency and Lua trigger history residuals", () => {
	let dataDir: string;
	let store: FileDataStore;
	let orchestrator: ChatOrchestrator | undefined;

	beforeEach(async () => {
		dataDir = await mkdtemp(join(tmpdir(), "pi-st-wave2-concurrency-"));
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

	it("P1 #1a: concurrent chats sharing global & character scopes merge disjoint key deltas without clobbering", async () => {
		const card = makeCard();
		await store.saveCharacter(card);
		await store.saveGlobalVariables({ existing_global: "keep" });
		await store.saveScopedVariables("character", card.id, { existing_char: "keep" });

		// Trigger sets a per-chat-tagged global key via Lua AND character key via V1 command effect
		const triggers: TriggerScript[] = [
			{
				comment: "Concurrent global-scope writer",
				type: "input",
				conditions: [],
				effect: [
					{
						type: "triggerlua",
						code: `
function onInput(triggerId)
  local last = getChat(triggerId, -1)
  if last and string.find(last.data, "CHAT_A", 1, true) then
    setGlobalVar(triggerId, "varA", "from-A")
  elseif last and string.find(last.data, "CHAT_B", 1, true) then
    setGlobalVar(triggerId, "varB", "from-B")
  end
end
`,
					},
				],
			},
			{
				comment: "Chat A character-scope writer",
				type: "input",
				conditions: [{ type: "exists", value: "CHAT_A", type2: "loose", depth: 1 }],
				effect: [{ type: "command", value: "/setvar key=charA scope=character from-A" }],
			},
			{
				comment: "Chat B character-scope writer",
				type: "input",
				conditions: [{ type: "exists", value: "CHAT_B", type2: "loose", depth: 1 }],
				effect: [{ type: "command", value: "/setvar key=charB scope=character from-B" }],
			},
		];
		await store.saveTriggerScripts(card.id, triggers);

		// Gate Chat A mid-stream until Chat B has started streaming so both hold pre-turn baselines concurrently
		let releaseA!: () => void;
		const aGate = new Promise<void>((r) => {
			releaseA = r;
		});
		let bothEntered = 0;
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
				return { provider: "faux", model: req.model, content: "ok", usage };
			},
			async *stream(req: GenerateRequest): AsyncGenerator<StreamEvent> {
				bothEntered++;
				const isA = req.compiledPrompt.allMessages.some((m) => m.content.includes("CHAT_A"));
				if (bothEntered >= 2) {
					releaseA();
				}
				if (isA) {
					await aGate;
				}
				yield { type: "text_delta", text: isA ? "Reply A" : "Reply B" };
				yield { type: "done", content: isA ? "Reply A" : "Reply B", usage };
			},
		};

		const aiClient = new AIBridgeClient([provider]);
		orchestrator = new ChatOrchestrator({ store, aiClient });

		const chatA = await orchestrator.createChat({ characterId: card.id, title: "Chat A" });
		const chatB = await orchestrator.createChat({ characterId: card.id, title: "Chat B" });

		const [eventsA, eventsB] = await Promise.all([
			collectEvents(
				orchestrator.generateStream(chatA.id, { userInput: "Hello from CHAT_A", provider: "faux", model: "faux-v1" }),
			),
			collectEvents(
				orchestrator.generateStream(chatB.id, { userInput: "Hello from CHAT_B", provider: "faux", model: "faux-v1" }),
			),
		]);

		expect(eventsA.some((e) => e.event === "done")).toBe(true);
		expect(eventsB.some((e) => e.event === "done")).toBe(true);

		const finalGlobal = await store.getGlobalVariables();
		expect(finalGlobal.existing_global).toBe("keep");
		expect(finalGlobal.varA).toBe("from-A");
		expect(finalGlobal.varB).toBe("from-B");

		const finalChar = await store.getScopedVariables("character", card.id);
		expect(finalChar.existing_char).toBe("keep");
		expect(finalChar.charA).toBe("from-A");
		expect(finalChar.charB).toBe("from-B");
	});

	it("P1 #1b: aborting/failing Chat B never rolls back Chat A's committed shared-scope variables", async () => {
		const card = makeCard();
		await store.saveCharacter(card);
		await store.saveGlobalVariables({ baseline: "v0" });
		await store.saveScopedVariables("character", card.id, { charBase: "v0" });

		const triggers: TriggerScript[] = [
			{
				comment: "Concurrent commit vs rollback",
				type: "input",
				conditions: [],
				effect: [
					{
						type: "triggerlua",
						code: `
function onInput(triggerId)
  local last = getChat(triggerId, -1)
  if last and string.find(last.data, "CHAT_A", 1, true) then
    setGlobalVar(triggerId, "varA", "committed-A")
  elseif last and string.find(last.data, "CHAT_B", 1, true) then
    setGlobalVar(triggerId, "varB", "should-not-persist")
  end
end
`,
					},
				],
			},
			{
				comment: "Chat A character var",
				type: "input",
				conditions: [{ type: "exists", value: "CHAT_A", type2: "loose", depth: 1 }],
				effect: [{ type: "command", value: "/setvar key=charA scope=character committed-A" }],
			},
			{
				comment: "Chat B character var",
				type: "input",
				conditions: [{ type: "exists", value: "CHAT_B", type2: "loose", depth: 1 }],
				effect: [{ type: "command", value: "/setvar key=charB scope=character should-not-persist" }],
			},
		];
		await store.saveTriggerScripts(card.id, triggers);

		// Chat B starts first (capturing baseline WITHOUT varA), pauses while Chat A completes & commits varA, then Chat B errors!
		let bEnteredResolve!: () => void;
		const bEntered = new Promise<void>((r) => {
			bEnteredResolve = r;
		});
		let releaseBToFail!: () => void;
		const bFailGate = new Promise<void>((r) => {
			releaseBToFail = r;
		});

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
				return { provider: "faux", model: req.model, content: "ok", usage };
			},
			async *stream(req: GenerateRequest): AsyncGenerator<StreamEvent> {
				const isB = req.compiledPrompt.allMessages.some((m) => m.content.includes("CHAT_B"));
				if (isB) {
					bEnteredResolve();
					await bFailGate;
					yield { type: "error", error: new Error("Simulated Chat B failure") };
					return;
				}
				yield { type: "text_delta", text: "Reply A" };
				yield { type: "done", content: "Reply A", usage };
			},
		};

		const aiClient = new AIBridgeClient([provider]);
		orchestrator = new ChatOrchestrator({ store, aiClient });

		const chatA = await orchestrator.createChat({ characterId: card.id, title: "Chat A" });
		const chatB = await orchestrator.createChat({ characterId: card.id, title: "Chat B" });

		// Start Chat B first so its preTurnVars snapshot does NOT contain varA
		const bPromise = collectEvents(
			orchestrator.generateStream(chatB.id, { userInput: "Trigger CHAT_B", provider: "faux", model: "faux-v1" }),
		);
		await bEntered;

		// Run Chat A to completion while Chat B is mid-flight
		const eventsA = await collectEvents(
			orchestrator.generateStream(chatA.id, { userInput: "Trigger CHAT_A", provider: "faux", model: "faux-v1" }),
		);
		expect(eventsA.some((e) => e.event === "done")).toBe(true);

		// Now fail Chat B so its rollback() runs
		releaseBToFail();
		const eventsB = await bPromise;
		expect(eventsB.some((e) => e.event === "error")).toBe(true);

		// Chat A's committed global & character vars MUST survive; Chat B's uncommitted vars MUST NOT exist
		const finalGlobal = await store.getGlobalVariables();
		expect(finalGlobal.baseline).toBe("v0");
		expect(finalGlobal.varA).toBe("committed-A");
		expect(finalGlobal.varB).toBeUndefined();

		const finalChar = await store.getScopedVariables("character", card.id);
		expect(finalChar.charBase).toBe("v0");
		expect(finalChar.charA).toBe("committed-A");
		expect(finalChar.charB).toBeUndefined();
	});

	it("P1 #3b: immediate output trigger calling insertChat at index 0 persists in exact order on disk", async () => {
		const card = makeCard();
		await store.saveCharacter(card);

		const triggers: TriggerScript[] = [
			{
				comment: "Insert message at index 0 during immediate output trigger",
				type: "output",
				conditions: [],
				effect: [
					{
						type: "triggerlua",
						code: `
function onOutput(triggerId)
  insertChat(triggerId, 0, "char", "INSERTED_AT_INDEX_ZERO")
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
		const provider: LLMProvider = {
			name: "faux",
			async complete(req: GenerateRequest): Promise<GenerateResult> {
				return { provider: "faux", model: req.model, content: "Vault reply.", usage };
			},
			async *stream(): AsyncGenerator<StreamEvent> {
				yield { type: "text_delta", text: "Vault reply." };
				yield { type: "done", content: "Vault reply.", usage };
			},
		};

		const aiClient = new AIBridgeClient([provider]);
		orchestrator = new ChatOrchestrator({ store, aiClient });

		const created = await orchestrator.createChat({ characterId: card.id });
		const events = await collectEvents(
			orchestrator.generateStream(created.id, { userInput: "Hello vault", provider: "faux", model: "faux-v1" }),
		);
		expect(events.some((e) => e.event === "done")).toBe(true);

		// Reload directly from disk to verify JSONL order (not just in-memory order)
		const reloaded = await store.getChat(created.id);
		expect(reloaded).not.toBeNull();
		const contents = reloaded?.messages.map((m) => m.content) ?? [];
		expect(contents[0]).toBe("INSERTED_AT_INDEX_ZERO");
		expect(contents[1]).toBe("Welcome to the vault.");
		expect(contents[2]).toBe("Hello vault");
		expect(contents[3]).toBe("Vault reply.");
	});

	it("P1 #3c: input trigger appending a message does not cause userMsg stripping to drop the trigger-appended message", async () => {
		const card = makeCard();
		await store.saveCharacter(card);

		const triggers: TriggerScript[] = [
			{
				comment: "Append system note after user message in onInput",
				type: "input",
				conditions: [],
				effect: [
					{
						type: "triggerlua",
						code: `
function onInput(triggerId)
  addChat(triggerId, "char", "TRIGGER_APPENDED_CONTEXT")
end
`,
					},
				],
			},
		];
		await store.saveTriggerScripts(card.id, triggers);

		let capturedRequest: GenerateRequest | undefined;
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
				capturedRequest = req;
				return { provider: "faux", model: req.model, content: "Acknowledged.", usage };
			},
			async *stream(req: GenerateRequest): AsyncGenerator<StreamEvent> {
				capturedRequest = req;
				yield { type: "text_delta", text: "Acknowledged." };
				yield { type: "done", content: "Acknowledged.", usage };
			},
		};

		const aiClient = new AIBridgeClient([provider]);
		orchestrator = new ChatOrchestrator({ store, aiClient });

		const created = await orchestrator.createChat({ characterId: card.id });
		const events = await collectEvents(
			orchestrator.generateStream(created.id, {
				userInput: "UNIQUE_USER_TURN_TEXT",
				provider: "faux",
				model: "faux-v1",
			}),
		);
		expect(events.some((e) => e.event === "done")).toBe(true);
		expect(capturedRequest).toBeDefined();

		const tier1Contents = capturedRequest?.compiledPrompt.tier1.messages.map((m) => m.content) ?? [];
		const allContents = capturedRequest?.compiledPrompt.allMessages.map((m) => m.content) ?? [];

		// Trigger-appended message MUST be preserved in Tier 1 history
		expect(tier1Contents).toContain("TRIGGER_APPENDED_CONTEXT");
		// Current user message MUST NOT be duplicated in Tier 1 history
		expect(tier1Contents).not.toContain("UNIQUE_USER_TURN_TEXT");
		// Current user message MUST appear exactly once (in Tier 2 userInput)
		expect(allContents.filter((c) => c === "UNIQUE_USER_TURN_TEXT")).toHaveLength(1);
	});
});
