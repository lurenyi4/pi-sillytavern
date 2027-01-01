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
import type { CharacterCard, ChatMessage } from "@pi-sillytavern/core";
import type { CompiledPrompt } from "@pi-sillytavern/prompt-engine";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { adjustCheckpointIndex, snapshotCheckpointMessages } from "../src/checkpoint-utils.ts";
import { ChatOrchestrator, type GenerateSseEvent } from "../src/orchestrator.ts";
import { FileDataStore } from "../src/store.ts";

function makeCard(overrides: Partial<CharacterCard> = {}): CharacterCard {
	return {
		id: "char-p1-checkpoint-hide",
		spec: "chara_card_v3",
		specVersion: "3.0",
		name: "Nova",
		description: "Systems engineer.",
		personality: "Precise.",
		scenario: "Testing deck.",
		firstMes: "Opening greeting.",
		mesExample: "",
		creatorNotes: "",
		systemPrompt: "Stay in character as Nova.",
		postHistoryInstructions: "",
		alternateGreetings: [],
		tags: [],
		creator: "tester",
		characterVersion: "1.0",
		extensions: {},
		...overrides,
	};
}

function makeMsg(id: string, role: ChatMessage["role"], content: string, isHidden = false): ChatMessage {
	return {
		id,
		role,
		content,
		swipes: [{ id: `${id}-s0`, content, createdAt: 1 }],
		swipeId: 0,
		createdAt: 1,
		...(isHidden ? { isHidden: true } : {}),
	};
}

async function collectEvents(gen: AsyncIterable<GenerateSseEvent>): Promise<GenerateSseEvent[]> {
	const out: GenerateSseEvent[] = [];
	for await (const evt of gen) {
		out.push(evt);
	}
	return out;
}

