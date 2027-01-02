import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ChatOrchestrator } from "../src/orchestrator.ts";
import { FileDataStore } from "../src/store.ts";

describe("Server live cache miss diagnostics wiring", () => {
	let dataDir: string;
	let store: FileDataStore;
	let orchestrator: ChatOrchestrator;

	beforeEach(async () => {
		dataDir = mkdtempSync(join(tmpdir(), "pi-st-cache-diag-"));
		store = new FileDataStore(dataDir);
		await store.init();
		orchestrator = new ChatOrchestrator({ store });
		await orchestrator.ensureDemoCharacter();
	});

	afterEach(() => {
		orchestrator.dispose();
		rmSync(dataDir, { recursive: true, force: true });
	});

	async function runTurn(chatId: string, userInput: string, options: { model?: string } = {}) {
		let doneEvent: Record<string, unknown> | undefined;
		for await (const evt of orchestrator.generateStream(chatId, { userInput, ...options })) {
			if (evt.event === "done") {
				doneEvent = evt.data as unknown as Record<string, unknown>;
			}
		}
		return doneEvent;
	}

	it("classifies FIRST_TURN -> CACHE_HIT -> HISTORY_MUTATION -> MODEL_OR_PROVIDER_SWITCH on live turns", async () => {
		const chars = await store.listCharacters();
		const chat = await orchestrator.createChat({ characterId: chars[0].id });

		// Turn 1: FIRST_TURN
		const d1 = await runTurn(chat.id, "Hello Aria, tell me about the Orbital Library.");
		expect((d1?.cacheDiagnosis as { primary?: string })?.primary).toBe("FIRST_TURN");

		// Turn 2: CACHE_HIT
		const d2 = await runTurn(chat.id, "How do you preserve cache stability?");
		expect((d2?.cacheDiagnosis as { primary?: string })?.primary).toBe("CACHE_HIT");

		// Turn 3: mutate an earlier user message -> HISTORY_MUTATION
		const loaded = await store.getChat(chat.id);
		const firstUserMsg = loaded?.messages.find((m) => m.role === "user");
		expect(firstUserMsg).toBeDefined();
		if (firstUserMsg) {
			const updatedContent = "REWRITTEN earlier prompt breaking Tier 1!";
			await store.chatStore.updateMessage(chat.id, firstUserMsg.id, {
				content: updatedContent,
				swipes: firstUserMsg.swipes.map((sw, idx) =>
					idx === firstUserMsg.swipeId ? { ...sw, content: updatedContent } : sw,
				),
			});
		}
		const d3 = await runTurn(chat.id, "Continuing after editing history.");
		const diag3 = d3?.cacheDiagnosis as { primary?: string; divergentSegment?: string };
		expect(diag3?.primary).toBe("HISTORY_MUTATION");
		expect(diag3?.divergentSegment).toBe("messages");

		// Turn 4: switch model mid-session -> MODEL_OR_PROVIDER_SWITCH
		const d4 = await runTurn(chat.id, "Now switching model.", { model: "faux-demo-v2" });
		const diag4 = d4?.cacheDiagnosis as { primary?: string };
		expect(diag4?.primary).toBe("MODEL_OR_PROVIDER_SWITCH");

		// Verify getCacheDiagnostics exposes per-turn diagnoses and session summary
		const apiDiag = orchestrator.getCacheDiagnostics(chat.id);
		expect(apiDiag.turns).toHaveLength(4);
		expect(apiDiag.latest?.diagnosis?.primary).toBe("MODEL_OR_PROVIDER_SWITCH");
		expect(apiDiag.summary.totalTurns).toBe(4);
		expect(apiDiag.summary.hitTurns).toBe(1);
		expect(apiDiag.summary.causeBreakdown.FIRST_TURN).toBe(1);
		expect(apiDiag.summary.causeBreakdown.CACHE_HIT).toBe(1);
		expect(apiDiag.summary.causeBreakdown.HISTORY_MUTATION).toBe(1);
		expect(apiDiag.summary.topMissCauses.length).toBeGreaterThan(0);
	});
});
