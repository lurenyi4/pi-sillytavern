import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FauxResponseStep } from "@pi-sillytavern/ai-bridge";
import { expect, test } from "../fixtures/app-fixture.ts";

const extensionProbeIframeResponses: FauxResponseStep[] = [
	() => ({
		content: [
			"Testing built-in extensions in sandboxed iframe:",
			"```html",
			"<div id='ext-probe'>loading...</div>",
			"<script>",
			"(async () => {",
			"  try {",
			"    const hasJsr = await TavernHelper.isInstalledExtension('third-party/JS-Slash-Runner');",
			"    const hasPt = await TavernHelper.isInstalledExtension('third-party/ST-Prompt-Template');",
			"    const ver = await TavernHelper.getTavernHelperVersion();",
			"    const ctx = window.SillyTavern.getContext();",
			"    const hasCtxJsr = Array.isArray(ctx.extensionNames) && ctx.extensionNames.includes('third-party/JS-Slash-Runner');",
			"    const hasCtxPt = Boolean(ctx.extensionSettings && ctx.extensionSettings.prompt_template && ctx.extensionSettings.prompt_template.enabled);",
			"    document.getElementById('ext-probe').textContent = JSON.stringify({ hasJsr, hasPt, ver, hasCtxJsr, hasCtxPt });",
			"  } catch (e) {",
			"    document.getElementById('ext-probe').textContent = 'ERR:' + e.message;",
			"  }",
			"})();",
			"</script>",
			"```",
		].join("\n"),
	}),
];

