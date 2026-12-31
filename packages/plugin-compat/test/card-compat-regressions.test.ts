import { describe, expect, it } from "vitest";
import {
	extractIframeBlocks,
	generateIframeClientShim,
	TAVERN_HELPER_VERSION,
	wrapTavernHelperScriptHtml,
} from "../src/index.ts";

describe("real-world character card compatibility regressions", () => {
	it("bumps TAVERN_HELPER_VERSION to >= 3.4.17 for MVU compatibility", () => {
		const [major, minor, patch] = TAVERN_HELPER_VERSION.split(".").map(Number);
		expect(major).toBeGreaterThanOrEqual(3);
		expect(major > 3 || minor > 4 || (minor === 4 && patch >= 17)).toBe(true);
	});

	it("extracts bare fenced HTML document/body blocks without language tag while leaving code fences untouched", () => {
		const bodyFence = [
			"Intro",
			"```",
			"<body><div id='app'>Hi</div><script>console.log(1)</script></body>",
			"```",
		].join("\n");
		const extracted = extractIframeBlocks(bodyFence);
		expect(extracted.blocks).toHaveLength(1);
		expect(extracted.blocks[0].html).toContain("<div id='app'>Hi</div>");
		expect(extracted.textWithPlaceholders).toContain("<!--PI_ST_IFRAME:iframe-block-1-->");

		const plainCodeFence = ["Intro", "```", "const a = 1;\nconsole.log(a);", "```"].join("\n");
		const untouched = extractIframeBlocks(plainCodeFence);
		expect(untouched.blocks).toHaveLength(0);
		expect(untouched.textWithPlaceholders).toBe(plainCodeFence);
	});

	it("emits SillyTavern, Vue/Lodash inheritance, Zod v4, jQuery, and synchronous worldbook/version shims", () => {
		const shim = generateIframeClientShim({
			scriptId: "s-1",
			scriptName: "TestScript",
			contextSnapshot: {
				chatId: "chat-42",
				characterId: "char-1",
				characterName: "Kuro",
				userName: "Player",
				charWorldbooks: { primary: "KuroBook", additional: ["ExtraBook"] },
				worldbookNames: ["KuroBook", "ExtraBook", "GlobalBook"],
				globalWorldbookNames: ["GlobalBook"],
			},
		});

		// Same-origin Vue 3 & Lodash 4 inheritance
		expect(shim).toContain("window.parent.Vue");
		expect(shim).toContain("window.parent._");

		// Direct SillyTavern.* methods (e.g. _.debounce(SillyTavern.saveChat, 1000))
		expect(shim).toContain("window.SillyTavern = stContext;");
		expect(shim).toContain("saveChat:");
		expect(shim).toContain("getCurrentChatId:");
		expect(shim).toContain("loadWorldInfo:");
		expect(shim).toContain("POPUP_RESULT:");

		// Synchronous worldbook & version getters + event .stop() + postMessage sanitization
		expect(shim).toContain("KuroBook");
		expect(shim).toContain("unsub.stop = unsub;");
		expect(shim).toContain("function sanitizeForPostMessage");

		// Permissions-Policy unload -> pagehide remap and focus guard
		expect(shim).toContain('type === "unload" ? "pagehide"');
		expect(shim).toContain("HTMLElement.prototype.focus");

		// Zod v4 & jQuery helpers
		expect(shim).toContain("ZodObject");
		expect(shim).toContain("looseObject:");
		expect(shim).toContain(".prefault =");
		expect(shim).toContain("prettifyError:");
		expect(shim).toContain("toArray:");
		expect(shim).toContain("load:");
	});

	it("includes hidden #world_info_sort_order select inside script runner documents", () => {
		const html = wrapTavernHelperScriptHtml({
			id: "sort-script",
			name: "Worldbook Sort",
			content: "document.getElementById('world_info_sort_order').dispatchEvent(new Event('change'));",
		});
		expect(html).toContain('id="world_info_sort_order"');
	});
});
