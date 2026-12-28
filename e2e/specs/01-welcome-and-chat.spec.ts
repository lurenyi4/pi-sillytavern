import type { FauxResponseStep } from "@pi-sillytavern/ai-bridge";
import { expect, test } from "../fixtures/app-fixture.ts";

test.describe("Welcome state, SSE chat streaming, Cache HUD & slash commands", () => {
	test("quick-starts from welcome state, streams multi-turn chat, and updates Live Cache HUD", async ({
		workspace,
		chatPage,
		cacheHud,
	}) => {
		// Welcome state is shown initially
		await expect(chatPage.welcomeState).toBeVisible();
		await expect(workspace.activeChatTitle).toHaveText("No active chat");
		await cacheHud.expectVisible();
		await cacheHud.expectProviderAndModel("faux", "faux-demo");

		// Quick-start a chat from welcome state
		await chatPage.startChatFromWelcome();
		await expect(workspace.activeChatTitle).not.toHaveText("No active chat");
		const initialCount = await chatPage.messages.count();
		expect(initialCount).toBeGreaterThanOrEqual(1);

		// Turn 1: send with Enter and verify real SSE streaming output
		await chatPage.sendAndWait("Hello from E2E Turn 1", "enter");
		await expect(chatPage.lastAssistantMessage()).toContainText("Archival response #1");
		await expect(cacheHud.prefixStable).toHaveText("Turn 1");

		const turn1Tiers = await cacheHud.getTierTokens();
		expect(turn1Tiers.tier0).toBeGreaterThan(0);

		// Turn 2: multiline Shift+Enter input and verify prefix cache hit
		await chatPage.typeMultilineAndSend(["Line one of Turn 2", "Line two of Turn 2"]);
		await chatPage.waitForStreamingComplete();

		await expect(chatPage.messages.filter({ hasText: "Line one of Turn 2" }).first()).toContainText(
			"Line two of Turn 2",
		);
		await expect(chatPage.lastAssistantMessage()).toContainText("Archival response #2");
		await expect(cacheHud.prefixStable).toHaveText("Stable ✓");

		const hitRate = await cacheHud.getHitRatePercent();
		expect(hitRate).toBeGreaterThan(0);
		await expect(cacheHud.hitBadge).toContainText(`Cache: ${hitRate}%`);
		await expect(cacheHud.historyItems).toHaveCount(2);
	});

	test("executes /setvar and /echo slash commands cleanly", async ({ chatPage }) => {
		await chatPage.startChatFromWelcome();

		await chatPage.sendSlashCommand("/setvar key=callsign Orion");
		await chatPage.sendSlashCommand("/echo Active callsign is {{getvar::callsign}}");

		await expect(chatPage.lastMessage()).toContainText("Active callsign is Orion");
	});
});

const slowResponses: FauxResponseStep[] = [
	(req) =>
		new Promise((resolve, reject) => {
			const timer = setTimeout(() => {
				resolve({ content: "Delayed response that should have been aborted." });
			}, 15_000);
			req.signal?.addEventListener("abort", () => {
				clearTimeout(timer);
				reject(new Error("Aborted by client"));
			});
		}),
];

test.describe("Streaming Stop/Abort controls", () => {
	test.use({
		serverResponses: slowResponses,
	});

	test("aborts an in-flight stream via Stop button and Escape key", async ({ workspace, chatPage }) => {
		await chatPage.startChatFromWelcome();

		// 1. Abort using the Stop button
		await chatPage.sendMessageWithEnter("Trigger slow stream 1");
		await chatPage.stopStreamingByButton();
		await workspace.expectToastContaining("Generation stopped");

		// 2. Abort using the Escape key
		await chatPage.sendMessageWithEnter("Trigger slow stream 2");
		await chatPage.stopStreamingByEscape();
		await workspace.expectToastContaining("Generation stopped");
	});
});
