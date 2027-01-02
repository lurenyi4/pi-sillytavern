import { expect, test } from "../fixtures/app-fixture.ts";

test.describe("P1 #2 Iframe Reload Globals/Readiness & P1 #3 Regex Editor Placements E2E", () => {
	test("P1 #2: reloadIframe cleans up owner globals, rejects pending cross-iframe calls, resets readiness, and detached iframes prune globals", async ({
		page,
		appServer,
	}) => {
		const { baseUrl } = appServer;

		// Provider iframe registers `reloadProbe` ONLY on its first load (uses sessionStorage counter)
		const providerHtml = [
			"```html",
			"<!DOCTYPE html><html><body>",
			"<div id='provider-state'>booting</div>",
			"<script>",
			"(async () => {",
			"  const key = 'pi_st_e2e_provider_loads';",
			"  const loads = Number(sessionStorage.getItem(key) || '0') + 1;",
			"  sessionStorage.setItem(key, String(loads));",
			"  if (loads === 1) {",
			"    TavernHelper.initializeGlobal('reloadProbe', {",
			"      ping: () => 'v1',",
			"      hangForever: () => new Promise(() => {}),",
			"    });",
			"    TavernHelper.initializeGlobal('reloadProbeUnseen', { value: 1 });",
			"    document.getElementById('provider-state').textContent = 'registered-v1';",
			"  } else {",
			"    document.getElementById('provider-state').textContent = 'reloaded-no-global-' + loads;",
			"  }",
			"})();",
			"</script>",
			"</body></html>",
			"```",
		].join("\n");

		// Consumer iframe calls reloadProbe, starts a pending call, triggers reloadIframe(providerName),
		// and reports both the rejected pending call error and post-reload lookup state
		const consumerHtml = [
			"```html",
			"<!DOCTYPE html><html><body>",
			"<div id='consumer-ping'>pending</div>",
			"<div id='consumer-err'>none</div>",
			"<div id='consumer-post-reload'>waiting</div>",
			"<button id='run-reload-test' type='button'>Run Reload Test</button>",
			"<button id='check-global-btn' type='button'>Check Global</button>",
			"<script>",
			"(async () => {",
			"  const api = await TavernHelper.waitGlobalInitialized('reloadProbe');",
			"  document.getElementById('consumer-ping').textContent = await api.ping();",
			"  document.getElementById('run-reload-test').addEventListener('click', async () => {",
			"    const pendingCall = api.hangForever().then(",
			"      () => 'unexpected-resolve',",
			"      (err) => err && err.message ? err.message : String(err),",
			"    );",
			"    const providerName = document.body.dataset.providerBlockId;",
			"    await TavernHelper.reloadIframe(providerName);",
			"    const errMsg = await pendingCall;",
			"    document.getElementById('consumer-err').textContent = errMsg;",
			"  });",
			"  document.getElementById('check-global-btn').addEventListener('click', async () => {",
			"    const parts = [];",
			"    try {",
			"      await api.ping();",
			"      parts.push('CALL_LEAKED');",
			"    } catch (err) {",
			"      parts.push('CALL_CLEAN:' + (err && err.message ? err.message : String(err)));",
			"    }",
			"    try {",
			"      await TavernHelper.waitGlobalInitialized('reloadProbeUnseen', 300);",
			"      parts.push('WAIT_LEAKED');",
			"    } catch (err) {",
			"      parts.push('WAIT_CLEAN:' + (err && err.message ? err.message : String(err)));",
			"    }",
			"    document.getElementById('consumer-post-reload').textContent = parts.join(' | ');",
			"  });",
			"})();",
			"</script>",
			"</body></html>",
			"```",
		].join("\n");

		const createRes = await page.request.post(`${baseUrl}/api/chats`, {
			data: { title: "Iframe Reload Cleanup E2E" },
		});
		expect(createRes.ok()).toBe(true);
		const chat = (await createRes.json()) as { id: string; messages: Array<{ id: string }> };

		// Put provider in Turn 0 and consumer in Turn 1
		const edit0 = await page.request.post(`${baseUrl}/api/chats/${chat.id}/messages`, {
			data: { action: "edit", messageId: chat.messages[0].id, content: `Provider\n${providerHtml}` },
		});
		expect(edit0.ok()).toBe(true);

		const create1 = await page.request.post(`${baseUrl}/api/chats/${chat.id}/rpc`, {
			data: {
				__piStRpc: true,
				kind: "request",
				id: "add-consumer",
				method: "createChatMessages",
				args: [[{ role: "assistant", message: `Consumer\n${consumerHtml}` }]],
			},
		});
		expect(create1.ok()).toBe(true);

		await page.goto(baseUrl);
		const chatRow = page.locator("#chat-list .item-row", { hasText: "Iframe Reload Cleanup E2E" });
		await expect(chatRow).toBeVisible();
		await chatRow.locator(".item-name-btn").click();

		const iframes = page.locator("iframe.iframe-widget");
		await expect(iframes).toHaveCount(2);
		const providerIframe = iframes.nth(0);
		const consumerIframe = iframes.nth(1);
		const providerBlockId = (await providerIframe.getAttribute("data-block-id")) ?? "";
		expect(providerBlockId).toBeTruthy();

		const providerFrame = providerIframe.contentFrame();
		const consumerFrame = consumerIframe.contentFrame();
		await expect(providerFrame.locator("#provider-state")).toHaveText("registered-v1");
		await expect(consumerFrame.locator("#consumer-ping")).toHaveText("v1");

		// Pass providerBlockId into consumer body dataset and trigger reload while hangForever() is pending
		await consumerFrame.locator("body").evaluate((el, id) => {
			el.dataset.providerBlockId = id;
		}, providerBlockId);
		await consumerFrame.locator("#run-reload-test").click();

		// 1. Pending call MUST reject with owner teardown error
		await expect(consumerFrame.locator("#consumer-err")).toContainText("owner window was torn down");
		// 2. Provider iframe MUST reload cleanly and reach its post-reload state
		await expect(providerIframe).toHaveAttribute("data-reload-count", "1");
		await expect(providerIframe.contentFrame().locator("#provider-state")).toHaveText("reloaded-no-global-2");

		// 3. Re-calling reloadProbe and waiting on reloadProbeUnseen MUST NOT hit stale pre-reload globals
		await consumerFrame.locator("#check-global-btn").dispatchEvent("click");
		await expect(consumerFrame.locator("#consumer-post-reload")).toContainText("CALL_CLEAN:");
		await expect(consumerFrame.locator("#consumer-post-reload")).toContainText("WAIT_CLEAN:");

		// 4. Detached iframe lazy teardown: detaching provider iframe must keep host globals clean
		await providerIframe.evaluate((el) => el.remove());
		await expect(page.locator("iframe.iframe-widget")).toHaveCount(1);
		const remainingConsumerFrame = page.locator("iframe.iframe-widget").nth(0).contentFrame();
		await remainingConsumerFrame.locator("#check-global-btn").dispatchEvent("click");
		await expect(remainingConsumerFrame.locator("#consumer-post-reload")).toContainText("CALL_CLEAN:");
		await expect(remainingConsumerFrame.locator("#consumer-post-reload")).toContainText("WAIT_CLEAN:");
	});

	test("P1 #3: regex script editor renders reasoning/translation/md_display, preserves unknown future placements, and hydrates placements on JSON import", async ({
		page,
		appServer,
	}) => {
		const { baseUrl } = appServer;

		// Seed two regex scripts via API:
		// 1) uses the 3 previously missing placements (reasoning, translation, md_display)
		// 2) uses a mix of known + unknown future placement string
		const res1 = await page.request.post(`${baseUrl}/api/regex-scripts`, {
			data: {
				scope: "global",
				scriptName: "Extended Placements Regex",
				findRegex: "/alpha/g",
				replaceString: "ALPHA",
				placement: ["reasoning", "translation", "md_display"],
			},
		});
		expect(res1.status()).toBe(201);
		const { script: s1 } = (await res1.json()) as { script: { id: string } };

		const res2 = await page.request.post(`${baseUrl}/api/regex-scripts`, {
			data: {
				scope: "global",
				scriptName: "Mixed Unknown Placement Regex",
				findRegex: "/beta/g",
				replaceString: "BETA",
				placement: ["ai_output", "reasoning", "future_custom_stage"],
			},
		});
		expect(res2.status()).toBe(201);
		const { script: s2 } = (await res2.json()) as { script: { id: string } };

		await page.goto(baseUrl);
		// Open Assets tab in sidebar to access Regex Scripts list
		await page.locator('[data-testid="sidebar-tab-assets"]').click();

		// 1. Edit script 1: verify reasoning, translation, md_display are checked, save, verify round-trip
		await expect(page.locator(`[data-testid="regex-script-edit-${s1.id}"]`)).toBeVisible();
		await page.locator(`[data-testid="regex-script-edit-${s1.id}"]`).click();
		const modal = page.locator("#regex-script-editor-modal");
		await expect(modal).toBeVisible();
		await expect(modal.locator('input[name="rx-placement"][value="reasoning"]')).toBeChecked();
		await expect(modal.locator('input[name="rx-placement"][value="translation"]')).toBeChecked();
		await expect(modal.locator('input[name="rx-placement"][value="md_display"]')).toBeChecked();
		await expect(modal.locator('input[name="rx-placement"][value="ai_output"]')).not.toBeChecked();

		await page.locator("#rx-script-name").fill("Extended Placements Regex Edited");
		await page.locator("#save-regex-script-editor-btn").click();
		await expect(modal).toBeHidden();

		// 2. Edit script 2: verify unknown future placement survives round-trip alongside known checkboxes
		await page.locator(`[data-testid="regex-script-edit-${s2.id}"]`).click();
		await expect(modal).toBeVisible();
		await expect(modal.locator('input[name="rx-placement"][value="ai_output"]')).toBeChecked();
		await expect(modal.locator('input[name="rx-placement"][value="reasoning"]')).toBeChecked();
		await page.locator("#rx-script-name").fill("Mixed Unknown Placement Regex Edited");
		await page.locator("#save-regex-script-editor-btn").click();
		await expect(modal).toBeHidden();

		// 3. New regex modal + JSON import with translation & unknown_import_stage
		await page.locator("#add-regex-script-btn").click();
		await expect(modal).toBeVisible();
		await page.locator("#rx-script-import-input").setInputFiles({
			name: "imported-regex.json",
			mimeType: "application/json",
			buffer: Buffer.from(
				JSON.stringify({
					scriptName: "Imported Placement Regex",
					findRegex: "/gamma/g",
					replaceString: "GAMMA",
					placement: ["translation", "unknown_import_stage"],
				}),
			),
		});
		await expect(modal.locator('input[name="rx-placement"][value="translation"]')).toBeChecked();
		await expect(modal.locator('input[name="rx-placement"][value="ai_output"]')).not.toBeChecked();
		await page.locator("#save-regex-script-editor-btn").click();
		await expect(modal).toBeHidden();

		// Verify persisted placements from server API
		const listRes = await page.request.get(`${baseUrl}/api/regex-scripts`);
		expect(listRes.ok()).toBe(true);
		const { scripts } = (await listRes.json()) as {
			scripts: Array<{ id: string; scriptName: string; placement: string[] }>;
		};

		const saved1 = scripts.find((s) => s.id === s1.id);
		expect(saved1?.scriptName).toBe("Extended Placements Regex Edited");
		expect(saved1?.placement).toEqual(["reasoning", "translation", "md_display"]);

		const saved2 = scripts.find((s) => s.id === s2.id);
		expect(saved2?.scriptName).toBe("Mixed Unknown Placement Regex Edited");
		expect(saved2?.placement).toEqual(["ai_output", "reasoning", "future_custom_stage"]);

		const savedImported = scripts.find((s) => s.scriptName === "Imported Placement Regex");
		expect(savedImported?.placement).toEqual(["translation", "unknown_import_stage"]);
	});
});
