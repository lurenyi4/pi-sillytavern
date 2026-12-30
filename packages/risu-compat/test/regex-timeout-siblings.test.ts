import type { RegexScript, TriggerScript } from "@pi-sillytavern/core";
import { describe, expect, it } from "vitest";
import { applyRegexScripts, InMemoryTriggerHost, TriggerEngine } from "../src/index.ts";

describe("Sibling untrusted-regex timeout guards (risu-compat)", () => {
	it("aborts adversarial /a+b/ in applyRegexScripts against 100k 'a's in < 500ms without hanging", () => {
		const evil = "a".repeat(100_000);
		const scripts: RegexScript[] = [
			{
				id: "evil-rx",
				scriptName: "Adversarial Script",
				findRegex: "/a+b/g",
				replaceString: "REPLACED",
				trimStrings: [],
				placement: ["ai_output"],
				disabled: false,
				markdownOnly: false,
				promptOnly: false,
				runOnEdit: true,
				substituteRegex: 0,
			},
		];

		const t0 = Date.now();
		const out = applyRegexScripts(evil, scripts, { stage: "editoutput" });
		const elapsed = Date.now() - t0;
		expect(elapsed).toBeLessThan(500);
		expect(out).toBe(evil);

		// Normal script continues to work accurately
		const normalOut = applyRegexScripts("aaab and ab", scripts, { stage: "editoutput" });
		expect(normalOut).toBe("REPLACED and REPLACED");
	});

	it("aborts adversarial /a+b/ in TriggerEngine exists(regex) against 100k 'a's in < 500ms without hanging", async () => {
		const evil = "a".repeat(100_000);
		const host = new InMemoryTriggerHost({
			name: "Lyra",
			chat: [{ role: "user", data: evil }],
		});

		const scripts: TriggerScript[] = [
			{
				comment: "Adversarial Regex Trigger",
				type: "input",
				conditions: [{ type: "exists", value: "a+b", type2: "regex", depth: 1 }],
				effect: [{ type: "setvar", operator: "=", var: "matched", value: "yes" }],
			},
		];

		const engine = new TriggerEngine();
		try {
			const t0 = Date.now();
			await engine.runTriggers("input", scripts, host);
			const elapsed = Date.now() - t0;
			expect(elapsed).toBeLessThan(500);
			expect(host.getChatVar("matched")).toBe("");

			// Legitimate regex condition still matches
			const legitHost = new InMemoryTriggerHost({
				name: "Lyra",
				chat: [{ role: "user", data: "prefix aaab suffix" }],
			});
			await engine.runTriggers("input", scripts, legitHost);
			expect(legitHost.getChatVar("matched")).toBe("yes");
		} finally {
			engine.dispose();
		}
	});
});
