import { expect, test } from "../fixtures/app-fixture.ts";

test.describe("Live Cache HUD 19-cause prefix cache miss diagnostics", () => {
	test("displays FIRST_TURN -> CACHE_HIT -> HISTORY_MUTATION with remediation and zh-CN i18n", async ({
		page,
		chatPage,
		cacheHud,
	}) => {
		await chatPage.startChatFromWelcome();
		await cacheHud.expectVisible();

		const diagSection = page.getByTestId("hud-diagnostics-section");
		const diagPrimary = page.getByTestId("hud-diag-primary");
		const diagRemediation = page.getByTestId("hud-diag-remediation");
		const diagSummary = page.getByTestId("hud-diag-summary");
		const diagTopMisses = page.getByTestId("hud-diag-top-misses");

		await expect(diagSection).toBeVisible();

		// Turn 1: FIRST_TURN
		await chatPage.sendAndWait("Hello Aria, let us warm the prefix cache.", "enter");
		await expect(diagPrimary).toHaveAttribute("data-cause", "FIRST_TURN");
		await expect(diagPrimary).toHaveText("First Turn (Warmup)");
		await expect(diagRemediation).toBeVisible();

		// Turn 2: CACHE_HIT
		await chatPage.sendAndWait("Keep the prefix untouched for a cache hit.", "enter");
		await expect(diagPrimary).toHaveAttribute("data-cause", "CACHE_HIT");
		await expect(diagPrimary).toHaveText("Cache Hit");
		await expect(diagSummary).toContainText("1 hit / 0 miss");

		await page.screenshot({ path: "/tmp/cache-diagnostics-hit.png" });

		// Turn 3: Edit an earlier assistant message to trigger HISTORY_MUTATION
		const firstAssistantId = await chatPage.messages
			.filter({ hasText: "Archival response #1" })
			.first()
			.getAttribute("data-message-id");
		expect(firstAssistantId).toBeTruthy();
		const firstAssistant = page.locator(`[data-message-id="${firstAssistantId}"]`);
		await chatPage.editMessageAndSave(firstAssistant, "Mutated archival response breaking Tier 1 prefix!", "button");

		await chatPage.sendAndWait("Send turn 3 after mutating history.", "enter");
		await expect(diagPrimary).toHaveAttribute("data-cause", "HISTORY_MUTATION");
		await expect(diagPrimary).toHaveText("History Mutated");
		await expect(diagRemediation).toContainText("Tier 1");
		await expect(diagTopMisses).toContainText("History Mutated");

		await page.screenshot({ path: "/tmp/cache-diagnostics-miss-en.png" });

		// Switch interface language to zh-CN via URL param and re-open chat to verify localized diagnostics UI
		const currentUrl = new URL(page.url());
		currentUrl.searchParams.set("lang", "zh-CN");
		await page.goto(currentUrl.toString());
		await page.locator("#chat-list li").first().click();
		await expect(diagSection.locator(".hud-section-title")).toHaveText("缓存未命中诊断");
		await expect(diagPrimary).toHaveAttribute("data-cause", "HISTORY_MUTATION");
		await expect(diagPrimary).toHaveText("历史消息被修改");
		await expect(diagTopMisses).toContainText("主要未命中原因");

		await page.screenshot({ path: "/tmp/cache-diagnostics-miss-zh.png" });
	});
});
