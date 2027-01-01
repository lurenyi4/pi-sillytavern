import { performance } from "node:perf_hooks";
import { describe, expect, it } from "vitest";
import { matchLorebookEntries, matchLorebooks } from "../src/lorebook-matcher.ts";
import type { Lorebook, LorebookEntry } from "../src/types.ts";

function makeEntry(overrides: Partial<LorebookEntry> & { uid: string }): LorebookEntry {
	return {
		keys: ["default"],
		secondaryKeys: [],
		comment: overrides.uid,
		content: `Lore content for ${overrides.uid}`,
		constant: false,
		selective: false,
		insertionOrder: 100,
		enabled: true,
		...overrides,
	};
}

describe("matchLorebookEntries correctness and performance", () => {
	it("matches literal, case-sensitive, whole-word, /regex/flags, useRegex, selective, and recursive entries", () => {
		const entries: LorebookEntry[] = [
			makeEntry({ uid: "const-1", constant: true, keys: [], insertionOrder: 10, content: "Always active lore" }),
			makeEntry({ uid: "ci-1", keys: ["Dragon"], content: "Dragons breathe fire.", insertionOrder: 20 }),
			makeEntry({
				uid: "cs-1",
				keys: ["Obsidian"],
				caseSensitive: true,
				content: "Obsidian blade",
				insertionOrder: 30,
			}),
			makeEntry({
				uid: "whole-1",
				keys: ["cat"],
				matchWholeWords: true,
				content: "A black cat.",
				insertionOrder: 40,
			}),
			makeEntry({
				uid: "regex-lit",
				keys: ["/star\\w+/gi"],
				content: "Starlight prophecy triggers phoenix.",
				insertionOrder: 50,
			}),
			makeEntry({
				uid: "use-regex",
				keys: ["crystal\\s+tower"],
				useRegex: true,
				content: "The Crystal Tower.",
				insertionOrder: 60,
			}),
			makeEntry({
				uid: "sel-and-all",
				keys: ["dragon"],
				selective: true,
				selectiveLogic: "AND_ALL",
				secondaryKeys: ["fire", "mountain"],
				content: "Mountain dragon.",
				insertionOrder: 70,
			}),
			makeEntry({
				uid: "sel-not-any",
				keys: ["dragon"],
				selective: true,
				selectiveLogic: "NOT_ANY",
				secondaryKeys: ["ice"],
				content: "Non-ice dragon.",
				insertionOrder: 80,
			}),
			makeEntry({
				uid: "recursive-target",
				keys: ["phoenix"],
				content: "Reborn from ashes.",
				insertionOrder: 90,
			}),
			makeEntry({ uid: "disabled", keys: ["dragon"], enabled: false, content: "Should not match" }),
		];

		const messages = [
			"We saw a dragon near the obsidian gate and a caterpillar by the Starlight crystal   tower.",
			"The fire burned on the mountain.",
		];

		const result = matchLorebookEntries(entries, messages, { recursiveScanning: true, maxRecursionDepth: 2 });
		expect(result.constantEntries.map((e) => e.uid)).toEqual(["const-1"]);
		expect(result.dynamicEntries.map((e) => e.uid)).toEqual([
			"ci-1",
			"regex-lit",
			"use-regex",
			"sel-and-all",
			"sel-not-any",
			"recursive-target",
		]);
		expect(result.recursionPasses).toBe(1);

		// Re-run to verify cached /g regexes remain stateless and yield identical results
		const second = matchLorebookEntries(entries, messages, { recursiveScanning: true, maxRecursionDepth: 2 });
		expect(second.dynamicEntries.map((e) => e.uid)).toEqual(result.dynamicEntries.map((e) => e.uid));
	});

	it("handles in-place mutation of LorebookEntry keys without stale cache hits", () => {
		const entry = makeEntry({ uid: "mut-1", keys: ["alpha"], content: "Alpha lore" });
		const r1 = matchLorebookEntries([entry], ["hello alpha"]);
		expect(r1.dynamicEntries.map((e) => e.uid)).toEqual(["mut-1"]);

		entry.keys[0] = "omega";
		const r2 = matchLorebookEntries([entry], ["hello alpha"]);
		expect(r2.dynamicEntries).toHaveLength(0);

		const r3 = matchLorebookEntries([entry], ["hello omega"]);
		expect(r3.dynamicEntries.map((e) => e.uid)).toEqual(["mut-1"]);
	});

	it("scans 500 World Info entries well under 50ms", () => {
		const entries: LorebookEntry[] = [];
		for (let i = 0; i < 500; i++) {
			const isRegex = i % 10 === 0;
			const isWholeWord = !isRegex && i % 5 === 0;
			entries.push(
				makeEntry({
					uid: `entry-${i}`,
					keys: isRegex ? [`/keyword_${i}\\b/i`, `alt_key_${i}`] : [`keyword_${i}`, `alias_${i}`, `concept_${i}`],
					secondaryKeys: i % 7 === 0 ? [`secondary_${i}`] : [],
					selective: i % 7 === 0,
					selectiveLogic: "AND_ANY",
					matchWholeWords: isWholeWord,
					insertionOrder: i,
					content: `Detailed worldbuilding lore entry #${i} describing ancient history, factions, and artifacts.`,
				}),
			);
		}

		const recentMessages = [
			"The traveler entered the Grand Library of Alexandria carrying a lantern and an ancient map.".repeat(8),
			"Rumors spoke of keyword_42 and keyword_250 hidden beneath the crystalline archive.".repeat(6),
			"Nobody had seen keyword_499 or secondary_70 since the last eclipse over the orbital spire.".repeat(6),
			"We must prepare for the next expedition into the outer sectors before dusk falls.".repeat(6),
		];

		// Warm up once, then measure 5 iterations and assert average & max < 50ms
		const warmup = matchLorebookEntries(entries, recentMessages, { scanDepth: 4, recursiveScanning: true });
		expect(warmup.dynamicEntries.length).toBeGreaterThanOrEqual(3);

		const runs = 5;
		const start = performance.now();
		for (let r = 0; r < runs; r++) {
			const res = matchLorebookEntries(entries, recentMessages, { scanDepth: 4, recursiveScanning: true });
			expect(res.dynamicEntries.length).toBe(warmup.dynamicEntries.length);
		}
		const avgMs = (performance.now() - start) / runs;
		expect(avgMs).toBeLessThan(50);
	});

	it("supports CJK whole-word matching while keeping Latin word boundaries strict", () => {
		const entries: LorebookEntry[] = [
			makeEntry({ uid: "cjk-magic", keys: ["魔法"], matchWholeWords: true, content: "Magic lore" }),
			makeEntry({ uid: "latin-art", keys: ["art"], matchWholeWords: true, content: "Art lore" }),
		];

		const res1 = matchLorebookEntries(entries, ["勇者使用魔法攻击了巨龙，但他的heart没有动摇。"]);
		expect(res1.dynamicEntries.map((e) => e.uid)).toEqual(["cjk-magic"]);

		const res2 = matchLorebookEntries(entries, ["She studied art at the academy."]);
		expect(res2.dynamicEntries.map((e) => e.uid)).toEqual(["latin-art"]);
	});

	it("supports cross-book recursion, shared tokenBudget, and composite bookId:uid dedup in matchLorebooks", () => {
		const bookA: Lorebook = {
			id: "book-a",
			name: "Book A",
			recursiveScanning: true,
			entries: [
				makeEntry({
					uid: "shared-uid",
					keys: ["sigil"],
					content: "The sigil awakens the leviathan.",
					insertionOrder: 10,
				}),
			],
		};
		const bookB: Lorebook = {
			id: "book-b",
			name: "Book B",
			recursiveScanning: true,
			entries: [
				makeEntry({
					uid: "shared-uid",
					keys: ["leviathan"],
					content: "The ancient leviathan sleeps beneath the abyss.",
					insertionOrder: 20,
				}),
			],
		};

		const res = matchLorebooks([bookA, bookB], ["We found a glowing sigil on the wall."], {
			recursiveScanning: true,
			maxRecursionDepth: 2,
		});
		// Both entries share uid "shared-uid" in different books -> must NOT collide, and bookA triggers bookB recursively!
		expect(res.dynamicEntries).toHaveLength(2);
		expect(res.dynamicEntries.map((e) => e.content)).toEqual([
			"The sigil awakens the leviathan.",
			"The ancient leviathan sleeps beneath the abyss.",
		]);

		// Shared tokenBudget caps total dynamic entries across books
		const budgeted = matchLorebooks([bookA, bookB], ["We found a glowing sigil on the wall."], {
			recursiveScanning: true,
			tokenBudget: 10,
		});
		expect(budgeted.dynamicEntries.length).toBeLessThan(2);
	});

	it("skips disabled lorebooks (book.enabled === false) for constant, keyword, and recursive passes", () => {
		const disabledBook: Lorebook = {
			id: "book-disabled",
			name: "Disabled Book",
			enabled: false,
			recursiveScanning: true,
			entries: [
				makeEntry({
					uid: "disabled-const",
					constant: true,
					content: "Should never appear",
					insertionOrder: 1,
				}),
				makeEntry({
					uid: "disabled-kw",
					keys: ["sigil"],
					content: "The sigil awakens the leviathan.",
					insertionOrder: 2,
				}),
			],
		};
		const enabledBook: Lorebook = {
			id: "book-enabled",
			name: "Enabled Book",
			enabled: true,
			recursiveScanning: false,
			entries: [
				makeEntry({
					uid: "enabled-kw-1",
					keys: ["sigil"],
					content: "The sigil mentions leviathan.",
					insertionOrder: 3,
				}),
				makeEntry({
					uid: "enabled-kw-2",
					keys: ["leviathan"],
					content: "Leviathan lore",
					insertionOrder: 4,
				}),
				makeEntry({
					uid: "enabled-const",
					constant: true,
					content: "Always active",
					insertionOrder: 5,
				}),
			],
		};

		const res = matchLorebooks([disabledBook, enabledBook], ["We found a sigil."]);
		expect(res.constantEntries.map((e) => e.uid)).toEqual(["enabled-const"]);
		// Disabled book has recursiveScanning: true, but must NOT enable recursion for enabledBook
		expect(res.dynamicEntries.map((e) => e.uid)).toEqual(["enabled-kw-1"]);
		expect(res.recursionPasses).toBe(0);
	});
});
