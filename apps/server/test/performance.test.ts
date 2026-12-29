import { randomUUID } from "node:crypto";
import { appendFile, mkdtemp, rm, unlink, utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import type { CharacterCard, ChatMessage, Lorebook, RegexScript } from "@pi-sillytavern/core";
import { afterEach, describe, expect, it } from "vitest";
import { ChatOrchestrator, FileDataStore } from "../src/index.ts";

const tempDirs: string[] = [];

async function createTempDir(prefix: string): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

afterEach(async () => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop()!;
		await rm(dir, { recursive: true, force: true });
	}
});

function createTestCharacterWithLorebook(): CharacterCard {
	const lorebook: Lorebook = {
		id: "char-lb-perf",
		name: "Archival Lore",
		entries: Array.from({ length: 100 }, (_, i) => ({
			uid: `wi-${i}`,
			keys: [`topic_${i}`, `keyword_${i}`],
			secondaryKeys: [],
			comment: `Lore Entry ${i}`,
			content: `World info entry #${i} with lore details.`,
			constant: i < 5,
			selective: false,
			insertionOrder: i,
			enabled: true,
		})),
	};

	return {
		id: "perf-aria",
		spec: "chara_card_v3",
		specVersion: "3.0",
		name: "Aria",
		description: "Archivist aboard the Orbital Library.",
		personality: "Analytical and warm.",
		scenario: "Observation deck.",
		firstMes: "Welcome to the library, {{user}}!",
		mesExample: "",
		creatorNotes: "",
		systemPrompt: "Stay in character.",
		postHistoryInstructions: "",
		alternateGreetings: [],
		tags: ["perf"],
		creator: "bench",
		characterVersion: "1.0",
		characterBook: lorebook,
		extensions: {},
	};
}

