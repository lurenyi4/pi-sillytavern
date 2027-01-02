import { expect, test } from "../fixtures/app-fixture.ts";

function buildPresetWithScripts(name: string, regexName: string, scriptId: string, scriptName: string, marker: string) {
	return {
		chat_completion_source: "openai",
		temperature: 0.7,
		top_p: 0.95,
		prompts: [
			{
				identifier: "main",
				name: "Main Prompt",
				system_prompt: true,
				role: "system",
				content: `System prompt for ${name}`,
				enabled: true,
			},
			{
				identifier: "chatHistory",
				name: "Chat History",
				marker: true,
				enabled: true,
			},
		],
		prompt_order: [
			{
				character_id: 100001,
				order: [
					{ identifier: "main", enabled: true },
					{ identifier: "chatHistory", enabled: true },
				],
			},
		],
		extensions: {
			regex_scripts: [
				{
					id: `rx-${scriptId}`,
					scriptName: regexName,
					findRegex: `/\\[${marker}\\]/g`,
					replaceString: marker,
					trimStrings: [],
					placement: [2],
					disabled: false,
					markdownOnly: true,
					promptOnly: false,
					runOnEdit: true,
					substituteRegex: 0,
				},
			],
			tavern_helper: {
				scripts: [
					{
						type: "script",
						id: scriptId,
						name: scriptName,
						content: `document.body.innerHTML = '<div id="preset-runner-marker">${marker}</div>';`,
						info: `Bundled with ${name}`,
						enabled: true,
					},
				],
			},
		},
	};
}

test.describe("R1 P1 #1: Preset-scoped regex & TavernHelper scripts visibility and preset switching", () => {
	test("importing and switching presets updates Assets script lists, Preset scope badges, and TavernHelper runners", async ({
		page,
		appServer,
		workspace,
	}) => {
		const { baseUrl } = appServer;

		// Import two SillyTavern presets, each with distinct bundled regex_scripts and tavern_helper.scripts
		const presetAJson = buildPresetWithScripts(
			"Preset Alpha",
			"Alpha Bundled Regex",
			"th-alpha-runner",
			"Alpha Bundled Runner",
			"ALPHA_ACTIVE",
		);
		const presetBJson = buildPresetWithScripts(
			"Preset Beta",
			"Beta Bundled Regex",
			"th-beta-runner",
			"Beta Bundled Runner",
			"BETA_ACTIVE",
		);

		const importA = await page.request.post(`${baseUrl}/api/import`, {
			headers: {
				"Content-Type": "application/json",
				"X-Filename": encodeURIComponent("Preset_Alpha.json"),
			},
			data: JSON.stringify(presetAJson),
		});
		expect(importA.ok()).toBe(true);
		const importedA = (await importA.json()) as { id: string; kind: string };
		expect(importedA.kind).toBe("preset");

		const importB = await page.request.post(`${baseUrl}/api/import`, {
			headers: {
				"Content-Type": "application/json",
				"X-Filename": encodeURIComponent("Preset_Beta.json"),
			},
			data: JSON.stringify(presetBJson),
		});
		expect(importB.ok()).toBe(true);
		const importedB = (await importB.json()) as { id: string; kind: string };
		expect(importedB.kind).toBe("preset");

		// Create a chat and open the Web UI
		const createChatRes = await page.request.post(`${baseUrl}/api/chats`, {
			data: { title: "Preset Script Switch E2E" },
		});
		expect(createChatRes.ok()).toBe(true);

		await page.goto(baseUrl);
		const chatRow = page.locator("#chat-list .item-row", { hasText: "Preset Script Switch E2E" });
		await expect(chatRow).toBeVisible();
		await chatRow.locator(".item-name-btn").click();

		// Open Assets tab to observe Regex Scripts and TavernHelper Scripts lists
		await workspace.switchTab("assets");

		// Before selecting either preset, neither preset's scripts should be visible
		await expect(page.locator("#regex-script-list")).not.toContainText("Alpha Bundled Regex");
		await expect(page.locator("#tavern-script-list")).not.toContainText("Alpha Bundled Runner");

		// Select Preset Alpha via the Active Preset dropdown
		await page.locator("#preset-select").selectOption(importedA.id);

		// Preset Alpha's bundled regex & TavernHelper scripts must appear with distinct Preset scope badges (NOT Global)
		const alphaRegexItem = page.locator("#regex-script-list .item-row", { hasText: "Alpha Bundled Regex" });
		await expect(alphaRegexItem).toBeVisible();
		await expect(alphaRegexItem.locator(".badge-scope-preset")).toBeVisible();
		await expect(alphaRegexItem.locator(".badge-scope-preset")).toHaveText(/Preset|预设/);

		const alphaThItem = page.locator("#tavern-script-list .item-row", { hasText: "Alpha Bundled Runner" });
		await expect(alphaThItem).toBeVisible();
		await expect(alphaThItem.locator(".badge-scope-preset")).toBeVisible();
		await expect(alphaThItem.locator(".badge-scope-preset")).toHaveText(/Preset|预设/);

		// Preset Alpha's TavernHelper runner iframe must mount immediately
		const alphaRunnerIframe = page.locator('iframe.tavern-script-runner[data-script-id="th-alpha-runner"]');
		await expect(alphaRunnerIframe).toHaveCount(1);
		await expect(alphaRunnerIframe.contentFrame().locator("#preset-runner-marker")).toHaveText("ALPHA_ACTIVE");
		await expect(page.locator('iframe.tavern-script-runner[data-script-id="th-beta-runner"]')).toHaveCount(0);

		// Switch active preset to Preset Beta -> Alpha scripts & runner unmount, Beta scripts & runner mount
		await page.locator("#preset-select").selectOption(importedB.id);

		const betaRegexItem = page.locator("#regex-script-list .item-row", { hasText: "Beta Bundled Regex" });
		await expect(betaRegexItem).toBeVisible();
		await expect(betaRegexItem.locator(".badge-scope-preset")).toBeVisible();
		await expect(page.locator("#regex-script-list")).not.toContainText("Alpha Bundled Regex");

		const betaThItem = page.locator("#tavern-script-list .item-row", { hasText: "Beta Bundled Runner" });
		await expect(betaThItem).toBeVisible();
		await expect(betaThItem.locator(".badge-scope-preset")).toBeVisible();
		await expect(page.locator("#tavern-script-list")).not.toContainText("Alpha Bundled Runner");

		await expect(page.locator('iframe.tavern-script-runner[data-script-id="th-alpha-runner"]')).toHaveCount(0);
		const betaRunnerIframe = page.locator('iframe.tavern-script-runner[data-script-id="th-beta-runner"]');
		await expect(betaRunnerIframe).toHaveCount(1);
		await expect(betaRunnerIframe.contentFrame().locator("#preset-runner-marker")).toHaveText("BETA_ACTIVE");

		// Switch back to Default Preset ("") -> Beta scripts & runner unmount cleanly
		await page.locator("#preset-select").selectOption("");
		await expect(page.locator("#regex-script-list")).not.toContainText("Beta Bundled Regex");
		await expect(page.locator("#tavern-script-list")).not.toContainText("Beta Bundled Runner");
		await expect(page.locator('iframe.tavern-script-runner[data-script-id="th-beta-runner"]')).toHaveCount(0);
	});
});
