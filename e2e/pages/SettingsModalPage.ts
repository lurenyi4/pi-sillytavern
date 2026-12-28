import { expect, type Locator, type Page } from "@playwright/test";
import type { WorkspacePage } from "./WorkspacePage.ts";

export type ProviderOption = "faux" | "gemini" | "deepseek";

export class SettingsModalPage {
	readonly page: Page;
	readonly workspace: WorkspacePage;
	readonly modal: Locator;
	readonly closeBtn: Locator;
	readonly cancelBtn: Locator;
	readonly providerSelect: Locator;
	readonly modelInput: Locator;
	readonly modelPresets: Locator;
	readonly apiKeyField: Locator;
	readonly apiKeyInput: Locator;
	readonly keyStatusBadge: Locator;
	readonly clearKeyBtn: Locator;
	readonly baseUrlField: Locator;
	readonly baseUrlInput: Locator;
	readonly geminiExplicitField: Locator;
	readonly geminiExplicitCheckbox: Locator;
	readonly testBtn: Locator;
	readonly testResult: Locator;
	readonly saveBtn: Locator;

	constructor(page: Page, workspace: WorkspacePage) {
		this.page = page;
		this.workspace = workspace;
		this.modal = page.getByTestId("settings-modal");
		this.closeBtn = page.locator("#close-settings-btn");
		this.cancelBtn = page.locator("#cancel-settings-btn");
		this.providerSelect = page.getByTestId("setting-provider");
		this.modelInput = page.getByTestId("setting-model");
		this.modelPresets = page.getByTestId("model-presets");
		this.apiKeyField = page.locator("#field-api-key");
		this.apiKeyInput = page.getByTestId("setting-api-key");
		this.keyStatusBadge = page.getByTestId("setting-key-status");
		this.clearKeyBtn = page.getByTestId("settings-clear-key-btn");
		this.baseUrlField = page.locator("#field-base-url");
		this.baseUrlInput = page.getByTestId("setting-base-url");
		this.geminiExplicitField = page.locator("#field-gemini-explicit");
		this.geminiExplicitCheckbox = page.getByTestId("setting-gemini-explicit");
		this.testBtn = page.getByTestId("settings-test-btn");
		this.testResult = page.getByTestId("settings-test-result");
		this.saveBtn = page.getByTestId("settings-save-btn");
	}

	async open(): Promise<void> {
		await this.workspace.providerSettingsPill.click();
		await expect(this.modal).toBeVisible();
	}

	async close(): Promise<void> {
		await this.closeBtn.click();
		await expect(this.modal).toBeHidden();
	}

	async selectProvider(provider: ProviderOption): Promise<void> {
		await this.providerSelect.selectOption(provider);
	}

	async selectModelPresetChip(modelName: string): Promise<void> {
		await this.modelPresets.getByRole("button", { name: modelName, exact: true }).click();
		await expect(this.modelInput).toHaveValue(modelName);
	}

	async expectFieldVisibilityFor(provider: ProviderOption): Promise<void> {
		if (provider === "faux") {
			await expect(this.apiKeyField).toBeHidden();
			await expect(this.baseUrlField).toBeHidden();
			await expect(this.geminiExplicitField).toBeHidden();
		} else if (provider === "gemini") {
			await expect(this.apiKeyField).toBeVisible();
			await expect(this.baseUrlField).toBeHidden();
			await expect(this.geminiExplicitField).toBeVisible();
		} else {
			await expect(this.apiKeyField).toBeVisible();
			await expect(this.baseUrlField).toBeVisible();
			await expect(this.geminiExplicitField).toBeHidden();
		}
	}

	async fillApiKey(key: string): Promise<void> {
		await this.apiKeyInput.fill(key);
	}

	async clearSavedKey(): Promise<void> {
		await expect(this.clearKeyBtn).toBeVisible();
		await this.clearKeyBtn.click();
	}

	async testConnection(): Promise<void> {
		await this.testBtn.click();
		await expect(this.testResult).toBeVisible();
	}

	async save(): Promise<void> {
		await this.saveBtn.click();
		await expect(this.modal).toBeHidden();
	}
}
