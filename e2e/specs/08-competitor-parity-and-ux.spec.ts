import type { FauxResponseStep } from "@pi-sillytavern/ai-bridge";
import { expect, test } from "../fixtures/app-fixture.ts";

test.describe("Competitor Parity & Product Excellence UX", () => {
	test("supports inline header model switcher, user persona, sampling params, and preset persistence", async ({
		page,
		appServer,
		settingsModal,
	}) => {
		// Import a preset so we can test preset selection + revert to Default Preset
		const presetJson = JSON.stringify({
			name: "Storyteller Preset",
			openai_max_context: 8192,
			openai_max_tokens: 512,
			temperature: 0.8,
			prompts: [
				{
					identifier: "main",
					name: "Main Prompt",
					role: "system",
					content: "You are a storyteller.",
				},
			],
			prompt_order: [{ character_id: 100000, order: [{ identifier: "main", enabled: true }] }],
		});
		const importRes = await page.request.post(`${appServer.baseUrl}/api/import`, {
			headers: {
				"content-type": "application/json",
				"x-filename": "story-preset.json",
			},
			data: presetJson,
		});
		expect(importRes.ok()).toBe(true);
		const imported = (await importRes.json()) as { id: string };
		const preset = imported;

		await page.reload();
		await page.getByTestId("sidebar-tab-assets").click();

		// Select imported preset -> reload -> stays active
		await page.getByTestId("preset-select").selectOption(preset.id);
		await expect(page.getByTestId("preset-select")).toHaveValue(preset.id);
		await page.reload();
		await page.getByTestId("sidebar-tab-assets").click();
		await expect(page.getByTestId("preset-select")).toHaveValue(preset.id);

		// Revert to Default Preset -> reload -> stays Default Preset
		await page.getByTestId("preset-select").selectOption("");
		await expect(page.getByTestId("preset-select")).toHaveValue("");
		await page.reload();
		await page.getByTestId("sidebar-tab-assets").click();
		await expect(page.getByTestId("preset-select")).toHaveValue("");

		// Inline header model switcher switches model & persists
		const switcher = page.getByTestId("header-model-switcher");
		await expect(switcher).toBeVisible();
		await switcher.selectOption("deepseek::deepseek-chat");
		await expect(page.locator("#topbar-model-name")).toHaveText("deepseek-chat");
		await page.reload();
		await expect(page.locator("#topbar-model-name")).toHaveText("deepseek-chat");

		// Switch back to faux via header switcher
		await page.getByTestId("header-model-switcher").selectOption("faux::faux-demo");
		await expect(page.locator("#topbar-model-name")).toHaveText("faux-demo");

		// User Persona & Sampling Parameters persist across reload
		await settingsModal.open();
		await page.getByTestId("setting-user-name").fill("Evelyn");
		await page.getByTestId("setting-user-persona").fill("An observant cartographer carrying a brass compass.");
		await page.getByTestId("setting-temperature").fill("0.75");
		await page.getByTestId("setting-top-p").fill("0.92");
		await page.getByTestId("setting-max-tokens").fill("1024");
		await settingsModal.save();

		await page.reload();
		await settingsModal.open();
		await expect(page.getByTestId("setting-user-name")).toHaveValue("Evelyn");
		await expect(page.getByTestId("setting-user-persona")).toHaveValue(
			"An observant cartographer carrying a brass compass.",
		);
		await expect(page.getByTestId("setting-temperature")).toHaveValue("0.75");
		await expect(page.getByTestId("setting-top-p")).toHaveValue("0.92");
		await expect(page.getByTestId("setting-max-tokens")).toHaveValue("1024");
		await page.keyboard.press("Escape");
	});

	test("supports rich Markdown & XSS-safe code rendering, message copy, continue response, and slash autocomplete", async ({
		page,
		chatPage,
	}) => {
		await chatPage.startChatFromWelcome();

		// Slash command autocomplete popup + keyboard selection
		await chatPage.composerInput.fill("/se");
		const popup = page.getByTestId("slash-autocomplete");
		await expect(popup).toBeVisible();
		await expect(popup).toContainText("/setvar");
		await chatPage.composerInput.press("Tab");
		await expect(popup).toBeHidden();
		await expect(chatPage.composerInput).toHaveValue("/setvar key=");

		// Rich Markdown & code block rendering with XSS sanitization
		const mdPayload = [
			"## Expedition Log",
			"",
			"- Item **Alpha**",
			"- Item *Beta*",
			"",
			"> Beware the tide.",
			"",
			"| Key | Value |",
			"| --- | --- |",
			"| Depth | 42m |",
			"",
			"```ts",
			"const depth = 42;",
			"```",
			"",
			"[Safe Link](https://example.com) and <script>window.__xss=1</script>",
		].join("\n");

		await chatPage.sendAndWait(mdPayload, "button");

		const userMsg = chatPage.messages.filter({ hasText: "Expedition Log" }).first();
		await expect(userMsg.locator(".md-h2")).toHaveText("Expedition Log");
		await expect(userMsg.locator("ul li")).toHaveCount(2);
		await expect(userMsg.locator("blockquote")).toContainText("Beware the tide.");
		await expect(userMsg.locator("table")).toContainText("42m");
		await expect(userMsg.locator(".md-code-lang")).toHaveText("ts");
		await expect(userMsg.getByTestId("code-copy-btn")).toBeVisible();
		await expect(userMsg.locator('a[href="https://example.com"]')).toHaveAttribute("rel", /noopener/);
		const xssExecuted = await page.evaluate(() => Boolean((window as { __xss?: unknown }).__xss));
		expect(xssExecuted).toBe(false);

		// Message copy action
		const assistantMsg = chatPage.messages.last();
		const copyBtn = assistantMsg.getByTestId("msg-copy-btn");
		await copyBtn.click();
		await expect(copyBtn).toContainText("Copied");
		await expect(page.locator("#stream-status")).toContainText("Message copied to clipboard");

		// Continue response action appends to assistant message
		const beforeText = (await assistantMsg.locator(".message-body").textContent()) ?? "";
		await assistantMsg.getByTestId("msg-continue-btn").click();
		await expect(chatPage.sendBtn).toBeVisible();
		await expect(async () => {
			const afterText = (await assistantMsg.locator(".message-body").textContent()) ?? "";
			expect(afterText.length).toBeGreaterThan(beforeText.length);
		}).toPass();
	});

	test("supports chat rename, fork, export, global search, distinct chat titles, and keyboard shortcuts", async ({
		page,
		chatPage,
	}) => {
		// Create two distinct chats -> verify distinct auto-generated titles
		await chatPage.startChatFromWelcome();
		await chatPage.sendAndWait("Unique sapphire compass clue in chat one.");

		await page.getByTestId("new-chat-btn").click();
		await expect(page.locator('[data-testid^="chat-item-"]')).toHaveCount(2);
		const titles = await page.locator('[data-testid^="chat-item-"] .item-name-btn').allTextContents();
		expect(new Set(titles).size).toBe(2);

		// Rename active chat inline
		await page.getByTestId("rename-chat-btn").click();
		await page.getByTestId("rename-chat-input").fill("Observatory Notes");
		await page.getByTestId("rename-chat-save").click();
		await expect(page.getByTestId("active-chat-title")).toHaveText("Observatory Notes");

		// Fork active chat
		await page.getByTestId("fork-chat-btn").click();
		await expect(page.locator('[data-testid^="chat-item-"]')).toHaveCount(3);
		await expect(page.getByTestId("active-chat-title")).toContainText("Fork");

		// Export JSON & Markdown trigger downloads
		const [jsonDownload] = await Promise.all([
			page.waitForEvent("download"),
			page.getByTestId("export-chat-json-btn").click(),
		]);
		expect(jsonDownload.suggestedFilename()).toMatch(/\.json$/);

		const [mdDownload] = await Promise.all([
			page.waitForEvent("download"),
			page.getByTestId("export-chat-md-btn").click(),
		]);
		expect(mdDownload.suggestedFilename()).toMatch(/\.md$/);

		// Global chat search finds clue in first chat and jumps to it
		await page.getByTestId("global-search-btn").click();
		const searchModal = page.getByTestId("global-search-modal");
		await expect(searchModal).toBeVisible();
		await page.getByTestId("global-search-input").fill("sapphire compass");
		await page.getByTestId("global-search-submit").click();
		const firstResult = page.getByTestId("global-search-results").locator("button").first();
		await expect(firstResult).toContainText("sapphire compass");
		await firstResult.click();
		await expect(searchModal).toBeHidden();
		await expect(page.getByTestId("messages-container")).toContainText("sapphire compass");

		// Keyboard shortcuts modal: '?' opens when not typing in input, Escape closes, '?' in composer does NOT open
		await chatPage.composerInput.focus();
		await page.keyboard.type("?");
		await expect(page.getByTestId("shortcuts-modal")).toBeHidden();

		await page.locator("body").click({ position: { x: 10, y: 10 } });
		await page.keyboard.press("?");
		await expect(page.getByTestId("shortcuts-modal")).toBeVisible();
		await page.keyboard.press("Escape");
		await expect(page.getByTestId("shortcuts-modal")).toBeHidden();
	});

	test("supports Character & Lorebook Editor UI persistence", async ({ page, appServer, chatPage }) => {
		// Seed Aria demo character by starting a chat
		await chatPage.startChatFromWelcome();

		// Import a lorebook so we can edit it alongside the default Aria character
		const lbJson = JSON.stringify({
			name: "Starfall Atlas",
			entries: [
				{
					id: "e1",
					name: "Old Harbor",
					keys: ["harbor", "dock"],
					content: "Mist rolls in every midnight.",
					enabled: true,
					order: 100,
				},
			],
		});
		const lbRes = await page.request.post(`${appServer.baseUrl}/api/import`, {
			headers: {
				"content-type": "application/json",
				"x-filename": "world-lore.json",
			},
			data: lbJson,
		});
		expect(lbRes.ok()).toBe(true);
		const lbImported = (await lbRes.json()) as { id: string };
		const lorebook = lbImported;

		await page.reload();

		// Edit character
		await page.getByTestId("sidebar-tab-characters").click();
		await page.locator('[data-testid^="edit-character-"]').first().click();
		const charModal = page.getByTestId("character-editor-modal");
		await expect(charModal).toBeVisible();
		await page.getByTestId("char-edit-name").fill("Aria Starweaver");
		await page.getByTestId("char-edit-description").fill("Keeper of the celestial archive.");
		await page.getByTestId("save-character-editor-btn").click();
		await expect(charModal).toBeHidden();

		await page.reload();
		await page.getByTestId("sidebar-tab-characters").click();
		await expect(page.getByTestId("character-list")).toContainText("Aria Starweaver");

		// Edit lorebook & add an entry
		await page.getByTestId("sidebar-tab-assets").click();
		await page.getByTestId(`edit-lorebook-${lorebook.id}`).click();
		const lbModal = page.getByTestId("lorebook-editor-modal");
		await expect(lbModal).toBeVisible();
		await page.getByTestId("lore-edit-name").fill("Starfall Atlas Revised");
		await page.getByTestId("lore-add-entry-btn").click();
		await page.getByTestId("save-lorebook-editor-btn").click();
		await expect(lbModal).toBeHidden();

		await page.reload();
		await page.getByTestId("sidebar-tab-assets").click();
		await expect(page.getByTestId("lorebook-list")).toContainText("Starfall Atlas Revised");
	});
});

