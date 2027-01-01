import { expect, test } from "../fixtures/app-fixture.ts";

test.describe("Collapsible #script-ui-dock in #chat-pane", () => {
	test("renders UI-bearing script panels in #chat-pane across tabs & collapsed sidebar, measures height accurately, preserves state on toggle, and hides dock for headless scripts", async ({
		page,
		appServer,
	}) => {
		const { baseUrl } = appServer;
		const pageErrors: string[] = [];
		page.on("pageerror", (err) => pageErrors.push(err.message));

		// 1. Import a character with a 260px-tall Tavern Helper UI script
		const uiCard = {
			spec: "chara_card_v3",
			spec_version: "3.0",
			data: {
				name: "Dock HUD Character",
				description: "Character with an interactive 260px HUD panel.",
				first_mes: "Welcome to the command bridge.",
				extensions: {
					tavern_helper: [
						[
							"scripts",
							[
								{
									type: "script",
									id: "dock-hud-script",
									name: "Bridge Status HUD",
									content: `
										window.__hudClickCount = 0;
										const root = document.getElementById("extensions_settings");
										root.innerHTML =
											'<div id="hud-box" style="height:260px;padding:12px;box-sizing:border-box;background:#161b26;color:#f1f5f9;border-radius:8px;display:flex;flex-direction:column;justify-content:space-between;">' +
												'<div><strong>Bridge Status HUD</strong><div id="hud-counter">Clicks: 0</div></div>' +
												'<button id="hud-inc-btn" type="button" style="align-self:flex-start;padding:6px 12px;background:#6366f1;color:#fff;border:0;border-radius:6px;cursor:pointer;">Increment</button>' +
											'</div>';
										document.getElementById("hud-inc-btn").addEventListener("click", () => {
											window.__hudClickCount += 1;
											document.getElementById("hud-counter").textContent = "Clicks: " + window.__hudClickCount;
										});
									`,
									enabled: true,
								},
							],
						],
					],
				},
			},
		};

		const uiImportRes = await page.request.post(`${baseUrl}/api/import`, {
			headers: {
				"content-type": "application/json",
				"x-filename": encodeURIComponent("dock-hud.json"),
			},
			data: Buffer.from(JSON.stringify(uiCard), "utf-8"),
		});
		expect(uiImportRes.status()).toBe(201);
		const uiChar = (await uiImportRes.json()) as { id: string };

		const uiChatRes = await page.request.post(`${baseUrl}/api/chats`, {
			data: { characterId: uiChar.id, title: "HUD Dock Chat" },
		});
		expect(uiChatRes.status()).toBe(201);

		// 2. Import a second character with ONLY a headless script (no UI)
		const headlessCard = {
			spec: "chara_card_v3",
			spec_version: "3.0",
			data: {
				name: "Headless Script Character",
				description: "Character with only a background headless script.",
				first_mes: "Background systems online.",
				extensions: {
					tavern_helper: [
						[
							"scripts",
							[
								{
									type: "script",
									id: "headless-bg-script",
									name: "Background Tracker",
									content: `(async () => { await TavernHelper.insertOrAssignVariables({ headless_ran: true }, { type: "chat" }); })();`,
									enabled: true,
								},
							],
						],
					],
				},
			},
		};

		const headlessImportRes = await page.request.post(`${baseUrl}/api/import`, {
			headers: {
				"content-type": "application/json",
				"x-filename": encodeURIComponent("headless.json"),
			},
			data: Buffer.from(JSON.stringify(headlessCard), "utf-8"),
		});
		expect(headlessImportRes.status()).toBe(201);
		const headlessChar = (await headlessImportRes.json()) as { id: string };

		const headlessChatRes = await page.request.post(`${baseUrl}/api/chats`, {
			data: { characterId: headlessChar.id, title: "Headless Chat" },
		});
		expect(headlessChatRes.status()).toBe(201);
		const headlessChat = (await headlessChatRes.json()) as { id: string };

		// 3. Open the UI-bearing chat while on default "chats" tab
		await page.goto(baseUrl);
		const hudChatRow = page.locator("#chat-list .item-row", { hasText: "HUD Dock Chat" });
		await expect(hudChatRow).toBeVisible();
		await hudChatRow.locator(".item-name-btn").click();

		// Dock auto-expands inside #chat-pane and toolbar badge shows "1"
		const dock = page.locator("#script-ui-dock");
		const toggleBtn = page.locator("#script-ui-dock-toggle");
		const badge = page.locator("#script-ui-dock-badge");
		await expect(toggleBtn).toBeVisible();
		await expect(badge).toHaveText("1");
		await expect(dock).not.toHaveClass(/is-empty/);
		await expect(dock).not.toHaveClass(/is-collapsed/);

		const slot = page.locator('[data-testid="tavern-script-panel-dock-hud-script"]');
		await expect(slot).toHaveClass(/has-ui/);
		const iframe = slot.locator("iframe.tavern-script-runner");
		await expect(iframe).toBeVisible();

		// Verify accurate scrollHeight measurement (~272-288px, well above the 120px fallback)
		await expect
			.poll(
				async () => {
					const box = await iframe.boundingBox();
					return box ? box.height : 0;
				},
				{ timeout: 10_000 },
			)
			.toBeGreaterThanOrEqual(250);
		const initialBox = await iframe.boundingBox();
		expect(initialBox!.height).toBeLessThanOrEqual(480);

		// Capture screenshot of expanded #script-ui-dock in #chat-pane for visual verification
		await page.screenshot({ path: "/tmp/script-ui-dock-verified.png", fullPage: false });

		// Interact with HUD inside iframe (increment counter to 1)
		await iframe.contentFrame().locator("#hud-inc-btn").click();
		await expect(iframe.contentFrame().locator("#hud-counter")).toHaveText("Clicks: 1");

		// Collapse sidebar -> #script-ui-dock and iframe stay visible and interactive!
		await page.locator("#toggle-sidebar-btn").click();
		await expect(page.locator("#sidebar")).toHaveClass(/collapsed/);
		await expect(iframe).toBeVisible();
		await expect(iframe.contentFrame().locator("#hud-counter")).toHaveText("Clicks: 1");
		// Restore sidebar
		await page.locator("#toggle-sidebar-btn").click();

		// Collapse #script-ui-dock via toolbar toggle -> body is hidden without display: none, iframe state preserved
		await toggleBtn.click();
		await expect(dock).toHaveClass(/is-collapsed/);
		await expect(toggleBtn).toHaveAttribute("aria-expanded", "false");
		const collapsedBody = page.locator("#script-ui-dock-body");
		await expect(collapsedBody).toHaveAttribute("aria-hidden", "true");
		const displayVal = await page.locator("#tavern-script-runners").evaluate((el) => getComputedStyle(el).display);
		expect(displayVal).not.toBe("none");

		// Expand again via toolbar toggle -> iframe did NOT reload (counter still "Clicks: 1") and height stays accurate
		await toggleBtn.click();
		await expect(dock).not.toHaveClass(/is-collapsed/);
		await expect(iframe).toBeVisible();
		await expect(iframe.contentFrame().locator("#hud-counter")).toHaveText("Clicks: 1");
		const expandedBox = await iframe.boundingBox();
		expect(expandedBox!.height).toBeGreaterThanOrEqual(250);

		// Collapse dock, then test quick action button on UI-bearing row in #tavern-script-list
		await page.locator("#script-ui-dock-collapse").click();
		await expect(dock).toHaveClass(/is-collapsed/);
		await page.locator('[data-testid="sidebar-tab-assets"]').click();
		const openUiBtn = page.locator('[data-testid="tavern-script-open-ui-dock-hud-script"]');
		await expect(openUiBtn).toBeVisible();
		await openUiBtn.click();
		await expect(dock).not.toHaveClass(/is-collapsed/);
		await expect(iframe).toBeVisible();

		// 4. Switch to headless-only chat -> dock chrome & toolbar button hidden, yet headless RPC still ran!
		await page.locator('[data-testid="sidebar-tab-chats"]').click();
		const headlessRow = page.locator("#chat-list .item-row", { hasText: "Headless Chat" });
		await headlessRow.locator(".item-name-btn").click();

		await expect
			.poll(
				async () => {
					const rpcRes = await page.request.post(`${baseUrl}/api/chats/${headlessChat.id}/rpc`, {
						data: {
							__piStRpc: true,
							kind: "request",
							id: `check-headless-${Date.now()}`,
							method: "getVariables",
							args: [{ type: "chat" }],
						},
					});
					const body = (await rpcRes.json()) as { result?: Record<string, unknown> };
					return body.result?.headless_ran;
				},
				{ timeout: 10_000 },
			)
			.toBe(true);

		await expect(toggleBtn).toBeHidden();
		await expect(dock).toHaveClass(/is-empty/);
		expect(pageErrors).toEqual([]);
	});
});
