import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { startIsolatedServer } from "../helpers/server.ts";

test("auto-detects local Pi providers & models in Web UI, shows Pi Local badges, and supports on-demand reload", async ({
	page,
}) => {
	const piDir = await mkdtemp(join(tmpdir(), "pi-st-e2e-pi-"));
	const rawSecret = "sk-zhipu-e2e-secret-999111222";

	await writeFile(
		join(piDir, "models.json"),
		JSON.stringify({
			providers: {
				"zhipu-coding": {
					baseUrl: "https://open.bigmodel.cn/api/coding/paas/v4",
					api: "openai-completions",
					models: [
						{ id: "glm-4.5", name: "GLM-4.5" },
						{ id: "glm-4.5-air", name: "GLM-4.5 Air" },
					],
				},
			},
		}),
		"utf8",
	);
	await writeFile(
		join(piDir, "auth.json"),
		JSON.stringify({ "zhipu-coding": { type: "api_key", key: rawSecret } }),
		"utf8",
	);
	await writeFile(
		join(piDir, "settings.json"),
		JSON.stringify({ defaultProvider: "zhipu-coding", defaultModel: "glm-4.5" }),
		"utf8",
	);

	const srv = await startIsolatedServer({ piAgentDir: piDir });
	try {
		await page.goto(srv.baseUrl);

		// Auto-detected Pi provider/model is immediately active on first load
		await expect(page.getByTestId("header-model-switcher")).toHaveValue("zhipu-coding::glm-4.5");
		const headerOptionsText = await page.getByTestId("header-model-switcher").innerText();
		expect(headerOptionsText).toContain("Pi Local");
		expect(headerOptionsText).not.toContain(rawSecret);

		// Open Settings modal and verify Pi Local banner, configured key status, and model presets
		await page.locator("#open-settings-btn").click();
		await expect(page.getByTestId("settings-modal")).toBeVisible();
		await expect(page.getByTestId("pi-local-banner")).toHaveClass(/detected/);
		await expect(page.getByTestId("pi-local-status")).toContainText("1 provider");
		await expect(page.getByTestId("setting-key-status")).toHaveClass(/configured/);
		await expect(page.getByTestId("setting-key-status")).toContainText("From local Pi");
		await expect(page.getByTestId("model-presets")).toContainText("glm-4.5-air");

		// Capture screenshot for visual verification
		await page.screenshot({ path: "/tmp/pi-local-settings.png", fullPage: false });

		// Add a second Pi provider on disk and click "Reload local Pi config" without restarting server
		await writeFile(
			join(piDir, "auth.json"),
			JSON.stringify({
				"zhipu-coding": { type: "api_key", key: rawSecret },
				kimi: { type: "api_key", key: "sk-kimi-e2e-secret-333444" },
			}),
			"utf8",
		);
		await page.getByTestId("reload-pi-config-btn").click();
		await expect(page.getByTestId("pi-local-status")).toContainText("2 provider");

		// Verify raw secrets never appear anywhere in the DOM
		const bodyText = await page.locator("body").innerText();
		expect(bodyText).not.toContain(rawSecret);
		expect(bodyText).not.toContain("sk-kimi-e2e-secret-333444");

		// Simulate an expired OAuth token + unconfigured provider in models.json and reload
		await writeFile(
			join(piDir, "models.json"),
			JSON.stringify({
				providers: {
					"unauth-plan": {
						baseUrl: "https://unauth.example.com/v1",
						api: "openai-completions",
						models: [{ id: "unauth-model", name: "Unauth Model" }],
					},
				},
			}),
			"utf8",
		);
		await writeFile(
			join(piDir, "auth.json"),
			JSON.stringify({
				"expired-oauth": { type: "oauth", access: "tok-expired", expires: Date.now() - 60_000 },
			}),
			"utf8",
		);
		await page.getByTestId("reload-pi-config-btn").click();
		await expect(page.getByTestId("pi-local-banner")).toHaveClass(/has-warnings/);
		await expect(page.getByTestId("pi-local-status")).toContainText("warning");
		await expect(page.getByTestId("pi-local-warnings")).toBeVisible();
		await expect(page.getByTestId("pi-local-warnings")).toContainText('OAuth token for "expired-oauth" has expired');
		const providerOptionsText = await page.getByTestId("setting-provider").innerText();
		expect(providerOptionsText).toContain("Not configured");
	} finally {
		await srv.cleanup();
		await rm(piDir, { recursive: true, force: true });
	}
});

