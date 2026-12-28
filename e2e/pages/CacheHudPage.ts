import { expect, type Locator, type Page } from "@playwright/test";

export class CacheHudPage {
	readonly page: Page;
	readonly container: Locator;
	readonly hitRate: Locator;
	readonly hitBadge: Locator;
	readonly cachedTokens: Locator;
	readonly provider: Locator;
	readonly model: Locator;
	readonly prefixHash: Locator;
	readonly prefixStable: Locator;
	readonly tier0Tokens: Locator;
	readonly tier1Tokens: Locator;
	readonly tier2Tokens: Locator;
	readonly warnings: Locator;
	readonly historyItems: Locator;

	constructor(page: Page) {
		this.page = page;
		this.container = page.getByTestId("cache-hud");
		this.hitRate = page.locator("#hud-hit-rate");
		this.hitBadge = page.getByTestId("hud-hit-badge");
		this.cachedTokens = page.locator("#hud-cached-tokens");
		this.provider = page.locator("#hud-provider");
		this.model = page.locator("#hud-model");
		this.prefixHash = page.locator("#hud-prefix-hash");
		this.prefixStable = page.locator("#hud-prefix-stable");
		this.tier0Tokens = page.locator("#tier0-tokens");
		this.tier1Tokens = page.locator("#tier1-tokens");
		this.tier2Tokens = page.locator("#tier2-tokens");
		this.warnings = page.locator("#hud-warnings");
		this.historyItems = page.locator("#hud-history .history-item");
	}

	async expectVisible(): Promise<void> {
		await expect(this.container).toBeVisible();
		await expect(this.container).not.toHaveClass(/collapsed/);
	}

	async expectCollapsed(): Promise<void> {
		await expect(this.container).toHaveClass(/collapsed/);
	}

	async expectProviderAndModel(provider: string, model: string): Promise<void> {
		await expect(this.provider).toHaveText(provider);
		await expect(this.model).toHaveText(model);
	}

	async getHitRatePercent(): Promise<number> {
		const raw = (await this.hitRate.textContent()) ?? "";
		const parsed = Number.parseInt(raw.replace("%", "").trim(), 10);
		return Number.isNaN(parsed) ? -1 : parsed;
	}

	async getTierTokens(): Promise<{ tier0: number; tier1: number; tier2: number }> {
		const [t0, t1, t2] = await Promise.all([
			this.tier0Tokens.textContent(),
			this.tier1Tokens.textContent(),
			this.tier2Tokens.textContent(),
		]);
		return {
			tier0: Number.parseInt((t0 ?? "0").trim(), 10) || 0,
			tier1: Number.parseInt((t1 ?? "0").trim(), 10) || 0,
			tier2: Number.parseInt((t2 ?? "0").trim(), 10) || 0,
		};
	}
}
