import { expect, test } from "../fixtures/app-fixture.ts";

test.describe("Security, credential binding, and state-sync E2E regressions", () => {
	test("updates sidebar message count after streaming and resets Live Cache HUD on new empty chat or chat deletion", async ({
		page,
		workspace,
		chatPage,
		cacheHud,
	}) => {
		await chatPage.startChatFromWelcome();

		// Initial chat has 1 greeting message
		const firstChatItem = page.locator("#chat-list .item-row.active");
		await expect(firstChatItem).toContainText("1 msg");

		// Stream a turn -> sidebar message count updates from 1 msg to 3 msg and HUD populates
		await chatPage.sendAndWait("Hello Aria, check the cache!");
		await expect(firstChatItem).toContainText("3 msg");
		await expect(cacheHud.prefixHash).not.toHaveText("--------");
		await expect(cacheHud.hitBadge).not.toHaveText("Cache: --");
		await expect(cacheHud.historyItems).toHaveCount(1);

		// Open a brand new empty chat -> Live Cache HUD must reset cleanly (no stale metrics)
		await chatPage.startNewChatFromSidebar();
		await expect(cacheHud.hitRate).toHaveText("--%");
		await expect(cacheHud.hitBadge).toHaveText("Cache: --");
		await expect(cacheHud.prefixHash).toHaveText("--------");
		await expect(cacheHud.prefixStable).toHaveText("--");
		await expect(cacheHud.tier0Tokens).toHaveText("0");
		await expect(cacheHud.tier1Tokens).toHaveText("0");
		await expect(cacheHud.tier2Tokens).toHaveText("0");
		await expect(cacheHud.historyItems).toHaveCount(0);

		// Switch back to first chat (metrics restore), then delete it -> HUD resets cleanly
		const chatItems = page.locator("#chat-list .item-row");
		await chatItems.nth(1).locator(".item-name-btn").click();
		await expect(cacheHud.historyItems).toHaveCount(1);

		await page.locator("#chat-list .item-row.active .item-delete").click();
		await workspace.confirmModalAccept();
		await expect(cacheHud.hitRate).toHaveText("--%");
		await expect(cacheHud.hitBadge).toHaveText("Cache: --");
		await expect(cacheHud.prefixHash).toHaveText("--------");
		await expect(cacheHud.historyItems).toHaveCount(0);
	});

	test("retrying a failed generation produces exactly one user message and one assistant reply (no duplicates)", async ({
		page,
		workspace,
		chatPage,
		settingsModal,
	}) => {
		const prevAllowPrivate = process.env.PI_ST_ALLOW_PRIVATE_PROVIDER_URLS;
		process.env.PI_ST_ALLOW_PRIVATE_PROVIDER_URLS = "1";
		try {
			await chatPage.startChatFromWelcome();

			// Configure unreachable DeepSeek endpoint so generation fails deterministically
			await settingsModal.open();
			await settingsModal.selectProvider("deepseek");
			await settingsModal.fillApiKey("invalid-key");
			await settingsModal.baseUrlInput.fill("http://127.0.0.1:1");
			await settingsModal.save();

			const promptText = "Unique retry prompt without duplication";
			await chatPage.sendMessageWithEnter(promptText);
			await expect(workspace.errorBanner).toBeVisible();
			await expect(workspace.errorRetryBtn).toBeVisible();

			// Failed turn must NOT leave an orphaned user message in the chat
			await expect(page.locator('[data-testid="message-item"].role-user')).toHaveCount(0);

			// Switch back to faux provider, then click Retry directly on the error banner
			await settingsModal.open();
			await settingsModal.selectProvider("faux");
			await settingsModal.save();

			await workspace.errorRetryBtn.click();
			await chatPage.waitForStreamingComplete();

			// Exactly 1 user message and 2 assistant messages (opening greeting + 1 reply)
			const userMessages = page.locator('[data-testid="message-item"].role-user');
			await expect(userMessages).toHaveCount(1);
			await expect(userMessages.first()).toContainText(promptText);
			await expect(page.locator('[data-testid="message-item"].role-assistant')).toHaveCount(2);

			// Verify persistence across full reload
			await page.reload();
			await page.locator("#chat-list .item-row .item-name-btn").first().click();
			await expect(page.locator('[data-testid="message-item"].role-user')).toHaveCount(1);
		} finally {
			if (prevAllowPrivate === undefined) {
				delete process.env.PI_ST_ALLOW_PRIVATE_PROVIDER_URLS;
			} else {
				process.env.PI_ST_ALLOW_PRIVATE_PROVIDER_URLS = prevAllowPrivate;
			}
		}
	});

	test("scopes saved keys per provider and custom baseURL in Settings UI without leaking keys", async ({
		settingsModal,
	}) => {
		const prevAllowPrivate = process.env.PI_ST_ALLOW_PRIVATE_PROVIDER_URLS;
		process.env.PI_ST_ALLOW_PRIVATE_PROVIDER_URLS = "1";
		try {
			await settingsModal.open();

			// Save a Gemini API key
			await settingsModal.selectProvider("gemini");
			await settingsModal.fillApiKey("gemini-scoped-key-e2e");
			await settingsModal.save();

			// Reopen -> Gemini shows Saved in settings
			await settingsModal.open();
			await expect(settingsModal.keyStatusBadge).toHaveText("Saved in settings");
			await expect(settingsModal.clearKeyBtn).toBeVisible();

			// Switch to DeepSeek -> must NOT inherit Gemini's saved key
			await settingsModal.selectProvider("deepseek");
			await expect(settingsModal.keyStatusBadge).toHaveText(
				process.env.DEEPSEEK_API_KEY ? "Using env var" : "Not configured",
			);
			await expect(settingsModal.clearKeyBtn).toBeHidden();

			// Enter a custom baseURL -> must show "Not configured" (never "Using env var") and Test Connection must refuse
			await settingsModal.baseUrlInput.fill("http://127.0.0.1:19999/v1");
			await expect(settingsModal.keyStatusBadge).toHaveText("Not configured");
			await expect(settingsModal.clearKeyBtn).toBeHidden();
			await settingsModal.testConnection();
			await expect(settingsModal.testResult).toHaveClass(/error/);
			await expect(settingsModal.testResult).toContainText(/custom deepseek endpoint/i);

			await settingsModal.close();
		} finally {
			if (prevAllowPrivate === undefined) {
				delete process.env.PI_ST_ALLOW_PRIVATE_PROVIDER_URLS;
			} else {
				process.env.PI_ST_ALLOW_PRIVATE_PROVIDER_URLS = prevAllowPrivate;
			}
		}
	});

	test("blocks private and metadata provider baseURLs by default in Settings UI (SSRF defense)", async ({
		settingsModal,
	}) => {
		const prevAllowPrivate = process.env.PI_ST_ALLOW_PRIVATE_PROVIDER_URLS;
		delete process.env.PI_ST_ALLOW_PRIVATE_PROVIDER_URLS;
		try {
			await settingsModal.open();
			await settingsModal.selectProvider("deepseek");
			await settingsModal.baseUrlInput.fill("http://169.254.169.254/latest/meta-data");
			await settingsModal.testConnection();
			await expect(settingsModal.testResult).toHaveClass(/error/);
			await expect(settingsModal.testResult).toContainText(/blocked|private|reserved/i);
			await settingsModal.close();
		} finally {
			if (prevAllowPrivate !== undefined) {
				process.env.PI_ST_ALLOW_PRIVATE_PROVIDER_URLS = prevAllowPrivate;
			}
		}
	});

	test("isolates character regex scripts per character and cleans them up on character deletion", async ({
		page,
		appServer,
		workspace,
	}) => {
		// Import Character A (with display regex replacing SECRET_TOKEN -> MASKED_A) and Character B (no regex)
		const charA = {
			spec: "chara_card_v3",
			spec_version: "3.0",
			data: {
				name: "Regex Alpha",
				description: "Has scoped regex",
				first_mes: "Alpha sees SECRET_TOKEN here.",
				system_prompt: "",
				extensions: {
					risuai: {
						customScripts: [
							{
								comment: "Mask Secret",
								in: "SECRET_TOKEN",
								out: "MASKED_A",
								type: "editdisplay",
							},
						],
					},
				},
			},
		};
		const charB = {
			spec: "chara_card_v3",
			spec_version: "3.0",
			data: {
				name: "Plain Beta",
				description: "No regex",
				first_mes: "Beta sees SECRET_TOKEN here.",
				system_prompt: "",
				extensions: {},
			},
		};

		const impA = (await (
			await page.request.post(`${appServer.baseUrl}/api/import`, {
				headers: { "Content-Type": "application/json", "X-Filename": "regex-alpha.json" },
				data: charA,
			})
		).json()) as { id: string };
		const impB = (await (
			await page.request.post(`${appServer.baseUrl}/api/import`, {
				headers: { "Content-Type": "application/json", "X-Filename": "plain-beta.json" },
				data: charB,
			})
		).json()) as { id: string };

		await page.reload();
		await workspace.switchTab("characters");

		// Start chat with Alpha -> regex transforms SECRET_TOKEN -> MASKED_A
		await page.getByTestId(`character-item-${impA.id}`).locator(".item-name-btn").click();
		await workspace.newChatBtn.click();
		await expect(page.getByTestId("message-item").first()).toContainText("MASKED_A");

		// Start chat with Beta -> Alpha's regex must NOT leak into Beta's chat
		await workspace.switchTab("characters");
		await page.getByTestId(`character-item-${impB.id}`).locator(".item-name-btn").click();
		await workspace.newChatBtn.click();
		await expect(page.getByTestId("message-item").first()).toContainText("SECRET_TOKEN");
		await expect(page.getByTestId("message-item").first()).not.toContainText("MASKED_A");

		// Delete Alpha via UI -> character and its regex scripts are removed from disk
		await workspace.switchTab("characters");
		await page.getByTestId(`character-item-${impA.id}`).locator(".item-delete").click();
		await workspace.confirmModalAccept();
		await expect(page.getByTestId(`character-item-${impA.id}`)).toHaveCount(0);
		expect(await appServer.server.store.listRegexScripts(impA.id)).toEqual([]);
	});

	test("keeps deleted chat variables deleted across full page reload", async ({ page, appServer, chatPage }) => {
		await chatPage.startChatFromWelcome();

		// Set two chat variables via slash commands
		await chatPage.sendSlashCommand("/setvar key=ephemeral_key temp_val");
		await chatPage.sendSlashCommand("/setvar key=kept_key permanent_val");

		// Find active chat id from sidebar and delete `ephemeral_key` via RPC deleteVariable
		const activeChatTestId = await page.locator("#chat-list .item-row.active").getAttribute("data-testid");
		const chatId = activeChatTestId?.replace("chat-item-", "") ?? "";
		expect(chatId).not.toBe("");

		const delRpcRes = await page.request.post(`${appServer.baseUrl}/api/chats/${encodeURIComponent(chatId)}/rpc`, {
			data: {
				__piStRpc: true,
				id: "e2e-delvar-1",
				method: "deleteVariable",
				args: ["ephemeral_key", { type: "chat" }],
			},
		});
		expect(delRpcRes.ok()).toBe(true);

		// Reload the entire page and reopen the chat
		await page.reload();
		await page.getByTestId(`chat-item-${chatId}`).locator(".item-name-btn").click();

		// Query variables via API + slash /echo to confirm `ephemeral_key` did NOT resurrect
		const reloadedChat = (await (
			await page.request.get(`${appServer.baseUrl}/api/chats/${encodeURIComponent(chatId)}`)
		).json()) as { variables: Record<string, unknown> };
		expect(reloadedChat.variables.ephemeral_key).toBeUndefined();
		expect(reloadedChat.variables.kept_key).toBe("permanent_val");
	});

	test("renders untrusted EJS template markers in chat messages safely as literal text", async ({ page, chatPage }) => {
		await chatPage.startChatFromWelcome();
		await chatPage.sendSlashCommand("/setvar key=secret_flag DO_NOT_EXPOSE");

		const untrustedPayload = "Literal check: <%= 7 * 6 %> <% setvar('secret_flag', 'HACKED'); %>";
		await chatPage.sendAndWait(untrustedPayload);

		const userMsg = page.locator('[data-testid="message-item"].role-user').last();
		await expect(userMsg).toContainText("<%= 7 * 6 %>");
		await expect(userMsg).not.toContainText("42");

		// Reload page -> still rendered as literal text and variable untouched
		await page.reload();
		await page.locator("#chat-list .item-row .item-name-btn").first().click();
		await expect(page.locator('[data-testid="message-item"].role-user').last()).toContainText("<%= 7 * 6 %>");
		await chatPage.sendSlashCommand("/echo Secret={{getvar::secret_flag}}");
		await expect(chatPage.lastMessage()).toContainText("Secret=DO_NOT_EXPOSE");
	});

	test("rejects unauthorized postMessage RPC requests from unregistered sources and disallowed methods", async ({
		page,
		chatPage,
		appServer,
	}) => {
		await chatPage.startChatFromWelcome();

		// Send an RPC message from an unregistered source (the top window itself) -> must be rejected with UNAUTHORIZED_SOURCE
		const unauthResponse = await page.evaluate(
			() =>
				new Promise<Record<string, unknown>>((resolve) => {
					const handler = (ev: MessageEvent) => {
						const d = ev.data as Record<string, unknown> | null;
						if (d?.__piStRpc === true && d.kind === "response" && d.id === "e2e-unauth-src") {
							window.removeEventListener("message", handler);
							resolve(d);
						}
					};
					window.addEventListener("message", handler);
					window.postMessage(
						{
							__piStRpc: true,
							kind: "request",
							id: "e2e-unauth-src",
							method: "getVariables",
							args: [],
						},
						"*",
					);
				}),
		);
		expect((unauthResponse.error as { code?: string })?.code).toBe("UNAUTHORIZED_SOURCE");

		// Also verify a rogue dynamically-injected iframe (not registered by renderChat) is rejected
		const rogueIframeResponse = await page.evaluate(
			() =>
				new Promise<Record<string, unknown>>((resolve) => {
					const iframe = document.createElement("iframe");
					iframe.setAttribute("sandbox", "allow-scripts");
					iframe.srcdoc = `<script>
						window.addEventListener("message", (ev) => {
							if (ev.data && ev.data.__piStRpc && ev.data.kind === "response") {
								window.parent.postMessage({ __e2eRelayResult: ev.data }, "*");
							}
						});
						window.parent.postMessage({
							__piStRpc: true,
							kind: "request",
							id: "e2e-rogue-iframe",
							method: "getVariables",
							args: []
						}, "*");
					</script>`;
					const handler = (ev: MessageEvent) => {
						const d = ev.data as { __e2eRelayResult?: Record<string, unknown> } | null;
						if (d?.__e2eRelayResult) {
							window.removeEventListener("message", handler);
							iframe.remove();
							resolve(d.__e2eRelayResult);
						}
					};
					window.addEventListener("message", handler);
					document.body.appendChild(iframe);
				}),
		);
		expect((rogueIframeResponse.error as { code?: string })?.code).toBe("UNAUTHORIZED_SOURCE");

		// Verify /favicon.ico returns 204 No Content (no 404 console error)
		const faviconRes = await page.request.get(`${appServer.baseUrl}/favicon.ico`);
		expect(faviconRes.status()).toBe(204);

		// Now verify a REAL registered message iframe gets METHOD_NOT_ALLOWED when invoking a non-allowlisted method
		// Send a user message containing a fenced HTML widget so renderChat registers its iframe
		await chatPage.sendAndWait(
			[
				"```html",
				"<div id='rpc-probe'>Probe</div>",
				"<script>",
				"window.addEventListener('message', (ev) => {",
				"  if (ev.data && ev.data.__piStRpc && ev.data.kind === 'response' && ev.data.id === 'e2e-disallowed-method') {",
				"    window.parent.postMessage({ __e2eDisallowedMethodResult: ev.data }, '*');",
				"  }",
				"});",
				"window.parent.postMessage({ __piStRpc: true, kind: 'request', id: 'e2e-disallowed-method', method: 'dispose', args: [] }, '*');",
				"</script>",
				"```",
			].join("\n"),
		);

		// Re-trigger via reload so we can attach the listener before the registered iframe posts,
		// OR listen before sending a second probe. Let's attach listener then trigger a reload & chat select.
		const disallowedMethodResult = await page.evaluate(
			() =>
				new Promise<Record<string, unknown>>((resolve, reject) => {
					const timer = setTimeout(() => reject(new Error("Timed out waiting for METHOD_NOT_ALLOWED")), 10_000);
					const handler = (ev: MessageEvent) => {
						const d = ev.data as { __e2eDisallowedMethodResult?: Record<string, unknown> } | null;
						if (d?.__e2eDisallowedMethodResult) {
							clearTimeout(timer);
							window.removeEventListener("message", handler);
							resolve(d.__e2eDisallowedMethodResult);
						}
					};
					window.addEventListener("message", handler);
					// Re-click the active chat item to re-render the registered iframe cleanly while listener is armed
					const activeBtn = document.querySelector<HTMLButtonElement>("#chat-list .item-row.active .item-name-btn");
					activeBtn?.click();
				}),
		);
		expect((disallowedMethodResult.error as { code?: string })?.code).toBe("METHOD_NOT_ALLOWED");
	});
});
