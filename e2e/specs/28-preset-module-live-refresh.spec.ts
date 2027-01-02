import { encodeRisum } from "@pi-sillytavern/risu-compat";
import { expect, test } from "../fixtures/app-fixture.ts";

function buildDisplayRegexPreset(name: string, find: string, replace: string) {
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
					id: `rx-${name.toLowerCase().replace(/\s+/g, "-")}`,
					scriptName: `${name} Display Regex`,
					findRegex: find,
					replaceString: replace,
					trimStrings: [],
					placement: [2],
					disabled: false,
					markdownOnly: true,
					promptOnly: false,
					runOnEdit: true,
					substituteRegex: 0,
				},
			],
		},
	};
}

test.describe("P1 #1 (2a660588): Preset and module changes refresh active chat, scripts, and diagnostics live", () => {
	test("toggling/deleting a RisuAI module and switching presets immediately updates active chat display and scripts without reload", async ({
		page,
		appServer,
		chatPage,
		workspace,
	}) => {
		const { baseUrl } = appServer;

		// 1. Start a chat and send 1 turn so diagnostics and assistant messages exist
		await chatPage.startChatFromWelcome();
		await chatPage.sendAndWait("Say hello to the traveler.", "enter");
		const firstAssistant = chatPage.messages.filter({ hasText: "Archival response #1" }).first();
		await expect(firstAssistant).toBeVisible();

		// 2. Import a RisuAI .risum module with an editdisplay regex that transforms "Archival response #1"
		const risumBytes = encodeRisum({
			name: "Live Display Module",
			description: "Transforms Archival response #1 on display",
			id: "mod-live-display",
			regex: [
				{
					comment: "Module Display Rewrite",
					in: "Archival response #1",
					out: "MODULE_TRANSFORMED_REPLY",
					type: "editdisplay",
					flag: "g",
					ableFlag: true,
				},
			],
		});
		const modImportRes = await page.request.post(`${baseUrl}/api/import`, {
			headers: {
				"Content-Type": "application/octet-stream",
				"X-Filename": "live-display.risum",
			},
			data: Buffer.from(risumBytes),
		});
		expect(modImportRes.ok()).toBe(true);
		const modImportJson = (await modImportRes.json()) as { id?: string; kind?: string };
		const moduleId = modImportJson.id;
		expect(moduleId).toBeTruthy();

		// Import two presets with distinct editdisplay regexes
		const presetARes = await page.request.post(`${baseUrl}/api/import`, {
			headers: { "Content-Type": "application/json", "X-Filename": "preset-display-a.json" },
			data: JSON.stringify(
				buildDisplayRegexPreset("Preset Display A", "/Archival response #1/g", "PRESET_A_TRANSFORMED"),
			),
		});
		expect(presetARes.ok()).toBe(true);
		const presetAId = ((await presetARes.json()) as { id?: string }).id;
		expect(presetAId).toBeTruthy();

		const presetBRes = await page.request.post(`${baseUrl}/api/import`, {
			headers: { "Content-Type": "application/json", "X-Filename": "preset-display-b.json" },
			data: JSON.stringify(
				buildDisplayRegexPreset("Preset Display B", "/Archival response #1/g", "PRESET_B_TRANSFORMED"),
			),
		});
		expect(presetBRes.ok()).toBe(true);
		const presetBId = ((await presetBRes.json()) as { id?: string }).id;
		expect(presetBId).toBeTruthy();
		if (!presetAId || !presetBId) throw new Error("Expected imported preset IDs");

		// Reload once so sidebar lists the newly imported module & presets, and open the chat
		await page.reload();
		await page.locator("#chat-list li").first().click();
		await workspace.switchTab("assets");

		// Newly imported module is enabled by default -> active chat shows MODULE_TRANSFORMED_REPLY
		await expect(page.locator("#messages-container")).toContainText("MODULE_TRANSFORMED_REPLY");
		await expect(page.locator("#regex-script-list")).toContainText("Module Display Rewrite");

		// 3. Toggle module OFF without page reload -> chat & script list must update IMMEDIATELY!
		const diagRequestsAfterModToggle: string[] = [];
		page.on("request", (req) => {
			if (req.url().includes("/cache-diagnostics")) {
				diagRequestsAfterModToggle.push(req.url());
			}
		});

		const modToggleLabel = page.getByTestId(`toggle-module-${moduleId}`).locator("..");
		await modToggleLabel.click();
		await expect(page.locator("#messages-container")).toContainText("Archival response #1");
		await expect(page.locator("#messages-container")).not.toContainText("MODULE_TRANSFORMED_REPLY");
		await expect(page.locator("#regex-script-list")).not.toContainText("Module Display Rewrite");
		expect(diagRequestsAfterModToggle.length).toBeGreaterThan(0);

		// Toggle module back ON without page reload -> chat & script list update IMMEDIATELY!
		await modToggleLabel.click();
		await expect(page.locator("#messages-container")).toContainText("MODULE_TRANSFORMED_REPLY");
		await expect(page.locator("#regex-script-list")).toContainText("Module Display Rewrite");

		// 4. Delete the module via UI without page reload -> chat reverts IMMEDIATELY!
		await page.getByTestId(`delete-module-${moduleId}`).click();
		await page.getByTestId("confirm-modal-confirm").click();
		await expect(page.locator("#messages-container")).toContainText("Archival response #1");
		await expect(page.locator("#messages-container")).not.toContainText("MODULE_TRANSFORMED_REPLY");

		// 5. Switch to Preset A without page reload -> active chat display & diagnostics refresh IMMEDIATELY!
		const diagCountBeforePreset = diagRequestsAfterModToggle.length;
		await page.locator("#preset-select").selectOption(presetAId);
		await expect(page.locator("#messages-container")).toContainText("PRESET_A_TRANSFORMED");
		await expect(page.locator("#regex-script-list")).toContainText("Preset Display A Display Regex");
		await expect.poll(() => diagRequestsAfterModToggle.length).toBeGreaterThan(diagCountBeforePreset);

		// Switch to Preset B without page reload -> active chat display switches IMMEDIATELY!
		const diagCountBeforePresetB = diagRequestsAfterModToggle.length;
		await page.locator("#preset-select").selectOption(presetBId);
		await expect(page.locator("#messages-container")).toContainText("PRESET_B_TRANSFORMED");
		await expect(page.locator("#messages-container")).not.toContainText("PRESET_A_TRANSFORMED");
		await expect(page.locator("#regex-script-list")).toContainText("Preset Display B Display Regex");
		await expect.poll(() => diagRequestsAfterModToggle.length).toBeGreaterThan(diagCountBeforePresetB);
	});
});
