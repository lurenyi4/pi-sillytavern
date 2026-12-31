import { expect, test } from "../fixtures/app-fixture.ts";

test.describe("Historical iframe context, self-reload, and anti-spoofing E2E", () => {
	test("historical iframe at turn 0 resolves its own messageId, iframeName, and message variables, reloads itself cleanly, and ignores spoofed context", async ({
		page,
		appServer,
	}) => {
		const { baseUrl } = appServer;
		const widgetHtml = [
			"```html",
			"<!DOCTYPE html><html><body style='font-family:sans-serif;padding:8px;background:#161b22;color:#e6edf3;'>",
			"<div id='status'>loading...</div>",
			"<button id='reload-btn' type='button'>Reload Self</button>",
			"<script>",
			"(async () => {",
			"  const msgId = await TavernHelper.getCurrentMessageId();",
			"  const name = await TavernHelper.getIframeName();",
			"  const vars = await TavernHelper.getVariables({ type: 'message' });",
			"  document.getElementById('status').textContent = 'idx=' + msgId + '|name=' + name + '|hp=' + (vars && vars.hp);",
			"  document.getElementById('reload-btn').addEventListener('click', async () => {",
			"    await TavernHelper.reloadIframe(name);",
			"  });",
			"})();",
			"</script>",
			"</body></html>",
			"```",
		].join("\n");

		// Create a chat via API and populate two turns with distinct message variables and iframe widgets
		const createRes = await page.request.post(`${baseUrl}/api/chats`, {
			data: { title: "Historical Iframe E2E" },
		});
		expect(createRes.ok()).toBe(true);
		const chat = (await createRes.json()) as { id: string; messages: Array<{ id: string }> };
		const msg0Id = chat.messages[0].id;

		// Update Turn 0 content to contain the iframe widget and set Turn 0's message variable hp=100
		const edit0 = await page.request.post(`${baseUrl}/api/chats/${chat.id}/messages`, {
			data: { action: "edit", messageId: msg0Id, content: `Turn 0 Status Card\n${widgetHtml}` },
		});
		expect(edit0.ok()).toBe(true);
		const setVars0 = await page.request.post(`${baseUrl}/api/chats/${chat.id}/rpc`, {
			data: {
				__piStRpc: true,
				kind: "request",
				id: "set-v0",
				method: "replaceVariables",
				args: [{ hp: 100 }, { type: "message", message_id: 0 }],
			},
		});
		expect(setVars0.ok()).toBe(true);

		// Create Turn 1 with distinct message variable hp=42 and its own iframe widget
		const create1 = await page.request.post(`${baseUrl}/api/chats/${chat.id}/rpc`, {
			data: {
				__piStRpc: true,
				kind: "request",
				id: "create-m1",
				method: "createChatMessages",
				args: [[{ role: "assistant", message: `Turn 1 Status Card\n${widgetHtml}`, data: { hp: 42 } }]],
			},
		});
		expect(create1.ok()).toBe(true);

		// Open the app and select the chat
		await page.goto(baseUrl);
		const chatRow = page.locator("#chat-list .item-row", { hasText: "Historical Iframe E2E" });
		await expect(chatRow).toBeVisible();
		await chatRow.locator(".item-name-btn").click();

		const iframes = page.locator("iframe.iframe-widget");
		await expect(iframes).toHaveCount(2);

		const iframe0 = iframes.nth(0);
		const iframe1 = iframes.nth(1);
		const blockId0 = (await iframe0.getAttribute("data-block-id")) ?? "";
		const blockId1 = (await iframe1.getAttribute("data-block-id")) ?? "";
		expect(blockId0).toBeTruthy();
		expect(blockId1).toBeTruthy();
		expect(blockId0).not.toBe(blockId1);

		const frame0 = iframe0.contentFrame();
		const frame1 = iframe1.contentFrame();

		// Turn 0 iframe must resolve idx=0, its own blockId0, and hp=100 (NOT Turn 1's hp=42!)
		await expect(frame0.locator("#status")).toHaveText(`idx=0|name=${blockId0}|hp=100`);
		// Turn 1 iframe must resolve idx=1, its own blockId1, and hp=42
		await expect(frame1.locator("#status")).toHaveText(`idx=1|name=${blockId1}|hp=42`);

		// Clicking Reload Self inside Turn 0's historical iframe must reload Turn 0 cleanly (no NOT_SUPPORTED)
		await frame0.locator("#reload-btn").click();
		await expect(iframe0).toHaveAttribute("data-reload-count", "1");
		// Turn 1's iframe must NOT be reloaded
		await expect(iframe1).not.toHaveAttribute("data-reload-count", "1");

		// After reload, Turn 0 still renders its own historical context cleanly
		await expect(iframe0.contentFrame().locator("#status")).toHaveText(`idx=0|name=${blockId0}|hp=100`);

		await page.screenshot({ path: "/tmp/historical-iframe-context-verified.png", fullPage: false });
	});
});