const slowSwitchResponses: FauxResponseStep[] = [
	(req) =>
		new Promise((resolve, reject) => {
			const timer = setTimeout(() => {
				resolve({ content: "Delayed response that should have been aborted on chat switch." });
			}, 15_000);
			req.signal?.addEventListener("abort", () => {
				clearTimeout(timer);
				reject(new Error("Aborted by client"));
			});
		}),
];

test.describe("Streaming navigation safety", () => {
	test.use({
		serverResponses: slowSwitchResponses,
	});

	test("aborts in-flight stream when switching chats without hijacking navigation", async ({ page, chatPage }) => {
		await chatPage.startChatFromWelcome();
		await page.getByTestId("new-chat-btn").click();
		const chatItems = page.locator('[data-testid^="chat-item-"]');
		await expect(chatItems).toHaveCount(2);

		const secondTestId = await chatItems.nth(0).getAttribute("data-testid");
		const firstTestId = await chatItems.nth(1).getAttribute("data-testid");
		expect(secondTestId).toBeTruthy();
		expect(firstTestId).toBeTruthy();

		// Start streaming on current chat, then immediately switch to the other chat
		await chatPage.composerInput.fill("Trigger slow stream");
		await chatPage.sendBtn.click();
		await expect(chatPage.stopBtn).toBeVisible();

		await page
			.getByTestId(firstTestId ?? "")
			.locator(".item-name-btn")
			.click();

		// Must remain on first chat and stop button must disappear cleanly
		await expect(page.getByTestId(firstTestId ?? "")).toHaveClass(/active/);
		await expect(chatPage.stopBtn).toBeHidden();
		await page.waitForTimeout(300);
		await expect(page.getByTestId(firstTestId ?? "")).toHaveClass(/active/);
	});
});
