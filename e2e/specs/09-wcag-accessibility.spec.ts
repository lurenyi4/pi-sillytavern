import { expect, test } from "../fixtures/app-fixture.ts";

function parseHexLuminance(hex: string): number {
	const cleaned = hex.trim().replace(/^#/, "");
	const full =
		cleaned.length === 3
			? cleaned
					.split("")
					.map((c) => c + c)
					.join("")
			: cleaned;
	const r = Number.parseInt(full.slice(0, 2), 16) / 255;
	const g = Number.parseInt(full.slice(2, 4), 16) / 255;
	const b = Number.parseInt(full.slice(4, 6), 16) / 255;
	const toLinear = (c: number) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
	return 0.2126 * toLinear(r) + 0.7152 * toLinear(g) + 0.0722 * toLinear(b);
}

function contrastRatio(hexA: string, hexB: string): number {
	const l1 = parseHexLuminance(hexA);
	const l2 = parseHexLuminance(hexB);
	const lighter = Math.max(l1, l2);
	const darker = Math.min(l1, l2);
	return (lighter + 0.05) / (darker + 0.05);
}

test.describe("WCAG 2.2 Level AA Accessibility & Responsive Verification", () => {
	test("provides skip link, semantic heading hierarchy, live regions, contrast >= 3:1, and non-color status cues", async ({
		page,
		chatPage,
	}) => {
		const consoleErrors: string[] = [];
		const pageErrors: string[] = [];
		page.on("console", (msg) => {
			if (msg.type() === "error") consoleErrors.push(msg.text());
		});
		page.on("pageerror", (err) => pageErrors.push(err.message));

		// 1. Skip link receives focus on first Tab and jumps to main content
		await page.keyboard.press("Tab");
		const skipLink = page.getByTestId("skip-link");
		await expect(skipLink).toBeFocused();
		await expect(skipLink).toBeVisible();
		await expect(skipLink).toHaveAttribute("href", "#chat-pane");

		// 2. Semantic heading hierarchy: unique h1 + h2 section headings
		await expect(page.locator("h1")).toHaveCount(1);
		await expect(page.locator("h1")).toContainText("pi-sillytavern");
		expect(await page.locator("h2").count()).toBeGreaterThanOrEqual(2);

		// 3. Non-color status cue in Live Cache HUD & live region
		await expect(page.getByTestId("hud-status-text")).toHaveText("Idle");
		await expect(page.locator("#hud-live-region")).toHaveAttribute("aria-live", "polite");

		// 4. WCAG 2.2 SC 1.4.11: Non-text UI border contrast >= 3.0:1 against dark surfaces
		const tokens = await page.evaluate(() => {
			const cs = getComputedStyle(document.documentElement);
			return {
				border: cs.getPropertyValue("--border").trim(),
				bg0: cs.getPropertyValue("--bg-0").trim(),
				bg1: cs.getPropertyValue("--bg-1").trim(),
				bg2: cs.getPropertyValue("--bg-2").trim(),
				bg3: cs.getPropertyValue("--bg-3").trim(),
			};
		});
		expect(contrastRatio(tokens.border, tokens.bg0)).toBeGreaterThanOrEqual(3);
		expect(contrastRatio(tokens.border, tokens.bg1)).toBeGreaterThanOrEqual(3);
		expect(contrastRatio(tokens.border, tokens.bg2)).toBeGreaterThanOrEqual(3);
		expect(contrastRatio(tokens.border, tokens.bg3)).toBeGreaterThanOrEqual(3);

		// 5. Minimum target size >= 24x24px (WCAG 2.2 SC 2.5.8) across visible controls
		await chatPage.startChatFromWelcome();
		const undersized = await page.evaluate(() => {
			const selector = "button:not([disabled]), select:not([disabled]), [role='button'], .toggle-switch, .preset-chip";
			const bad: Array<{ id: string; testid: string | null; w: number; h: number }> = [];
			for (const node of document.querySelectorAll<HTMLElement>(selector)) {
				const rect = node.getBoundingClientRect();
				if (rect.width === 0 || rect.height === 0) continue;
				const style = getComputedStyle(node);
				if (style.visibility === "hidden" || style.display === "none") continue;
				if (rect.width < 23.5 || rect.height < 23.5) {
					bad.push({
						id: node.id,
						testid: node.getAttribute("data-testid"),
						w: Math.round(rect.width * 10) / 10,
						h: Math.round(rect.height * 10) / 10,
					});
				}
			}
			return bad;
		});
		expect(undersized).toEqual([]);

		// 6. Desktop (1280x800) zero horizontal overflow
		await page.setViewportSize({ width: 1280, height: 800 });
		const desktopOverflow = await page.evaluate(
			() => document.documentElement.scrollWidth <= document.documentElement.clientWidth,
		);
		expect(desktopOverflow).toBe(true);

		expect(consoleErrors).toEqual([]);
		expect(pageErrors).toEqual([]);
	});

	test("traps Tab/Shift+Tab focus inside open modals and restores focus to trigger on close (SC 2.4.3)", async ({
		page,
		settingsModal,
	}) => {
		// Open Settings modal via trigger button
		const settingsTrigger = page.getByTestId("settings-btn");
		await settingsTrigger.focus();
		await settingsTrigger.click();
		await expect(settingsModal.modal).toBeVisible();

		// Tab repeatedly and verify focus never escapes the modal
		for (let i = 0; i < 18; i++) {
			await page.keyboard.press("Tab");
			const insideModal = await page.evaluate(() => {
				const modal = document.getElementById("settings-modal");
				return Boolean(modal && document.activeElement && modal.contains(document.activeElement));
			});
			expect(insideModal).toBe(true);
		}

		// Shift+Tab also stays inside the modal
		for (let i = 0; i < 5; i++) {
			await page.keyboard.press("Shift+Tab");
			const insideModal = await page.evaluate(() => {
				const modal = document.getElementById("settings-modal");
				return Boolean(modal && document.activeElement && modal.contains(document.activeElement));
			});
			expect(insideModal).toBe(true);
		}

		// Escape closes modal and restores focus to the trigger button
		await page.keyboard.press("Escape");
		await expect(settingsModal.modal).toBeHidden();
		await expect(settingsTrigger).toBeFocused();
	});

	test("maintains zero horizontal overflow and zero errors on mobile (390x844) with active chat", async ({
		page,
		chatPage,
	}) => {
		const consoleErrors: string[] = [];
		const pageErrors: string[] = [];
		page.on("console", (msg) => {
			if (msg.type() === "error") consoleErrors.push(msg.text());
		});
		page.on("pageerror", (err) => pageErrors.push(err.message));

		await page.setViewportSize({ width: 390, height: 844 });
		await chatPage.startChatFromWelcome();
		await chatPage.sendAndWait("Check mobile layout with active chat toolbar.");

		const mobileOverflow = await page.evaluate(() => ({
			scrollWidth: document.documentElement.scrollWidth,
			clientWidth: document.documentElement.clientWidth,
		}));
		expect(mobileOverflow.scrollWidth).toBeLessThanOrEqual(mobileOverflow.clientWidth);
		expect(consoleErrors).toEqual([]);
		expect(pageErrors).toEqual([]);
	});
});
