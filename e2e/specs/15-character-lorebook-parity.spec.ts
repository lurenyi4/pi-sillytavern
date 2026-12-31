import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FauxResponseStep } from "@pi-sillytavern/ai-bridge";
import { expect, test } from "../fixtures/app-fixture.ts";

const parityResponses: FauxResponseStep[] = [
	(req) => {
		const hasUpdatedLore = req.compiledPrompt.fullCanonical.includes("MOONSTONE_EDITED_IN_UI");
		return {
			content: hasUpdatedLore ? "LORE_INJECTED:YES" : "LORE_INJECTED:NO",
		};
	},
	(req) => {
		const hasUpdatedLore = req.compiledPrompt.fullCanonical.includes("MOONSTONE_EDITED_IN_UI");
		return {
			content: hasUpdatedLore ? "LORE_LEAKED:YES" : "LORE_LEAKED:NO",
		};
	},
];

test.describe("Character-Bound Lorebook & SillyTavern UI Parity", () => {
	test.use({
		serverResponses: parityResponses,
	});

	test("adopts embedded character_book on import, edits in UI, swipes alternate_greetings, and enforces strict cross-character isolation", async ({
		page,
		workspace,
		chatPage,
	}) => {
		const tmpDir = mkdtempSync(join(tmpdir(), "pi-st-e2e-lore-"));
		try {
			const elaraCardPath = join(tmpDir, "elara.json");
			writeFileSync(
				elaraCardPath,
				JSON.stringify(
					{
						spec: "chara_card_v3",
						spec_version: "3.0",
						data: {
							name: "Elara",
							description: "Elara is an arcane scholar.",
							personality: "Thoughtful and precise.",
							scenario: "The Crystal Observatory.",
							first_mes: "Welcome to the Observatory, traveler.",
							alternate_greetings: [
								"Ah, you arrived just in time for the eclipse!",
								"The moonstone hums softly as you step inside.",
							],
							post_history_instructions: "Keep responses vivid and concise.",
							creator_notes: "E2E parity character card.",
							character_book: {
								name: "Elara Arcane Grimoire",
								entries: [
									{
										id: 1,
										comment: "Moonstone Secret",
										keys: ["moonstone"],
										content: "MOONSTONE_ORIGINAL_CONTENT",
										enabled: true,
										constant: false,
										insertion_order: 100,
										position: "at_depth",
										depth: 1,
										role: "system",
									},
								],
							},
						},
					},
					null,
					2,
				),
				"utf8",
			);

			const brentCardPath = join(tmpDir, "brent.json");
			writeFileSync(
				brentCardPath,
				JSON.stringify(
					{
						spec: "chara_card_v3",
						spec_version: "3.0",
						data: {
							name: "Brent",
							description: "Brent is a village blacksmith.",
							first_mes: "Need a blade forged?",
						},
					},
					null,
					2,
				),
				"utf8",
			);

			// 1. Import Elara via file input and verify toast announces adopted lorebook
			await page.getByTestId("import-file-input").setInputFiles(elaraCardPath);
			await expect(page.getByTestId("toast-region")).toContainText("Elara Arcane Grimoire", { timeout: 10_000 });

			// 2. Check Assets -> Lorebooks panel for scope badge & highlight
			await workspace.switchTab("assets");
			const loreList = page.getByTestId("lorebook-list");
			await expect(loreList).toContainText("Elara Arcane Grimoire");
			await expect(loreList).toContainText("Bound: Elara");

			// Capture screenshot of Lorebooks panel with character-bound badge
			await loreList.scrollIntoViewIfNeeded();
			await page.screenshot({ path: "/tmp/lorebooks-panel.png", fullPage: false });

			// 3. Create a new Global lorebook via + New Lorebook button
			await page.getByTestId("new-lorebook-btn").click();
			await expect(page.getByTestId("lorebook-editor-modal")).toBeVisible();
			await page.getByTestId("lore-edit-name").fill("Shared Realm Atlas");
			await page.getByTestId("lore-add-entry-btn").click();
			await page.getByTestId("lore-entry-comment-0").fill("Realm Overview");
			await page.getByTestId("lore-entry-keys-0").fill("realm");
			await page.getByTestId("lore-entry-content-0").fill("The realm spans three floating continents.");
			await page.getByTestId("save-lorebook-editor-btn").click();
			await expect(page.getByTestId("lorebook-editor-modal")).toBeHidden();
			await expect(loreList).toContainText("Shared Realm Atlas");
			await expect(loreList).toContainText("Global");

			// 4. Switch to Characters tab -> verify bound lorebook icon button opens Lorebook Editor directly
			await workspace.switchTab("characters");
			const elaraLoreBtn = page.locator('[data-testid^="char-lorebook-btn-"]').first();
			await expect(elaraLoreBtn).toBeVisible();
			await elaraLoreBtn.click();

			await expect(page.getByTestId("lorebook-editor-modal")).toBeVisible();
			await expect(page.getByTestId("lore-edit-name")).toHaveValue("Elara Arcane Grimoire");
			await expect(page.getByTestId("lore-edit-scope")).toHaveValue("character");
			await expect(page.getByTestId("lore-entry-comment-0")).toHaveValue("Moonstone Secret");
			await expect(page.getByTestId("lore-entry-position-0")).toHaveValue("at_depth");

			// Capture screenshot of expanded Lorebook Editor modal
			await page.screenshot({ path: "/tmp/lorebook-editor.png", fullPage: false });

			// Edit entry content and save
			await page.getByTestId("lore-entry-content-0").fill("MOONSTONE_EDITED_IN_UI");
			await page.getByTestId("save-lorebook-editor-btn").click();
			await expect(page.getByTestId("lorebook-editor-modal")).toBeHidden();

			// 5. Open Elara in Character Editor -> verify Primary Lorebook, Alternate Greetings, Post-History, Creator Notes
			const elaraItem = page.locator('[data-testid^="character-item-"]', { hasText: "Elara" });
			await elaraItem.locator('[data-testid^="edit-character-"]').click();
			await expect(page.getByTestId("character-editor-modal")).toBeVisible();
			await expect(page.getByTestId("char-edit-post-history")).toHaveValue("Keep responses vivid and concise.");
			await expect(page.getByTestId("char-edit-creator-notes")).toHaveValue("E2E parity character card.");
			await expect(page.getByTestId("char-edit-alt-greeting-0")).toHaveValue(
				"Ah, you arrived just in time for the eclipse!",
			);
			await expect(page.getByTestId("char-edit-open-lorebook-btn")).toBeEnabled();

			// Capture screenshot of Character Editor modal (scrolled to show lorebook bindings & alternate greetings)
			await page.getByTestId("char-edit-primary-lorebook").scrollIntoViewIfNeeded();
			await page.screenshot({ path: "/tmp/character-editor.png", fullPage: false });
			await page.locator("#close-character-editor-btn").click();
			await expect(page.getByTestId("character-editor-modal")).toBeHidden();

			// 6. Start a chat with Elara -> verify alternate greetings swipe controls work
			await elaraItem.getByRole("button", { name: /Start new chat with Elara/i }).click();
			const firstMsg = chatPage.messages.first();
			await expect(firstMsg).toContainText("Welcome to the Observatory, traveler.");
			await expect(firstMsg).toContainText("1/3");
			await firstMsg.getByRole("button", { name: "Next swipe" }).click();
			await expect(firstMsg).toContainText("Ah, you arrived just in time for the eclipse!");
			await expect(firstMsg).toContainText("2/3");

			// 7. Send trigger keyword "moonstone" -> verify edited character-bound lorebook WAS injected
			await chatPage.sendAndWait("Tell me about the moonstone.");
			await expect(chatPage.messages.last()).toContainText("LORE_INJECTED:YES");

			// 8. Import Brent, start chat, send "moonstone" -> verify Elara's bound lorebook did NOT leak
			await page.getByTestId("import-file-input").setInputFiles(brentCardPath);
			await expect(page.getByTestId("toast-region")).toContainText("Brent", { timeout: 10_000 });
			await workspace.switchTab("characters");
			const brentItem = page.locator('[data-testid^="character-item-"]', { hasText: "Brent" });
			await brentItem.getByRole("button", { name: /Start new chat with Brent/i }).click();
			await expect(chatPage.messages.first()).toContainText("Need a blade forged?");
			await chatPage.sendAndWait("Tell me about the moonstone.");
			await expect(chatPage.messages.last()).toContainText("LORE_LEAKED:NO");
		} finally {
			rmSync(tmpDir, { recursive: true, force: true });
		}
	});
});
