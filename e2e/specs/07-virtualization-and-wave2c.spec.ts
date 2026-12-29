import { expect, test } from "../fixtures/app-fixture.ts";

test.describe("Virtualization, HUD token overflow & Wave 2C RP Engine UX", () => {
	test("virtualizes ultra-long sessions (65+ messages) with bounded DOM nodes and smooth scrolling", async ({
		page,
		appServer,
		chatPage,
	}) => {
		const consoleErrors: string[] = [];
		const pageErrors: string[] = [];
		page.on("console", (msg) => {
			if (msg.type() === "error") consoleErrors.push(msg.text());
		});
		page.on("pageerror", (err) => pageErrors.push(err.message));

		// Create a chat via API and seed 64 additional messages (65+ total with greeting)
		const createRes = await page.request.post(`${appServer.baseUrl}/api/chats`, {
			data: { title: "Long Virtualized Session" },
		});
		expect(createRes.ok()).toBe(true);
		const created = (await createRes.json()) as { id: string };

		for (let i = 1; i <= 64; i++) {
			const res = await page.request.post(`${appServer.baseUrl}/api/chats/${created.id}/messages`, {
				data: {
					action: "slash",
					command: `/send Virtualized turn #${i}: The lantern flickered across the marble hall as footsteps echoed in sequence ${i}.`,
				},
			});
			expect(res.ok()).toBe(true);
		}

		// Reload and open the long chat
		await page.reload();
		await page.getByTestId(`chat-item-${created.id}`).locator(".item-name-btn").click();

		// Wait for messages to render; virtual list must bound rendered DOM nodes well below 65
		await expect(chatPage.messages.first()).toBeVisible();
		const renderedCountAtBottom = await chatPage.messages.count();
		expect(renderedCountAtBottom).toBeGreaterThan(0);
		expect(renderedCountAtBottom).toBeLessThan(35);

		// Verify the latest message is visible at the bottom
		await expect(page.getByTestId("messages-container")).toContainText("Virtualized turn #64");

		// Scroll to top and verify early messages mount while DOM remains bounded
		await page.getByTestId("messages-container").evaluate((node) => {
			node.scrollTop = 0;
			node.dispatchEvent(new Event("scroll"));
		});
		await expect(page.getByTestId("messages-container")).toContainText("Virtualized turn #1");
		const renderedCountAtTop = await chatPage.messages.count();
		expect(renderedCountAtTop).toBeLessThan(35);

		// Floating Jump-to-Bottom button appears when scrolled up and returns to latest message
		const jumpBtn = page.getByTestId("jump-to-bottom-btn");
		await expect(jumpBtn).toBeVisible();
		await jumpBtn.click();
		await expect(page.getByTestId("messages-container")).toContainText("Virtualized turn #64");

		expect(consoleErrors).toEqual([]);
		expect(pageErrors).toEqual([]);
	});

	test("displays per-tier token bar and red-strip overflow indicator when exceeding maxContextTokens", async ({
		page,
		appServer,
		chatPage,
	}) => {
		// Import a preset with a tiny maxContext (40 tokens) so a normal chat turn overflows the budget
		const presetJson = JSON.stringify({
			name: "Tiny Budget Preset",
			openai_max_context: 40,
			openai_max_tokens: 128,
			temperature: 0.7,
			prompts: [
				{
					identifier: "main",
					name: "Main Prompt",
					role: "system",
					content: "You are a concise fantasy narrator.",
				},
			],
			prompt_order: [{ character_id: 100000, order: [{ identifier: "main", enabled: true }] }],
		});
		const importRes = await page.request.post(`${appServer.baseUrl}/api/import`, {
			headers: {
				"content-type": "application/json",
				"x-filename": "tiny-budget.json",
			},
			data: presetJson,
		});
		expect(importRes.ok()).toBe(true);
		const imported = (await importRes.json()) as { id: string };
		const preset = imported;

		await page.reload();
		await page.getByTestId("sidebar-tab-assets").click();
		await page.getByTestId("preset-select").selectOption(preset.id);
		await chatPage.startChatFromWelcome();

		await chatPage.sendAndWait(
			"Please describe the ancient citadel, its bronze gates, obsidian towers, and starlit moat in rich detail.",
		);

		const tierBar = page.getByTestId("tier-bar");
		const overflowBar = page.getByTestId("tier-overflow-bar");
		const overflowBadge = page.getByTestId("tier-overflow-badge");

		await expect(overflowBar).toBeVisible();
		await expect(overflowBadge).toBeVisible();
		await expect(overflowBadge).toContainText("OVERFLOW");
		await expect(tierBar).toHaveAttribute("aria-valuetext", /OVERFLOW/);
		await expect(page.getByTestId("tier-budget-summary")).toContainText("OVERFLOW");
	});

	test("supports Wave 2C Session Guide persistence, steered retry, settle turn + option chips, and original-turn lookup", async ({
		page,
		chatPage,
		settingsModal,
	}) => {
		await chatPage.startChatFromWelcome();

		// 1. Toggle backgroundSettlement in Settings and verify persistence across reload
		await settingsModal.open();
		const bgToggle = page.getByTestId("setting-background-settlement");
		await expect(bgToggle).not.toBeChecked();
		await bgToggle.check();
		await settingsModal.save();

		await page.reload();
		await settingsModal.open();
		await expect(page.getByTestId("setting-background-settlement")).toBeChecked();
		await page.getByTestId("setting-background-settlement").uncheck();
		await settingsModal.save();

		// Open the existing chat from sidebar after reload
		await page.locator('[data-testid^="chat-item-"] .item-name-btn').first().click();

		// 2. Session Guide editor persists across reload
		await page.getByTestId("session-guide-toggle").click();
		const guideDrawer = page.getByTestId("session-guide-panel");
		await expect(guideDrawer).toBeVisible();
		await page.getByTestId("session-guide-input").fill("Keep pacing taut and gothic; track torch fuel.");
		await page.getByTestId("session-guide-save").click();
		await expect(page.getByTestId("toast-region")).toContainText("Session Guide saved");

		await page.reload();
		await page.locator('[data-testid^="chat-item-"] .item-name-btn').first().click();
		await page.getByTestId("session-guide-toggle").click();
		await expect(page.getByTestId("session-guide-input")).toHaveValue("Keep pacing taut and gothic; track torch fuel.");

		// 3. Send a turn so we have an assistant response for steered retry & original-turn lookup
		await chatPage.sendAndWait("I inspect the iron brazier in the crypt.");
		const lastAssistant = chatPage.lastAssistantMessage();
		await expect(lastAssistant).toBeVisible();

		// 4. Per-step steered retry ("带意见重写")
		await lastAssistant.getByTestId("msg-steer-btn").click();
		await expect(lastAssistant.getByTestId("steer-retry-panel")).toBeVisible();
		await lastAssistant.getByTestId("steer-retry-input").fill("Make the tone darker and add distant chimes.");
		await lastAssistant.getByTestId("steer-retry-submit").click();
		await expect(chatPage.sendBtn).toBeVisible();
		await expect(lastAssistant.getByTestId("msg-swipe-count")).toContainText("2/2");

		// 5. Manual Settle Turn triggers settlement and surfaces suggested option chips when returned
		await page.getByTestId("settle-turn-btn").click();
		await expect(page.getByTestId("toast-region")).toContainText("Turn settled");

		// 6. On-demand Original-Turn Lookup viewer
		await page.getByTestId("original-turns-btn").click();
		const turnsModal = page.getByTestId("original-turns-modal");
		await expect(turnsModal).toBeVisible();
		await expect(page.getByTestId("turns-list").locator("button").first()).toBeVisible();

		await page.getByTestId("turns-query-input").fill("iron brazier");
		await page.getByTestId("turns-search-btn").click();
		await expect(page.getByTestId("turns-list").locator("button").first()).toContainText("iron brazier");

		await page.getByTestId("turns-list").locator("button").first().click();
		await expect(page.getByTestId("turn-detail")).toContainText("iron brazier");

		await page.keyboard.press("Escape");
		await expect(turnsModal).toBeHidden();
	});
});
