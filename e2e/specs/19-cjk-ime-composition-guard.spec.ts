import type { FauxResponseStep } from "@pi-sillytavern/ai-bridge";
import { expect, test } from "../fixtures/app-fixture.ts";

/**
 * Dispatches a synthetic `keydown` event on the given element (or `document`) with
 * CJK IME composition flags (`isComposing` and/or legacy WebKit `keyCode === 229`).
 */
async function dispatchImeKeyDown(
	page: import("@playwright/test").Page,
	selector: string | null,
	init: { key: string; isComposing?: boolean; keyCode?: number },
): Promise<void> {
	await page.evaluate(
		({ sel, key, isComposing, keyCode }) => {
			const target = sel ? document.querySelector(sel) : document;
			if (!target) throw new Error(`Element not found: ${sel}`);
			const ev = new KeyboardEvent("keydown", {
				key,
				bubbles: true,
				cancelable: true,
				isComposing: Boolean(isComposing),
			});
			if (typeof keyCode === "number") {
				Object.defineProperty(ev, "keyCode", { value: keyCode });
			}
			target.dispatchEvent(ev);
		},
		{ sel: selector, key: init.key, isComposing: init.isComposing, keyCode: init.keyCode },
	);
}

test.describe("CJK IME composition guards on Enter / Escape keydown handlers", () => {
	test("Enter with isComposing or keyCode 229 does not submit composer, and Escape does not discard inline edit or close modals", async ({
		page,
		chatPage,
	}) => {
		await chatPage.startChatFromWelcome();
		await chatPage.sendAndWait("Initial message for IME test");

		const countAfterFirstTurn = await chatPage.messages.count();

		// 1. Composer: typing CJK text + Enter with isComposing: true / keyCode: 229 must NOT submit
		const composer = page.locator("#composer-input");
		await composer.focus();
		await composer.fill("你好世界");

		await dispatchImeKeyDown(page, "#composer-input", { key: "Enter", isComposing: true });
		await dispatchImeKeyDown(page, "#composer-input", { key: "Enter", isComposing: false, keyCode: 229 });
		await dispatchImeKeyDown(page, "#composer-input", { key: "Process", isComposing: false });

		await expect(composer).toHaveValue("你好世界");
		await expect(chatPage.messages).toHaveCount(countAfterFirstTurn);

		// Control check: normal Enter (not composing) DOES submit
		await composer.press("Enter");
		await chatPage.waitForStreamingComplete();
		await expect(chatPage.messages).toHaveCount(countAfterFirstTurn + 2);

		// 2. Inline message editor: Escape with isComposing: true / keyCode: 229 must NOT discard edit
		const targetMsg = chatPage.lastAssistantMessage();
		await targetMsg.hover();
		await targetMsg.locator('[data-testid="msg-edit-btn"]').click();
		const editTextarea = page.locator('[data-testid="msg-edit-textarea"]');
		await expect(editTextarea).toBeVisible();
		await editTextarea.fill("正在输入中文草稿");

		await dispatchImeKeyDown(page, '[data-testid="msg-edit-textarea"]', { key: "Escape", isComposing: true });
		await dispatchImeKeyDown(page, '[data-testid="msg-edit-textarea"]', {
			key: "Escape",
			isComposing: false,
			keyCode: 229,
		});

		await expect(editTextarea).toBeVisible();
		await expect(editTextarea).toHaveValue("正在输入中文草稿");

		// Control check: real Escape closes inline editor
		await editTextarea.press("Escape");
		await expect(editTextarea).toBeHidden();

		// 3. Settings modal: Escape with isComposing: true / keyCode: 229 must NOT close modal
		await page.locator("#open-settings-btn").click();
		const settingsModal = page.locator("#settings-modal");
		await expect(settingsModal).toBeVisible();

		await dispatchImeKeyDown(page, null, { key: "Escape", isComposing: true });
		await dispatchImeKeyDown(page, null, { key: "Escape", isComposing: false, keyCode: 229 });
		await expect(settingsModal).toBeVisible();

		// Control check: real Escape closes modal
		await page.keyboard.press("Escape");
		await expect(settingsModal).toBeHidden();
	});
});

const slowImeResponses: FauxResponseStep[] = [
	(req) =>
		new Promise((resolve, reject) => {
			const timer = setTimeout(() => {
				resolve({ content: "Delayed response for IME stream guard." });
			}, 15_000);
			req.signal?.addEventListener("abort", () => {
				clearTimeout(timer);
				reject(new Error("Aborted by client"));
			});
		}),
];

test.describe("CJK IME Escape guard during active SSE stream", () => {
	test.use({ serverResponses: slowImeResponses });

	test("Escape with isComposing or keyCode 229 does not abort an active SSE stream", async ({
		page,
		workspace,
		chatPage,
	}) => {
		await chatPage.startChatFromWelcome();
		await chatPage.sendMessageWithEnter("Start slow stream for IME Escape test");

		const stopBtn = page.locator("#stop-btn");
		await expect(stopBtn).toBeVisible();

		// IME Escape events must NOT abort the stream
		await dispatchImeKeyDown(page, null, { key: "Escape", isComposing: true });
		await dispatchImeKeyDown(page, null, { key: "Escape", isComposing: false, keyCode: 229 });
		await expect(stopBtn).toBeVisible();

		// Real Escape DOES abort the stream
		await chatPage.stopStreamingByEscape();
		await workspace.expectToastContaining("Generation stopped");
	});
});
