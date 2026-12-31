import {
	extractIframeBlocks,
	generateIframeClientShim,
	isEsModuleScript,
	wrapIframeHtml,
	wrapTavernHelperScriptHtml,
} from "@pi-sillytavern/plugin-compat";
import { describe, expect, it } from "vitest";

describe("Tavern Helper script runner & styled HTML fragment extraction", () => {
	it("detects ES module syntax accurately while ignoring comments and strings", () => {
		expect(isEsModuleScript("import 'https://testingcf.jsdelivr.net/gh/example/mod.js';")).toBe(true);
		expect(isEsModuleScript("import { foo } from 'https://example.com/foo.js';\nconsole.log(foo);")).toBe(true);
		expect(isEsModuleScript("export const x = 1;")).toBe(true);

		// Classic scripts or comments mentioning import should NOT be flagged as ESM
		expect(isEsModuleScript("// import 'https://example.com/a.js'\nconsole.log('classic');")).toBe(false);
		expect(isEsModuleScript("const msg = \"import 'https://example.com/a.js'\"; console.log(msg);")).toBe(false);
		expect(isEsModuleScript("console.log('hello');")).toBe(false);
	});

	it('wraps ES module scripts with <script type="module"> and classic scripts with <script> without blocking CSP', () => {
		const esmHtml = wrapTavernHelperScriptHtml({
			id: "th-esm-1",
			name: "External ESM",
			content: "import 'https://example.com/lib.js';\nconsole.log('ok');",
		});
		expect(esmHtml).toContain('<script type="module"');
		expect(esmHtml).toContain('id="extensions_settings"');
		expect(esmHtml).not.toContain("Content-Security-Policy");
		expect(esmHtml).toContain("script_status");

		const classicHtml = wrapTavernHelperScriptHtml({
			id: "th-classic-1",
			name: "Classic Script",
			content: "window.TavernHelper.eventEmit('classic_ready');",
		});
		expect(classicHtml).not.toContain('<script type="module"');
		expect(classicHtml).toContain("window.TavernHelper.eventEmit");
	});

	it("extracts regex-produced styled HTML fragments into iframe blocks while preserving fenced code and RisuAI inline buttons", () => {
		const input = [
			"欢迎来到学院。",
			'<style>.kuro-hud{background:#111;color:#fff;padding:12px}</style><div class="kuro-hud"><h3>状态栏</h3><p>HP: 100</p></div>',
			"```html\n<div>keep inside fence</div>\n```",
			'<button type="button" class="risu-trigger-btn" data-risu-trigger="ping">Ping</button>',
		].join("\n\n");

		const extracted = extractIframeBlocks(input);
		expect(extracted.blocks).toHaveLength(1);
		expect(extracted.blocks[0].html).toContain('class="kuro-hud"');
		expect(extracted.blocks[0].html).toContain("状态栏");
		expect(wrapIframeHtml(extracted.blocks[0].html)).toContain("window.TavernHelper");
		expect(extracted.textWithPlaceholders).toContain("```html\n<div>keep inside fence</div>\n```");
		expect(extracted.textWithPlaceholders).toContain('class="risu-trigger-btn"');
	});

	it("injects jQuery-lite, SillyTavern.getContext(), updateVariablesWith, setChatMessage, eventOff, errorCatched, and builtin into the iframe client shim", () => {
		const shim = generateIframeClientShim({
			scriptId: "s-1",
			scriptName: "Test Script",
			contextSnapshot: {
				characterId: "char-1",
				userName: "Player",
				characterName: "Kuro",
				chatMessages: [{ name: "Kuro", is_user: false, mes: "Hello <script>alert(1)</script>" }],
			},
		});

		expect(shim).not.toContain("</script>");
		expect(shim).toContain("window.$ = jQueryLite");
		expect(shim).toContain("window.jQuery = jQueryLite");
		expect(shim).toContain("window.SillyTavern");
		expect(shim).toContain("saveSettingsDebounced");
		expect(shim).toContain("eventSource");
		expect(shim).toContain("event_types");
		expect(shim).toContain("updateVariablesWith");
		expect(shim).toContain("setChatMessage");
		expect(shim).toContain("eventOff");
		expect(shim).toContain("errorCatched");
		expect(shim).toContain("builtin");
		expect(shim).toContain("getGlobalWorldbookNames");
	});
});
