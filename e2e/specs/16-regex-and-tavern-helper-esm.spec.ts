import { createServer, type Server } from "node:http";
import { expect, test } from "../fixtures/app-fixture.ts";

async function startLocalEsmServer(): Promise<{ server: Server; url: string }> {
	const server = createServer((req, res) => {
		res.setHeader("Access-Control-Allow-Origin", "*");
		res.setHeader("Access-Control-Allow-Methods", "GET, OPTIONS");
		res.setHeader("Content-Type", "application/javascript; charset=utf-8");

		if (req.method === "OPTIONS") {
			res.writeHead(204);
			res.end();
			return;
		}

		if (req.url === "/mock-shujuku.js") {
			res.writeHead(200);
			res.end(`
				export const SHUJUKU_VERSION = "2.1.0";
				export async function initShujuku() {
					const ctx = window.SillyTavern.getContext();
					const hasJQuery = typeof window.$ === "function" && window.$("#extensions_settings").length === 1;

					// Finding #5: verify opaque-origin localStorage & sessionStorage work without SecurityError
					localStorage.setItem("shujuku_pref", "crimson");
					sessionStorage.setItem("shujuku_sess", "ok");
					const storageOk =
						localStorage.getItem("shujuku_pref") === "crimson" &&
						sessionStorage.getItem("shujuku_sess") === "ok";

					// Finding #5: mount visible UI controls into #extensions_settings
					window.$("#extensions_settings").html(
						'<div class="shujuku-panel" style="padding:8px;background:#1e1b2e;color:#f8fafc;font-family:sans-serif;">' +
							'<div style="font-weight:700;margin-bottom:6px;">Shujuku Database Control</div>' +
							'<button id="shujuku-panel-btn" type="button" style="padding:4px 10px;background:#f43f5e;color:#fff;border:0;border-radius:4px;cursor:pointer;">Sync Now</button>' +
						'</div>',
					);
					window.$("#shujuku-panel-btn").on("click", async () => {
						await window.TavernHelper.insertOrAssignVariables(
							{ shujuku_panel_clicked: true },
							{ type: "chat" },
						);
					});

					// Finding #6: publish cross-iframe global via initializeGlobal
					window.initializeGlobal("CustomApi", {
						ping: (x) => "pong:" + String(x),
						version: 7,
					});

					// Finding #4: listen for message_swiped with integer 0-based message index
					window.TavernHelper.eventOn("message_swiped", async (msgIndex) => {
						await window.TavernHelper.insertOrAssignVariables(
							{ swiped_msg_id: msgIndex, swiped_msg_id_type: typeof msgIndex },
							{ type: "chat" },
						);
					});

					await window.TavernHelper.insertOrAssignVariables(
						{
							shujuku_ready: true,
							shujuku_char: ctx.name2,
							shujuku_jquery: hasJQuery,
							shujuku_storage_ok: storageOk,
						},
						{ type: "chat" },
					);
					await window.TavernHelper.updateVariablesWith((vars) => {
						vars.shujuku_counter = (Number(vars.shujuku_counter) || 0) + 1;
						return vars;
					}, { type: "chat" });
					window.TavernHelper.eventEmit("shujuku_loaded", { version: SHUJUKU_VERSION });
				}
				await initShujuku();
			`);
			return;
		}

		if (req.url === "/mock-mvu.js") {
			res.writeHead(200);
			res.end(`
				export const MVU_READY = true;
				export function formatStatus(label, value) {
					return label + ":" + value;
				}
			`);
			return;
		}

		res.writeHead(404);
		res.end("// not found");
	});

	await new Promise<void>((resolve) => {
		server.listen(0, "127.0.0.1", () => resolve());
	});
	const addr = server.address();
	const port = typeof addr === "object" && addr ? addr.port : 0;
	return { server, url: `http://127.0.0.1:${port}` };
}

