import type { FauxResponseStep } from "@pi-sillytavern/ai-bridge";
import { expect, test } from "../fixtures/app-fixture.ts";
import { fixtureAssetPath } from "../helpers/server.ts";

const magicTokenResponses: FauxResponseStep[] = [
	(_req, idx) => ({
		content: `Response #${idx + 1} with MAGIC_TOKEN payload.`,
	}),
];

test.describe("Persisted fixture imports, runtime regex/lorebook toggles & confirm-protected asset deletion", () => {
	test.use({
		serverResponses: magicTokenResponses,
	});

	test("imports character, preset, lorebook & RisuAI module, verifies runtime toggles, and deletes assets cleanly", async ({
		appServer,
		workspace,
		chatPage,
		assetsPanel,
	}) => {
		// 1. Import all 4 persisted fixture assets
		await assetsPanel.importFiles([
			fixtureAssetPath("aria-v3-card.json"),
			fixtureAssetPath("minimal-preset.json"),
			fixtureAssetPath("nebula-lorebook.json"),
			fixtureAssetPath("regex-trigger-module.json"),
		]);

		await workspace.expectToastContaining(/Imported/i);

		// 2. Verify Characters tab & search filter
		await workspace.switchTab("characters");
		await expect(assetsPanel.characterRowByName("Aria Starweaver")).toBeVisible();

		await workspace.filterLibrary("Starweaver");
		await expect(assetsPanel.characterRowByName("Aria Starweaver")).toBeVisible();

		await workspace.filterLibrary("NonexistentFilterQuery");
		await expect(assetsPanel.characterRowByName("Aria Starweaver")).toHaveCount(0);
		await workspace.clearLibraryFilter();

		// 3. Verify Assets tab displays preset, lorebook, and module
		await workspace.switchTab("assets");
		await expect(assetsPanel.presetRowByName("Minimal E2E Preset")).toBeVisible();
		await expect(assetsPanel.lorebookRowByName("nebula-lorebook")).toBeVisible();
		await expect(assetsPanel.moduleRowByName("Starlight Script Module")).toBeVisible();

		// Select imported preset
		await assetsPanel.selectActivePresetByLabel("Minimal E2E Preset");

		// 4. Start chat with imported character Aria Starweaver
		await assetsPanel.startChatWithCharacter("Aria Starweaver");
		await expect(chatPage.messages.first()).toContainText("Welcome aboard the Observatory");

		// Turn 1: module & lorebook ENABLED -> editdisplay regex transforms MAGIC_TOKEN and lorebooks inject
		await chatPage.sendAndWait("Chart a course through the nebula.");
		await expect(chatPage.lastAssistantMessage()).toContainText("TRANSFORMED_STARLIGHT");
		await expect(chatPage.lastAssistantMessage()).not.toContainText("MAGIC_TOKEN");

		expect(appServer.fauxProvider.recordedRequests.length).toBeGreaterThanOrEqual(1);
		const turn1Prompt = appServer.fauxProvider.recordedRequests[0].compiledPrompt.fullCanonical;
		expect(turn1Prompt).toContain("MODULE_LINKED_LORE_MARKER");
		expect(turn1Prompt).toContain("NEBULA_ALWAYS_ACTIVE_LORE");
		expect(turn1Prompt).toContain("NEBULA_KEYWORD_LORE_MARKER");

		// Verify input trigger script executed and set module_trigger_ran=yes
		await chatPage.sendSlashCommand("/echo Trigger={{getvar::module_trigger_ran}}");
		await expect(chatPage.lastMessage()).toContainText("Trigger=yes");

		// 5. Toggle module & standalone lorebook OFF in Assets tab
		await assetsPanel.setModuleEnabled("Starlight Script Module", false);
		await assetsPanel.setLorebookEnabled("nebula-lorebook", false);

		// Turn 2: module & lorebook DISABLED -> regex stops transforming & lorebooks are excluded
		await chatPage.sendAndWait("Scan the nebula again.");
		await expect(chatPage.lastAssistantMessage()).toContainText("MAGIC_TOKEN");
		await expect(chatPage.lastAssistantMessage()).not.toContainText("TRANSFORMED_STARLIGHT");

		const turn2Prompt = appServer.fauxProvider.recordedRequests[1].compiledPrompt.fullCanonical;
		expect(turn2Prompt).not.toContain("MODULE_LINKED_LORE_MARKER");
		expect(turn2Prompt).not.toContain("NEBULA_ALWAYS_ACTIVE_LORE");
		expect(turn2Prompt).not.toContain("NEBULA_KEYWORD_LORE_MARKER");

		// 6. Confirm-protected deletion of module, lorebook, preset, and character
		await assetsPanel.deleteModule("Starlight Script Module");
		await expect(assetsPanel.moduleRowByName("Starlight Script Module")).toHaveCount(0);

		await assetsPanel.deleteLorebook("nebula-lorebook");
		await expect(assetsPanel.lorebookRowByName("nebula-lorebook")).toHaveCount(0);

		await assetsPanel.deletePreset("Minimal E2E Preset");
		await expect(assetsPanel.presetRowByName("Minimal E2E Preset")).toHaveCount(0);

		// Deleting character cleans up orphaned chats and returns to Welcome state
		await assetsPanel.deleteCharacter("Aria Starweaver");
		await expect(assetsPanel.characterRowByName("Aria Starweaver")).toHaveCount(0);
		await expect(chatPage.welcomeState).toBeVisible();

		await workspace.switchTab("chats");
		await expect(assetsPanel.chatList.locator("li.item-row")).toHaveCount(0);
	});
});
