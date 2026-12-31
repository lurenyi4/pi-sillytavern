import { matchLorebookEntries, parseLorebook } from "@pi-sillytavern/risu-compat";
import { describe, expect, it } from "vitest";

describe("Lorebook / World Info parser & matcher", () => {
	it("parses RisuAI loreBook[], Card V2/V3 character_book, and SillyTavern World Info JSON", () => {
		const risuBook = parseLorebook(
			[
				{ mode: "folder", comment: "Ignored Folder", content: "" },
				{
					key: "dragon, wyrm",
					secondkey: "fire",
					comment: "Dragons",
					content: "Dragons breathe fire.",
					alwaysActive: false,
					selective: true,
					insertorder: 50,
					useRegex: false,
					activationPercent: 100,
					extentions: { risu_case_sensitive: false },
				},
				{
					key: "",
					comment: "World Constant",
					content: "The realm is called Eldoria.",
					alwaysActive: true,
					insertorder: 10,
				},
			],
			{ name: "Risu Lore" },
		);

		expect(risuBook.entries).toHaveLength(2);
		expect(risuBook.entries[0].keys).toEqual(["dragon", "wyrm"]);
		expect(risuBook.entries[0].secondaryKeys).toEqual(["fire"]);
		expect(risuBook.entries[0].selective).toBe(true);
		expect(risuBook.entries[1].constant).toBe(true);

		const stWorldInfo = parseLorebook({
			name: "ST World Info",
			entries: {
				"0": {
					uid: 0,
					key: ["tavern"],
					keysecondary: ["night"],
					comment: "Tavern at Night",
					content: "The tavern is rowdy after dusk.",
					constant: false,
					selective: true,
					selectiveLogic: 0, // AND_ANY
					order: 30,
					position: 4, // at_depth
					depth: 2,
					role: 0, // system
					disable: false,
					probability: 100,
					caseSensitive: false,
					matchWholeWords: true,
					useRegex: false,
					extensions: { st_prompt_template: { decorator: "@@depth 2" } },
				},
				"1": {
					uid: 1,
					key: ["disabled_key"],
					comment: "Disabled Entry",
					content: "Should not trigger.",
					disable: true,
					order: 10,
				},
			},
		});

		expect(stWorldInfo.entries).toHaveLength(2);
		expect(stWorldInfo.entries[0].position).toBe("at_depth");
		expect(stWorldInfo.entries[0].depth).toBe(2);
		expect(stWorldInfo.entries[0].selectiveLogic).toBe("AND_ANY");
		expect(stWorldInfo.entries[0].matchWholeWords).toBe(true);
		expect(stWorldInfo.entries[0].extensions?.st_prompt_template).toEqual({ decorator: "@@depth 2" });
		expect(stWorldInfo.entries[1].enabled).toBe(false);
	});

	it("separates constant Tier 0 entries from dynamic Tier 2 entries and supports regex, selective keys, and recursion", () => {
		const book = parseLorebook({
			name: "Recursive World",
			entries: [
				{
					id: "const-1",
					keys: [],
					content: "Always active world foundation.",
					constant: true,
					enabled: true,
					insertion_order: 1,
				},
				{
					id: "dyn-sword",
					keys: ["/\\bexcalibur\\b/i"],
					content: "Excalibur was forged in Avalon.",
					constant: false,
					enabled: true,
					insertion_order: 20,
				},
				{
					id: "dyn-avalon",
					keys: ["avalon"],
					content: "Avalon is an island shrouded in mist.",
					constant: false,
					enabled: true,
					insertion_order: 10,
				},
				{
					id: "dyn-selective",
					keys: ["magic"],
					secondary_keys: ["forbidden"],
					selective: true,
					selectiveLogic: "NOT_ANY",
					content: "Standard arcane magic.",
					constant: false,
					enabled: true,
					insertion_order: 30,
				},
			],
		});

		// Without recursion: only Excalibur triggers (Avalon is only mentioned inside Excalibur's content)
		const nonRecursive = matchLorebookEntries(book.entries, ["I draw Excalibur and cast magic."], {
			recursiveScanning: false,
		});
		expect(nonRecursive.constantEntries.map((e) => e.uid)).toEqual(["const-1"]);
		expect(nonRecursive.dynamicEntries.map((e) => e.uid)).toEqual(["dyn-sword", "dyn-selective"]);

		// With recursion: Avalon also triggers on pass 1, and deterministic order puts dyn-avalon (order 10) before dyn-sword (order 20)
		const recursive = matchLorebookEntries(book.entries, ["I draw Excalibur and cast forbidden magic."], {
			recursiveScanning: true,
			maxRecursionDepth: 2,
		});
		expect(recursive.constantEntries.map((e) => e.uid)).toEqual(["const-1"]);
		// "forbidden" blocks dyn-selective because selectiveLogic is NOT_ANY
		expect(recursive.dynamicEntries.map((e) => e.uid)).toEqual(["dyn-avalon", "dyn-sword"]);
		expect(recursive.recursionPasses).toBe(1);
	});

	it("honors risu_fullWordMatching / fullWordMatching and risu_activationPercent / activationPercent", () => {
		const book = parseLorebook([
			{
				uid: "fw-1",
				key: "cat",
				content: "Feline lore.",
				risu_fullWordMatching: true,
			},
			{
				uid: "prob-0",
				key: "rare",
				content: "Never activates at 0%.",
				risu_activationPercent: 0,
			},
			{
				uid: "prob-100",
				key: "always-hit",
				content: "Always activates at 100%.",
				extentions: { risu_activationPercent: 100 },
			},
		]);

		expect(book.entries[0].matchWholeWords).toBe(true);
		expect(book.entries[1].probability).toBe(0);
		expect(book.entries[2].probability).toBe(100);

		// "concatenate" must NOT trigger full-word "cat", whereas "the cat sat" MUST trigger it
		const noMatch = matchLorebookEntries(book.entries, ["concatenate rare always-hit"]);
		expect(noMatch.dynamicEntries.map((e) => e.uid)).toEqual(["prob-100"]);

		const wholeWordMatch = matchLorebookEntries(book.entries, ["the cat sat"]);
		expect(wholeWordMatch.dynamicEntries.map((e) => e.uid)).toEqual(["fw-1"]);
	});

	it("prefers extensions.position over top-level position for SillyTavern V2/V3 character_book parity", () => {
		const book = parseLorebook({
			name: "V2 Card Book",
			entries: [
				{
					id: 1,
					keys: ["depthkey"],
					content: "At depth 2 entry",
					enabled: true,
					position: "before_char",
					extensions: {
						position: 4, // at_depth
						depth: 2,
						role: 0,
					},
				},
				{
					id: 2,
					keys: ["fallbackkey"],
					content: "Top-level position fallback",
					enabled: true,
					position: "before_char",
					extensions: {},
				},
			],
		});

		expect(book.entries).toHaveLength(2);
		expect(book.entries[0].position).toBe("at_depth");
		expect(book.entries[0].depth).toBe(2);
		expect(book.entries[0].role).toBe("system");
		expect(book.entries[1].position).toBe("before_char");
	});
});
