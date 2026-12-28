import { expect, type Locator, type Page } from "@playwright/test";
import type { WorkspacePage } from "./WorkspacePage.ts";

export class ChatPage {
	readonly page: Page;
	readonly workspace: WorkspacePage;
	readonly messagesContainer: Locator;
	readonly messages: Locator;
	readonly welcomeState: Locator;
	readonly welcomeNewChatBtn: Locator;
	readonly welcomeImportBtn: Locator;
	readonly welcomeSettingsBtn: Locator;
	readonly composerInput: Locator;
	readonly sendBtn: Locator;
	readonly stopBtn: Locator;
	readonly streamStatus: Locator;

	constructor(page: Page, workspace: WorkspacePage) {
		this.page = page;
		this.workspace = workspace;
		this.messagesContainer = page.getByTestId("messages-container");
		this.messages = page.getByTestId("message-item");
		this.welcomeState = page.getByTestId("welcome-state");
		this.welcomeNewChatBtn = page.getByTestId("welcome-new-chat-btn");
		this.welcomeImportBtn = page.getByTestId("welcome-import-btn");
		this.welcomeSettingsBtn = page.getByTestId("welcome-settings-btn");
		this.composerInput = page.getByTestId("composer-input");
		this.sendBtn = page.getByTestId("send-btn");
		this.stopBtn = page.getByTestId("stop-btn");
		this.streamStatus = page.locator("#stream-status");
	}

	async startChatFromWelcome(): Promise<void> {
		await expect(this.welcomeNewChatBtn).toBeVisible();
		await this.welcomeNewChatBtn.click();
		await expect(this.welcomeState).toBeHidden();
		await expect(this.messages.first()).toBeVisible();
	}

	async startNewChatFromSidebar(): Promise<void> {
		await this.workspace.newChatBtn.click();
		await expect(this.welcomeState).toBeHidden();
		await expect(this.messages.first()).toBeVisible();
	}

	async waitForStreamingComplete(): Promise<void> {
		await expect(this.stopBtn).toBeHidden();
		await expect(this.sendBtn).toBeEnabled();
	}

	async sendMessageWithEnter(text: string): Promise<void> {
		await this.composerInput.fill(text);
		await this.composerInput.press("Enter");
	}

	async sendMessageWithButton(text: string): Promise<void> {
		await this.composerInput.fill(text);
		await this.sendBtn.click();
	}

	async typeMultilineAndSend(lines: string[]): Promise<void> {
		await this.composerInput.click();
		for (let i = 0; i < lines.length; i++) {
			await this.page.keyboard.type(lines[i]);
			if (i < lines.length - 1) {
				await this.page.keyboard.press("Shift+Enter");
			}
		}
		await this.page.keyboard.press("Enter");
	}

	async sendAndWait(text: string, method: "enter" | "button" = "enter"): Promise<void> {
		if (method === "enter") {
			await this.sendMessageWithEnter(text);
		} else {
			await this.sendMessageWithButton(text);
		}
		await this.waitForStreamingComplete();
	}

	async sendSlashCommand(command: string): Promise<void> {
		await this.composerInput.fill(command);
		await this.composerInput.press("Enter");
		await expect(this.composerInput).toHaveValue("");
	}

	async stopStreamingByButton(): Promise<void> {
		await expect(this.stopBtn).toBeVisible();
		await this.stopBtn.click();
		await this.waitForStreamingComplete();
	}

	async stopStreamingByEscape(): Promise<void> {
		await expect(this.stopBtn).toBeVisible();
		await this.page.keyboard.press("Escape");
		await this.waitForStreamingComplete();
	}

	messageAt(index: number): Locator {
		return this.messages.nth(index);
	}

	lastMessage(): Locator {
		return this.messages.last();
	}

	lastAssistantMessage(): Locator {
		return this.page.locator('[data-testid="message-item"].role-assistant').last();
	}

	async openInlineEdit(message: Locator): Promise<Locator> {
		await message.getByTestId("msg-edit-btn").click();
		const textarea = message.getByTestId("msg-edit-textarea");
		await expect(textarea).toBeVisible();
		return textarea;
	}

	async editMessageAndSave(
		message: Locator,
		newContent: string,
		trigger: "button" | "shortcut" = "button",
	): Promise<void> {
		const textarea = await this.openInlineEdit(message);
		await textarea.fill(newContent);
		if (trigger === "shortcut") {
			await textarea.press("Control+Enter");
		} else {
			await message.getByTestId("msg-edit-save-btn").click();
		}
		await expect(textarea).toBeHidden();
	}

	async editMessageAndCancel(
		message: Locator,
		draftContent: string,
		trigger: "button" | "escape" = "button",
	): Promise<void> {
		const textarea = await this.openInlineEdit(message);
		await textarea.fill(draftContent);
		if (trigger === "escape") {
			await textarea.press("Escape");
		} else {
			await message.getByTestId("msg-edit-cancel-btn").click();
		}
		await expect(textarea).toBeHidden();
	}

	async clickDeleteMessage(message: Locator): Promise<void> {
		await message.getByTestId("msg-delete-btn").click();
		await expect(this.workspace.confirmModal).toBeVisible();
	}

	async regenerateLastAssistant(): Promise<void> {
		const regenBtn = this.lastAssistantMessage().getByTestId("msg-regen-btn");
		await expect(regenBtn).toBeVisible();
		await regenBtn.click();
		await this.waitForStreamingComplete();
	}

	async swipePrev(message: Locator = this.lastAssistantMessage()): Promise<void> {
		await message.getByTestId("msg-swipe-prev-btn").click();
	}

	async swipeNext(message: Locator = this.lastAssistantMessage()): Promise<void> {
		await message.getByTestId("msg-swipe-next-btn").click();
	}

	swipeCounter(message: Locator = this.lastAssistantMessage()): Locator {
		return message.getByTestId("msg-swipe-count");
	}
}
