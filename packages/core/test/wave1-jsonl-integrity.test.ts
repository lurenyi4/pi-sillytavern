import { appendFile, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { JsonlChatStore } from "../src/storage/jsonl-store.ts";
import type { ChatMessage } from "../src/types.ts";

function makeMsg(id: string, content: string, createdAt = 1000): ChatMessage {
	return {
		id,
		role: "assistant",
		content,
		swipes: [{ id: `sw-${id}`, content, createdAt }],
		swipeId: 0,
		createdAt,
	};
}

describe("Wave 1 JSONL store integrity (Items 3A & 4)", () => {
	const tempDirs: string[] = [];

	afterEach(async () => {
		for (const dir of tempDirs.splice(0)) {
			await rm(dir, { recursive: true, force: true });
		}
	});

	it("Item 4: heals an unterminated partial trailing JSONL line before appending the next record", async () => {
		const dir = await mkdtemp(join(tmpdir(), "pi-st-jsonl-heal-"));
		tempDirs.push(dir);
		const store = new JsonlChatStore({ directory: dir });

		const session = await store.createSession({ id: "crash-tail", characterId: "char-1", title: "Crash Test" });
		await store.appendMessage(session.id, makeMsg("m1", "First message", 1000), 1000);

		// Simulate a mid-write crash leaving an unterminated partial JSON line (no trailing \n)
		const sessionFile = join(dir, `${session.id}.jsonl`);
		await appendFile(sessionFile, '{"type":"message_append","message":{"id":"corrupt","content":"cut off', "utf8");

		// Next append must truncate the partial tail rather than fusing two JSON objects onto one line
		await store.appendMessage(session.id, makeMsg("m2", "Second message", 2000), 2000);

		const reloaded = await store.loadSession(session.id);
		expect(reloaded.messages.map((m) => m.id)).toEqual(["m1", "m2"]);
		expect(reloaded.messages[1].content).toBe("Second message");

		// Every non-empty line in the file must parse cleanly as valid JSON
		const rawLines = (await readFile(sessionFile, "utf8")).split("\n").filter((line) => line.trim().length > 0);
		expect(rawLines.length).toBe(3); // header + m1 + m2
		for (const line of rawLines) {
			expect(() => JSON.parse(line)).not.toThrow();
		}
	});

	it("Item 4: heals a large (> 8 KB) unterminated partial trailing line across multiple scan chunks", async () => {
		const dir = await mkdtemp(join(tmpdir(), "pi-st-jsonl-heal-large-"));
		tempDirs.push(dir);
		const store = new JsonlChatStore({ directory: dir });

		const session = await store.createSession({ id: "crash-tail-large", characterId: "char-1" });
		await store.appendMessage(session.id, makeMsg("m1", "Before crash", 1000), 1000);

		const sessionFile = join(dir, `${session.id}.jsonl`);
		const largePartial = `{"type":"message_append","message":{"id":"partial","content":"${"x".repeat(10_000)}`;
		await appendFile(sessionFile, largePartial, "utf8");

		await store.appendMessage(session.id, makeMsg("m2", "After heal", 2000), 2000);

		const reloaded = await store.loadSession(session.id);
		expect(reloaded.messages.map((m) => m.id)).toEqual(["m1", "m2"]);
	});

	it("Item 3A: replaceMessages writes a single atomic messages_replace record and updates summary count", async () => {
		const dir = await mkdtemp(join(tmpdir(), "pi-st-jsonl-replace-"));
		tempDirs.push(dir);
		const store = new JsonlChatStore({ directory: dir });

		const session = await store.createSession({ id: "reorder-chat", characterId: "char-1" });
		const m1 = makeMsg("m1", "One", 1000);
		const m2 = makeMsg("m2", "Two", 2000);
		const m3 = makeMsg("m3", "Three", 3000);
		await store.appendMessage(session.id, m1, 1000);
		await store.appendMessage(session.id, m2, 2000);
		await store.appendMessage(session.id, m3, 3000);

		await store.replaceMessages(session.id, [m3, m1], 4000);

		const sessionFile = join(dir, `${session.id}.jsonl`);
		const records = (await readFile(sessionFile, "utf8"))
			.trim()
			.split("\n")
			.map((l) => JSON.parse(l) as { type: string });
		expect(records.some((r) => r.type === "messages_replace")).toBe(true);
		expect(records.some((r) => r.type === "message_delete")).toBe(false);

		const reloaded = await store.loadSession(session.id);
		expect(reloaded.messages.map((m) => m.id)).toEqual(["m3", "m1"]);

		const summaries = await store.listSessionSummaries();
		expect(summaries.find((s) => s.id === session.id)?.messageCount).toBe(2);

		const compacted = await store.compactSession(session.id);
		expect(compacted.messages.map((m) => m.id)).toEqual(["m3", "m1"]);
	});
});
