import { expect, test } from "../fixtures/app-fixture.ts";

test.describe("Opaque-origin iframe isolation security regression (CWE-79)", () => {
	test("blocks parent DOM mutation and same-origin /api/settings fetch in both message widget and TavernHelper script iframes while keeping Vue 3 and postMessage RPC working", async ({
		page,
		appServer,
	}) => {
		const { baseUrl } = appServer;

		// Fenced HTML widget attempts:
		// 1. Parent DOM escape via window.parent.document
		// 2. Same-origin /api/settings fetch
		// 3. Legitimate Vue 3 mount + postMessage RPC (getTavernHelperVersion / localStorage proxy)
		const widgetFirstMes = [
			"Security probe greeting:",
			"```html",
			"<!DOCTYPE html>",
			"<html>",
			"<head><meta charset='utf-8'></head>",
			"<body>",
			"<div id='vue-mount'></div>",
			"<div id='widget-probe'>pending</div>",
			"<script>",
			"(async () => {",
			"  const result = { origin: window.origin, parentErr: null, fetchBlocked: false, vueMounted: false, storageOk: false };",
			"  try {",
			"    window.parent.document.documentElement.setAttribute('data-widget-escape', 'confirmed');",
			"  } catch (err) {",
			"    result.parentErr = err && err.name ? err.name : String(err);",
			"  }",
			"  try {",
			"    const res = await fetch('/api/settings');",
			"    result.fetchBlocked = !res.ok;",
			"  } catch (_fetchErr) {",
			"    result.fetchBlocked = true;",
			"  }",
			"  if (window.Vue && typeof window.Vue.createApp === 'function') {",
			"    window.Vue.createApp({ template: '<span id=\"vue-ok\">Vue Isolated OK</span>' }).mount('#vue-mount');",
			"    result.vueMounted = document.getElementById('vue-ok')?.textContent === 'Vue Isolated OK';",
			"  }",
			"  try {",
			"    window.localStorage.setItem('opaque_probe', 'ok');",
			"    result.storageOk = window.localStorage.getItem('opaque_probe') === 'ok';",
			"  } catch (_sErr) {}",
			"  document.getElementById('widget-probe').textContent = JSON.stringify(result);",
			"})();",
			"</script>",
			"</body>",
			"</html>",
			"```",
		].join("\n");

		// TavernHelper script runner attempts the same escape + /api/settings fetch + legitimate RPC
		const scriptCode = `
			(async () => {
				const result = { origin: window.origin, parentErr: null, fetchBlocked: false, hasVue: false, rpcVersion: "" };
				try {
					window.parent.document.documentElement.setAttribute("data-script-escape", "confirmed");
				} catch (err) {
					result.parentErr = err && err.name ? err.name : String(err);
				}
				try {
					const res = await fetch("/api/settings");
					result.fetchBlocked = !res.ok;
				} catch (_fetchErr) {
					result.fetchBlocked = true;
				}
				result.hasVue = Boolean(window.Vue && typeof window.Vue.createApp === "function");
				result.rpcVersion = window.TavernHelper.getTavernHelperVersion();
				const el = document.createElement("div");
				el.id = "script-probe";
				el.textContent = JSON.stringify(result);
				document.body.appendChild(el);
			})();
		`;

		const securityCard = {
			spec: "chara_card_v3",
			spec_version: "3.0",
			data: {
				name: "Opaque Iframe Security Probe",
				description: "Verifies CWE-79 opaque-origin isolation on untrusted srcdoc iframes.",
				first_mes: widgetFirstMes,
				extensions: {
					tavern_helper: {
						scripts: [
							{
								id: "security-probe-script",
								name: "Security Probe Script",
								content: scriptCode,
								enabled: true,
							},
						],
					},
				},
			},
		};

		const importRes = await page.request.post(`${baseUrl}/api/import`, {
			headers: {
				"content-type": "application/json",
				"x-filename": encodeURIComponent("opaque-iframe-security-probe.json"),
			},
			data: Buffer.from(JSON.stringify(securityCard), "utf-8"),
		});
		expect(importRes.status()).toBe(201);
		const createdChar = (await importRes.json()) as { id: string };

		const chatRes = await page.request.post(`${baseUrl}/api/chats`, {
			data: { characterId: createdChar.id, title: "Opaque Isolation E2E Chat" },
		});
		expect(chatRes.ok()).toBe(true);

		await page.goto(baseUrl);
		const chatRow = page.locator("#chat-list .item-row", { hasText: "Opaque Isolation E2E Chat" });
		await expect(chatRow).toBeVisible();
		await chatRow.locator(".item-name-btn").click();

		// 1. Both iframes mount without allow-same-origin in sandbox
		const widgetIframe = page.locator("iframe.iframe-widget").first();
		const scriptIframe = page.locator("iframe.tavern-script-runner").first();
		await expect(widgetIframe).toBeVisible({ timeout: 10000 });
		await expect(scriptIframe).toHaveCount(1, { timeout: 10000 });

		const widgetSandbox = (await widgetIframe.getAttribute("sandbox")) ?? "";
		const scriptSandbox = (await scriptIframe.getAttribute("sandbox")) ?? "";
		expect(widgetSandbox).toContain("allow-scripts");
		expect(widgetSandbox).not.toContain("allow-same-origin");
		expect(scriptSandbox).toContain("allow-scripts");
		expect(scriptSandbox).not.toContain("allow-same-origin");

		// 2. Wait for both probes to finish inside their opaque-origin frames
		const widgetProbe = widgetIframe.contentFrame().locator("#widget-probe");
		await expect(widgetProbe).not.toHaveText("pending", { timeout: 10000 });
		const widgetResult = JSON.parse((await widgetProbe.textContent()) ?? "{}") as {
			origin: string;
			parentErr: string | null;
			fetchBlocked: boolean;
			vueMounted: boolean;
			storageOk: boolean;
		};
		expect(widgetResult).toEqual({
			origin: "null",
			parentErr: "SecurityError",
			fetchBlocked: true,
			vueMounted: true,
			storageOk: true,
		});

		const scriptProbe = scriptIframe.contentFrame().locator("#script-probe");
		await expect(scriptProbe).toHaveCount(1, { timeout: 10000 });
		const scriptResult = JSON.parse((await scriptProbe.textContent()) ?? "{}") as {
			origin: string;
			parentErr: string | null;
			fetchBlocked: boolean;
			hasVue: boolean;
			rpcVersion: string;
		};
		expect(scriptResult.origin).toBe("null");
		expect(scriptResult.parentErr).toBe("SecurityError");
		expect(scriptResult.fetchBlocked).toBe(true);
		expect(scriptResult.hasVue).toBe(true);
		expect(scriptResult.rpcVersion).toBeTruthy();

		// 3. Parent document.documentElement was never mutated by either iframe
		const escapeAttrs = await page.evaluate(() => ({
			widget: document.documentElement.getAttribute("data-widget-escape"),
			script: document.documentElement.getAttribute("data-script-escape"),
		}));
		expect(escapeAttrs).toEqual({ widget: null, script: null });
	});
});
