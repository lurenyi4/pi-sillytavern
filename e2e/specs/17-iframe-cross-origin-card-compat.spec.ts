import { expect, test } from "../fixtures/app-fixture.ts";

test.describe("Real-world character card iframe & script compatibility E2E", () => {
	test("opaque-origin script runner supports Vue/Lodash/Zod v4, SillyTavern.saveChat, TavernHelper, and bare fenced <body> widgets with zero errors", async ({
		page,
		appServer,
	}) => {
		const { baseUrl } = appServer;
		const consoleErrors: string[] = [];
		const pageErrors: string[] = [];

		page.on("console", (msg) => {
			if (msg.type() === "error") consoleErrors.push(msg.text());
		});
		page.on("pageerror", (err) => {
			pageErrors.push(err.message);
		});

		// Verify SillyTavern-compatible /version endpoint
		const versionRes = await page.request.get(`${baseUrl}/version`);
		expect(versionRes.ok()).toBe(true);
		const versionBody = (await versionRes.json()) as { pkgVersion: string };
		expect(versionBody.pkgVersion).toBeTruthy();

		// Create a character with a Tavern Helper script exercising real-world card patterns
		// inside an opaque-origin sandboxed srcdoc iframe (without allow-same-origin):
		// 1. window.Vue & window._ (Vue 3 loaded in own realm + Lodash _.debounce(SillyTavern.saveChat, 10))
		// 2. Zod v4 APIs (z.z.ZodObject, z.z.looseObject, .describe, .prefault, .loose, z.coerce)
		// 3. Synchronous getTavernHelperVersion() >= 3.4.17 & eventOn().stop()
		// 4. Hidden #world_info_sort_order element and opaque-origin isolation (window.parent.document blocked)
		const scriptCode = `
			let parentDocBlocked = false;
			try {
				void window.parent.document.title;
			} catch (err) {
				parentDocBlocked = err && err.name === "SecurityError";
			}

			// Verify real Vue 3 and Lodash helpers in the iframe's own opaque-origin realm
			const hasVue = Boolean(window.Vue && typeof window.Vue.createApp === "function" && typeof window.Vue.ref === "function");
			const hasLodash = Boolean(window._ && typeof window._.debounce === "function" && typeof window._.escape === "function");

			// Verify _.debounce(SillyTavern.saveChat, 10) does not throw TypeError: Expected a function
			const debouncedSave = window._.debounce(window.SillyTavern.saveChat, 10);
			debouncedSave();
			const chatId = window.SillyTavern.getCurrentChatId();

			// Verify Zod v4 shim APIs used by MVU_ZOD
			const baseSchema = window.z.object({
				hp: window.z.coerce.number().describe("Hit points").prefault(100),
				name: window.z.string().prefault("Hero")
			}).loose();
			const isZodObj = baseSchema instanceof window.z.z.ZodObject;
			const looseSchema = window.z.z.looseObject(baseSchema.shape);
			const parsed = looseSchema.parse({ hp: "42", extra: true });

			// Verify TavernHelper version >= 3.4.17 and eventOn().stop()
			const thVer = window.TavernHelper.getTavernHelperVersion();
			const listener = window.TavernHelper.eventOn("test_evt", () => {});
			const hasStop = typeof listener.stop === "function";
			if (hasStop) listener.stop();

			// Verify #world_info_sort_order exists in script runner DOM
			const sortEl = document.getElementById("world_info_sort_order");
			if (sortEl) sortEl.dispatchEvent(new Event("change"));

			const container = document.getElementById("extensions_settings") || document.body;
			const badge = document.createElement("div");
			badge.id = "compat-verified-badge";
			badge.textContent = JSON.stringify({
				hasVue,
				hasLodash,
				hasChatId: Boolean(chatId),
				isZodObj,
				hp: parsed.hp,
				extra: parsed.extra,
				thVer,
				hasStop,
				hasSortEl: Boolean(sortEl),
				parentDocBlocked
			});
			container.appendChild(badge);
		`;

		// Greeting includes a bare fenced <body>...</body> block (no "html" language tag)
		// that mounts a real reactive Vue 3 app onto #app inside the iframe's own DOM.
		const firstMes = [
			"Opening text",
			"```",
			[
				"<body>",
				"<div id='bare-widget-root'>Bare Widget Ready</div>",
				"<div id='app'></div>",
				"<script>",
				"document.getElementById('bare-widget-root').dataset.vueReady = String(Boolean(window.Vue && window._));",
				"document.getElementById('bare-widget-root').dataset.opaqueOrigin = String(window.origin === 'null');",
				"window.Vue.createApp({ data() { return { msg: 'Iframe Vue Mounted' }; }, template: '<span id=\"vue-mounted-text\">{{ msg }}</span>' }).mount('#app');",
				"</script>",
				"</body>",
			].join(""),
			"```",
		].join("\n");

		const syntheticCard = {
			spec: "chara_card_v3",
			spec_version: "3.0",
			data: {
				name: "Card Compat Regression Char",
				description: "Synthetic card for cross-origin & MVU compatibility E2E",
				first_mes: firstMes,
				extensions: {
					tavern_helper: [
						[
							"scripts",
							[
								{
									type: "script",
									id: "compat-script-1",
									name: "Compat Script",
									content: scriptCode,
									enabled: true,
								},
							],
						],
					],
				},
			},
		};

		const charRes = await page.request.post(`${baseUrl}/api/import`, {
			headers: {
				"content-type": "application/json",
				"x-filename": encodeURIComponent("compat-regression.json"),
			},
			data: Buffer.from(JSON.stringify(syntheticCard), "utf-8"),
		});
		expect(charRes.status()).toBe(201);
		const createdChar = (await charRes.json()) as { id: string; tavernScriptsCount?: number };
		expect(createdChar.tavernScriptsCount).toBe(1);

		// Import a minimal character-scoped Risu module with backgroundEmbedding so #risu-background-layer renders
		const bgModRes = await page.request.post(`${baseUrl}/api/import`, {
			headers: {
				"content-type": "application/json",
				"x-filename": encodeURIComponent("compat-bg-module.json"),
			},
			data: Buffer.from(
				JSON.stringify({
					type: "risuModule",
					id: "compat-bg-mod",
					name: "Compat Background Layer",
					description: "Minimal backgroundEmbedding for opaque-sandbox regression assertion",
					backgroundEmbedding: "<style>body{background:transparent}</style><div id='compat-bg'></div>",
					regex: [],
					trigger: [],
				}),
				"utf-8",
			),
		});
		expect(bgModRes.status()).toBe(201);
		const bgMod = (await bgModRes.json()) as { id: string };
		const patchBgMod = await page.request.patch(`${baseUrl}/api/modules/${encodeURIComponent(bgMod.id)}`, {
			data: { scope: "character", characterIds: [createdChar.id] },
		});
		expect(patchBgMod.ok()).toBe(true);

		const chatRes = await page.request.post(`${baseUrl}/api/chats`, {
			data: { characterId: createdChar.id, title: "Card Compat E2E Chat" },
		});
		expect(chatRes.ok()).toBe(true);

		await page.goto(baseUrl);
		const chatRow = page.locator("#chat-list .item-row", { hasText: "Card Compat E2E Chat" });
		await expect(chatRow).toBeVisible();
		await chatRow.locator(".item-name-btn").click();

		// 1. Verify bare fenced <body> widget rendered as an opaque-origin iframe.iframe-widget with its own-realm Vue & Lodash
		const widgetIframe = page.locator("iframe.iframe-widget").first();
		await expect(widgetIframe).toBeVisible();
		const widgetSandbox = (await widgetIframe.getAttribute("sandbox")) ?? "";
		expect(widgetSandbox).not.toContain("allow-same-origin");
		const widgetRoot = widgetIframe.contentFrame().locator("#bare-widget-root");
		await expect(widgetRoot).toHaveText("Bare Widget Ready");
		await expect(widgetRoot).toHaveAttribute("data-vue-ready", "true");
		await expect(widgetRoot).toHaveAttribute("data-opaque-origin", "true");
		await expect(widgetIframe.contentFrame().locator("#app #vue-mounted-text")).toHaveText("Iframe Vue Mounted");
		// Verify parent's own <div id="app" class="app-shell"> was NOT overwritten by the iframe's Vue.mount("#app")
		await expect(page.locator("#app.app-shell")).toBeVisible();
		await expect(page.locator("#vue-mounted-text")).toHaveCount(0);

		// 2. Verify script runner executed inside its own opaque-origin iframe with all checks passing
		const scriptIframe = page.locator("iframe.tavern-script-runner").first();
		await expect(scriptIframe).toHaveCount(1);
		const scriptSandbox = (await scriptIframe.getAttribute("sandbox")) ?? "";
		expect(scriptSandbox).not.toContain("allow-same-origin");
		const badge = scriptIframe.contentFrame().locator("#compat-verified-badge");
		await expect(badge).toHaveCount(1, { timeout: 10000 });
		const report = JSON.parse((await badge.textContent()) ?? "{}") as Record<string, unknown>;
		expect(report).toEqual({
			hasVue: true,
			hasLodash: true,
			hasChatId: true,
			isZodObj: true,
			hp: 42,
			extra: true,
			thVer: "3.5.0",
			hasStop: true,
			hasSortEl: true,
			parentDocBlocked: true,
		});

		// 3. Verify background layer iframe is rendered and stays strictly opaque-origin (no allow-same-origin)
		const bgIframe = page.locator("#risu-background-layer");
		await expect(bgIframe).toHaveCount(1);
		await expect(bgIframe).toHaveAttribute("sandbox", "allow-scripts");

		// 4. Zero runtime errors
		expect(consoleErrors).toEqual([]);
		expect(pageErrors).toEqual([]);
	});

	test("delivers iframe_events.MESSAGE_IFRAME_RENDER_STARTED and MESSAGE_IFRAME_RENDER_ENDED to Tavern Helper listeners", async ({
		page,
		appServer,
	}) => {
		const { baseUrl } = appServer;
		const consoleErrors: string[] = [];
		const pageErrors: string[] = [];
		page.on("console", (msg) => {
			if (msg.type() === "error") consoleErrors.push(msg.text());
		});
		page.on("pageerror", (err) => {
			pageErrors.push(err.message);
		});

		const eventCard = {
			spec: "chara_card_v2",
			spec_version: "2.0",
			data: {
				name: "Iframe Events E2E Card",
				description: "Verifies iframe_events render started and ended emissions.",
				personality: "",
				scenario: "",
				first_mes: "Greeting 1 plain text (waits for script runner subscription).",
				alternate_greetings: [
					[
						"Greeting 2 with widget:",
						"```html",
						"<!DOCTYPE html><html><body><div id='iframe-events-widget'>Widget Ready</div></body></html>",
						"```",
					].join("\n"),
				],
				mes_example: "",
				creator_notes: "",
				system_prompt: "",
				post_history_instructions: "",
				tags: [],
				creator: "e2e",
				character_version: "1.0",
				extensions: {
					tavern_helper: {
						scripts: [
							{
								id: "iframe-events-listener",
								name: "Iframe Events Listener",
								enabled: true,
								content: [
									"const seen = { started: [], ended: [] };",
									"const syncBadge = () => {",
									"  let el = document.getElementById('iframe-events-badge');",
									"  if (!el) {",
									"    el = document.createElement('div');",
									"    el.id = 'iframe-events-badge';",
									"    document.body.appendChild(el);",
									"  }",
									"  el.textContent = JSON.stringify(seen);",
									"};",
									"window.eventOn(window.iframe_events.MESSAGE_IFRAME_RENDER_STARTED, (blockId) => {",
									"  seen.started.push(String(blockId));",
									"  syncBadge();",
									"});",
									"window.eventOn(window.iframe_events.MESSAGE_IFRAME_RENDER_ENDED, (blockId) => {",
									"  seen.ended.push(String(blockId));",
									"  syncBadge();",
									"});",
									"syncBadge();",
								].join("\n"),
							},
						],
					},
				},
			},
		};

		const charRes = await page.request.post(`${baseUrl}/api/import`, {
			headers: {
				"content-type": "application/json",
				"x-filename": encodeURIComponent("iframe-events-card.json"),
			},
			data: Buffer.from(JSON.stringify(eventCard), "utf-8"),
		});
		expect(charRes.status()).toBe(201);
		const createdChar = (await charRes.json()) as { id: string };

		const chatRes = await page.request.post(`${baseUrl}/api/chats`, {
			data: { characterId: createdChar.id, title: "Iframe Events E2E Chat" },
		});
		expect(chatRes.ok()).toBe(true);

		await page.goto(baseUrl);
		const chatRow = page.locator("#chat-list .item-row", { hasText: "Iframe Events E2E Chat" });
		await expect(chatRow).toBeVisible();
		await chatRow.locator(".item-name-btn").click();

		// Wait until the Tavern Helper script runner has subscribed to iframe_events
		const scriptIframe = page.locator("iframe.tavern-script-runner").first();
		await expect(scriptIframe).toHaveCount(1);
		const badge = scriptIframe.contentFrame().locator("#iframe-events-badge");
		await expect(badge).toHaveCount(1, { timeout: 10000 });

		// Swipe to Greeting 2, which mounts a message iframe widget
		await page.locator('[data-testid="msg-swipe-next-btn"]').first().click();

		const widgetIframe = page.locator("iframe.iframe-widget").first();
		await expect(widgetIframe).toBeVisible();
		await expect(widgetIframe.contentFrame().locator("#iframe-events-widget")).toHaveText("Widget Ready");

		// Verify the listener received both MESSAGE_IFRAME_RENDER_STARTED and MESSAGE_IFRAME_RENDER_ENDED
		await expect
			.poll(async () => {
				const raw = (await badge.textContent()) ?? "{}";
				const parsed = JSON.parse(raw) as { started?: string[]; ended?: string[] };
				return (parsed.started?.length ?? 0) > 0 && (parsed.ended?.length ?? 0) > 0;
			})
			.toBe(true);

		const finalReport = JSON.parse((await badge.textContent()) ?? "{}") as {
			started: string[];
			ended: string[];
		};
		expect(finalReport.started.length).toBeGreaterThanOrEqual(1);
		expect(finalReport.ended.length).toBeGreaterThanOrEqual(1);
		expect(finalReport.ended).toContain(finalReport.started[0]);
		expect(consoleErrors).toEqual([]);
		expect(pageErrors).toEqual([]);
	});

	test("Kivotos (基沃托斯 / 碧蓝档案大世界) text-fenced <!DOCTYPE html> homepage mounts interactive auto-resized iframe instead of <pre><code> with zero pageerrors", async ({
		page,
		appServer,
	}) => {
		const { baseUrl } = appServer;
		const consoleErrors: string[] = [];
		const pageErrors: string[] = [];

		page.on("console", (msg) => {
			if (msg.type() === "error") consoleErrors.push(msg.text());
		});
		page.on("pageerror", (err) => {
			pageErrors.push(err.message);
		});

		const kivotosFirstMes = [
			"```text",
			"<!DOCTYPE html>",
			'<html lang="zh-CN">',
			"<head>",
			'  <meta charset="UTF-8">',
			'  <meta name="viewport" content="width=device-width, initial-scale=1.0">',
			"  <title>碧蓝档案大世界</title>",
			"  <style>",
			"    body { margin: 0; padding: 24px; font-family: system-ui, sans-serif; background: linear-gradient(135deg, #0b1b36, #142c54); color: #eef6ff; min-height: 220px; }",
			"    .hero { border: 1px solid rgba(96, 165, 250, 0.45); border-radius: 12px; padding: 20px; background: rgba(15, 23, 42, 0.72); }",
			"    .title { margin: 0 0 8px; font-size: 22px; color: #7dd3fc; }",
			"    .btn { margin-top: 12px; padding: 8px 16px; border-radius: 8px; border: none; background: #38bdf8; color: #082f49; font-weight: 700; cursor: pointer; }",
			"  </style>",
			"</head>",
			"<body>",
			'  <div class="hero">',
			'    <h1 class="title" id="kivotos-title">碧蓝档案大世界</h1>',
			'    <p id="kivotos-subtitle">基沃托斯 · 夏莱终端已连接</p>',
			'    <button type="button" class="btn" id="kivotos-enter-btn">进入基沃托斯</button>',
			'    <div id="kivotos-status">待命</div>',
			"  </div>",
			"  <script>",
			"    document.getElementById('kivotos-enter-btn').addEventListener('click', function () {",
			"      document.getElementById('kivotos-status').textContent = '已连接夏莱';",
			"    });",
			"  </script>",
			"</body>",
			"</html>",
			"```",
		].join("\n");

		const kivotosSwipe2 = [
			"```text",
			"<!DOCTYPE html>",
			'<html lang="zh-CN">',
			'<head><meta charset="UTF-8"><title>基沃托斯 · 备选开场</title></head>',
			'<body style="margin:0;padding:16px;background:#10223d;color:#e0f2fe">',
			'<div id="swipe2-banner">夏莱任务面板</div>',
			"<script>",
			"/*",
			"```",
			"inner fenced sample",
			"```",
			"*/",
			"document.getElementById('swipe2-banner').dataset.hasSnippet = 'true';",
			"</script>",
			"</body></html>```",
			"",
			"```js",
			'const notAnIframe = "<!DOCTYPE html><html><body>plain code</body></html>";',
			"```",
		].join("\n");

		const kivotosCard = {
			spec: "chara_card_v3",
			spec_version: "3.0",
			data: {
				name: "基沃托斯",
				description: "碧蓝档案大世界 RPG 卡",
				first_mes: kivotosFirstMes,
				alternate_greetings: [kivotosSwipe2],
			},
		};

		const importRes = await page.request.post(`${baseUrl}/api/import`, {
			headers: {
				"content-type": "application/json",
				"x-filename": encodeURIComponent("kivotos-ba-world.json"),
			},
			data: Buffer.from(JSON.stringify(kivotosCard), "utf-8"),
		});
		expect(importRes.status()).toBe(201);
		const createdChar = (await importRes.json()) as { id: string };

		const chatRes = await page.request.post(`${baseUrl}/api/chats`, {
			data: { characterId: createdChar.id, title: "基沃托斯主页测试" },
		});
		expect(chatRes.ok()).toBe(true);

		await page.goto(baseUrl);
		const chatRow = page.locator("#chat-list .item-row", { hasText: "基沃托斯主页测试" });
		await expect(chatRow).toBeVisible();
		await chatRow.locator(".item-name-btn").click();

		// 1. An interactive <iframe> is mounted and rendered with non-zero height and expected HTML content
		const iframe = page.locator("iframe.iframe-widget").first();
		await expect(iframe).toBeVisible({ timeout: 10000 });
		const frame = iframe.contentFrame();
		await expect(frame.locator("#kivotos-title")).toHaveText("碧蓝档案大世界");
		await expect(frame.locator("#kivotos-status")).toHaveText("待命");
		await frame.locator("#kivotos-enter-btn").click();
		await expect(frame.locator("#kivotos-status")).toHaveText("已连接夏莱");

		await expect
			.poll(async () => {
				const box = await iframe.boundingBox();
				return box ? box.height : 0;
			})
			.toBeGreaterThan(150);

		// 2. Visible DOM must NOT expose raw <!DOCTYPE html> code-block text (<pre><code>)
		const messageBody = page.locator(".message .message-body").first();
		await expect(messageBody.locator("pre code")).toHaveCount(0);
		const bodyText = (await messageBody.textContent()) ?? "";
		expect(bodyText).not.toContain("<!DOCTYPE html>");
		expect(bodyText).not.toContain("<html lang=");

		// 3. Swipe to Greeting 2: inline </html>``` + <script> backticks still mounts iframe while ordinary js code stays <pre><code>
		await page.locator('[data-testid="msg-swipe-next-btn"]').first().click();
		const swipe2Iframe = page.locator("iframe.iframe-widget").first();
		await expect(swipe2Iframe).toBeVisible({ timeout: 10000 });
		await expect(swipe2Iframe.contentFrame().locator("#swipe2-banner")).toHaveText("夏莱任务面板");
		await expect(swipe2Iframe.contentFrame().locator("#swipe2-banner")).toHaveAttribute("data-has-snippet", "true");
		const jsCodeBlock = page.locator('.message .message-body [data-testid="md-code-block"]').first();
		await expect(jsCodeBlock).toBeVisible();
		await expect(jsCodeBlock.locator(".md-code-lang")).toHaveText("js");
		await expect(jsCodeBlock.locator("pre code")).toContainText("notAnIframe");

		// 4. Zero pageerrors / console errors
		expect(consoleErrors).toEqual([]);
		expect(pageErrors).toEqual([]);
	});

	test("Kivotos V1.6 regex_scripts (cover ``` text, opening ``` text, story beautifier ```text with leading HTML comments) all mount real iframes with zero raw <!DOCTYPE html> code blocks", async ({
		page,
		appServer,
	}) => {
		const { baseUrl } = appServer;
		const consoleErrors: string[] = [];
		const pageErrors: string[] = [];

		page.on("console", (msg) => {
			if (msg.type() === "error") consoleErrors.push(msg.text());
		});
		page.on("pageerror", (err) => {
			pageErrors.push(err.message);
		});

		const kivotosV16Card = {
			spec: "chara_card_v3",
			spec_version: "3.0",
			data: {
				name: "在基沃托斯跟学生们涩涩的日子V1.6",
				description: "碧蓝档案大世界 V1.6 真实正则路径回归测试",
				first_mes: "【碧蓝档案封面】",
				alternate_greetings: [
					"【碧蓝档案开局】",
					[
						"<ba_story>夏莱办公桌上的终端亮起蓝光，新的日常正式开始。</ba_story>",
						"",
						"``` js",
						'const inertSnippet = "<!DOCTYPE html><html><body>code only</body></html>";',
						"```",
					].join("\n"),
				],
				extensions: {
					regex_scripts: [
						{
							id: "kivotos-v16-opening",
							scriptName: "碧蓝档案开局",
							findRegex: "/【碧蓝档案开局】/g",
							replaceString: [
								"``` text",
								"<!DOCTYPE html>",
								'<html lang="zh-CN">',
								'<head><meta charset="UTF-8"><title>碧蓝档案开局</title>',
								"<style>body{margin:0;padding:24px;min-height:180px;background:#0f172a;color:#e0f2fe;font-family:system-ui,sans-serif}</style>",
								"</head>",
								"<body>",
								'  <h2 id="opening-heading">基沃托斯 · 开局选择</h2>',
								'  <button type="button" id="opening-btn">选择夏莱路线</button>',
								'  <div id="opening-state">未选择</div>',
								"  <script>document.getElementById('opening-btn').addEventListener('click',function(){document.getElementById('opening-state').textContent='已进入夏莱路线';});</script>",
								"</body>",
								"</html>",
								"```",
							].join("\n"),
							trimStrings: [],
							placement: [2],
							disabled: false,
							markdownOnly: true,
							promptOnly: false,
							runOnEdit: true,
							substituteRegex: 0,
						},
						{
							id: "kivotos-v16-cover",
							scriptName: "碧蓝档案封面",
							findRegex: "/【碧蓝档案封面】/g",
							replaceString: [
								"``` text",
								"<!DOCTYPE html>",
								'<html lang="zh-CN">',
								'<head><meta charset="UTF-8"><title>碧蓝档案封面</title>',
								"<style>body{margin:0;padding:24px;min-height:200px;background:linear-gradient(135deg,#082f49,#1e3a8a);color:#f0f9ff;font-family:system-ui,sans-serif}</style>",
								"</head>",
								"<body>",
								'  <h1 id="cover-title">碧蓝档案封面 · V1.6</h1>',
								'  <p id="cover-sub">空间空格围栏 ``` text 渲染正常</p>',
								"</body>",
								"</html>",
								"```",
							].join("\n"),
							trimStrings: [],
							placement: [2],
							disabled: false,
							markdownOnly: true,
							promptOnly: false,
							runOnEdit: true,
							substituteRegex: 0,
						},
						{
							id: "kivotos-v16-body-beautifier",
							scriptName: "碧蓝档案正文美化-外链版",
							findRegex: "/<ba_story>([\\s\\S]*?)<\\/ba_story>/g",
							replaceString: [
								"```text",
								"<!-- 碧蓝档案正文美化-外链版",
								"  version: 1.6",
								"  note: leading multiline HTML comment before DOCTYPE",
								"-->",
								"<!DOCTYPE html>",
								'<html lang="zh-CN">',
								'<head><meta charset="UTF-8"><title>正文美化</title>',
								"<style>body{margin:0;padding:20px;min-height:180px;background:#111827;color:#f8fafc;font-family:system-ui,sans-serif}.story-box{border-left:4px solid #38bdf8;padding:12px 16px;background:#1e293b}</style>",
								"</head>",
								"<body>",
								'  <div class="story-box" id="story-beautified">$1</div>',
								"</body>",
								"</html>",
								"```",
							].join("\n"),
							trimStrings: [],
							placement: [2],
							disabled: false,
							markdownOnly: true,
							promptOnly: false,
							runOnEdit: true,
							substituteRegex: 0,
						},
					],
				},
			},
		};

		const importRes = await page.request.post(`${baseUrl}/api/import`, {
			headers: {
				"content-type": "application/json",
				"x-filename": encodeURIComponent("kivotos-v16-real-paths.json"),
			},
			data: Buffer.from(JSON.stringify(kivotosV16Card), "utf-8"),
		});
		expect(importRes.status()).toBe(201);
		const createdChar = (await importRes.json()) as { id: string };

		const chatRes = await page.request.post(`${baseUrl}/api/chats`, {
			data: { characterId: createdChar.id, title: "基沃托斯V1.6三路径验证" },
		});
		expect(chatRes.ok()).toBe(true);

		await page.goto(baseUrl);
		const chatRow = page.locator("#chat-list .item-row", { hasText: "基沃托斯V1.6三路径验证" });
		await expect(chatRow).toBeVisible();
		await chatRow.locator(".item-name-btn").click();

		// Path 1: Cover (【碧蓝档案封面】 -> regex_scripts[1] with "``` text\n<!DOCTYPE html>")
		const coverIframe = page.locator("iframe.iframe-widget").first();
		await expect(coverIframe).toBeVisible({ timeout: 10000 });
		await expect(coverIframe.contentFrame().locator("#cover-title")).toHaveText("碧蓝档案封面 · V1.6");
		await expect.poll(async () => (await coverIframe.boundingBox())?.height ?? 0).toBeGreaterThan(150);
		const msgBody = page.locator(".message .message-body").first();
		await expect(msgBody.locator("pre code")).toHaveCount(0);
		expect((await msgBody.textContent()) ?? "").not.toContain("<!DOCTYPE html>");

		// Path 2: Opening swipe (【碧蓝档案开局】 -> regex_scripts[0] with "``` text\n<!DOCTYPE html>")
		await page.locator('[data-testid="msg-swipe-next-btn"]').first().click();
		const openingIframe = page.locator("iframe.iframe-widget").first();
		await expect(openingIframe).toBeVisible({ timeout: 10000 });
		const openingFrame = openingIframe.contentFrame();
		await expect(openingFrame.locator("#opening-heading")).toHaveText("基沃托斯 · 开局选择");
		await openingFrame.locator("#opening-btn").click();
		await expect(openingFrame.locator("#opening-state")).toHaveText("已进入夏莱路线");
		await expect.poll(async () => (await openingIframe.boundingBox())?.height ?? 0).toBeGreaterThan(150);
		await expect(msgBody.locator("pre code")).toHaveCount(0);
		expect((await msgBody.textContent()) ?? "").not.toContain("<!DOCTYPE html>");

		// Path 3: Story body beautifier (regex_scripts[7] with "```text\n<!-- ... -->\n<!DOCTYPE html>")
		await page.locator('[data-testid="msg-swipe-next-btn"]').first().click();
		const storyIframe = page.locator("iframe.iframe-widget").first();
		await expect(storyIframe).toBeVisible({ timeout: 10000 });
		await expect(storyIframe.contentFrame().locator("#story-beautified")).toContainText("夏莱办公桌上的终端亮起蓝光");
		await expect.poll(async () => (await storyIframe.boundingBox())?.height ?? 0).toBeGreaterThan(150);
		// Ordinary "``` js" code block remains inert with clean language badge "js", while zero raw <!DOCTYPE html> HTML doc leaks
		const jsBlock = msgBody.locator('[data-testid="md-code-block"]').first();
		await expect(jsBlock).toBeVisible();
		await expect(jsBlock.locator(".md-code-lang")).toHaveText("js");
		await expect(jsBlock.locator("pre code")).toContainText("inertSnippet");
		expect((await msgBody.textContent()) ?? "").not.toContain("碧蓝档案正文美化-外链版");

		expect(consoleErrors).toEqual([]);
		expect(pageErrors).toEqual([]);
	});
});
