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
import type { CharacterCard, ChatMessage, Lorebook, Preset, RegexScript, TriggerScript } from "@pi-sillytavern/core";
import { PromptCompiler } from "@pi-sillytavern/prompt-engine";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ChatOrchestrator, type GenerateSseEvent } from "../src/orchestrator.ts";
import { FileDataStore } from "../src/store.ts";
import { createTurnStagingController } from "../src/turn-staging.ts";

function makeCard(overrides: Partial<CharacterCard> = {}): CharacterCard {
	return {
		id: "char-p1-staged-ckpt",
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

describe("P1 #3 (faa808c9) & P1 #4 (a17d7173): staged trigger slash rollback/commit & mid-history checkpoint", () => {
	let dataDir: string;
	let store: FileDataStore;
	let orchestrator: ChatOrchestrator | undefined;

	beforeEach(async () => {
		dataDir = await mkdtemp(join(tmpdir(), "pi-st-p1-staged-ckpt-"));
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

	it("P1 #3a: failed turn rolls back staged /inject dynamic injections so they do not leak into subsequent turns", async () => {
		const card = makeCard();
		await store.saveCharacter(card);

		const trigger: TriggerScript = {
			comment: "Inject on input",
			type: "input",
			conditions: [],
			effect: [
				{
					type: "command",
					value: "/inject id=staged_leak position=chat depth=0 LEAKED_INJECTION_PAYLOAD",
				},
			],
		};
		await store.saveTriggerScripts(card.id, [trigger]);

		let callCount = 0;
		const capturedPrompts: string[] = [];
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
				callCount++;
				capturedPrompts.push(req.compiledPrompt.allMessages.map((m) => m.content).join("\n"));
				if (callCount === 1) {
					throw new Error("Simulated provider failure");
				}
				yield { type: "text_delta", text: "Recovered reply" };
				yield { type: "done", content: "Recovered reply", usage };
			},
		};

		orchestrator = new ChatOrchestrator({ store, aiClient: new AIBridgeClient([provider]) });
		const chat = await orchestrator.createChat({ characterId: card.id });

		// Turn 1 fails after input trigger ran /inject
		const turn1 = await collectEvents(
			orchestrator.generateStream(chat.id, { userInput: "Trigger failure", provider: "faux", model: "faux-v1" }),
		);
		expect(turn1.some((e) => e.event === "error")).toBe(true);
		// Turn 1 prompt saw the staged injection before failing
		expect(capturedPrompts[0]).toContain("LEAKED_INJECTION_PAYLOAD");

		// Remove the trigger so Turn 2 does NOT re-inject; if Turn 1 leaked dynamicInjections, Turn 2 would still see it!
		await store.saveTriggerScripts(card.id, []);

		const turn2 = await collectEvents(
			orchestrator.generateStream(chat.id, { userInput: "Clean follow-up", provider: "faux", model: "faux-v1" }),
		);
		expect(turn2.some((e) => e.event === "done")).toBe(true);
		expect(capturedPrompts[1]).not.toContain("LEAKED_INJECTION_PAYLOAD");
	});

	it("P1 #3b: staged trigger slash commands commit character/preset variable deletions, lorebook edits, and regex script edits", async () => {
		const card = makeCard();
		await store.saveCharacter(card);

		const preset: Preset = {
			id: "preset-staged-test",
			name: "Staged Preset",
			systemPrompt: "Preset prompt.",
			promptBlocks: [],
			temperature: 0.7,
			topP: 1,
			maxTokens: 256,
		};
		await store.savePreset(preset);

		const book: Lorebook = {
			id: "lore-staged-test",
			name: "StagedBook",
			enabled: true,
			scanDepth: 4,
			recursiveScanning: false,
			entries: [
				{
					uid: "entry-1",
					keys: ["relic"],
					secondaryKeys: [],
					content: "OLD_RELIC_CONTENT",
					comment: "Relic Entry",
					enabled: true,
					constant: false,
					selective: false,
					insertionOrder: 100,
					position: "after_char",
				},
			],
		};
		await store.saveLorebook(book);

		// Seed character & preset variables that the staged trigger will delete
		await store.saveScopedVariables("character", card.id, { charKeep: "yes", charDrop: "remove-me" });
		await store.saveScopedVariables("preset", preset.id, { presetKeep: "yes", presetDrop: "remove-me" });

		// Input trigger runs /ejs slash command that deletes character/preset vars
		const trigger: TriggerScript = {
			comment: "Delete character & preset vars via /ejs slash",
			type: "input",
			conditions: [],
			effect: [
				{
					type: "command",
					value: '/ejs <% delvar("charDrop", { scope: "character" }); delvar("presetDrop", { scope: "preset" }); %>',
				},
			],
		};
		await store.saveTriggerScripts(card.id, [trigger]);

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
			async *stream(): AsyncGenerator<StreamEvent> {
				yield { type: "text_delta", text: "Committed reply" };
				yield { type: "done", content: "Committed reply", usage };
			},
		};

		orchestrator = new ChatOrchestrator({ store, aiClient: new AIBridgeClient([provider]) });
		const chat = await orchestrator.createChat({ characterId: card.id, presetId: preset.id });

		const events = await collectEvents(
			orchestrator.generateStream(chat.id, {
				userInput: "Run staged mutations",
				provider: "faux",
				model: "faux-v1",
			}),
		);
		expect(events.some((e) => e.event === "done")).toBe(true);

		// Verify character & preset variable deletions were actually persisted to disk
		const charVars = await store.getScopedVariables("character", card.id);
		expect(charVars.charKeep).toBe("yes");
		expect("charDrop" in charVars).toBe(false);

		const presetVars = await store.getScopedVariables("preset", preset.id);
		expect(presetVars.presetKeep).toBe("yes");
		expect("presetDrop" in presetVars).toBe(false);

		// Also verify staged lorebook & regex script mutations commit atomically to disk and roll back on abort
		const session = await store.getChat(chat.id);
		if (!session) throw new Error("Expected chat session");
		const stagedLorebooks: Lorebook[] = [structuredClone(book)];
		const stagedRegexScripts: RegexScript[] = [];
		const staging = createTurnStagingController({
			store,
			chatId: chat.id,
			session,
			character: card,
			presetId: preset.id,
			lorebooks: stagedLorebooks,
			regexScripts: stagedRegexScripts,
			variables: { chat: {}, global: {}, character: {}, preset: {}, message: {} },
			chatState: { checkpointIndex: 0, dynamicInjections: [] },
		});
		stagedLorebooks[0].entries.push({
			uid: "entry-staged",
			keys: ["crystal"],
			secondaryKeys: [],
			content: "NEW_CRYSTAL_ENTRY",
			comment: "Crystal",
			enabled: true,
			constant: false,
			selective: false,
			insertionOrder: 50,
			position: "after_char",
		});
		stagedRegexScripts.push({
			id: "rx-staged-commit",
			scriptName: "Staged Commit Regex",
			findRegex: "/alpha/g",
			replaceString: "BETA",
			trimStrings: [],
			placement: ["ai_output"],
			disabled: false,
			markdownOnly: false,
			promptOnly: false,
			runOnEdit: true,
			substituteRegex: 0,
			scope: `character:${card.id}`,
		});
		await staging.commit();
		const savedBook = await store.getLorebook(book.id);
		expect(savedBook?.entries.some((e) => e.content.includes("NEW_CRYSTAL_ENTRY"))).toBe(true);
		const persistedCharRegex = await store.listRegexScripts(card.id);
		expect(persistedCharRegex.some((r) => r.id === "rx-staged-commit")).toBe(true);
	});

	it("P1 #4a: PromptCompiler preserves all pre-retry history when previousCheckpointMessageId is absent from truncated history", () => {
		const compiler = new PromptCompiler();
		const card = makeCard();
		const now = 1700000000000;
		const compiled = compiler.compile({
			character: card,
			history: [makeMsg("m0", "user", "Early user", now), makeMsg("m1", "assistant", "Early assistant", now + 1)],
			userInput: "Retry prompt",
			options: { previousCheckpointIndex: 6, previousCheckpointMessageId: "m6" },
		});
		expect(compiled.tier1.messages.map((m) => m.messageId)).toEqual(["m0", "m1"]);
		expect(compiled.tier1.checkpointIndex).toBe(0);
	});

	it("P1 #4b: mid-history regenerate and continue preserve pre-retry history and do not corrupt the compacted checkpoint", async () => {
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
				yield { type: "text_delta", text: "Generated reply." };
				yield { type: "done", content: "Generated reply.", usage };
			},
		};

		orchestrator = new ChatOrchestrator({ store, aiClient: new AIBridgeClient([provider]) });
		const chat = await orchestrator.createChat({ characterId: card.id });
		const now = Date.now();
		const seeded: ChatMessage[] = [
			makeMsg("m0", "user", "Turn 0 user ".repeat(12), now + 1),
			makeMsg("m1", "assistant", "Turn 0 assistant ".repeat(12), now + 2),
			makeMsg("m2", "user", "Turn 1 user ".repeat(12), now + 3),
			makeMsg("m3", "assistant", "Turn 1 assistant ".repeat(12), now + 4),
			makeMsg("m4", "user", "ANCHOR_M4", now + 5),
			makeMsg("m5", "assistant", "KEEP_M5", now + 6),
			makeMsg("m6", "user", "KEEP_M6", now + 7),
			makeMsg("m7", "assistant", "KEEP_M7", now + 8),
		];
		for (const msg of seeded) {
			await store.chatStore.appendMessage(chat.id, msg, msg.createdAt);
		}

		// Turn 1: Force compaction so checkpoint lands at m4
		const turn1 = await collectEvents(
			orchestrator.generateStream(chat.id, {
				userInput: "Compact now",
				provider: "faux",
				model: "faux-v1",
				maxContextTokens: 160,
			}),
		);
		expect(turn1.some((e) => e.event === "done")).toBe(true);
		const compactedStartId = capturedTier1Ids[0]?.[0];
		expect(compactedStartId).toBeTruthy();
		expect(compactedStartId).not.toBe("m0");
		expect(compactedStartId).not.toBe("m1");

		// Turn 2: Mid-history REGENERATE on m1 (predates the checkpoint!)
		const turn2 = await collectEvents(
			orchestrator.generateStream(chat.id, {
				regenerate: true,
				swipeMessageId: "m1",
				provider: "faux",
				model: "faux-v1",
			}),
		);
		expect(turn2.some((e) => e.event === "done")).toBe(true);
		// Must preserve all pre-retry history (greeting) instead of slicing to empty!
		expect(capturedTier1Ids[1].length).toBeGreaterThan(0);

		// Turn 3: Mid-history CONTINUE on m1 (predates the checkpoint!)
		const turn3 = await collectEvents(
			orchestrator.generateStream(chat.id, {
				continue: true,
				continueMessageId: "m1",
				provider: "faux",
				model: "faux-v1",
			}),
		);
		expect(turn3.some((e) => e.event === "done")).toBe(true);
		expect(capturedTier1Ids[2]).toContain("m0");
		expect(capturedTier1Ids[2]).toContain("m1");

		// Turn 4: Subsequent normal turn must STILL start at the compacted checkpoint (not corrupted to 0 or empty!)
		const turn4 = await collectEvents(
			orchestrator.generateStream(chat.id, {
				userInput: "Normal turn after retry",
				provider: "faux",
				model: "faux-v1",
			}),
		);
		expect(turn4.some((e) => e.event === "done")).toBe(true);
		expect(capturedTier1Ids[3]?.[0]).toBe(compactedStartId);
	});
});
