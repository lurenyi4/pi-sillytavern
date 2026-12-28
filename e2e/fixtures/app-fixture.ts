import type { FauxResponseStep } from "@pi-sillytavern/ai-bridge";
import { test as base, expect } from "@playwright/test";
import { type IsolatedServerHandle, startIsolatedServer } from "../helpers/server.ts";
import { AssetsPanelPage } from "../pages/AssetsPanelPage.ts";
import { CacheHudPage } from "../pages/CacheHudPage.ts";
import { ChatPage } from "../pages/ChatPage.ts";
import { SettingsModalPage } from "../pages/SettingsModalPage.ts";
import { WorkspacePage } from "../pages/WorkspacePage.ts";

export interface AppFixtures {
	serverResponses: FauxResponseStep[] | undefined;
	appServer: IsolatedServerHandle;
	workspace: WorkspacePage;
	chatPage: ChatPage;
	settingsModal: SettingsModalPage;
	assetsPanel: AssetsPanelPage;
	cacheHud: CacheHudPage;
}

export const test = base.extend<AppFixtures>({
	serverResponses: [undefined, { option: true }],

	appServer: async ({ serverResponses }, use) => {
		const handle = await startIsolatedServer({ responses: serverResponses });
		try {
			await use(handle);
		} finally {
			await handle.cleanup();
		}
	},

	workspace: async ({ page, appServer }, use) => {
		const workspace = new WorkspacePage(page);
		await workspace.goto(appServer.baseUrl);
		await use(workspace);
	},

	chatPage: async ({ page, workspace }, use) => {
		await use(new ChatPage(page, workspace));
	},

	settingsModal: async ({ page, workspace }, use) => {
		await use(new SettingsModalPage(page, workspace));
	},

	assetsPanel: async ({ page, workspace }, use) => {
		await use(new AssetsPanelPage(page, workspace));
	},

	cacheHud: async ({ page, workspace: _workspace }, use) => {
		await use(new CacheHudPage(page));
	},
});

export { expect };