test.describe("Character-embedded regex_scripts & Tavern Helper ESM execution E2E", () => {
	test("renders complex Chinese character card greetings via embedded regex_scripts (Greeting 1 & Greeting 2) and executes external ES module Tavern Helper scripts", async ({
		page,
		appServer,
	}) => {
		const { baseUrl } = appServer;
		const esmHost = await startLocalEsmServer();
		const pageErrors: string[] = [];
		const consoleErrors: string[] = [];

		page.on("pageerror", (err) => pageErrors.push(err.message));
		page.on("console", (msg) => {
			if (msg.type() === "error") {
				consoleErrors.push(msg.text());
			}
		});

		try {
			// 1. Import a realistic 《绯色库洛录》 character card with embedded regex_scripts + tavern_helper ESM script
			const kuroCard = {
				spec: "chara_card_v2",
				spec_version: "2.0",
				data: {
					name: "《绯色库洛录》",
					description: "带有开场白交互界面与状态栏正则的复杂中文角色卡",
					first_mes: "[[KURO_OPENING]]\n\n如果未能渲染，请检查正则脚本。",
					alternate_greetings: [
						"夜色降临在库洛学院。[[BADGE_RAW]]\n<KURO>\n<div class='stat-title'>绯色状态栏</div><div class='stat-val'>HP: 100 / 100 · 好感度: 60</div>\n</KURO>",
					],
					extensions: {
						regex_scripts: [
							{
								id: "kuro-opening-rx",
								scriptName: "绯色开场交互界面",
								findRegex: "/\\[\\[KURO_OPENING\\]\\][\\s\\S]*/g",
								replaceString: [
									"<style>body{margin:0;font-family:sans-serif;background:#1a0b12;color:#ffe4e6}.kuro-open{padding:16px;border:1px solid #f43f5e;border-radius:10px}.kuro-btn{margin-top:8px;padding:6px 12px;background:#f43f5e;color:#fff;border:0;border-radius:6px;cursor:pointer}</style>",
									"<div class='kuro-open'><h2 id='kuro-title'>绯色库洛录 · 序章</h2><p>欢迎进入交互式开场界面</p><button id='kuro-start' class='kuro-btn' type='button'>开始物语</button></div>",
								].join(""),
								placement: [2],
								disabled: false,
								markdownOnly: true,
								promptOnly: false,
								runOnEdit: true,
							},
							{
								id: "kuro-hud-rx",
								scriptName: "KURO 状态栏渲染",
								findRegex: "/\\s*<KURO>([\\s\\S]*?)<\\/KURO>\\s*/gs",
								replaceString: [
									"<style>body{margin:0;font-family:sans-serif;background:#0f172a;color:#e2e8f0}.kuro-hud{padding:12px 16px;border-left:4px solid #fb7185;border-radius:8px}.stat-title{font-weight:700;color:#fda4af;margin-bottom:4px}</style>",
									"<div class='kuro-hud' id='kuro-status-hud'>$1<div id='kuro-api-out'>waiting...</div></div>",
									"<script>(async () => { const api = await window.waitGlobalInitialized('CustomApi', 5000); const res = await api.ping('ok'); document.getElementById('kuro-api-out').textContent = res + '/v' + api.version; })();</script>",
								].join(""),
								placement: [2],
								disabled: false,
								markdownOnly: true,
								promptOnly: false,
								runOnEdit: true,
							},
							{
								id: "kuro-badge-rx",
								scriptName: "非Markdown开场白徽章替换",
								findRegex: "/\\[\\[BADGE_RAW\\]\\]/g",
								replaceString: "【绯色徽章】",
								placement: [2],
								disabled: false,
								markdownOnly: false,
								promptOnly: false,
								runOnEdit: true,
							},
						],
						tavern_helper: [
							[
								"scripts",
								[
									{
										type: "script",
										id: "kuro-esm-shujuku",
										name: "外部 ESM 数据库脚本",
										content: `import '${esmHost.url}/mock-shujuku.js';\nimport { MVU_READY, formatStatus } from '${esmHost.url}/mock-mvu.js';\nif (MVU_READY) {\n  await TavernHelper.insertOrAssignVariables({ mvu_badge: formatStatus('MVU', 'OK') }, { type: 'chat' });\n}`,
										enabled: true,
									},
								],
							],
							["variables", { initial_scene: "crimson_gate" }],
						],
					},
				},
			};

			const importRes = await page.request.post(`${baseUrl}/api/import`, {
				headers: {
					"content-type": "application/json",
					"x-filename": encodeURIComponent("绯色库洛录.json"),
				},
				data: Buffer.from(JSON.stringify(kuroCard), "utf-8"),
			});
			expect(importRes.status()).toBe(201);
			const imported = (await importRes.json()) as {
				id: string;
				regexScriptsCount?: number;
				tavernScriptsCount?: number;
			};
			expect(imported.regexScriptsCount).toBe(3);
			expect(imported.tavernScriptsCount).toBe(1);

			// 2. Create chat with 《绯色库洛录》
			const createChatRes = await page.request.post(`${baseUrl}/api/chats`, {
				data: { characterId: imported.id, title: "绯色库洛录测试对话" },
			});
			expect(createChatRes.status()).toBe(201);
			const createdChat = (await createChatRes.json()) as { id: string };

			const getChatVars = async () => {
				const rpcRes = await page.request.post(`${baseUrl}/api/chats/${createdChat.id}/rpc`, {
					data: {
						__piStRpc: true,
						kind: "request",
						id: `check-esm-vars-${Date.now()}`,
						method: "getVariables",
						args: [{ type: "chat" }],
					},
				});
				const body = (await rpcRes.json()) as { result?: Record<string, unknown> };
				return body.result;
			};

			// 3. Open the app and select the chat
			await page.goto(baseUrl);
			const chatRow = page.locator("#chat-list .item-row", { hasText: "绯色库洛录测试对话" });
			await expect(chatRow).toBeVisible();
			await chatRow.locator(".item-name-btn").click();

			// 4. Verify Greeting 1 renders interactive iframe UI (NOT raw [[KURO_OPENING]] or fallback warning)
			const msgCard = page.locator('[data-testid="message-item"]').first();
			await expect(msgCard).not.toContainText("[[KURO_OPENING]]");
			await expect(msgCard).not.toContainText("如果未能渲染");

			const greeting1Iframe = msgCard.locator("iframe.iframe-widget").first();
			await expect(greeting1Iframe).toBeVisible();
			await expect(greeting1Iframe.contentFrame().locator("#kuro-title")).toHaveText("绯色库洛录 · 序章");
			await expect(greeting1Iframe.contentFrame().locator("#kuro-start")).toBeVisible();

			await page.screenshot({ path: "/tmp/kuro-greeting1-verified.png", fullPage: false });

			// 5. Verify Tavern Helper external ESM script ran, mutated chat variables via RPC, and storage shim succeeded
			await expect.poll(getChatVars, { timeout: 10_000 }).toMatchObject({
				initial_scene: "crimson_gate",
				shujuku_ready: true,
				shujuku_char: "《绯色库洛录》",
				shujuku_jquery: true,
				shujuku_storage_ok: true,
				shujuku_counter: 1,
				mvu_badge: "MVU:OK",
			});

			// Open Assets tab and confirm Tavern Helper Scripts, Regex Scripts, and visible #extensions_settings UI panel
			await page.locator('[data-testid="sidebar-tab-assets"]').click();
			const tavernScriptRow = page.locator('[data-testid="tavern-script-item-kuro-esm-shujuku"]');
			await tavernScriptRow.scrollIntoViewIfNeeded();
			await expect(tavernScriptRow).toBeVisible();
			await expect(page.locator('[data-testid="tavern-script-status-kuro-esm-shujuku"]')).toHaveText(/Loaded|已加载/);
			await expect(page.locator('[data-testid="regex-script-item-kuro-opening-rx"]')).toBeVisible();
			await expect(page.locator('[data-testid="regex-script-item-kuro-hud-rx"]')).toBeVisible();

			// Finding #5: verify script runner UI panel mounted into #extensions_settings is visible and clickable
			const runnerSlot = page.locator('[data-testid="tavern-script-panel-kuro-esm-shujuku"]');
			await expect(runnerSlot).toHaveClass(/has-ui/);
			await runnerSlot.scrollIntoViewIfNeeded();
			const runnerIframe = runnerSlot.locator("iframe.tavern-script-runner");
			await expect(runnerIframe).toBeVisible();
			const runnerBox = await runnerIframe.boundingBox();
			expect(runnerBox).not.toBeNull();
			expect(runnerBox!.width).toBeGreaterThan(100);
			expect(runnerBox!.height).toBeGreaterThan(20);
			await runnerIframe.contentFrame().locator("#shujuku-panel-btn").click();
			await expect.poll(getChatVars, { timeout: 10_000 }).toMatchObject({
				shujuku_panel_clicked: true,
			});

			await page.screenshot({ path: "/tmp/tavern-helper-esm-verified.png", fullPage: false });

			// 6. Swipe to Greeting 2 -> verify:
			//    - Finding #7: markdownOnly:false regex replaced [[BADGE_RAW]] with 【绯色徽章】
			//    - Finding #6: Greeting 2 widget resolved cross-iframe CustomApi via waitGlobalInitialized
			//    - Finding #3: shujuku_counter stayed 1 (script runner did NOT remount on swipe)
			//    - Finding #4: message_swiped received numeric 0-based message index 0
			await msgCard.locator('[data-testid="msg-swipe-next-btn"]').click();
			await expect(msgCard).not.toContainText("<KURO>");
			await expect(msgCard).not.toContainText("</KURO>");
			await expect(msgCard).not.toContainText("[[BADGE_RAW]]");
			await expect(msgCard).toContainText("夜色降临在库洛学院");
			await expect(msgCard).toContainText("【绯色徽章】");

			const greeting2Iframe = msgCard.locator("iframe.iframe-widget").first();
			await expect(greeting2Iframe).toBeVisible();
			await expect(greeting2Iframe.contentFrame().locator("#kuro-status-hud")).toContainText("绯色状态栏");
			await expect(greeting2Iframe.contentFrame().locator("#kuro-status-hud")).toContainText("HP: 100 / 100");
			await expect(greeting2Iframe.contentFrame().locator("#kuro-api-out")).toHaveText("pong:ok/v7");

			await expect.poll(getChatVars, { timeout: 10_000 }).toMatchObject({
				shujuku_counter: 1,
				swiped_msg_id: 0,
				swiped_msg_id_type: "number",
			});

			await page.screenshot({ path: "/tmp/kuro-greeting2-verified.png", fullPage: false });

			// 7. Finding #8: verify full modal editors for adding Tavern Helper Script & Regex Script (no window.prompt)
			await page.locator("#add-tavern-script-btn").scrollIntoViewIfNeeded();
			await page.locator("#add-tavern-script-btn").click();
			await expect(page.locator("#tavern-script-editor-modal")).toBeVisible();
			await page.locator("#th-script-name").fill("自定义测试脚本");
			await page.locator("#th-script-content").fill("console.log('line1');\nconsole.log('line2');");
			await page.locator("#tavern-script-editor-form button[type='submit']").click();
			await expect(page.locator("#tavern-script-editor-modal")).toBeHidden();
			await expect(page.locator("#tavern-script-list")).toContainText("自定义测试脚本");

			await page.locator("#add-regex-script-btn").scrollIntoViewIfNeeded();
			await page.locator("#add-regex-script-btn").click();
			await expect(page.locator("#regex-script-editor-modal")).toBeVisible();
			await page.locator("#rx-script-name").fill("自定义测试正则");
			await page.locator("#rx-script-find").fill("/\\[\\[TEST\\]\\]/g");
			await page.locator("#rx-script-replace").fill("TEST_OK");
			await page.locator("#regex-script-editor-form button[type='submit']").click();
			await expect(page.locator("#regex-script-editor-modal")).toBeHidden();
			await expect(page.locator("#regex-script-list")).toContainText("自定义测试正则");

			// 8. Zero page errors or console errors (no CSP violations, no SecurityError, no SyntaxError)
			expect(pageErrors).toEqual([]);
			expect(consoleErrors).toEqual([]);
		} finally {
			await new Promise<void>((resolve) => esmHost.server.close(() => resolve()));
		}
	});

	test("requires confirmation before deleting Tavern Helper scripts and Regex scripts (cancel keeps, confirm deletes)", async ({
		page,
		appServer,
	}) => {
		const { baseUrl } = appServer;
		const pageErrors: string[] = [];
		page.on("pageerror", (err) => pageErrors.push(err.message));

		await page.goto(baseUrl);
		await page.getByRole("tab", { name: /Assets/i }).click();

		// Create a global Tavern Helper script via the modal editor
		await page.locator("#add-tavern-script-btn").scrollIntoViewIfNeeded();
		await page.locator("#add-tavern-script-btn").click();
		await expect(page.locator("#tavern-script-editor-modal")).toBeVisible();
		await page.locator("#th-script-name").fill("Guard Test Tavern Script");
		await page.locator("#th-script-content").fill("console.log('guard');");
		await page.locator("#tavern-script-editor-form button[type='submit']").click();
		await expect(page.locator("#tavern-script-editor-modal")).toBeHidden();

		const thRow = page.locator("#tavern-script-list .item-row", { hasText: "Guard Test Tavern Script" });
		await expect(thRow).toBeVisible();

		// Clicking × opens confirmation modal; Cancel keeps the script intact
		await thRow.locator('button[data-testid^="tavern-script-delete-"]').click();
		await expect(page.locator("#confirm-modal")).toBeVisible();
		await page.locator("#confirm-modal-cancel").click();
		await expect(page.locator("#confirm-modal")).toBeHidden();
		await expect(thRow).toBeVisible();

		// Clicking × again and confirming deletes the script
		await thRow.locator('button[data-testid^="tavern-script-delete-"]').click();
		await expect(page.locator("#confirm-modal")).toBeVisible();
		await page.locator("#confirm-modal-confirm").click();
		await expect(page.locator("#confirm-modal")).toBeHidden();
		await expect(thRow).toHaveCount(0);

		// Create a global Regex script via the modal editor
		await page.locator("#add-regex-script-btn").scrollIntoViewIfNeeded();
		await page.locator("#add-regex-script-btn").click();
		await expect(page.locator("#regex-script-editor-modal")).toBeVisible();
		await page.locator("#rx-script-name").fill("Guard Test Regex Script");
		await page.locator("#rx-script-find").fill("/guard/g");
		await page.locator("#rx-script-replace").fill("ok");
		await page.locator("#regex-script-editor-form button[type='submit']").click();
		await expect(page.locator("#regex-script-editor-modal")).toBeHidden();

		const rxRow = page.locator("#regex-script-list .item-row", { hasText: "Guard Test Regex Script" });
		await expect(rxRow).toBeVisible();

		// Clicking × opens confirmation modal; Cancel keeps the regex script intact
		await rxRow.locator('button[data-testid^="regex-script-delete-"]').click();
		await expect(page.locator("#confirm-modal")).toBeVisible();
		await page.locator("#confirm-modal-cancel").click();
		await expect(page.locator("#confirm-modal")).toBeHidden();
		await expect(rxRow).toBeVisible();

		// Clicking × again and confirming deletes the regex script
		await rxRow.locator('button[data-testid^="regex-script-delete-"]').click();
		await expect(page.locator("#confirm-modal")).toBeVisible();
		await page.locator("#confirm-modal-confirm").click();
		await expect(page.locator("#confirm-modal")).toBeHidden();
		await expect(rxRow).toHaveCount(0);

		expect(pageErrors).toEqual([]);
	});
});
