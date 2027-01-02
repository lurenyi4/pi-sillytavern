import { applyRegexScripts, encodeRisum, parseCharacterCard, writeZip } from "@pi-sillytavern/risu-compat";
import { describe, expect, it } from "vitest";
import { prepareCliCompatState } from "../src/cli-compat.ts";

describe("Wave 1 CLI CHARX module regex deduplication (Item 8)", () => {
	it("includes each CHARX embedded module regex script once so it never executes twice", () => {
		const risumBytes = encodeRisum({
			id: "mod-cli-regex",
			name: "CLI Regex Mod",
			regex: [
				{
					comment: "Append tag once",
					in: "hello",
					out: "hello[MOD]",
					type: "editoutput",
				},
			],
		});
		const cardJson = new TextEncoder().encode(
			JSON.stringify({
				spec: "chara_card_v3",
				spec_version: "3.0",
				data: {
					name: "CLI CharX Hero",
					description: "desc",
					first_mes: "hi",
				},
			}),
		);
		const charxBytes = writeZip([
			{ name: "card.json", data: cardJson },
			{ name: "module.risum", data: risumBytes },
		]);

		const bundle = parseCharacterCard(charxBytes, "hero.charx");
		const state = prepareCliCompatState({
			character: bundle.card,
			cardBundle: bundle,
		});

		expect(state.regexScripts).toHaveLength(1);
		const transformed = applyRegexScripts("hello", state.regexScripts, { stage: "editoutput" });
		expect(transformed).toBe("hello[MOD]");
	});
});
