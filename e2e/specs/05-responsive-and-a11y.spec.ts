import { expect, test } from "../fixtures/app-fixture.ts";

test.describe("Responsive mobile layout (390x844) & drawer interactions", () => {
	test.use({
		viewport: { width: 390, height: 844 },
	});

	test("auto-collapses drawers with zero horizontal overflow, visible composer, and backdrop/Escape dismissal", async ({
		page,
		workspace,
		chatPage,
		cacheHud,
	}) => {
		// Both sidebars auto-collapse on mobile
		await expect(workspace.sidebar).toHaveClass(/collapsed/);
		await cacheHud.expectCollapsed();
		await expect(workspace.drawerBackdrop).toBeHidden();

		// Zero horizontal overflow
		const overflow = await page.evaluate(() => ({
			scrollWidth: document.documentElement.scrollWidth,
			clientWidth: document.documentElement.clientWidth,
		}));
		expect(overflow.scrollWidth).toBeLessThanOrEqual(overflow.clientWidth);

		// Composer remains visible within 100dvh viewport
		await expect(chatPage.composerInput).toBeVisible();
		await expect(chatPage.sendBtn).toBeVisible();
		const composerBox = await chatPage.composerInput.boundingBox();
		expect(composerBox).not.toBeNull();
		expect((composerBox?.y ?? 0) + (composerBox?.height ?? 0)).toBeLessThanOrEqual(844);

		// Open Library drawer -> backdrop appears; click backdrop -> closes drawer
		await workspace.toggleSidebar();
		await expect(workspace.sidebar).not.toHaveClass(/collapsed/);
		await expect(workspace.drawerBackdrop).toBeVisible();

		await workspace.clickBackdrop();
		await expect(workspace.sidebar).toHaveClass(/collapsed/);
		await expect(workspace.drawerBackdrop).toBeHidden();

		// Open Cache HUD drawer -> press Escape -> closes drawer
		await workspace.toggleHud();
		await cacheHud.expectVisible();
		await expect(workspace.drawerBackdrop).toBeVisible();

		await page.keyboard.press("Escape");
		await cacheHud.expectCollapsed();
		await expect(workspace.drawerBackdrop).toBeHidden();
	});
});

test.describe("ARIA roles & keyboard Escape modal dismissal", () => {
	test("exposes semantic ARIA roles and dismisses Settings & Confirm modals via Escape", async ({
		page,
		workspace,
		chatPage,
		settingsModal,
	}) => {
		// Verify ARIA roles on dialogs, alerts, and status regions
		await expect(settingsModal.modal).toHaveAttribute("role", "dialog");
		await expect(settingsModal.modal).toHaveAttribute("aria-modal", "true");
		await expect(workspace.confirmModal).toHaveAttribute("role", "dialog");
		await expect(workspace.confirmModal).toHaveAttribute("aria-modal", "true");
		await expect(workspace.errorBanner).toHaveAttribute("role", "alert");
		await expect(workspace.toastRegion).toHaveAttribute("role", "status");

		// Open Settings modal -> Escape closes it
		await settingsModal.open();
		await page.keyboard.press("Escape");
		await expect(settingsModal.modal).toBeHidden();

		// Open Confirm modal -> Escape cancels and preserves message
		await chatPage.startChatFromWelcome();
		const initialCount = await chatPage.messages.count();
		await chatPage.clickDeleteMessage(chatPage.messages.first());
		await page.keyboard.press("Escape");
		await expect(workspace.confirmModal).toBeHidden();
		await expect(chatPage.messages).toHaveCount(initialCount);
	});
});
