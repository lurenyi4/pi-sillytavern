import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	type CharacterCard,
	type ChatMessage,
	type ChatSession,
	createScopedVariables,
	type Lorebook,
	type RegexScript,
} from "@pi-sillytavern/core";
import { InMemoryTavernHost } from "@pi-sillytavern/plugin-compat";
import { afterEach, describe, expect, it, vi } from "vitest";
import { resolveForkVariables } from "../src/branch-settlement-helpers.ts";
import { ChatOrchestrator } from "../src/orchestrator.ts";
import { captureRuntimeSnapshot, persistRuntimeMutations } from "../src/rpc-persistence.ts";
import { FileDataStore } from "../src/store.ts";
import { createTurnStagingController, reconcileMessagesToDisk } from "../src/turn-staging.ts";

function makeMessage(id: string, role: "user" | "assistant", content: string, createdAt = 1000): ChatMessage {
	return {
		id,
		role,
		content,
		swipes: [{ id: `sw-${id}`, content, createdAt }],
		swipeId: 0,
		createdAt,
	};
}

function makeCharacter(id = "char-w1"): CharacterCard {
	return {
		id,
		spec: "chara_card_v3",
		specVersion: "3.0",
		name: "Wave1Hero",
		description: "Test hero",
		personality: "",
		scenario: "",
		firstMes: "Opening greeting.",
		mesExample: "",
		creatorNotes: "",
		systemPrompt: "",
		postHistoryInstructions: "",
		alternateGreetings: [],
		tags: [],
		creator: "tester",
		characterVersion: "1.0",
		extensions: {},
	};
}

