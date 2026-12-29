import { expect, test } from "../fixtures/app-fixture.ts";

test.describe("Provider Settings modal, connection tests, key lifecycle & error recovery", () => {
	test("switches providers, auto-updates default models, toggles conditional fields & tests connection", async ({
		settingsModal,
	}) => {
		await settingsModal.open();

		// Initial faux state
		await expect(settingsModal.providerSelect).toHaveValue("faux");
		await expect(settingsModal.modelInput).toHaveValue("faux-demo");
		await settingsModal.expectFieldVisibilityFor("faux");

		// Faux connection test succeeds immediately
		await settingsModal.testConnection();
		await expect(settingsModal.testResult).toHaveClass(/ok/);
		await expect(settingsModal.testResult).toContainText(/faux/i);

		// Switch to Gemini -> model updates, API key & explicit cache fields appear, baseURL stays hidden
		await settingsModal.selectProvider("gemini");
		await expect(settingsModal.modelInput).toHaveValue("gemini-2.5-flash");
		await settingsModal.expectFieldVisibilityFor("gemini");

		// Quick preset chip updates model input
		await settingsModal.selectModelPresetChip("gemini-2.5-pro");

		// Gemini test without API key returns clear error (unless GEMINI_API_KEY env var is set)
		if (!process.env.GEMINI_API_KEY) {
			await settingsModal.testConnection();
			await expect(settingsModal.testResult).toHaveClass(/error/);
			await expect(settingsModal.testResult).toContainText(/GEMINI_API_KEY|API key/i);
		}

		// Switch to DeepSeek -> model updates, API key & baseURL appear, Gemini explicit cache hides
		await settingsModal.selectProvider("deepseek");
		await expect(settingsModal.modelInput).toHaveValue("deepseek-chat");
		await settingsModal.expectFieldVisibilityFor("deepseek");
		await settingsModal.selectModelPresetChip("deepseek-reasoner");

		await settingsModal.close();
	});

	test("saves and clears API key with keySource badge updates", async ({ workspace, settingsModal, cacheHud }) => {
		await settingsModal.open();
		await settingsModal.selectProvider("gemini");
		await expect(settingsModal.keyStatusBadge).toHaveText(
			process.env.GEMINI_API_KEY ? "Using env var" : "Not configured",
		);

		// Save a key -> topbar & HUD update, reopening shows "Saved in settings" & Clear button
		await settingsModal.fillApiKey("e2e-dummy-secret-key");
		await settingsModal.save();

		await workspace.expectToastContaining(/Settings saved/i);
		await expect(workspace.providerPillName).toHaveText("gemini");
		await expect(workspace.topbarModelName).toHaveText("gemini-2.5-flash");
		await cacheHud.expectProviderAndModel("gemini", "gemini-2.5-flash");

		await settingsModal.open();
		await expect(settingsModal.keyStatusBadge).toHaveText("Saved in settings");
		await expect(settingsModal.clearKeyBtn).toBeVisible();

		// Clear Saved Key -> badge reverts and Clear button hides
		await settingsModal.clearSavedKey();
		await expect(settingsModal.keyStatusBadge).toHaveText(
			process.env.GEMINI_API_KEY ? "Using env var" : "Not configured",
		);
		await expect(settingsModal.clearKeyBtn).toBeHidden();
		await expect(settingsModal.testResult).toContainText("Saved API key cleared");
		await settingsModal.close();
	});

	test("shows persistent error banner on generation failure, preserves composer draft, and recovers via Settings", async ({
		workspace,
		chatPage,
		settingsModal,
	}) => {
		const prevAllowPrivate = process.env.PI_ST_ALLOW_PRIVATE_PROVIDER_URLS;
		process.env.PI_ST_ALLOW_PRIVATE_PROVIDER_URLS = "1";
		try {
			// Configure DeepSeek with an unreachable loopback baseURL + dummy key so generation fails deterministically
			await settingsModal.open();
			await settingsModal.selectProvider("deepseek");
			await settingsModal.fillApiKey("invalid-e2e-key");
			await settingsModal.baseUrlInput.fill("http://127.0.0.1:1");
			await settingsModal.save();

			await chatPage.startChatFromWelcome();

			const draftText = "Important unsent roleplay draft";
			await chatPage.sendMessageWithEnter(draftText);

			// Error banner appears with alert role and preserves composer draft
			await expect(workspace.errorBanner).toBeVisible();
			await expect(workspace.errorBanner).toHaveAttribute("role", "alert");
			await expect(workspace.errorBannerMessage).not.toBeEmpty();
			await expect(chatPage.composerInput).toHaveValue(draftText);

			// Open Settings directly from error banner (or fallback to topbar if non-auth network message)
			if (await workspace.errorSettingsBtn.isVisible()) {
				await workspace.openSettingsFromError();
			} else {
				await settingsModal.open();
			}
			await expect(settingsModal.modal).toBeVisible();

			// Switch back to faux and save
			await settingsModal.selectProvider("faux");
			await settingsModal.save();

			// Dismiss error banner
			await workspace.dismissError();
			await expect(workspace.errorBanner).toBeHidden();

			// Now sending the preserved draft succeeds with faux
			await chatPage.sendBtn.click();
			await chatPage.waitForStreamingComplete();
			await expect(chatPage.lastAssistantMessage()).toContainText("Archival response #1");
		} finally {
			if (prevAllowPrivate === undefined) {
				delete process.env.PI_ST_ALLOW_PRIVATE_PROVIDER_URLS;
			} else {
				process.env.PI_ST_ALLOW_PRIVATE_PROVIDER_URLS = prevAllowPrivate;
			}
		}
	});
});
