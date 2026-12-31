import { appendFile, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type ChatMessage, JsonlChatStore } from "../src/index.ts";

function makeMessage(id: string, role: ChatMessage["role"], content: string, createdAt = 1000): ChatMessage {
	return {
		id,
		role,
		content,
		swipes: [{ id: `${id}-s0`, content, createdAt }],
		swipeId: 0,
		createdAt,
	};
}

describe("JsonlChatStore", () => {
	let dir: string;
	let store: JsonlChatStore;

	beforeEach(async () => {
		dir = await mkdtemp(join(tmpdir(), "pi-st-jsonl-"));
		store = new JsonlChatStore({ directory: dir });
	});

	afterEach(async () => {
		await rm(dir, { recursive: true, force: true });
	});

	it("persists sessions, appends messages, updates swipes/variables, and replays cleanly", async () => {
		const created = await store.createSession({
			id: "chat-001",
			characterId: "char-alice",
			presetId: "preset-default",
			title: "Tavern Intro",
			createdAt: 100,
		});
		expect(created.id).toBe("chat-001");

		await store.appendMessage("chat-001", makeMessage("m1", "assistant", "Welcome to the tavern!", 101), 101);
		await store.appendMessage("chat-001", makeMessage("m2", "user", "Hello Alice! 你好 🍺", 102), 102);
		await store.updateMessage(
			"chat-001",
			"m1",
			{
				content: "Welcome back to the Golden Griffon!",
				swipeId: 1,
				swipes: [
					{ id: "m1-s0", content: "Welcome to the tavern!", createdAt: 101 },
					{ id: "m1-s1", content: "Welcome back to the Golden Griffon!", createdAt: 103 },
				],
			},
			103,
		);
		await store.patchVariables("chat-001", { gold: 50, location: "tavern" }, "chat", 104);
		await store.updateSessionMeta("chat-001", { title: "Golden Griffon" }, 105);

		const loaded = await store.loadSession("chat-001");
		expect(loaded.title).toBe("Golden Griffon");
		expect(loaded.messages).toHaveLength(2);
		expect(loaded.messages[0].content).toBe("Welcome back to the Golden Griffon!");
		expect(loaded.messages[0].swipeId).toBe(1);
		expect(loaded.messages[1].content).toBe("Hello Alice! 你好 🍺");
		expect(loaded.variables).toEqual({ gold: 50, location: "tavern" });
		expect(loaded.updatedAt).toBe(105);
	});

	it("supports fast incremental byte-offset reads including multi-byte UTF-8", async () => {
		await store.createSession({ id: "inc-1", characterId: "char-1", createdAt: 10 });
		const firstRead = await store.readIncremental("inc-1", 0);
		expect(firstRead.records).toHaveLength(1);
		expect(firstRead.records[0].type).toBe("session_header");

		// No new data yet
		const emptyRead = await store.readIncremental("inc-1", firstRead.nextOffset);
		expect(emptyRead.records).toHaveLength(0);
		expect(emptyRead.nextOffset).toBe(firstRead.nextOffset);

		// Append UTF-8 messages and read only delta
		await store.appendMessage("inc-1", makeMessage("m1", "user", "星河滚烫，你是人间理想 ✨", 20), 20);
		await store.appendMessage("inc-1", makeMessage("m2", "assistant", "Thank you!", 21), 21);

		const deltaRead = await store.readIncremental("inc-1", firstRead.nextOffset);
		expect(deltaRead.records).toHaveLength(2);
		expect(deltaRead.records[0].type).toBe("message_append");
		expect(deltaRead.records[1].type).toBe("message_append");
		expect(deltaRead.nextOffset).toBe(deltaRead.fileSize);
	});

	it("compacts session atomically while preserving materialized state", async () => {
		await store.createSession({ id: "compact-1", characterId: "char-1", createdAt: 10 });
		await store.appendMessage("compact-1", makeMessage("m1", "user", "First", 11), 11);
		await store.appendMessage("compact-1", makeMessage("m2", "assistant", "Temp", 12), 12);
		await store.deleteMessage("compact-1", "m2", 13);
		await store.appendMessage("compact-1", makeMessage("m3", "assistant", "Final", 14), 14);
		await store.patchVariables("compact-1", { hp: 100 }, "chat", 15);
		await store.patchVariables("compact-1", { hp: 85 }, "chat", 16);

		const beforeRaw = await readFile(join(dir, "compact-1.jsonl"), "utf8");
		expect(beforeRaw.trim().split("\n")).toHaveLength(7);

		await store.compactSession("compact-1");

		const afterRaw = await readFile(join(dir, "compact-1.jsonl"), "utf8");
		// header + 2 surviving messages + 1 consolidated variables_patch
		expect(afterRaw.trim().split("\n")).toHaveLength(4);

		const reloaded = await store.loadSession("compact-1");
		expect(reloaded.messages.map((m) => m.id)).toEqual(["m1", "m3"]);
		expect(reloaded.variables).toEqual({ hp: 85 });
	});

	it("serializes concurrent appends without corrupting JSONL lines", async () => {
		await store.createSession({ id: "concurrent-1", characterId: "char-1", createdAt: 1 });
		await Promise.all(
			Array.from({ length: 20 }, (_, i) =>
				store.appendMessage(
					"concurrent-1",
					makeMessage(`m-${i}`, i % 2 === 0 ? "user" : "assistant", `msg ${i}`, i),
					i,
				),
			),
		);

		const session = await store.loadSession("concurrent-1");
		expect(session.messages).toHaveLength(20);
		expect(await store.listSessions()).toEqual(["concurrent-1"]);

		await store.deleteSession("concurrent-1");
		expect(await store.listSessions()).toEqual([]);
	});

	it("rejects path traversal session IDs", async () => {
		await expect(store.createSession({ id: "../evil", characterId: "char-1" })).rejects.toThrow(/Invalid sessionId/);
	});

	it("persists durable variable deletions across reload and compaction", async () => {
		await store.createSession({ id: "vars-del-1", characterId: "char-1", createdAt: 10 });
		await store.patchVariables("vars-del-1", { keep: "yes", removeMe: "secret", alsoGone: 42 }, "chat", 11);

		// Replace variables omitting `removeMe`
		await store.replaceVariables("vars-del-1", { keep: "yes", alsoGone: 42 }, "chat", 12);
		let reloaded = await store.loadSession("vars-del-1");
		expect(reloaded.variables).toEqual({ keep: "yes", alsoGone: 42 });
		expect(Object.hasOwn(reloaded.variables, "removeMe")).toBe(false);

		// Tombstone deletion via patchVariables deletedKeys
		await store.patchVariables("vars-del-1", { added: "ok" }, "chat", 13, ["alsoGone"]);
		reloaded = await store.loadSession("vars-del-1");
		expect(reloaded.variables).toEqual({ keep: "yes", added: "ok" });
		expect(Object.hasOwn(reloaded.variables, "alsoGone")).toBe(false);

		// Compact and reload again
		await store.compactSession("vars-del-1");
		const afterCompact = await store.loadSession("vars-del-1");
		expect(afterCompact.variables).toEqual({ keep: "yes", added: "ok" });
	});

	it("returns fileMtimeMs from readIncremental and keeps summaryIndex consistent across load/delete", async () => {
		await store.createSession({ id: "summary-sync-1", characterId: "char-1", title: "Sync Test", createdAt: 10 });
		await store.appendMessage("summary-sync-1", makeMessage("m1", "user", "Hello", 11), 11);

		const inc = await store.readIncremental("summary-sync-1", 0);
		expect(inc.fileMtimeMs).toBeGreaterThan(0);

		const summariesBefore = await store.listSessionSummaries();
		expect(summariesBefore.map((s) => s.id)).toContain("summary-sync-1");

		// Load session and then delete; listSessionSummaries must not retain stale entries
		await store.loadSession("summary-sync-1");
		await store.deleteSession("summary-sync-1");
		const summariesAfter = await store.listSessionSummaries();
		expect(summariesAfter.map((s) => s.id)).not.toContain("summary-sync-1");
	});

	it("rejects appendMessage/patchVariables on a deleted session with ENOENT and never recreates an orphan .jsonl file", async () => {
		await store.createSession({ id: "deleted-race-1", characterId: "char-1", title: "Race Test", createdAt: 10 });
		await store.deleteSession("deleted-race-1");

		await expect(
			store.appendMessage("deleted-race-1", makeMessage("m1", "assistant", "orphan", 20), 20),
		).rejects.toThrow(/ENOENT/);
		await expect(store.patchVariables("deleted-race-1", { k: "v" }, "chat", 21)).rejects.toThrow(/ENOENT/);

		// Ensure no headerless orphan file was recreated on disk
		const summaries = await store.listSessionSummaries();
		expect(summaries.map((s) => s.id)).not.toContain("deleted-race-1");
		expect(await store.listSessions()).not.toContain("deleted-race-1");
	});

	it("clears undefined fields (such as reasoning) in updateMessage across full reload and compaction, and ignores prototype keys", async () => {
		await store.createSession({ id: "clear-field-1", characterId: "char-1", createdAt: 10 });
		await store.appendMessage(
			"clear-field-1",
			{
				...makeMessage("m1", "assistant", "Original with reasoning", 11),
				reasoning: "Internal chain of thought",
			},
			11,
		);

		await store.updateMessage(
			"clear-field-1",
			"m1",
			{
				content: "Updated without reasoning",
				reasoning: undefined,
			},
			12,
		);

		const reloaded = await store.loadSession("clear-field-1");
		expect(reloaded.messages[0].content).toBe("Updated without reasoning");
		expect(reloaded.messages[0].reasoning).toBeUndefined();
		expect(Object.hasOwn(reloaded.messages[0], "reasoning")).toBe(false);

		// Compact and reload again to confirm cleared field stays absent
		await store.compactSession("clear-field-1");
		const afterCompact = await store.loadSession("clear-field-1");
		expect(afterCompact.messages[0].content).toBe("Updated without reasoning");
		expect(afterCompact.messages[0].reasoning).toBeUndefined();
		expect(Object.hasOwn(afterCompact.messages[0], "reasoning")).toBe(false);

		// Guard against prototype / structural keys in raw JSONL clearedFields
		await store.updateMessage("clear-field-1", "m1", { reasoning: "Restored thought" }, 13);
		await appendFile(
			join(dir, "clear-field-1.jsonl"),
			`${JSON.stringify({
				type: "message_update",
				messageId: "m1",
				patch: { content: "After guarded replay" },
				clearedFields: ["__proto__", "constructor", "prototype", "id", "updatedAt", "reasoning"],
				timestamp: 14,
			})}\n`,
			"utf8",
		);
		const guarded = await store.loadSession("clear-field-1");
		expect(guarded.messages[0].id).toBe("m1");
		expect(guarded.messages[0].updatedAt).toBe(14);
		expect(guarded.messages[0].content).toBe("After guarded replay");
		expect(guarded.messages[0].reasoning).toBeUndefined();
		expect(Object.hasOwn(guarded.messages[0], "reasoning")).toBe(false);
	});
});
