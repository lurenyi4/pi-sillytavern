import { expect, test } from "../fixtures/app-fixture.ts";

test.describe("Web UI streamGeneration premature SSE EOF & Stop truthfulness", () => {
	test("treats premature SSE EOF without done as failure, restores composer draft, and suppresses completion events", async ({
		page,
		appServer,
		workspace: _workspace,
	}) => {
		const baseUrl = appServer.baseUrl;
		const probeHtml = [
			"<!DOCTYPE html><html><body>",
			'<div id="fully-count">0</div>',
			'<div id="msg-received-count">0</div>',
			'<div id="gen-ended-count">0</div>',
			"<script>",
			"let fully = 0, received = 0, ended = 0;",
			"window.TavernHelper.eventOn('js_stream_token_received_fully', function () {",
			"  fully++; document.getElementById('fully-count').textContent = String(fully);",
			"});",
			"window.TavernHelper.eventOn('message_received', function () {",
			"  received++; document.getElementById('msg-received-count').textContent = String(received);",
			"});",
			"window.TavernHelper.eventOn('generation_ended', function () {",
			"  ended++; document.getElementById('gen-ended-count').textContent = String(ended);",
			"});",
			"document.getElementById('gen-ended-count').setAttribute('data-ready', '1');",
			"</script></body></html>",
		].join("\n");

		const charRes = await page.request.post(`${baseUrl}/api/characters`, {
			data: {
				id: "e2e-sse-eof-char",
				spec: "chara_card_v3",
				specVersion: "3.0",
				name: "StreamGuardAria",
				description: "SSE EOF test character",
				personality: "",
				scenario: "",
				firstMes: `Probe widget:\n\`\`\`html\n${probeHtml}\n\`\`\``,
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
			data: { characterId: "e2e-sse-eof-char", title: "Premature SSE EOF Test" },
		});
		expect(chatRes.status()).toBe(201);

		await page.reload();
		await page.locator("#chat-list .item-row .item-name-btn", { hasText: "Premature SSE EOF Test" }).click();

		const frame = page.frameLocator("iframe.iframe-widget").first();
		await expect(frame.locator("#gen-ended-count")).toHaveAttribute("data-ready", "1");
		await expect(frame.locator("#gen-ended-count")).toHaveText("0");

		// Intercept /generate and close the SSE stream after a single token WITHOUT an `event: done` frame
		await page.route("**/api/chats/*/generate", async (route) => {
			const body = `event: token\ndata: ${JSON.stringify({ text: "Partial truncated reply..." })}\n\n`;
			await route.fulfill({
				status: 200,
				contentType: "text/event-stream",
				body,
			});
		});

		const draftText = "Please keep this draft on premature EOF";
		await page.locator("#composer-input").fill(draftText);
		await page.locator("#send-btn").click();

		// Must show error banner, restore composer draft, announce failure, and NOT broadcast completion events
		await expect(page.locator("#error-banner")).not.toHaveClass(/hidden/);
		await expect(page.locator("#error-banner-message")).toContainText(/closed before response completed/i);
		await expect(page.locator("#composer-input")).toHaveValue(draftText);
		await expect(page.locator("#stream-status")).toHaveText("Generation failed.");
		await expect(frame.locator("#gen-ended-count")).toHaveText("1");
		await expect(frame.locator("#fully-count")).toHaveText("0");
		await expect(frame.locator("#msg-received-count")).toHaveText("0");

		await page.screenshot({ path: "/tmp/web-premature-sse-eof.png", fullPage: false });
	});

	test("marks user-initiated Stop as stopped (never Response complete) and suppresses completion broadcasts", async ({
		page,
		appServer,
		workspace: _workspace,
	}) => {
		const baseUrl = appServer.baseUrl;
		const probeHtml = [
			"<!DOCTYPE html><html><body>",
			'<div id="fully-count">0</div>',
			'<div id="msg-received-count">0</div>',
			'<div id="gen-ended-count">0</div>',
			"<script>",
			"let fully = 0, received = 0, ended = 0;",
			"window.TavernHelper.eventOn('js_stream_token_received_fully', function () {",
			"  fully++; document.getElementById('fully-count').textContent = String(fully);",
			"});",
			"window.TavernHelper.eventOn('message_received', function () {",
			"  received++; document.getElementById('msg-received-count').textContent = String(received);",
			"});",
			"window.TavernHelper.eventOn('generation_ended', function () {",
			"  ended++; document.getElementById('gen-ended-count').textContent = String(ended);",
			"});",
			"document.getElementById('gen-ended-count').setAttribute('data-ready', '1');",
			"</script></body></html>",
		].join("\n");

		const charRes = await page.request.post(`${baseUrl}/api/characters`, {
			data: {
				id: "e2e-stop-guard-char",
				spec: "chara_card_v3",
				specVersion: "3.0",
				name: "StopGuardAria",
				description: "Stop button test character",
				personality: "",
				scenario: "",
				firstMes: `Stop probe:\n\`\`\`html\n${probeHtml}\n\`\`\``,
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
			data: { characterId: "e2e-stop-guard-char", title: "User Stop Truthfulness Test" },
		});
		expect(chatRes.status()).toBe(201);

		await page.reload();
		await page.locator("#chat-list .item-row .item-name-btn", { hasText: "User Stop Truthfulness Test" }).click();

		const frame = page.frameLocator("iframe.iframe-widget").first();
		await expect(frame.locator("#gen-ended-count")).toHaveAttribute("data-ready", "1");
		await expect(frame.locator("#gen-ended-count")).toHaveText("0");

		// Delay the /generate request so the user can click Stop while in-flight
		await page.route("**/api/chats/*/generate", async (route) => {
			await new Promise((resolve) => setTimeout(resolve, 10000));
			try {
				await route.abort();
			} catch {
				// Route may already be aborted when client clicks Stop
			}
		});

		await page.locator("#composer-input").fill("Stop me while generating");
		await page.locator("#send-btn").click();
		await expect(page.locator("#stop-btn")).not.toHaveClass(/hidden/);
		await page.locator("#stop-btn").click();

		await expect(page.locator("#stream-status")).toHaveText("Generation stopped.");
		await expect(page.locator("#error-banner")).toHaveClass(/hidden/);
		await expect(frame.locator("#gen-ended-count")).toHaveText("1");
		await expect(frame.locator("#fully-count")).toHaveText("0");
		await expect(frame.locator("#msg-received-count")).toHaveText("0");
	});
});
