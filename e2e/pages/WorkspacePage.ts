import { expect, type Locator, type Page } from "@playwright/test";

export type SidebarTabName = "chats" | "characters" | "assets";

export class WorkspacePage {
	readonly page: Page;
	readonly topbar: Locator;
	readonly activeChatTitle: Locator;
	readonly providerSettingsPill: Locator;
	readonly providerPillName: Locator;
	readonly topbarModelName: Locator;
	readonly hudHitBadge: Locator;
	readonly toggleSidebarBtn: Locator;
	readonly toggleHudBtn: Locator;
	readonly sidebar: Locator;
	readonly cacheHud: Locator;
	readonly drawerBackdrop: Locator;
	readonly newChatBtn: Locator;
	readonly tabChats: Locator;
	readonly tabCharacters: Locator;
	readonly tabAssets: Locator;
	readonly sidebarSearch: Locator;
	readonly toastRegion: Locator;
	readonly toastItems: Locator;
	readonly confirmModal: Locator;
	readonly confirmModalCancelBtn: Locator;
	readonly confirmModalConfirmBtn: Locator;
	readonly errorBanner: Locator;
	readonly errorBannerMessage: Locator;
	readonly errorRetryBtn: Locator;
	readonly errorSettingsBtn: Locator;
	readonly errorDismissBtn: Locator;

	constructor(page: Page) {
		this.page = page;
		this.topbar = page.locator("header.topbar");
		this.activeChatTitle = page.getByTestId("active-chat-title");
		this.providerSettingsPill = page.getByTestId("settings-btn");
		this.providerPillName = page.locator("#hud-provider-pill");
		this.topbarModelName = page.locator("#topbar-model-name");
		this.hudHitBadge = page.getByTestId("hud-hit-badge");
		this.toggleSidebarBtn = page.getByTestId("toggle-sidebar-btn");
		this.toggleHudBtn = page.getByTestId("toggle-hud-btn");
		this.sidebar = page.getByTestId("sidebar");
		this.cacheHud = page.getByTestId("cache-hud");
		this.drawerBackdrop = page.getByTestId("drawer-backdrop");
		this.newChatBtn = page.getByTestId("new-chat-btn");
		this.tabChats = page.getByTestId("sidebar-tab-chats");
		this.tabCharacters = page.getByTestId("sidebar-tab-characters");
		this.tabAssets = page.getByTestId("sidebar-tab-assets");
		this.sidebarSearch = page.getByTestId("sidebar-search");
		this.toastRegion = page.getByTestId("toast-region");
		this.toastItems = page.getByTestId("toast-item");
		this.confirmModal = page.getByTestId("confirm-modal");
		this.confirmModalCancelBtn = page.getByTestId("confirm-modal-cancel");
		this.confirmModalConfirmBtn = page.getByTestId("confirm-modal-confirm");
		this.errorBanner = page.getByTestId("error-banner");
		this.errorBannerMessage = page.locator("#error-banner-message");
		this.errorRetryBtn = page.getByTestId("error-retry-btn");
		this.errorSettingsBtn = page.getByTestId("error-settings-btn");
		this.errorDismissBtn = page.getByTestId("error-dismiss-btn");
	}

	async goto(baseUrl: string): Promise<void> {
		await this.page.goto(baseUrl, { waitUntil: "domcontentloaded" });
		await expect(this.topbar).toBeVisible();
		await expect(this.page.getByTestId("messages-container")).toBeVisible();
	}

	async switchTab(tab: SidebarTabName): Promise<void> {
		const map: Record<SidebarTabName, Locator> = {
			chats: this.tabChats,
			characters: this.tabCharacters,
			assets: this.tabAssets,
		};
		await map[tab].click();
		await expect(map[tab]).toHaveAttribute("aria-selected", "true");
	}

	async filterLibrary(query: string): Promise<void> {
		await this.sidebarSearch.fill(query);
	}

	async clearLibraryFilter(): Promise<void> {
		await this.sidebarSearch.fill("");
	}

	async toggleSidebar(): Promise<void> {
		await this.toggleSidebarBtn.click();
	}

	async toggleHud(): Promise<void> {
		await this.toggleHudBtn.click();
	}

	async clickBackdrop(): Promise<void> {
		await this.drawerBackdrop.click({ position: { x: 360, y: 400 }, force: true });
	}

	async expectToastContaining(text: string | RegExp): Promise<void> {
		await expect(this.toastItems.filter({ hasText: text }).first()).toBeVisible();
	}

	async confirmModalAccept(): Promise<void> {
		await expect(this.confirmModal).toBeVisible();
		await this.confirmModalConfirmBtn.click();
		await expect(this.confirmModal).toBeHidden();
	}

	async confirmModalCancel(): Promise<void> {
		await expect(this.confirmModal).toBeVisible();
		await this.confirmModalCancelBtn.click();
		await expect(this.confirmModal).toBeHidden();
	}

	async retryError(): Promise<void> {
		await expect(this.errorRetryBtn).toBeVisible();
		await this.errorRetryBtn.click();
	}

	async openSettingsFromError(): Promise<void> {
		await expect(this.errorSettingsBtn).toBeVisible();
		await this.errorSettingsBtn.click();
	}

	async dismissError(): Promise<void> {
		await expect(this.errorBanner).toBeVisible();
		await this.errorDismissBtn.click();
		await expect(this.errorBanner).toBeHidden();
	}
}
