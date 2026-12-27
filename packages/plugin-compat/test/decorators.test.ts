import type { PromptMessage } from "@pi-sillytavern/prompt-engine";
import { describe, expect, it } from "vitest";
import { applyInjectDirectives, parseDecorators, parseInjectDirectives } from "../src/index.ts";

describe("ST-Prompt-Template Decorators & @INJECT Directives", () => {
	it("parses all supported @@ decorators and strips them from cleanContent", () => {
		const raw = [
			"@@activate",
			"@@if getvar('hp') > 0",
			"@@if getvar('inCombat') === true",
			"@@iframe width=100% height=240",
			"@@preload",
			"@@private",
			"@@message_formatting",
			"@@always_enabled",
			"@@generate_before",
			"@@cache_tier 0",
			"Actual prompt body line 1.",
			"Actual prompt body line 2.",
		].join("\n");

		const parsed = parseDecorators(raw);
		expect(parsed.activate).toBe(true);
		expect(parsed.dontActivate).toBe(false);
		expect(parsed.conditions).toEqual(["getvar('hp') > 0", "getvar('inCombat') === true"]);
		expect(parsed.iframe).toBe(true);
		expect(parsed.iframeOptions).toBe("width=100% height=240");
		expect(parsed.preload).toBe(true);
		expect(parsed.isPrivate).toBe(true);
		expect(parsed.messageFormatting).toBe(true);
		expect(parsed.alwaysEnabled).toBe(true);
		expect(parsed.generateBefore).toBe(true);
		expect(parsed.cacheTier).toBe(0);
		expect(parsed.cleanContent).toBe("Actual prompt body line 1.\nActual prompt body line 2.");
	});

	it("parses @@dont_activate, @@only_preload, @@dont_preload, @@generate_after, @@render_before, @@render_after", () => {
		const raw = [
			"@@dont_activate",
			"@@only_preload",
			"@@dont_preload",
			"@@generate_after",
			"@@render_before",
			"@@render_after",
			"@@cache_tier 2",
			"Body",
		].join("\n");

		const parsed = parseDecorators(raw);
		expect(parsed.dontActivate).toBe(true);
		expect(parsed.onlyPreload).toBe(true);
		expect(parsed.dontPreload).toBe(true);
		expect(parsed.generateAfter).toBe(true);
		expect(parsed.renderBefore).toBe(true);
		expect(parsed.renderAfter).toBe(true);
		expect(parsed.cacheTier).toBe(2);
		expect(parsed.cleanContent).toBe("Body");
	});

	it("parses and applies @INJECT directives for targeted blocks, regex replacement, and Tier 2 fallback", () => {
		const raw = [
			"Base text",
			'@INJECT pos=after target="postHistoryInstructions" role=system order=10',
			"Remember to format stats.",
			"@END_INJECT",
			"@INJECT pos=in_chat depth=1 role=user order=20",
			"Fallback Tier 2 directive.",
			"@END_INJECT",
		].join("\n");

		const { directives, contentWithoutDirectives } = parseInjectDirectives(raw);
		expect(contentWithoutDirectives).toBe("Base text");
		expect(directives).toHaveLength(2);
		expect(directives[0]).toMatchObject({
			pos: "after",
			target: "postHistoryInstructions",
			role: "system",
			order: 10,
			tier: 2,
			content: "Remember to format stats.",
		});

		const baseBlocks: PromptMessage[] = [
			{ role: "system", content: "Static system", tier: 0, source: "preset.systemPrompt" },
			{ role: "system", content: "Post history", tier: 2, source: "postHistoryInstructions" },
		];

		const applied = applyInjectDirectives(baseBlocks, directives);
		expect(applied.warnings).toHaveLength(0);
		expect(applied.blocks).toHaveLength(3);
		expect(applied.blocks[2].content).toBe("Remember to format stats.");
		expect(applied.fallbackTier2Injections).toHaveLength(1);
		expect(applied.fallbackTier2Injections[0].content).toBe("Fallback Tier 2 directive.");
		expect(applied.fallbackTier2Injections[0].tier).toBe(2);
	});
});
