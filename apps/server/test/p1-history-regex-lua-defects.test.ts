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
import type { CharacterCard, ChatMessage, RegexScript } from "@pi-sillytavern/core";
import type { CompiledPrompt } from "@pi-sillytavern/prompt-engine";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { adjustCheckpointIndex } from "../src/checkpoint-utils.ts";
import { ChatOrchestrator, type GenerateSseEvent } from "../src/orchestrator.ts";
import { FileDataStore } from "../src/store.ts";

function makeCard(overrides: Partial<CharacterCard> = {}): CharacterCard {
	return {
		id: "char-p1-defects",
		spec: "chara_card_v3",
		specVersion: "3.0",
		name: "Nova",
		description: "Systems engineer.",
		personality: "Precise.",
		scenario: "Testing deck.",
		firstMes: "System online.",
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

describe("P1 History, Prompt-Only Regex, and Lua editInput Defects (Defects 2, 4, 5)", () => {
	let dataDir: string;
	let store: FileDataStore;
	let orchestrator: ChatOrchestrator | undefined;

	beforeEach(async () => {
		dataDir = await mkdtemp(join(tmpdir(), "pi-st-p1-defects-"));
		store = new FileDataStore(dataDir);
		await store.init();
	});

	afterEach(async () => {
		orchestrator?.dispose();
		orchestrator = undefined;
		await rm(dataDir, { recursive: true, force: true });
	});

	describe("Defect 2: adjustCheckpointIndex & deleting old messages before compaction checkpoint", () => {
		it("adjusts checkpointIndex accurately across single delete, anchor delete, post-checkpoint delete, and hide/unhide", () => {
			const msgs = Array.from({ length: 8 }, (_, i) =>
				makeMsg(`m${i}`, i % 2 === 0 ? "user" : "assistant", `msg ${i}`),
			);
			// Live window starts at m4 (index 4)
			expect(
				adjustCheckpointIndex(
					msgs,
					msgs.filter((m) => m.id !== "m1"),
					4,
				),
			).toBe(3);
			// Deleting two pre-checkpoint messages shifts m4 to index 2
			expect(
				adjustCheckpointIndex(
					msgs,
					msgs.filter((m) => m.id !== "m0" && m.id !== "m2"),
					4,
				),
			).toBe(2);
			// Deleting the anchor m4 itself keeps m5 as the first live message (at index 4)
			expect(
				adjustCheckpointIndex(
					msgs,
					msgs.filter((m) => m.id !== "m4"),
					4,
				),
			).toBe(4);
			// Deleting a post-checkpoint message m6 leaves m4 at index 4
			expect(
				adjustCheckpointIndex(
					msgs,
					msgs.filter((m) => m.id !== "m6"),
					4,
				),
			).toBe(4);
			// Hiding a pre-checkpoint message m1 shifts m4 to index 3
			const hiddenM1 = msgs.map((m) => (m.id === "m1" ? { ...m, isHidden: true } : m));
			expect(adjustCheckpointIndex(msgs, hiddenM1, 4)).toBe(3);
			// Deleting all live messages resets checkpoint to 0
			expect(adjustCheckpointIndex(msgs, msgs.slice(0, 4), 4)).toBe(0);
		});

		it("decrements checkpointIndex when deleting a pre-checkpoint message so live Tier 1 messages and KV-cache prefix are preserved", async () => {
			const captured: CompiledPrompt[] = [];
			const captureProvider: LLMProvider = {
				name: "capture-compaction",
				async complete(req: GenerateRequest): Promise<GenerateResult> {
					captured.push(req.compiledPrompt);
					return {
						provider: "capture-compaction",
						model: req.model,
						content: "Short ack.",
						usage: {
							inputTokens: req.compiledPrompt.totalEstimatedTokens,
							outputTokens: 4,
							cacheReadTokens: 0,
							cacheWriteTokens: 0,
							totalTokens: req.compiledPrompt.totalEstimatedTokens + 4,
							cacheHitRate: 0,
						},
					};
				},
				async *stream(req: GenerateRequest): AsyncGenerator<StreamEvent, void, unknown> {
					captured.push(req.compiledPrompt);
					yield { type: "text_delta", text: "Short ack." };
					yield {
						type: "done",
						content: "Short ack.",
						usage: {
							inputTokens: req.compiledPrompt.totalEstimatedTokens,
							outputTokens: 4,
							cacheReadTokens: 0,
							cacheWriteTokens: 0,
							totalTokens: req.compiledPrompt.totalEstimatedTokens + 4,
							cacheHitRate: 0,
						},
					};
				},
			};

			const aiClient = new AIBridgeClient([captureProvider]);
			orchestrator = new ChatOrchestrator({ store, aiClient });
			const card = await store.saveCharacter(makeCard({ firstMes: "Opening greeting." }));
			const chat = await orchestrator.createChat({ characterId: card.id });

			// Seed 12 bulky history messages so tight maxContextTokens triggers compaction with checkpointIndex > 2
			const now = Date.now();
			for (let i = 0; i < 12; i++) {
				const text = `ARCHIVE_MSG_${i}: ${"detailed telemetry payload ".repeat(14)}`;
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

			// Turn 1: trigger compaction
			await collectEvents(
				orchestrator.generateStream(chat.id, {
					userInput: "Trigger compaction now.",
					provider: "capture-compaction",
					model: "test-model",
					maxContextTokens: 420,
				}),
			);
			const turn1 = captured[0];
			expect(turn1.tier1.compacted).toBe(true);
			expect(turn1.tier1.checkpointIndex).toBeGreaterThanOrEqual(2);
			const firstLiveIdBeforeDelete = turn1.tier1.messages[0].messageId;
			expect(firstLiveIdBeforeDelete).toBeDefined();

			// Delete an OLD message strictly before the compaction checkpoint (`hist-0`)
			await orchestrator.mutateMessage(chat.id, { action: "delete", messageId: "hist-0" });

			// Turn 2: generate with a larger budget so no second compaction triggers;
			// the live Tier 1 prefix MUST still start at `firstLiveIdBeforeDelete` (NOT drop it!)
			await collectEvents(
				orchestrator.generateStream(chat.id, {
					userInput: "Follow up after deleting old message.",
					provider: "capture-compaction",
					model: "test-model",
					maxContextTokens: 4000,
				}),
			);
			const turn2 = captured[1];
			expect(turn2.tier1.checkpointIndex).toBe(turn1.tier1.checkpointIndex - 1);
			expect(turn2.tier1.messages[0].messageId).toBe(firstLiveIdBeforeDelete);
			expect(turn2.tier1.messages.slice(0, turn1.tier1.messages.length)).toEqual(turn1.tier1.messages);

			// Sibling check: delete another pre-checkpoint message via iframe RPC (`deleteChatMessages`)
			const rpcRes = await orchestrator.executeRpc(chat.id, {
				__piStRpc: true,
				kind: "request",
				id: "rpc-del-pre-ckpt",
				method: "deleteChatMessages",
				args: [[1]],
			});
			expect(rpcRes.error).toBeUndefined();

			await collectEvents(
				orchestrator.generateStream(chat.id, {
					userInput: "Follow up after RPC delete.",
					provider: "capture-compaction",
					model: "test-model",
					maxContextTokens: 4000,
				}),
			);
			const turn3 = captured[2];
			expect(turn3.tier1.checkpointIndex).toBe(turn2.tier1.checkpointIndex - 1);
			expect(turn3.tier1.messages[0].messageId).toBe(firstLiveIdBeforeDelete);
		});
	});

	describe("Defect 4: promptOnly regex applies to swiped history + userInput with accurate depth", () => {
		it("transforms swiped history messages and userInput without mutating storage, and honors minDepth/maxDepth without off-by-one", async () => {
			const captured: CompiledPrompt[] = [];
			const captureProvider: LLMProvider = {
				name: "capture-regex",
				async complete(req: GenerateRequest): Promise<GenerateResult> {
					captured.push(req.compiledPrompt);
					return {
						provider: "capture-regex",
						model: req.model,
						content: "AI_REPLY_SECRET",
						usage: {
							inputTokens: req.compiledPrompt.totalEstimatedTokens,
							outputTokens: 4,
							cacheReadTokens: 0,
							cacheWriteTokens: 0,
							totalTokens: req.compiledPrompt.totalEstimatedTokens + 4,
							cacheHitRate: 0,
						},
					};
				},
				async *stream(req: GenerateRequest): AsyncGenerator<StreamEvent, void, unknown> {
					captured.push(req.compiledPrompt);
					yield { type: "text_delta", text: "AI_REPLY_SECRET" };
					yield {
						type: "done",
						content: "AI_REPLY_SECRET",
						usage: {
							inputTokens: req.compiledPrompt.totalEstimatedTokens,
							outputTokens: 4,
							cacheReadTokens: 0,
							cacheWriteTokens: 0,
							totalTokens: req.compiledPrompt.totalEstimatedTokens + 4,
							cacheHitRate: 0,
						},
					};
				},
			};

			const regexScripts: RegexScript[] = [
				{
					id: "rx-prompt-only-ai",
					scriptName: "Prompt-only AI redact",
					findRegex: "/SECRET_AI/g",
					replaceString: "REDACTED_AI",
					trimStrings: [],
					placement: ["ai_output"],
					disabled: false,
					markdownOnly: false,
					promptOnly: true,
					runOnEdit: false,
					substituteRegex: 0,
				},
				{
					id: "rx-depth-zero-only",
					scriptName: "Depth 0 only user input",
					findRegex: "/LATEST_ONLY/g",
					replaceString: "DEPTH0_MATCHED",
					trimStrings: [],
					placement: ["user_input"],
					disabled: false,
					markdownOnly: false,
					promptOnly: true,
					runOnEdit: false,
					substituteRegex: 0,
					minDepth: 0,
					maxDepth: 0,
				},
				{
					id: "rx-min-depth-1",
					scriptName: "Depth >= 1 history only",
					findRegex: "/OLDER_ONLY/g",
					replaceString: "DEPTH1PLUS_MATCHED",
					trimStrings: [],
					placement: ["user_input", "ai_output"],
					disabled: false,
					markdownOnly: false,
					promptOnly: true,
					runOnEdit: false,
					substituteRegex: 0,
					minDepth: 1,
				},
			];
			await store.saveRegexScripts("global", regexScripts);

			const aiClient = new AIBridgeClient([captureProvider]);
			orchestrator = new ChatOrchestrator({ store, aiClient });
			const card = await store.saveCharacter(makeCard({ firstMes: "Greeting SECRET_AI OLDER_ONLY" }));
			const chat = await orchestrator.createChat({ characterId: card.id });

			// Add a prior user message with real swipes
			const now = Date.now();
			await store.chatStore.appendMessage(
				chat.id,
				{
					id: "u-prev",
					role: "user",
					name: "User",
					content: "Prior LATEST_ONLY OLDER_ONLY",
					swipes: [{ id: "u-prev-s0", content: "Prior LATEST_ONLY OLDER_ONLY", createdAt: now }],
					swipeId: 0,
					createdAt: now,
				},
				now,
			);

			await collectEvents(
				orchestrator.generateStream(chat.id, {
					userInput: "Current LATEST_ONLY OLDER_ONLY",
					provider: "capture-regex",
					model: "test-model",
				}),
			);

			expect(captured).toHaveLength(1);
			const compiled = captured[0];
			const greetingMsg = compiled.tier1.messages[0];
			const priorUserMsg = compiled.tier1.messages[1];
			const currentUserMsg = compiled.allMessages.find((m) => m.source === "userInput");

			// 1. Swiped assistant greeting MUST receive promptOnly regex (not bypassed by raw activeSwipe.content)
			expect(greetingMsg?.content).toBe("Greeting REDACTED_AI DEPTH1PLUS_MATCHED");

			// 2. Prior user message is at depth 1 (NOT depth 0 because userInput is present!):
			//    - maxDepth: 0 script MUST NOT match it
			//    - minDepth: 1 script MUST match it
			expect(priorUserMsg?.content).toBe("Prior LATEST_ONLY DEPTH1PLUS_MATCHED");

			// 3. Current userInput is at depth 0:
			//    - maxDepth: 0 script MUST match it
			//    - minDepth: 1 script MUST NOT match it
			expect(currentUserMsg?.content).toBe("Current DEPTH0_MATCHED OLDER_ONLY");

			// 4. Stored messages on disk remain untransformed (promptOnly never mutates storage)
			const persisted = await store.getChat(chat.id);
			expect(persisted?.messages[0]?.content).toBe("Greeting SECRET_AI OLDER_ONLY");
			expect(persisted?.messages[1]?.content).toBe("Prior LATEST_ONLY OLDER_ONLY");
			expect(persisted?.messages[2]?.content).toBe("Current LATEST_ONLY OLDER_ONLY");
		});
	});

	describe("Defect 5: Lua editInput variable persistence on commit and rollback on abort", () => {
		it("persists chat variables mutated in Lua editInput on turn commit and rolls them back cleanly on aborted turn", async () => {
			let shouldFailStream = false;
			const toggleProvider: LLMProvider = {
				name: "toggle-lua-provider",
				async complete(req: GenerateRequest): Promise<GenerateResult> {
					return {
						provider: "toggle-lua-provider",
						model: req.model,
						content: "OK",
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
					if (shouldFailStream) {
						yield { type: "error", error: new Error("Simulated stream failure after editInput") };
						return;
					}
					yield { type: "text_delta", text: "Turn committed." };
					yield {
						type: "done",
						content: "Turn committed.",
						usage: {
							inputTokens: req.compiledPrompt.totalEstimatedTokens,
							outputTokens: 3,
							cacheReadTokens: 0,
							cacheWriteTokens: 0,
							totalTokens: req.compiledPrompt.totalEstimatedTokens + 3,
							cacheHitRate: 0,
						},
					};
				},
			};

			const luaScript = `
listenEdit("editInput", function(triggerId, text)
	local prev = tonumber(getChatVar(triggerId, "edit_count") or "0") or 0
	setChatVar(triggerId, "edit_count", tostring(prev + 1))
	setChatVar(triggerId, "last_seen_input", text)
	return text .. " [edited]"
end)
`;

			const aiClient = new AIBridgeClient([toggleProvider]);
			orchestrator = new ChatOrchestrator({ store, aiClient });
			const card = await store.saveCharacter(
				makeCard({
					extensions: {
						risuai: {
							triggerscript: [
								{
									comment: "Lua editInput tracker",
									type: "start",
									conditions: [],
									effect: [{ type: "triggerlua", code: luaScript }],
								},
							],
						},
					},
				}),
			);
			const chat = await orchestrator.createChat({ characterId: card.id });

			// 1. Committed turn: editInput variable mutations MUST be persisted to disk
			const commitEvents = await collectEvents(
				orchestrator.generateStream(chat.id, {
					userInput: "First message",
					provider: "toggle-lua-provider",
					model: "test-model",
				}),
			);
			expect(commitEvents.some((e) => e.event === "done")).toBe(true);

			const afterCommit = await store.getChat(chat.id);
			expect(afterCommit?.variables.edit_count).toBe("1");
			expect(afterCommit?.variables.last_seen_input).toBe("First message");
			expect(afterCommit?.messages.some((m) => m.content === "First message [edited]")).toBe(true);

			// 2. Failed/aborted turn: editInput mutates edit_count -> "2" and last_seen_input -> "Second message",
			//    then stream errors -> BOTH variables AND user message MUST roll back cleanly!
			shouldFailStream = true;
			const failEvents = await collectEvents(
				orchestrator.generateStream(chat.id, {
					userInput: "Second message",
					provider: "toggle-lua-provider",
					model: "test-model",
				}),
			);
			expect(failEvents.some((e) => e.event === "error")).toBe(true);

			const afterRollback = await store.getChat(chat.id);
			expect(afterRollback?.variables.edit_count).toBe("1");
			expect(afterRollback?.variables.last_seen_input).toBe("First message");
			expect(afterRollback?.messages.some((m) => m.content.includes("Second message"))).toBe(false);
		});
	});
});
