import { expect, test } from "../fixtures/app-fixture.ts";

test.describe("Real-world character card iframe & script compatibility E2E", () => {
	test("same-origin script runner accesses window.parent cleanup hooks, Vue/Lodash/Zod v4, SillyTavern.saveChat, #chat .mes DOM, and bare fenced <body> widgets with zero errors", async ({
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

		// Create a character with a Tavern Helper script exercising all real-world card patterns:
		// 1. window.parent.__kuroBubbleCleanup read/write/cleanup (previously threw SecurityError)
		// 2. window.Vue & window._ (real Lodash _.debounce(SillyTavern.saveChat, 10))
		// 3. Zod v4 APIs (z.z.ZodObject, z.z.looseObject, .describe, .prefault, .loose, z.coerce)
		// 4. Synchronous getTavernHelperVersion() >= 3.4.17 & eventOn().stop()
		// 5. Parent DOM transformation of #chat .mes[mesid="0"] .mes_text
		const scriptCode = `
			const pw = window.parent;
			if (typeof pw.__kuroBubbleCleanup === "function") {
				pw.__kuroBubbleCleanup();
			}
			let cleaned = false;
			pw.__kuroBubbleCleanup = function () { cleaned = true; };

			// Verify real Vue 3 and real Lodash 4 inherited from host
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

			// Verify parent DOM #chat .mes[mesid="0"] .mes_text is accessible and mutable
			const injectBadge = () => {
				const chat = pw.document.getElementById("chat");
				const floor0 = chat && chat.querySelector('.mes[mesid="0"] .mes_text');
				if (!floor0) return false;
				let badge = floor0.querySelector("#compat-verified-badge");
				if (!badge) {
					badge = pw.document.createElement("div");
					badge.id = "compat-verified-badge";
					floor0.appendChild(badge);
				}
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
					cleanupType: typeof pw.__kuroBubbleCleanup
				});
				return true;
			};
			if (!injectBadge()) {
				setTimeout(injectBadge, 150);
			}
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
				"document.getElementById('bare-widget-root').dataset.ownRealmVue = String(window.Vue !== window.parent.Vue);",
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

		// 1. Verify bare fenced <body> widget rendered as an iframe.iframe-widget with its own-realm Vue & Lodash
		const widgetIframe = page.locator("iframe.iframe-widget").first();
		await expect(widgetIframe).toBeVisible();
		const widgetRoot = widgetIframe.contentFrame().locator("#bare-widget-root");
		await expect(widgetRoot).toHaveText("Bare Widget Ready");
		await expect(widgetRoot).toHaveAttribute("data-vue-ready", "true");
		await expect(widgetRoot).toHaveAttribute("data-own-realm-vue", "true");
		await expect(widgetIframe.contentFrame().locator("#app #vue-mounted-text")).toHaveText("Iframe Vue Mounted");
		// Verify parent's own <div id="app" class="app-shell"> was NOT overwritten by the iframe's Vue.mount("#app")
		await expect(page.locator("#app.app-shell")).toBeVisible();
		await expect(page.locator("#vue-mounted-text")).toHaveCount(0);

		// 2. Verify script runner mutated parent #chat .mes[mesid="0"] .mes_text with all checks passing
		const badge = page.locator('#chat .mes[mesid="0"] .mes_text #compat-verified-badge');
		await expect(badge).toBeVisible({ timeout: 10000 });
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
			cleanupType: "function",
		});

		// 3. Verify background layer iframe is rendered and stays strictly opaque-origin (no allow-same-origin)
		const bgIframe = page.locator("#risu-background-layer");
		await expect(bgIframe).toHaveCount(1);
		await expect(bgIframe).toHaveAttribute("sandbox", "allow-scripts");

		// 4. Zero runtime errors
		expect(consoleErrors).toEqual([]);
		expect(pageErrors).toEqual([]);
	});
});