describe("Wave 1 Orchestrator, Turn Staging, RPC Persistence, and Settlement/Fork (Items 2, 3, 6, 7)", () => {
	const tempDirs: string[] = [];

	async function createTempStore(): Promise<FileDataStore> {
		const dir = await mkdtemp(join(tmpdir(), "pi-st-wave1-orch-"));
		tempDirs.push(dir);
		const store = new FileDataStore(dir);
		await store.init();
		return store;
	}

	afterEach(async () => {
		for (const dir of tempDirs.splice(0)) {
			await rm(dir, { recursive: true, force: true });
		}
	});

	it("Item 2: continue/regenerate resolves target by message ID when editOutput shifts indices, and aborts cleanly if deleted", async () => {
		const store = await createTempStore();
		const char = await store.saveCharacter(makeCharacter("char-editout"));

		// Trigger 1: insertChat at index 0 during editOutput, shifting the assistant message index from 0 -> 1
		await store.saveTriggerScripts(char.id, [
			{
				comment: "Shift indices in editOutput",
				type: "output",
				conditions: [],
				effect: [
					{
						type: "triggerlua",
						code: `
listenEdit("editOutput", function(triggerId, text)
  insertChat(triggerId, 0, "user", "Inserted before target")
  return text
end)
`,
					},
				],
			},
		]);

		const orch = new ChatOrchestrator({ store });
		const created = await orch.createChat({ characterId: char.id });
		const origAsstId = created.messages[0].id;

		// Regenerate the assistant message; editOutput inserts a message at index 0 (shifting origAsstId from 0 -> 1)
		const events: Array<{ event: string; data: unknown }> = [];
		for await (const ev of orch.generateStream(created.id, { regenerate: true, swipeMessageId: origAsstId })) {
			events.push(ev);
		}
		expect(events.some((e) => e.event === "done")).toBe(true);
		const reloaded = await store.getChat(created.id);
		const targetAfter = reloaded?.messages.find((m) => m.id === origAsstId);
		expect(targetAfter?.role).toBe("assistant");
		expect(targetAfter?.swipes.length).toBe(2);
		expect(reloaded?.messages[0].content).toBe("Inserted before target");

		// Trigger 2: editOutput removes the target message via removeChat -> must abort cleanly with error
		await store.saveTriggerScripts(char.id, [
			{
				comment: "Delete target in editOutput",
				type: "output",
				conditions: [],
				effect: [
					{
						type: "triggerlua",
						code: `
listenEdit("editOutput", function(triggerId, text)
  removeChat(triggerId, 1)
  return text
end)
`,
					},
				],
			},
		]);

		const deleteEvents: Array<{ event: string; data: unknown }> = [];
		for await (const ev of orch.generateStream(created.id, { continue: true, continueMessageId: origAsstId })) {
			deleteEvents.push(ev);
		}
		const errEv = deleteEvents.find((e) => e.event === "error");
		expect(errEv).toBeDefined();
		expect(String((errEv?.data as { message?: string })?.message ?? "")).toContain("deleted or altered");
		// Rollback must preserve pre-turn messages on disk
		const afterAbort = await store.getChat(created.id);
		expect(afterAbort?.messages.some((m) => m.id === origAsstId)).toBe(true);
	});

	it("Item 3: TurnStagingController compensates committed messages, shared vars, and lorebooks on mid-commit failure", async () => {
		const store = await createTempStore();
		const char = await store.saveCharacter(makeCharacter("char-stage"));
		const preset = await store.savePreset({ id: "preset-stage", name: "Preset Stage", promptBlocks: [] });
		await store.saveGlobalVariables({ sharedKey: "before", concurrentKey: "keep-me" });
		await store.saveScopedVariables("character", char.id, { hp: 10 });
		await store.saveScopedVariables("preset", preset.id, { mood: "calm" });
		const lorebook: Lorebook = await store.saveLorebook({
			id: "lb-stage",
			name: "Stage Book",
			enabled: true,
			entries: [
				{
					uid: "e1",
					keys: ["a"],
					secondaryKeys: [],
					comment: "test",
					content: "old",
					constant: false,
					selective: false,
					enabled: true,
					insertionOrder: 0,
				},
			],
		});

		const session = await store.chatStore.createSession({
			id: "chat-stage-fail",
			characterId: char.id,
			presetId: preset.id,
		});
		const m1 = makeMessage("m1", "assistant", "Original", 1000);
		await store.chatStore.appendMessage(session.id, m1, 1000);
		session.messages.push(structuredClone(m1));
		await store.chatStore.replaceVariables(session.id, { turn: 1 }, "chat");
		session.variables = { turn: 1 };

		const variables = createScopedVariables({
			chat: { turn: 1 },
			global: { sharedKey: "before" },
			character: { hp: 10 },
			preset: { mood: "calm" },
		});
		const lorebooks: Lorebook[] = [structuredClone(lorebook)];
		const regexScripts: RegexScript[] = [];
		const chatState = { checkpointIndex: 0, dynamicInjections: [] };

		const staging = createTurnStagingController({
			store,
			chatId: session.id,
			session,
			character: char,
			presetId: preset.id,
			lorebooks,
			regexScripts,
			variables,
			chatState,
		});

		// Stage mutations across all layers
		session.messages.push(makeMessage("m2", "assistant", "Staged New", 2000));
		variables.chat.turn = 2;
		variables.global.sharedKey = "mutated";
		variables.character.hp = 99;
		variables.preset.mood = "angry";
		lorebooks[0].entries[0].content = "mutated-entry";
		regexScripts.push({
			id: "rx-fail",
			scriptName: "Will Fail",
			findRegex: "x",
			replaceString: "y",
			trimStrings: [],
			placement: ["ai_output"],
			disabled: false,
			markdownOnly: false,
			promptOnly: false,
			runOnEdit: false,
			substituteRegex: 0,
			scope: `character:${char.id}`,
		});

		// Inject a failure on the final commit step (saveRegexScripts)
		const saveRegexSpy = vi.spyOn(store, "saveRegexScripts").mockRejectedValueOnce(new Error("disk full"));

		await expect(staging.commit()).rejects.toThrow("disk full");
		saveRegexSpy.mockRestore();

		// Disk and memory must both be compensated back to pre-turn state, preserving concurrentKey
		const diskSession = await store.getChat(session.id);
		expect(diskSession?.messages.map((m) => m.id)).toEqual(["m1"]);
		expect(diskSession?.variables).toEqual({ turn: 1 });
		expect(await store.getGlobalVariables()).toEqual({ sharedKey: "before", concurrentKey: "keep-me" });
		expect(await store.getScopedVariables("character", char.id)).toEqual({ hp: 10 });
		expect(await store.getScopedVariables("preset", preset.id)).toEqual({ mood: "calm" });
		expect((await store.getLorebook("lb-stage"))?.entries[0].content).toBe("old");
		expect(session.messages.map((m) => m.id)).toEqual(["m1"]);
		expect(variables.global.sharedKey).toBe("before");
	});

	it("Items 3A & 6: persists message metadata (extra) and uses atomic messages_replace on reorder in RPC & turn staging", async () => {
		const store = await createTempStore();
		const char = await store.saveCharacter(makeCharacter("char-meta"));
		const session = await store.chatStore.createSession({ id: "chat-meta", characterId: char.id });
		const m1 = makeMessage("m1", "user", "Hello", 1000);
		const m2 = makeMessage("m2", "assistant", "World", 2000);
		await store.chatStore.appendMessage(session.id, m1, 1000);
		await store.chatStore.appendMessage(session.id, m2, 2000);
		session.messages = [structuredClone(m1), structuredClone(m2)];

		// 1. RPC persistence path: mutate metadata (extra) and persist
		const host = new InMemoryTavernHost({
			session,
			character: char,
			lorebooks: [],
			regexScripts: [],
			variables: createScopedVariables(),
		});
		const snap1 = captureRuntimeSnapshot(session, host, char, []);
		session.messages[1].metadata = { customFlag: true, nested: { score: 42 } };
		await persistRuntimeMutations(store, session.id, session, host, char, undefined, snap1);

		const reloaded1 = await store.getChat(session.id);
		expect(reloaded1?.messages[1].metadata).toEqual({ customFlag: true, nested: { score: 42 } });

		// 2. Turn-staging reconcileMessagesToDisk path: update metadata (extra) and reorder atomically
		const diskBefore = structuredClone(reloaded1?.messages ?? []);
		const targetAfter = structuredClone(diskBefore);
		targetAfter[1].metadata = { customFlag: false, extraTag: "staged" };
		const mutated = await reconcileMessagesToDisk(store, session.id, diskBefore, targetAfter);
		expect(mutated).toBe(true);
		const reloaded2 = await store.getChat(session.id);
		expect(reloaded2?.messages[1].metadata).toEqual({ customFlag: false, extraTag: "staged" });

		// Reorder via reconcileMessagesToDisk uses messages_replace (no message_delete)
		await reconcileMessagesToDisk(store, session.id, targetAfter, [targetAfter[1], targetAfter[0]]);
		const rawJsonl = await readFile(join(store.dataDir, "chats", `${session.id}.jsonl`), "utf8");
		const types = rawJsonl
			.trim()
			.split("\n")
			.map((l) => (JSON.parse(l) as { type: string }).type);
		expect(types).toContain("messages_replace");
		expect(types).not.toContain("message_delete");
	});

	it("Item 7: getSessionOptions clears stale suggestedOptions on deleted/edited settled message, and resolveForkVariables does not leak future vars", async () => {
		const store = await createTempStore();
		const char = await store.saveCharacter(makeCharacter("char-settle"));
		const orch = new ChatOrchestrator({ store });
		const chat = await orch.createChat({ characterId: char.id });
		const msg = chat.messages[0];

		await store.chatStore.recordSettlement(chat.id, {
			turnMessageId: msg.id,
			swipeId: 0,
			swipeUid: msg.swipes[0].id,
			contentHash: "deadbeef", // intentionally mismatched after edit / or valid before delete
			mvuUpdates: {},
			suggestedOptions: ["Stale option A", "Stale option B"],
			settledAt: Date.now(),
		});

		// Mismatched contentHash (edited message) must invalidate both latestSettlement and suggestedOptions
		const optsEdited = await orch.getSessionOptions(chat.id);
		expect(optsEdited.latestSettlement).toBeNull();
		expect(optsEdited.suggestedOptions).toEqual([]);

		// Deleted settled message must also invalidate both latestSettlement and suggestedOptions
		await store.chatStore.deleteMessage(chat.id, msg.id);
		const optsDeleted = await orch.getSessionOptions(chat.id);
		expect(optsDeleted.latestSettlement).toBeNull();
		expect(optsDeleted.suggestedOptions).toEqual([]);

		// resolveForkVariables: cutIndex < source.messages.length with no prior chatVariablesSnapshot -> {}
		const fakeSession: ChatSession = {
			id: "fork-src",
			characterId: char.id,
			createdAt: 1000,
			updatedAt: 2000,
			messages: [makeMessage("a", "user", "hi", 1000), makeMessage("b", "assistant", "later", 2000)],
			variables: { futureSecret: "should-not-leak" },
		};
		expect(resolveForkVariables(fakeSession, 1)).toEqual({});
		// Forking at the tail still copies source.variables
		expect(resolveForkVariables(fakeSession, 2)).toEqual({ futureSecret: "should-not-leak" });
	});
});