describe("P1 Checkpoint Index Adjustment on In-Place Hide/Unhide Mutations", () => {
	let dataDir: string;
	let store: FileDataStore;
	let orchestrator: ChatOrchestrator | undefined;

	beforeEach(async () => {
		dataDir = await mkdtemp(join(tmpdir(), "pi-st-p1-ckpt-hide-"));
		store = new FileDataStore(dataDir);
		await store.init();
	});

	afterEach(async () => {
		orchestrator?.dispose();
		orchestrator = undefined;
		await rm(dataDir, { recursive: true, force: true });
	});

	it("snapshotCheckpointMessages insulates adjustCheckpointIndex from in-place isHidden mutations", () => {
		const messages = Array.from({ length: 6 }, (_, i) =>
			makeMsg(`m${i}`, i % 2 === 0 ? "user" : "assistant", `msg ${i}`),
		);

		// Hide pre-checkpoint message m1 IN PLACE (as TavernHelper.setChatMessages does)
		const preHideSnapshot = snapshotCheckpointMessages(messages);
		messages[1].isHidden = true;
		expect(adjustCheckpointIndex(preHideSnapshot, messages, 4)).toBe(3);

		// Unhide pre-checkpoint message m1 IN PLACE
		const preUnhideSnapshot = snapshotCheckpointMessages(messages);
		messages[1].isHidden = false;
		expect(adjustCheckpointIndex(preUnhideSnapshot, messages, 3)).toBe(4);
	});

	it("adjusts checkpointIndex on executeRpc setChatMessages hide and unhide while preserving the exact live Tier 1 anchor", async () => {
		const captured: CompiledPrompt[] = [];
		const captureProvider: LLMProvider = {
			name: "capture-hide-unhide",
			async complete(req: GenerateRequest): Promise<GenerateResult> {
				captured.push(req.compiledPrompt);
				return {
					provider: "capture-hide-unhide",
					model: req.model,
					content: "Ack.",
					usage: {
						inputTokens: req.compiledPrompt.totalEstimatedTokens,
						outputTokens: 2,
						cacheReadTokens: 0,
						cacheWriteTokens: 0,
						totalTokens: req.compiledPrompt.totalEstimatedTokens + 2,
						cacheHitRate: 0,
					},
				};
			},
			async *stream(req: GenerateRequest): AsyncGenerator<StreamEvent, void, unknown> {
				captured.push(req.compiledPrompt);
				yield { type: "text_delta", text: "Ack." };
				yield {
					type: "done",
					content: "Ack.",
					usage: {
						inputTokens: req.compiledPrompt.totalEstimatedTokens,
						outputTokens: 2,
						cacheReadTokens: 0,
						cacheWriteTokens: 0,
						totalTokens: req.compiledPrompt.totalEstimatedTokens + 2,
						cacheHitRate: 0,
					},
				};
			},
		};

		const aiClient = new AIBridgeClient([captureProvider]);
		orchestrator = new ChatOrchestrator({ store, aiClient });
		const card = await store.saveCharacter(makeCard());
		const chat = await orchestrator.createChat({ characterId: card.id });

		// Seed 12 bulky messages so tight maxContextTokens triggers compaction with checkpointIndex >= 2
		const now = Date.now();
		for (let i = 0; i < 12; i++) {
			const text = `ARCHIVE_HIDE_${i}: ${"telemetry payload segment ".repeat(14)}`;
			await store.chatStore.appendMessage(
				chat.id,
				{
					id: `hist-${i}`,
					role: i % 2 === 0 ? "user" : "assistant",
					name: i % 2 === 0 ? "User" : card.name,
					content: text,
					swipes: [{ id: `hist-${i}-s0`, content: text, createdAt: now + i }],
					swipeId: 0,
					createdAt: now + i,
				},
				now + i,
			);
		}

		// Turn 1: trigger compaction and record the active checkpointIndex and live Tier 1 anchor
		await collectEvents(
			orchestrator.generateStream(chat.id, {
				userInput: "Trigger compaction.",
				provider: "capture-hide-unhide",
				model: "test-model",
				maxContextTokens: 420,
			}),
		);
		const turn1 = captured[0];
		expect(turn1.tier1.compacted).toBe(true);
		expect(turn1.tier1.checkpointIndex).toBeGreaterThanOrEqual(2);
		const anchorMessageId = turn1.tier1.messages[0].messageId;
		expect(anchorMessageId).toBeDefined();

		// Hide a pre-checkpoint message (index 1, i.e. hist-0 after greeting) via real iframe RPC `setChatMessages`
		const hideRes = await orchestrator.executeRpc(chat.id, {
			__piStRpc: true,
			kind: "request",
			id: "rpc-hide-pre-ckpt",
			method: "setChatMessages",
			args: [[{ message_id: 1, is_hidden: true }]],
		});
		expect(hideRes.error).toBeUndefined();

		// Turn 2: checkpointIndex MUST decrement by 1 and the exact live Tier 1 anchor MUST NOT be dropped
		await collectEvents(
			orchestrator.generateStream(chat.id, {
				userInput: "Follow up after RPC hide.",
				provider: "capture-hide-unhide",
				model: "test-model",
				maxContextTokens: 4000,
			}),
		);
		const turn2 = captured[1];
		expect(turn2.tier1.checkpointIndex).toBe(turn1.tier1.checkpointIndex - 1);
		expect(turn2.tier1.messages[0].messageId).toBe(anchorMessageId);
		expect(turn2.tier1.messages.slice(0, turn1.tier1.messages.length)).toEqual(turn1.tier1.messages);

		// Unhide that same pre-checkpoint message (index 1) via real iframe RPC `setChatMessages`
		const unhideRes = await orchestrator.executeRpc(chat.id, {
			__piStRpc: true,
			kind: "request",
			id: "rpc-unhide-pre-ckpt",
			method: "setChatMessages",
			args: [[{ message_id: 1, is_hidden: false }]],
		});
		expect(unhideRes.error).toBeUndefined();

		// Turn 3: checkpointIndex MUST increment back by 1 and MUST NOT pull a compacted message back into Tier 1
		await collectEvents(
			orchestrator.generateStream(chat.id, {
				userInput: "Follow up after RPC unhide.",
				provider: "capture-hide-unhide",
				model: "test-model",
				maxContextTokens: 4000,
			}),
		);
		const turn3 = captured[2];
		expect(turn3.tier1.checkpointIndex).toBe(turn1.tier1.checkpointIndex);
		expect(turn3.tier1.messages[0].messageId).toBe(anchorMessageId);
		expect(turn3.tier1.messages.slice(0, turn2.tier1.messages.length)).toEqual(turn2.tier1.messages);
	});
});
