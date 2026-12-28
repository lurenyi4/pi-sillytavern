import { expect, test } from "../fixtures/app-fixture.ts";

test.describe("Inline message editing, Regenerate/Swipes, and Confirm-protected deletion", () => {
	test("supports inline multi-line edit (Save, Ctrl+Enter, Cancel, Escape) with zero native dialogs", async ({
		page,
		chatPage,
	}) => {
		const nativeDialogs: string[] = [];
		page.on("dialog", async (dialog) => {
			nativeDialogs.push(`${dialog.type()}: ${dialog.message()}`);
			await dialog.dismiss();
		});

		await chatPage.startChatFromWelcome();
		await chatPage.sendAndWait("Initial user prompt");

		const targetMsg = chatPage.lastAssistantMessage();
		await expect(targetMsg).toContainText("Archival response #1");

		// 1. Inline edit + Save button with multi-line content
		await chatPage.editMessageAndSave(targetMsg, "Edited line one\nEdited line two", "button");
		await expect(targetMsg).toContainText("Edited line one");
		await expect(targetMsg).toContainText("Edited line two");

		// 2. Inline edit + Cancel button preserves saved content
		await chatPage.editMessageAndCancel(targetMsg, "Discarded draft via button", "button");
		await expect(targetMsg).toContainText("Edited line one");
		await expect(targetMsg).not.toContainText("Discarded draft via button");

		// 3. Inline edit + Escape key preserves saved content
		await chatPage.editMessageAndCancel(targetMsg, "Discarded draft via Escape", "escape");
		await expect(targetMsg).toContainText("Edited line one");
		await expect(targetMsg).not.toContainText("Discarded draft via Escape");

		// 4. Inline edit + Ctrl+Enter shortcut saves content
		await chatPage.editMessageAndSave(targetMsg, "Saved via keyboard shortcut", "shortcut");
		await expect(targetMsg).toContainText("Saved via keyboard shortcut");

		expect(nativeDialogs).toEqual([]);
	});

	test("regenerates a new swipe and navigates with Swipe Prev / Next", async ({ chatPage }) => {
		await chatPage.startChatFromWelcome();
		await chatPage.sendAndWait("Give me a response to swipe");

		await expect(chatPage.lastAssistantMessage()).toContainText("Archival response #1");

		// Regenerate creates swipe 2/2
		await chatPage.regenerateLastAssistant();
		await expect(chatPage.swipeCounter()).toHaveText("2/2");
		await expect(chatPage.lastAssistantMessage()).toContainText("Archival response #2");

		// Swipe Prev -> 1/2
		await chatPage.swipePrev();
		await expect(chatPage.swipeCounter()).toHaveText("1/2");
		await expect(chatPage.lastAssistantMessage()).toContainText("Archival response #1");

		// Swipe Next -> 2/2
		await chatPage.swipeNext();
		await expect(chatPage.swipeCounter()).toHaveText("2/2");
		await expect(chatPage.lastAssistantMessage()).toContainText("Archival response #2");
	});

	test("protects message deletion with custom confirm modal (Cancel preserves, Confirm deletes)", async ({
		page,
		workspace,
		chatPage,
	}) => {
		const nativeDialogs: string[] = [];
		page.on("dialog", async (dialog) => {
			nativeDialogs.push(dialog.type());
			await dialog.dismiss();
		});

		await chatPage.startChatFromWelcome();
		await chatPage.sendAndWait("Message to test deletion");

		const countBefore = await chatPage.messages.count();
		const target = chatPage.lastAssistantMessage();

		// Cancel preserves the message
		await chatPage.clickDeleteMessage(target);
		await workspace.confirmModalCancel();
		await expect(chatPage.messages).toHaveCount(countBefore);
		await expect(target).toContainText("Archival response #1");

		// Confirm removes the message
		await chatPage.clickDeleteMessage(target);
		await workspace.confirmModalAccept();
		await expect(chatPage.messages).toHaveCount(countBefore - 1);

		expect(nativeDialogs).toEqual([]);
	});
});
