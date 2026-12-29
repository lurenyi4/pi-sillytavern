import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { expect, test } from "../fixtures/app-fixture.ts";

test.describe("Post-PR#8 E2E Regression Suite (P1.1, P1.3, P1.4)", () => {
	test("P1.1: virtualized streaming preserves live updates across scroll-away/back and steered retry on non-last message does not jump to bottom", async ({
		page,
		appServer,
		chatPage,
	}) => {
		const consoleErrors: string[] = [];
		const pageErrors: string[] = [];
		page.on("console", (msg) => {
			if (msg.type() === "error") consoleErrors.push(msg.text());
		});
		page.on("pageerror", (err) => pageErrors.push(err.message));

		// Seed a chat with >= 32 messages so virtualization is active
		const createRes = await page.request.post(`${appServer.baseUrl}/api/chats`, {
			data: { title: "Virtualized Stream Regression" },
		});
		expect(createRes.ok()).toBe(true);
		const created = (await createRes.json()) as { id: string };

		// Generate one assistant message early in the conversation so we can steer-retry a non-last message
		const firstGen = await page.request.post(`${appServer.baseUrl}/api/chats/${created.id}/generate`, {
			data: { userInput: "Early turn prompt", provider: "faux" },
		});
		expect(firstGen.ok()).toBe(true);
		await firstGen.text();

		for (let i = 1; i <= 32; i++) {
			const res = await page.request.post(`${appServer.baseUrl}/api/chats/${created.id}/messages`, {
				data: {
					action: "slash",
					command: `/send Virtualized filler turn #${i}: verifying windowed list persistence.`,
				},
			});
			expect(res.ok()).toBe(true);
		}

		// Reload and open the virtualized chat
		await page.reload();
		await page.getByTestId(`chat-item-${created.id}`).locator(".item-name-btn").click();
		await expect(chatPage.messages.first()).toBeVisible();
		await expect(page.getByTestId("messages-container")).toContainText("Virtualized filler turn #32");

		// Delay the next /generate response slightly so we can scroll away & back while pending assistant is live
		let releaseStream!: () => void;
		const streamGate = new Promise<void>((resolve) => {
			releaseStream = resolve;
		});

		await page.route(`**/api/chats/${created.id}/generate`, async (route) => {
			const response = await route.fetch();
			await streamGate;
			await route.fulfill({ response });
		});

		// Send a new prompt in the virtualized chat
		await page.getByTestId("composer-input").fill("Stream while scrolling");
		await page.getByTestId("send-btn").click();

		// Optimistic user message should appear in the virtualized list
		await expect(page.getByTestId("messages-container")).toContainText("Stream while scrolling");

		// Scroll all the way to the top (unmounting the bottom window) and then back to the bottom
		await page.getByTestId("messages-container").evaluate((node) => {
			node.scrollTop = 0;
			node.dispatchEvent(new Event("scroll"));
		});
		await expect(page.getByTestId("messages-container")).toContainText("Early turn prompt");

		await page.getByTestId("jump-to-bottom-btn").click();
		await expect(page.getByTestId("messages-container")).toContainText("Stream while scrolling");

		// Release the stream and confirm the streamed assistant reply renders cleanly at the bottom
		releaseStream();
		await expect(page.getByTestId("stop-btn")).toBeHidden({ timeout: 10_000 });
		await page.unroute(`**/api/chats/${created.id}/generate`);

		// Verify the early non-last assistant message can be steered-retried without jumping scroll to the bottom
		await page.getByTestId("messages-container").evaluate((node) => {
			node.scrollTop = 0;
			node.dispatchEvent(new Event("scroll"));
		});
		await expect(page.getByTestId("messages-container")).toContainText("Early turn prompt");

		const earlyAssistantCard = page.locator('.message.role-assistant[data-testid="message-item"]').first();
		await earlyAssistantCard.locator('[data-testid="msg-steer-btn"]').click();
		const steerInput = page.getByTestId("steer-retry-input");
		await expect(steerInput).toBeVisible();
		await steerInput.fill("Keep it concise and calm");
		await page.getByTestId("steer-retry-submit").click();
		await expect(page.getByTestId("stop-btn")).toBeHidden({ timeout: 10_000 });

		// Scroll position should remain near the top (not forced to the bottom of the 35+ message list)
		const scrollTopAfterSteer = await page.getByTestId("messages-container").evaluate((node) => node.scrollTop);
		const maxScroll = await page
			.getByTestId("messages-container")
			.evaluate((node) => Math.max(1, node.scrollHeight - node.clientHeight));
		expect(scrollTopAfterSteer).toBeLessThan(maxScroll * 0.5);

		expect(consoleErrors).toEqual([]);
		expect(pageErrors).toEqual([]);
	});

	test("P1.4: switching chats mid-request prevents stale settle/guide responses from corrupting the newly active chat", async ({
		page,
		appServer,
		workspace: _workspace,
	}) => {
		const consoleErrors: string[] = [];
		const pageErrors: string[] = [];
		page.on("console", (msg) => {
			if (msg.type() === "error") consoleErrors.push(msg.text());
		});
		page.on("pageerror", (err) => pageErrors.push(err.message));

		const chatARes = await page.request.post(`${appServer.baseUrl}/api/chats`, {
			data: { title: "Chat Alpha" },
		});
		const chatBRes = await page.request.post(`${appServer.baseUrl}/api/chats`, {
			data: { title: "Chat Beta" },
		});
		const chatA = (await chatARes.json()) as { id: string };
		const chatB = (await chatBRes.json()) as { id: string };

		await page.reload();
		await page.getByTestId(`chat-item-${chatA.id}`).locator(".item-name-btn").click();
		await expect(page.getByTestId("active-chat-title")).toHaveText("Chat Alpha");

		let releaseSettle!: () => void;
		const settleGate = new Promise<void>((resolve) => {
			releaseSettle = resolve;
		});

		await page.route(`**/api/chats/${chatA.id}/settle`, async (route) => {
			await settleGate;
			await route.fulfill({
				status: 200,
				contentType: "application/json",
				body: JSON.stringify({
					settled: true,
					suggestedOptions: ["Alpha Secret Option"],
				}),
			});
		});

		// Trigger settle on Chat A, then immediately switch to Chat B before Chat A's settle returns
		await page.getByTestId("settle-turn-btn").click();
		await page.getByTestId(`chat-item-${chatB.id}`).locator(".item-name-btn").click();
		await expect(page.getByTestId("active-chat-title")).toHaveText("Chat Beta");

		// Now let Chat A's settle response resolve
		releaseSettle();
		await page.waitForTimeout(200);

		// Chat B must remain active and must NOT display Chat A's suggested options
		await expect(page.getByTestId("active-chat-title")).toHaveText("Chat Beta");
		await expect(page.locator("#suggested-options")).not.toContainText("Alpha Secret Option");

		expect(consoleErrors).toEqual([]);
		expect(pageErrors).toEqual([]);
	});

	test("P1.3: deleting a chat during active streaming aborts cleanly and leaves no orphan .jsonl file", async ({
		page,
		appServer,
		workspace: _workspace,
	}) => {
		const consoleErrors: string[] = [];
		const pageErrors: string[] = [];
		page.on("console", (msg) => {
			if (msg.type() === "error") consoleErrors.push(msg.text());
		});
		page.on("pageerror", (err) => pageErrors.push(err.message));

		const createRes = await page.request.post(`${appServer.baseUrl}/api/chats`, {
			data: { title: "Doomed Streaming Chat" },
		});
		expect(createRes.ok()).toBe(true);
		const created = (await createRes.json()) as { id: string };

		await page.reload();
		await page.getByTestId(`chat-item-${created.id}`).locator(".item-name-btn").click();
		await expect(page.getByTestId("active-chat-title")).toHaveText("Doomed Streaming Chat");

		// Hold the generate request briefly so the client is actively streaming when Delete is confirmed
		let releaseGen!: () => void;
		const genGate = new Promise<void>((resolve) => {
			releaseGen = resolve;
		});
		await page.route(`**/api/chats/${created.id}/generate`, async (route) => {
			await genGate;
			await route.abort("aborted");
		});

		await page.getByTestId("composer-input").fill("Trigger active stream before delete");
		await page.getByTestId("send-btn").click();
		await expect(page.getByTestId("stop-btn")).toBeVisible();

		// Delete the chat while streaming is in flight
		await page.getByTestId(`delete-chat-${created.id}`).click();
		await page.getByTestId("confirm-modal-confirm").click();
		releaseGen();

		await expect(page.getByTestId(`chat-item-${created.id}`)).toHaveCount(0);
		await expect(page.getByTestId("stop-btn")).toBeHidden();

		// Confirm no orphan .jsonl file remains on disk and reload stays clean
		const chatFiles = await readdir(join(appServer.dataDir, "chats")).catch(() => [] as string[]);
		expect(chatFiles).not.toContain(`${created.id}.jsonl`);

		await page.reload();
		await expect(page.getByTestId(`chat-item-${created.id}`)).toHaveCount(0);

		expect(consoleErrors).toEqual([]);
		expect(pageErrors).toEqual([]);
	});
});