test.describe("Chinese i18n, Built-in Extensions Parity & Starter Presets UX", () => {
	test.use({
		serverResponses: extensionProbeIframeResponses,
	});

	test("switches UI to 简体中文 live, persists across reload, and auto-detects zh-CN browser locale", async ({
		appServer,
		page,
		browser,
		settingsModal,
	}) => {
		// Default English browser context stays in English
		await expect(page.locator("html")).toHaveAttribute("lang", "en");
		await expect(page.getByTestId("lang-switcher")).toHaveText("中文");
		await expect(page.getByTestId("sidebar-tab-assets")).toContainText("Assets");

		// Switch to Simplified Chinese via topbar button without reload
		await page.getByTestId("lang-switcher").click();
		await expect(page.locator("html")).toHaveAttribute("lang", "zh-CN");
		await expect(page.getByTestId("lang-switcher")).toHaveText("EN");
		await expect(page.getByTestId("sidebar-tab-chats")).toContainText("对话");
		await expect(page.getByTestId("sidebar-tab-characters")).toContainText("角色");
		await expect(page.getByTestId("sidebar-tab-assets")).toContainText("资产");
		await expect(page.getByTestId("welcome-state")).toContainText("欢迎使用 pi-sillytavern");
		await expect(page.getByTestId("cache-hud")).toContainText("实时缓存监控");

		// Open Settings modal and verify Chinese labels + language selector synced
		await settingsModal.open();
		await expect(page.getByTestId("setting-language")).toHaveValue("zh-CN");
		await expect(page.locator("#settings-title")).toContainText("模型、人设与引擎设置");
		await page.locator("#close-settings-btn").click();

		// Reload and verify zh-CN persisted
		await page.reload();
		await expect(page.getByTestId("sidebar")).toBeVisible();
		await expect(page.locator("html")).toHaveAttribute("lang", "zh-CN");
		await expect(page.getByTestId("sidebar-tab-assets")).toContainText("资产");

		// Switch back to English via Settings modal
		await settingsModal.open();
		await page.getByTestId("setting-language").selectOption("en");
		await page.locator('#settings-form button[type="submit"]').click();
		await expect(page.locator("html")).toHaveAttribute("lang", "en");
		await expect(page.getByTestId("sidebar-tab-assets")).toContainText("Assets");

		// Verify fresh zh-CN browser context auto-detects Simplified Chinese when localStorage is empty
		const zhContext = await browser.newContext({ locale: "zh-CN" });
		try {
			// Reset server language setting to test pure browser locale fallback
			await fetch(`${appServer.baseUrl}/api/settings`, {
				method: "PUT",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ language: "" }),
			});
			const zhPage = await zhContext.newPage();
			await zhPage.goto(appServer.baseUrl);
			await expect(zhPage.locator("html")).toHaveAttribute("lang", "zh-CN");
			await expect(zhPage.getByTestId("sidebar-tab-assets")).toContainText("资产");
		} finally {
			await zhContext.close();
		}
	});

	test("displays built-in JS-Slash-Runner & ST-Prompt-Template and verifies real iframe runtime detection", async ({
		page,
		workspace,
		chatPage,
	}) => {
		await workspace.switchTab("assets");

		const extList = page.getByTestId("extensions-list");
		await expect(extList).toBeVisible();
		await expect(extList).toContainText("JS-Slash-Runner");
		await expect(extList).toContainText("ST-Prompt-Template");
		await expect(extList).toContainText("Built-in · Enabled");

		// Start a chat and verify iframe runtime detects both built-in extensions + SillyTavern.getContext()
		await page.getByTestId("new-chat-btn").click();
		await expect(chatPage.messages.first()).toBeVisible();
		await chatPage.sendAndWait("Run extension probe.");

		const iframe = page.locator("iframe.iframe-widget").first();
		await expect(iframe).toBeVisible();
		const frame = iframe.contentFrame();
		const probe = frame.locator("#ext-probe");
		await expect(probe).toContainText('"hasJsr":true', { timeout: 10_000 });
		await expect(probe).toContainText('"hasPt":true');
		await expect(probe).toContainText('"ver":"3.5.0"');
		await expect(probe).toContainText('"hasCtxJsr":true');
		await expect(probe).toContainText('"hasCtxPt":true');
	});

	test("lists built-in starter presets, persists selection, and imports + auto-activates via + Import Preset button", async ({
		page,
		workspace,
	}) => {
		await workspace.switchTab("assets");

		// Built-in starter presets appear in list & dropdown
		await expect(page.getByTestId("preset-item-builtin-roleplay-default")).toBeVisible();
		await expect(page.getByTestId("preset-item-builtin-creative-story")).toBeVisible();
		await expect(page.getByTestId("preset-item-builtin-concise-assistant")).toBeVisible();
		await expect(page.getByTestId("export-preset-builtin-roleplay-default")).toBeVisible();

		// Activate a built-in preset and verify persistence across reload
		await page.getByTestId("preset-select").selectOption("builtin-creative-story");
		await expect(page.getByTestId("preset-select")).toHaveValue("builtin-creative-story");
		await expect(page.getByTestId("preset-item-builtin-creative-story")).toHaveClass(/active/);

		await page.reload();
		await expect(page.getByTestId("sidebar")).toBeVisible();
		await workspace.switchTab("assets");
		await expect(page.getByTestId("preset-select")).toHaveValue("builtin-creative-story");

		// Import a SillyTavern Chat Completion preset JSON via the dedicated + Import Preset input
		const tmpDir = mkdtempSync(join(tmpdir(), "pi-st-e2e-preset-"));
		try {
			const stPresetPath = join(tmpDir, "st-chat-completion-preset.json");
			writeFileSync(
				stPresetPath,
				JSON.stringify({
					name: "E2E ST Chat Preset",
					chat_completion_source: "openai",
					temperature: 0.7,
					openai_max_tokens: 1200,
					system_prompt: "Custom E2E ST Chat Completion System Prompt",
				}),
			);

			await expect(page.getByTestId("import-preset-btn")).toBeVisible();
			await page.getByTestId("import-preset-input").setInputFiles(stPresetPath);

			await workspace.expectToastContaining(/Imported preset: E2E ST Chat Preset/i);
			await expect(page.getByTestId("preset-list")).toContainText("E2E ST Chat Preset");

			// Auto-selected in preset-select
			const selectedLabel = await page
				.getByTestId("preset-select")
				.evaluate((sel: HTMLSelectElement) => sel.options[sel.selectedIndex]?.textContent ?? "");
			expect(selectedLabel).toBe("E2E ST Chat Preset");
		} finally {
			rmSync(tmpDir, { recursive: true, force: true });
		}
	});
});
