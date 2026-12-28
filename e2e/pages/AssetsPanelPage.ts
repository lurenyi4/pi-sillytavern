import { expect, type Locator, type Page } from "@playwright/test";
import type { WorkspacePage } from "./WorkspacePage.ts";

export class AssetsPanelPage {
	readonly page: Page;
	readonly workspace: WorkspacePage;
	readonly importFileInput: Locator;
	readonly importBrowseBtn: Locator;
	readonly chatList: Locator;
	readonly characterList: Locator;
	readonly presetSelect: Locator;
	readonly presetList: Locator;
	readonly lorebookList: Locator;
	readonly moduleList: Locator;

	constructor(page: Page, workspace: WorkspacePage) {
		this.page = page;
		this.workspace = workspace;
		this.importFileInput = page.getByTestId("import-file-input");
		this.importBrowseBtn = page.getByTestId("import-browse-btn");
		this.chatList = page.getByTestId("chat-list");
		this.characterList = page.getByTestId("character-list");
		this.presetSelect = page.getByTestId("preset-select");
		this.presetList = page.getByTestId("preset-list");
		this.lorebookList = page.getByTestId("lorebook-list");
		this.moduleList = page.getByTestId("module-list");
	}

	async importFiles(filePaths: string | string[]): Promise<void> {
		await this.importFileInput.setInputFiles(filePaths);
	}

	characterRowByName(name: string): Locator {
		return this.characterList.locator("li.item-row", { hasText: name });
	}

	async startChatWithCharacter(name: string): Promise<void> {
		await this.workspace.switchTab("characters");
		const row = this.characterRowByName(name);
		await expect(row).toBeVisible();
		await row.getByRole("button", { name: `Start new chat with ${name}` }).click();
	}

	async deleteCharacter(name: string): Promise<void> {
		await this.workspace.switchTab("characters");
		const row = this.characterRowByName(name);
		await expect(row).toBeVisible();
		await row.getByRole("button", { name: `Delete character ${name}` }).click();
		await this.workspace.confirmModalAccept();
	}

	presetRowByName(name: string): Locator {
		return this.presetList.locator("li.item-row", { hasText: name });
	}

	async selectActivePresetByLabel(name: string): Promise<void> {
		await this.workspace.switchTab("assets");
		await this.presetSelect.selectOption({ label: name });
	}

	async deletePreset(name: string): Promise<void> {
		await this.workspace.switchTab("assets");
		const row = this.presetRowByName(name);
		await expect(row).toBeVisible();
		await row.getByRole("button", { name: `Delete preset ${name}` }).click();
		await this.workspace.confirmModalAccept();
	}

	lorebookRowByName(name: string): Locator {
		return this.lorebookList.locator("li.item-row", { hasText: name });
	}

	async setLorebookEnabled(name: string, enabled: boolean): Promise<void> {
		await this.workspace.switchTab("assets");
		const row = this.lorebookRowByName(name);
		await expect(row).toBeVisible();
		const checkbox = row.getByRole("checkbox", { name: `Toggle lorebook ${name}` });
		if ((await checkbox.isChecked()) !== enabled) {
			await checkbox.click({ force: true });
		}
		if (enabled) {
			await expect(checkbox).toBeChecked();
		} else {
			await expect(checkbox).not.toBeChecked();
		}
	}

	async deleteLorebook(name: string): Promise<void> {
		await this.workspace.switchTab("assets");
		const row = this.lorebookRowByName(name);
		await expect(row).toBeVisible();
		await row.getByRole("button", { name: `Delete lorebook ${name}` }).click();
		await this.workspace.confirmModalAccept();
	}

	moduleRowByName(name: string): Locator {
		return this.moduleList.locator("li.item-row", { hasText: name });
	}

	async setModuleEnabled(name: string, enabled: boolean): Promise<void> {
		await this.workspace.switchTab("assets");
		const row = this.moduleRowByName(name);
		await expect(row).toBeVisible();
		const checkbox = row.getByRole("checkbox", { name: `Toggle module ${name}` });
		if ((await checkbox.isChecked()) !== enabled) {
			await checkbox.click({ force: true });
		}
		if (enabled) {
			await expect(checkbox).toBeChecked();
		} else {
			await expect(checkbox).not.toBeChecked();
		}
	}

	async deleteModule(name: string): Promise<void> {
		await this.workspace.switchTab("assets");
		const row = this.moduleRowByName(name);
		await expect(row).toBeVisible();
		await row.getByRole("button", { name: `Delete module ${name}` }).click();
		await this.workspace.confirmModalAccept();
	}
}