test("displays google-ai-ultra OAuth provider and built-in Gemini models from auth.json without models.json", async ({
	page,
}) => {
	const piDir = await mkdtemp(join(tmpdir(), "pi-st-e2e-ultra-"));
	const accessSecret = "ya29.e2e-google-ai-ultra-access-secret-12345";
	const refreshSecret = "1//e2e-google-ai-ultra-refresh-secret-67890";
	const pageErrors: string[] = [];
	page.on("pageerror", (err) => pageErrors.push(err.message));

	await writeFile(
		join(piDir, "auth.json"),
		JSON.stringify({
			"google-ai-ultra": {
				type: "oauth",
				access: accessSecret,
				refresh: refreshSecret,
				expires: Date.now() + 3600_000,
			},
			"openai-codex": {
				type: "oauth",
				access: "codex-e2e-access-secret",
				refresh: "codex-e2e-refresh-secret",
				expires: Date.now() - 60_000,
			},
		}),
		"utf8",
	);

	const srv = await startIsolatedServer({ piAgentDir: piDir });
	try {
		await page.goto(srv.baseUrl);

		// Top model switcher auto-selects google-ai-ultra and lists its built-in Gemini models
		const switcher = page.getByTestId("header-model-switcher");
		await expect(switcher).toHaveValue(/^google-ai-ultra::gemini-/);
		const switcherText = await switcher.innerText();
		expect(switcherText).toContain("google-ai-ultra · gemini-2.5-pro");
		expect(switcherText).toContain("google-ai-ultra · gemini-2.5-flash");
		expect(switcherText).toContain("openai-codex · ");
		expect(switcherText).toContain("OAuth auto-refresh");
		expect(switcherText).not.toContain(accessSecret);
		expect(switcherText).not.toContain(refreshSecret);

		// Open Settings modal and verify google-ai-ultra, OAuth status badge, and built-in model chips
		await page.locator("#open-settings-btn").click();
		await expect(page.getByTestId("settings-modal")).toBeVisible();
		await expect(page.getByTestId("pi-local-banner")).toHaveClass(/detected/);
		await expect(page.getByTestId("pi-local-status")).toContainText("2 provider");
		await expect(page.getByTestId("setting-provider")).toHaveValue("google-ai-ultra");
		await expect(page.getByTestId("setting-key-status")).toHaveClass(/configured/);
		await expect(page.getByTestId("setting-key-status")).toContainText("From local Pi (OAuth)");
		await expect(page.getByTestId("model-presets")).toContainText("gemini-2.5-pro");
		await expect(page.getByTestId("model-presets")).toContainText("gemini-2.5-flash");

		// Switch to openai-codex (expired-with-refresh) and verify auto-refresh OAuth status badge
		await page.getByTestId("setting-provider").selectOption("openai-codex");
		await expect(page.getByTestId("setting-key-status")).toContainText("OAuth · auto-refresh");

		// Switch back to google-ai-ultra and click a built-in model preset chip
		await page.getByTestId("setting-provider").selectOption("google-ai-ultra");
		await page.getByTestId("model-presets").getByRole("button", { name: "gemini-2.5-flash", exact: true }).click();
		await expect(page.locator("#setting-model")).toHaveValue("gemini-2.5-flash");

		// Capture screenshot for PR visual verification
		await page.screenshot({ path: "/tmp/pi-google-ai-ultra-settings.png", fullPage: false });

		// Intercept /api/settings/test to verify UI connectivity test flow works seamlessly for google-ai-ultra
		await page.route("**/api/settings/test", async (route) => {
			await route.fulfill({
				status: 200,
				contentType: "application/json",
				body: JSON.stringify({
					ok: true,
					provider: "google-ai-ultra",
					model: "gemini-2.5-flash",
					message: "Connected to Google Gemini API (gemini-2.5-flash).",
				}),
			});
		});
		await page.locator("#settings-test-btn").click();
		await expect(page.locator("#settings-test-result")).toBeVisible();
		await expect(page.locator("#settings-test-result")).toContainText("Connected to Google Gemini API");

		// Verify raw OAuth secrets never appear anywhere in the DOM
		const bodyText = await page.locator("body").innerText();
		expect(bodyText).not.toContain(accessSecret);
		expect(bodyText).not.toContain(refreshSecret);
		expect(pageErrors).toEqual([]);
	} finally {
		await srv.cleanup();
		await rm(piDir, { recursive: true, force: true });
	}
});