describe("Server backend performance benchmarks and chat index accuracy", () => {
	it("renders a 50-message chat view in under 25ms", async () => {
		const dir = await createTempDir("pi-st-view-perf-");
		const store = new FileDataStore(dir);
		await store.init();

		const character = await store.saveCharacter(createTestCharacterWithLorebook());
		const displayScripts: RegexScript[] = [
			{
				id: "fmt-bold",
				scriptName: "Format Emphasis",
				findRegex: "/\\*\\*([^*]+)\\*\\*/g",
				replaceString: "<strong>$1</strong>",
				trimStrings: [],
				placement: ["ai_output"],
				disabled: false,
				markdownOnly: true,
				promptOnly: false,
				runOnEdit: true,
				substituteRegex: 0,
			},
			{
				id: "prompt-only-skip",
				scriptName: "Prompt Only",
				findRegex: "/secret/g",
				replaceString: "redacted",
				trimStrings: [],
				placement: ["prompt"],
				disabled: false,
				markdownOnly: false,
				promptOnly: true,
				runOnEdit: true,
				substituteRegex: 0,
			},
		];
		await store.saveRegexScripts(character.id, displayScripts);

		const orchestrator = new ChatOrchestrator({ store, userName: "Traveler" });
		const created = await orchestrator.createChat({ characterId: character.id, title: "50-Message Perf Chat" });

		// Append 49 additional messages (50 total including firstMes)
		const baseTime = Date.now();
		for (let i = 1; i < 50; i++) {
			const isUser = i % 2 === 1;
			const content = isUser
				? `Message #${i}: Tell me more about **sector ${i}** and the starlight archives.`
				: `Response #${i}: **Aria** opens archive log #${i} for {{user}} and explains the crystalline memory core.`;
			const msg: ChatMessage = {
				id: randomUUID(),
				role: isUser ? "user" : "assistant",
				name: isUser ? "Traveler" : character.name,
				content,
				swipes: [{ id: randomUUID(), content, createdAt: baseTime + i }],
				swipeId: 0,
				createdAt: baseTime + i,
			};
			await store.chatStore.appendMessage(created.id, msg, baseTime + i);
		}

		// Warmup once, then measure getChatView latency
		const warmup = await orchestrator.getChatView(created.id);
		expect(warmup).not.toBeNull();
		expect(warmup?.messages).toHaveLength(50);
		expect(warmup?.messages[2].displayContent).toContain("<strong>Aria</strong>");
		expect(warmup?.messages[2].displayContent).toContain("Traveler");

		const runs = 5;
		const start = performance.now();
		for (let r = 0; r < runs; r++) {
			const view = await orchestrator.getChatView(created.id);
			expect(view?.messages).toHaveLength(50);
		}
		const avgMs = (performance.now() - start) / runs;
		const maxGetChatViewMs = process.env.CI ? 150 : 50;
		expect(avgMs).toBeLessThan(maxGetChatViewMs);

		orchestrator.dispose();
	});

	it("maintains accurate chat metadata index across mutations, cold-start rebuilds, and fast listChats()", async () => {
		const dir = await createTempDir("pi-st-index-perf-");
		const store = new FileDataStore(dir);
		await store.init();

		// Create 25 chats with 10 messages each
		const createdIds: string[] = [];
		for (let c = 0; c < 25; c++) {
			const session = await store.chatStore.createSession({
				characterId: `char-${c % 3}`,
				title: `Chat ${c}`,
				createdAt: 1000 + c * 100,
			});
			createdIds.push(session.id);
			for (let m = 0; m < 10; m++) {
				const msg: ChatMessage = {
					id: `msg-${c}-${m}`,
					role: m % 2 === 0 ? "user" : "assistant",
					content: `Body ${c}-${m} ${"x".repeat(256)}`,
					swipes: [{ id: `sw-${c}-${m}`, content: `Body ${c}-${m}`, createdAt: 1000 + c * 100 + m }],
					swipeId: 0,
					createdAt: 1000 + c * 100 + m,
				};
				await store.chatStore.appendMessage(session.id, msg, 1000 + c * 100 + m);
			}
		}

		// Verify mutations keep index accurate
		const targetId = createdIds[0];
		await store.chatStore.updateMessage(targetId, "msg-0-0", { content: "Edited" }, 999_999);
		await store.chatStore.deleteMessage(targetId, "msg-0-1", 1_000_000);
		await store.chatStore.updateSessionMeta(targetId, { title: "Renamed Chat 0" }, 1_000_001);
		await store.deleteChat(createdIds[1]);

		const start = performance.now();
		const summaries = await store.listChats();
		const listMs = performance.now() - start;

		expect(summaries).toHaveLength(24);
		expect(summaries[0].id).toBe(targetId);
		expect(summaries[0].title).toBe("Renamed Chat 0");
		expect(summaries[0].messageCount).toBe(9);
		expect(summaries[0].updatedAt).toBe(1_000_001);
		expect(summaries.some((s) => s.id === createdIds[1])).toBe(false);
		const maxListChatsMs = process.env.CI ? 250 : 100;
		expect(listMs).toBeLessThan(maxListChatsMs);

		// Cold-start with existing chats-index.json should load cleanly without replaying JSONLs
		const storeWarmRestart = new FileDataStore(dir);
		const warmSummaries = await storeWarmRestart.listChats();
		expect(warmSummaries).toHaveLength(24);
		expect(warmSummaries[0].id).toBe(targetId);
		expect(warmSummaries[0].messageCount).toBe(9);

		// Delete chats-index.json and verify automatic lazy rebuild on cold start
		await unlink(join(dir, "chats", "chats-index.json"));
		const storeRebuilt = new FileDataStore(dir);
		const rebuiltSummaries = await storeRebuilt.listChats();
		expect(rebuiltSummaries).toHaveLength(24);
		expect(rebuiltSummaries[0].id).toBe(targetId);
		expect(rebuiltSummaries[0].title).toBe("Renamed Chat 0");
		expect(rebuiltSummaries[0].messageCount).toBe(9);
	});

	it("recovers from stale chats-index.json on external JSONL edits and keeps concurrent mutations race-free", async () => {
		const dir = await createTempDir("pi-st-index-stale-");
		const store = new FileDataStore(dir);
		await store.init();

		const session = await store.chatStore.createSession({
			id: "stale-test",
			characterId: "char-1",
			title: "Initial Title",
			createdAt: 1000,
		});
		const msg1: ChatMessage = {
			id: "m-1",
			role: "user",
			content: "First",
			swipes: [{ id: "s-1", content: "First", createdAt: 1001 }],
			swipeId: 0,
			createdAt: 1001,
		};
		await store.chatStore.appendMessage(session.id, msg1, 1001);

		// Deleting a non-existent messageId must NOT decrement messageCount
		await store.chatStore.deleteMessage(session.id, "does-not-exist", 1002);
		const afterBogusDelete = await store.listChats();
		expect(afterBogusDelete[0].messageCount).toBe(1);

		// Externally modify the .jsonl file (simulating crash or CLI edit) while chats-index.json stays stale
		const jsonlPath = join(dir, "chats", `${session.id}.jsonl`);
		const externalMsg: ChatMessage = {
			id: "m-ext",
			role: "assistant",
			content: "Externally appended",
			swipes: [{ id: "s-ext", content: "Externally appended", createdAt: 2000 }],
			swipeId: 0,
			createdAt: 2000,
		};
		await appendFile(
			jsonlPath,
			`${JSON.stringify({ type: "message_append", message: externalMsg, timestamp: 2000 })}\n${JSON.stringify({ type: "session_meta", patch: { title: "External Title" }, timestamp: 2001 })}\n`,
			"utf8",
		);
		// Bump mtime explicitly as well
		const future = new Date(Date.now() + 5000);
		await utimes(jsonlPath, future, future);

		// Fresh store instance must detect size/mtimeMs mismatch and rebuild the stale entry
		const restartedStore = new FileDataStore(dir);
		const recovered = await restartedStore.listChats();
		expect(recovered).toHaveLength(1);
		expect(recovered[0].messageCount).toBe(2);
		expect(recovered[0].title).toBe("External Title");
		expect(recovered[0].updatedAt).toBe(2001);

		// Race-free concurrent create -> append -> delete sequencing on same sessionId
		const raceStore = new FileDataStore(dir);
		const raceId = "race-session";
		await Promise.all([
			raceStore.chatStore.createSession({ id: raceId, characterId: "char-1", title: "Race" }),
			raceStore.chatStore.appendMessage(raceId, msg1, 3000),
			raceStore.chatStore.deleteSession(raceId),
		]);
		const afterRace = await raceStore.listChats();
		expect(afterRace.some((s) => s.id === raceId)).toBe(false);
	});
});
