import { expect, test } from "../fixtures/app-fixture.ts";

// Valid 1-sample silent PCM WAV data URI (44-byte header + 2-byte sample)
const SILENT_WAV_DATA_URI = "data:audio/wav;base64,UklGRigAAABXQVZFZm10IBIAAAABAAEARKwAAIhYAQACABAAAABkYXRhAgAAAAEA";

test.describe("P1 Truthfulness & Zero-Setup Cold-Start E2E", () => {
	test("executes browser-owned iframe RPCs truthfully (audio, reloadIframe, cross-iframe & server events) and fails closed on createWorker", async ({
		page,
		appServer,
		workspace: _workspace,
	}) => {
		const baseUrl = appServer.baseUrl;
		const widgetAHtml = [
			"<!DOCTYPE html><html><body>",
			'<div id="worker-status">pending</div>',
			'<div id="audio-status">pending</div>',
			'<div id="ping-status">none</div>',
			'<div id="vars-event-status">none</div>',
			'<button id="btn-test-audio" type="button">Test Audio</button>',
			'<button id="btn-reload-self" type="button">Reload Self</button>',
			"<script>",
			"window.TavernHelper.eventOn('custom_ping', function (payload) {",
			"  document.getElementById('ping-status').textContent = 'ping:' + (payload && payload.from);",
			"});",
			"window.TavernHelper.eventOn('variables_updated', function () {",
			"  document.getElementById('vars-event-status').textContent = 'vars_updated';",
			"});",
			"window.TavernHelper.createWorker('self.onmessage = () => {}').then(",
			"  function () { document.getElementById('worker-status').textContent = 'UNEXPECTED_SUCCESS'; },",
			"  function (err) { document.getElementById('worker-status').textContent = 'REJECTED:' + err.message; }",
			");",
			"document.getElementById('btn-test-audio').addEventListener('click', async function () {",
			`  await window.TavernHelper.replaceAudioList('bgm', [{ url: ${JSON.stringify(SILENT_WAV_DATA_URI)}, name: 'Silent' }]);`,
			"  await window.TavernHelper.setAudioSettings('bgm', { enabled: false, volume: 0.5, mode: 'single' });",
			"  const played = await window.TavernHelper.playAudio('bgm');",
			"  const paused = await window.TavernHelper.pauseAudio('bgm');",
			"  const stopped = await window.TavernHelper.stopAudio('bgm');",
			"  document.getElementById('audio-status').textContent = JSON.stringify({",
			"    played: played.playing,",
			"    track: played.current && played.current.name,",
			"    paused: paused.playing,",
			"    stopped: stopped.playing,",
			"  });",
			"});",
			"document.getElementById('btn-reload-self').addEventListener('click', async function () {",
			"  await window.TavernHelper.reloadIframe();",
			"});",
			"</script></body></html>",
		].join("\n");

		const widgetBHtml = [
			"<!DOCTYPE html><html><body>",
			'<button id="btn-emit-and-mutate" type="button">Emit &amp; Mutate</button>',
			'<div id="b-status">idle</div>',
			"<script>",
			"document.getElementById('btn-emit-and-mutate').addEventListener('click', async function () {",
			"  await window.TavernHelper.eventEmit('custom_ping', { from: 'widget-B' });",
			"  await window.TavernHelper.insertOrAssignVariables({ e2e_gold: 42 }, { type: 'chat' });",
			"  document.getElementById('b-status').textContent = 'done';",
			"});",
			"</script></body></html>",
		].join("\n");

		const firstMes = `Widget A:\n\`\`\`html\n${widgetAHtml}\n\`\`\`\n\nWidget B:\n\`\`\`html\n${widgetBHtml}\n\`\`\``;

		// Create a character with the two sandboxed iframe widgets and open a chat for it
		const charRes = await page.request.post(`${baseUrl}/api/characters`, {
			data: {
				id: "e2e-rpc-truth-char",
				spec: "chara_card_v3",
				specVersion: "3.0",
				name: "RpcTruthAria",
				description: "Iframe RPC test character",
				personality: "",
				scenario: "",
				firstMes,
				mesExample: "",
				creatorNotes: "",
				systemPrompt: "",
				postHistoryInstructions: "",
				alternateGreetings: [],
				tags: [],
				creator: "e2e",
				characterVersion: "1.0",
				extensions: {},
			},
		});
		expect(charRes.status()).toBe(201);

		const chatRes = await page.request.post(`${baseUrl}/api/chats`, {
			data: { characterId: "e2e-rpc-truth-char", title: "Iframe RPC Truthfulness" },
		});
		expect(chatRes.status()).toBe(201);

		await page.reload();
		await page.locator("#chat-list .item-row .item-name-btn", { hasText: "Iframe RPC Truthfulness" }).click();

		const iframes = page.locator("iframe.iframe-widget");
		await expect(iframes).toHaveCount(2);

		const frameA = page.frameLocator("iframe.iframe-widget").nth(0);
		const frameB = page.frameLocator("iframe.iframe-widget").nth(1);

		// 1. createWorker MUST fail closed (no fake success)
		await expect(frameA.locator("#worker-status")).toContainText("REJECTED:");
		await expect(frameA.locator("#worker-status")).toContainText("not supported");

		// 2. Real browser audio playback + pause + stop with DOM <audio> element
		await frameA.locator("#btn-test-audio").click();
		await expect(frameA.locator("#audio-status")).toHaveText(
			JSON.stringify({ played: true, track: "Silent", paused: false, stopped: false }),
		);
		await expect(page.locator('audio[data-audio-channel="bgm"]')).toHaveCount(1);

		// 3. Cross-iframe eventEmit AND server-originated variables_updated event propagation
		await frameB.locator("#btn-emit-and-mutate").click();
		await expect(frameB.locator("#b-status")).toHaveText("done");
		await expect(frameA.locator("#ping-status")).toHaveText("ping:widget-B");
		await expect(frameA.locator("#vars-event-status")).toHaveText("vars_updated");

		// 4. reloadIframe genuinely reloads the iframe in the host DOM
		await frameA.locator("#btn-reload-self").click();
		await expect(iframes.nth(0)).toHaveAttribute("data-reload-count", "1");
	});

	test("persists concurrent Promise.all /api/chats/:id/rpc variable and message mutations across full browser reload", async ({
		page,
		appServer,
		chatPage,
	}) => {
		const baseUrl = appServer.baseUrl;
		await chatPage.startChatFromWelcome();

		const chatsRes = await page.request.get(`${baseUrl}/api/chats`);
		const { chats } = (await chatsRes.json()) as { chats: Array<{ id: string; title: string }> };
		const chatId = chats[0].id;

		// Fire 8 concurrent RPCs from the browser context
		const responses = await page.evaluate(async (id: string) => {
			const call = (method: string, args: unknown[]) =>
				fetch(`/api/chats/${encodeURIComponent(id)}/rpc`, {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({
						__piStRpc: true,
						kind: "request",
						id: `e2e-${method}-${Math.random().toString(36).slice(2)}`,
						method,
						args,
					}),
				}).then((r) => r.json());

			return Promise.all([
				call("insertOrAssignVariables", [{ e2e_a: 1 }, { type: "chat" }]),
				call("insertOrAssignVariables", [{ e2e_b: 2 }, { type: "chat" }]),
				call("insertOrAssignVariables", [{ e2e_c: 3 }, { type: "chat" }]),
				call("insertOrAssignVariables", [{ e2e_d: 4 }, { type: "chat" }]),
				call("createChatMessages", [[{ role: "user", message: "E2E Concurrent Turn 1" }]]),
				call("createChatMessages", [[{ role: "assistant", message: "E2E Concurrent Turn 2" }]]),
			]);
		}, chatId);

		for (const r of responses as Array<{ error?: unknown }>) {
			expect(r.error).toBeUndefined();
		}

		// Reload the browser and verify all mutations survived
		await page.reload();
		await page.locator("#chat-list .item-row .item-name-btn").first().click();

		await expect(chatPage.messagesContainer).toContainText("E2E Concurrent Turn 1");
		await expect(chatPage.messagesContainer).toContainText("E2E Concurrent Turn 2");

		const chatViewRes = await page.request.get(`${baseUrl}/api/chats/${chatId}`);
		const chatView = (await chatViewRes.json()) as { variables: Record<string, unknown> };
		expect(chatView.variables).toMatchObject({ e2e_a: 1, e2e_b: 2, e2e_c: 3, e2e_d: 4 });
	});

	test("cold-start root UI is immediately reachable without API keys and exposes Settings + Demo Chat", async ({
		page,
		chatPage,
		settingsModal,
	}) => {
		// Verify welcome state renders cleanly with zero setup
		await expect(page.locator("#brand-name, .brand-name")).toHaveText("pi-sillytavern");
		await expect(chatPage.welcomeNewChatBtn).toBeVisible();

		// Settings modal is reachable for configuring API keys & user persona
		await settingsModal.open();
		await expect(settingsModal.providerSelect).toBeVisible();
		await settingsModal.close();

		// Demo chat works immediately out of the box
		await chatPage.startChatFromWelcome();
		await chatPage.sendAndWait("Cold start check!");
		await expect(page.locator('[data-testid="message-item"].role-assistant').last()).toContainText(
			"Archival response #1",
		);
	});
});
