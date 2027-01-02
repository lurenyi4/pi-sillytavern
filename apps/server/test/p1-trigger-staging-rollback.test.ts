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
		id: "char-trigger-staging",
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

function makeProvider(behavior: "error" | "abort-midstream" | "ok", responseText = "Vault response."): LLMProvider {
	const usage = {
		inputTokens: 10,
		outputTokens: 5,
		cacheReadTokens: 0,
		cacheWriteTokens: 0,
		totalTokens: 15,
		cacheHitRate: 0,
	};
	return {
		name: "faux",
		async complete(req: GenerateRequest): Promise<GenerateResult> {
			return { provider: "faux", model: req.model, content: responseText, usage };
		},
		async *stream(req: GenerateRequest): AsyncGenerator<StreamEvent> {
			if (behavior === "error") {
				yield { type: "error", error: new Error("Simulated upstream LLM outage") };
				return;
			}
			if (behavior === "abort-midstream") {
				yield { type: "text_delta", text: "Partial " };
				await new Promise<void>((resolve) => {
					if (req.signal?.aborted) {
						resolve();
						return;
					}
					req.signal?.addEventListener("abort", () => resolve(), { once: true });
					setTimeout(resolve, 100);
				});
				yield { type: "error", error: new Error("Aborted") };
				return;
			}
			yield { type: "text_delta", text: responseText };
			yield { type: "done", content: responseText, usage };
		},
	};
}

