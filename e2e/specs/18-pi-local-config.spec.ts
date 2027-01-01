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