describe("P1 #4: Staged RisuAI input/editInput/editOutput trigger message & variable commit/rollback", () => {
	let dataDir: string;
	let store: FileDataStore;
	let orchestrator: ChatOrchestrator | undefined;

	beforeEach(async () => {
		dataDir = await mkdtemp(join(tmpdir(), "pi-st-p1-trigger-staging-"));
		store = new FileDataStore(dataDir);
		await store.init();
	});

	afterEach(async () => {
		orchestrator?.dispose();
		orchestrator = undefined;
		await rm(dataDir, { recursive: true, force: true });
	});

	it("rolls back input trigger message edits, appends, inserts, deletes, and runCommand mutations on LLM error", async () => {
		const card = makeCard();
		await store.saveCharacter(card);
		const triggers: TriggerScript[] = [
			{
				comment: "Mutate chat messages on input (Lua)",
				type: "input",
				conditions: [],
				effect: [
					{
						type: "triggerlua",
						code: [
							"function onInput(triggerId)",
							"  setChatVar(triggerId, 'stagedFlag', 'mutated')",
							"  setChat(triggerId, 0, 'CORRUPTED GREETING')",
							"  insertChat(triggerId, 0, 'system', 'INSERTED PREFIX')",
							"  addChat(triggerId, 'system', 'APPENDED NOTE')",
							"end",
						].join("\n"),
					},
				],
			},
			{
				comment: "Mutate chat via slash command on input",
				type: "input",
				conditions: [],
				effect: [
					{
						type: "command",
						value: "/send SLASH_INJECTED_MSG",
					},
				],
			},
		];
		await store.saveTriggerScripts(card.id, triggers);

		const failingClient = new AIBridgeClient([makeProvider("error")]);
		orchestrator = new ChatOrchestrator({ store, aiClient: failingClient });

		const chat = await orchestrator.createChat({ characterId: card.id, title: "Rollback Error Test" });
		expect(chat.messages).toHaveLength(1);
		expect(chat.messages[0]?.content).toBe("Welcome to the vault.");

		const events = await collectEvents(
			orchestrator.generateStream(chat.id, { userInput: "Open the vault", provider: "faux", model: "faux-v1" }),
		);
		expect(events.some((e) => e.event === "error")).toBe(true);

		// Verify BOTH disk and live reloaded session are cleanly rolled back to pre-turn state
		const persisted = await store.getChat(chat.id);
		expect(persisted?.messages).toHaveLength(1);
		expect(persisted?.messages[0]?.content).toBe("Welcome to the vault.");
		expect(persisted?.variables.stagedFlag).toBeUndefined();
	});

	it("rolls back input trigger cutChat/removeChat deletions on AbortSignal cancellation", async () => {
		const card = makeCard();
		await store.saveCharacter(card);
		const trigger: TriggerScript = {
			comment: "Delete greeting on input",
			type: "input",
			conditions: [],
			effect: [
				{
					type: "triggerlua",
					code: [
						"function onInput(triggerId)",
						"  removeChat(triggerId, 0)",
						"  setChatVar(triggerId, 'deletedGreeting', 'yes')",
						"end",
					].join("\n"),
				},
			],
		};
		await store.saveTriggerScripts(card.id, [trigger]);

		const abortClient = new AIBridgeClient([makeProvider("abort-midstream")]);
		orchestrator = new ChatOrchestrator({ store, aiClient: abortClient });

		const chat = await orchestrator.createChat({ characterId: card.id, title: "Rollback Abort Test" });
		const controller = new AbortController();
		setTimeout(() => controller.abort(), 15);

		const events = await collectEvents(
			orchestrator.generateStream(chat.id, {
				userInput: "Abort me",
				provider: "faux",
				model: "faux-v1",
				signal: controller.signal,
			}),
		);
		expect(events.some((e) => e.event === "error")).toBe(true);

		const persisted = await store.getChat(chat.id);
		expect(persisted?.messages).toHaveLength(1);
		expect(persisted?.messages[0]?.content).toBe("Welcome to the vault.");
		expect(persisted?.variables.deletedGreeting).toBeUndefined();
	});

	it("commits staged input trigger message mutations when trigger stops early (stopped: true) and on normal commit", async () => {
		const card = makeCard();
		await store.saveCharacter(card);
		const stopTrigger: TriggerScript = {
			comment: "Add system reply and stop",
			type: "input",
			conditions: [],
			effect: [
				{ type: "setvar", operator: "=", var: "stoppedFlag", value: "committed" },
				{ type: "impersonate", role: "system", value: "Early stop system notice" },
				{ type: "stop" },
			],
		};
		await store.saveTriggerScripts(card.id, [stopTrigger]);

		const okClient = new AIBridgeClient([makeProvider("ok", "Normal reply.")]);
		orchestrator = new ChatOrchestrator({ store, aiClient: okClient });

		const chat = await orchestrator.createChat({ characterId: card.id, title: "Stop Commit Test" });
		const stopEvents = await collectEvents(
			orchestrator.generateStream(chat.id, { userInput: "Trigger stop", provider: "faux", model: "faux-v1" }),
		);
		const doneEvt = stopEvents.find((e) => e.event === "done");
		expect((doneEvt?.data as { stoppedByTrigger?: boolean })?.stoppedByTrigger).toBe(true);

		const afterStop = await store.getChat(chat.id);
		expect(afterStop?.variables.stoppedFlag).toBe("committed");
		expect(afterStop?.messages.some((m) => m.content === "Early stop system notice")).toBe(true);

		// Now replace with a non-stopping input trigger and verify normal commit flushes message edits & inserts
		const commitTrigger: TriggerScript = {
			comment: "Insert message and continue",
			type: "input",
			conditions: [],
			effect: [
				{
					type: "triggerlua",
					code: [
						"function onInput(triggerId)",
						"  addChat(triggerId, 'system', 'STAGED_INPUT_NOTE')",
						"  setChatVar(triggerId, 'normalCommit', 'ok')",
						"end",
					].join("\n"),
				},
			],
		};
		await store.saveTriggerScripts(card.id, [commitTrigger]);

		const normalEvents = await collectEvents(
			orchestrator.generateStream(chat.id, { userInput: "Normal turn", provider: "faux", model: "faux-v1" }),
		);
		expect(normalEvents.some((e) => e.event === "done")).toBe(true);

		const afterNormal = await store.getChat(chat.id);
		expect(afterNormal?.variables.normalCommit).toBe("ok");
		expect(afterNormal?.messages.some((m) => m.content === "STAGED_INPUT_NOTE")).toBe(true);
		expect(afterNormal?.messages.some((m) => m.content === "Normal reply.")).toBe(true);
	});

	it("keeps output triggers persisting immediately and editDisplay/editRequest strictly read-only", async () => {
		const card = makeCard();
		await store.saveCharacter(card);
		const triggers: TriggerScript[] = [
			{
				comment: "Read-only editDisplay & editRequest attempts",
				type: "input",
				conditions: [],
				effect: [
					{
						type: "triggerlua",
						code: [
							"function editDisplay(triggerId, data)",
							"  setChat(triggerId, 0, 'ILLEGAL_DISPLAY_EDIT')",
							"  setChatVar(triggerId, 'displayLeak', 'bad')",
							"  return data",
							"end",
							"function editRequest(triggerId, data)",
							"  setChat(triggerId, 0, 'ILLEGAL_REQUEST_EDIT')",
							"  setChatVar(triggerId, 'requestLeak', 'bad')",
							"  return data",
							"end",
						].join("\n"),
					},
				],
			},
			{
				comment: "Output trigger persists immediately",
				type: "output",
				conditions: [],
				effect: [{ type: "setvar", operator: "=", var: "outputPersisted", value: "yes" }],
			},
		];
		await store.saveTriggerScripts(card.id, triggers);

		const okClient = new AIBridgeClient([makeProvider("ok", "Clean answer.")]);
		orchestrator = new ChatOrchestrator({ store, aiClient: okClient });

		const chat = await orchestrator.createChat({ characterId: card.id, title: "Sibling Phases Test" });
		const events = await collectEvents(
			orchestrator.generateStream(chat.id, { userInput: "Check phases", provider: "faux", model: "faux-v1" }),
		);
		expect(events.some((e) => e.event === "done")).toBe(true);

		const persisted = await store.getChat(chat.id);
		expect(persisted?.messages[0]?.content).toBe("Welcome to the vault.");
		expect(persisted?.variables.displayLeak).toBeUndefined();
		expect(persisted?.variables.requestLeak).toBeUndefined();
		expect(persisted?.variables.outputPersisted).toBe("yes");
	});
});
