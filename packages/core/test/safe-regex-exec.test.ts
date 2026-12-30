import { describe, expect, it } from "vitest";
import {
	execSafeRegExpWithTimeout,
	type LorebookEntry,
	matchLorebookEntries,
	replaceSafeRegExpWithTimeout,
	SafeRegexTimeoutError,
	testSafeRegExpWithTimeout,
} from "../src/index.ts";

describe("safe-regex-exec (node:vm timeout-guarded RegExp primitives)", () => {
	it("aborts adversarial /a+b/ against 100k 'a's in test/exec/replace well under 500ms", () => {
		const evil = "a".repeat(100_000);

		const t0 = Date.now();
		expect(() => testSafeRegExpWithTimeout(/a+b/, evil, 150)).toThrow(SafeRegexTimeoutError);
		expect(Date.now() - t0).toBeLessThan(500);

		const t1 = Date.now();
		expect(() => execSafeRegExpWithTimeout(/a+b/, evil, 150)).toThrow(SafeRegexTimeoutError);
		expect(Date.now() - t1).toBeLessThan(500);

		const t2 = Date.now();
		expect(() => replaceSafeRegExpWithTimeout(evil, /a+b/g, "X", { timeoutMs: 150 })).toThrow(SafeRegexTimeoutError);
		expect(Date.now() - t2).toBeLessThan(500);
	});

	it("marshals exec results into host-realm objects with zero cross-realm leaks", () => {
		const prefix = "x".repeat(200);
		const input = `${prefix}HP:42!`;
		const rx = /(?<label>[A-Z]+):(\d+)/d;
		const m = execSafeRegExpWithTimeout(rx, input, 200);
		expect(m).not.toBeNull();
		expect(Array.isArray(m)).toBe(true);
		expect(Object.getPrototypeOf(m)).toBe(Array.prototype);
		expect(m?.[0]).toBe("HP:42");
		expect(m?.[1]).toBe("HP");
		expect(m?.[2]).toBe("42");
		expect(m?.index).toBe(200);
		expect(m?.groups?.label).toBe("HP");
		expect(Object.getPrototypeOf(m?.groups)).toBeNull();
		expect(Array.isArray(m?.indices)).toBe(true);
		expect(Object.getPrototypeOf(m?.indices)).toBe(Array.prototype);
		expect(m?.indices?.[0]).toEqual([200, 205]);
		expect(m?.indices?.groups?.label).toEqual([200, 202]);
		expect(Object.getPrototypeOf(m?.indices?.groups)).toBeNull();
	});

	it("supports template and function replacement while enforcing maxOutputLength", () => {
		const prefix = "z".repeat(150);
		const input = `${prefix}[HP:10] and [HP:20]`;
		const replaced = replaceSafeRegExpWithTimeout(input, /\[(?<k>[A-Z]+):(\d+)\]/g, "$<k>=$2 ($&)", {
			timeoutMs: 200,
		});
		expect(replaced).toBe(`${prefix}HP=10 ([HP:10]) and HP=20 ([HP:20])`);

		const fnReplaced = replaceSafeRegExpWithTimeout(
			input,
			/\[HP:(\d+)\]/g,
			(_match, num) => `<hp>${String(num)}</hp>`,
			{ timeoutMs: 200 },
		);
		expect(fnReplaced).toBe(`${prefix}<hp>10</hp> and <hp>20</hp>`);

		expect(() =>
			replaceSafeRegExpWithTimeout("a".repeat(200), /a/g, "x".repeat(50), {
				timeoutMs: 200,
				maxOutputLength: 500,
			}),
		).toThrow(RangeError);
	});

	it("guards matchLorebookEntries against adversarial /a+b/ regex keys on 100k 'a's (< 500ms)", () => {
		const evil = "a".repeat(100_000);
		const entries: LorebookEntry[] = [
			{
				uid: "evil-literal-rx",
				keys: ["/a+b/"],
				secondaryKeys: [],
				comment: "Adversarial literal regex key",
				content: "Should not hang",
				constant: false,
				selective: false,
				insertionOrder: 100,
				enabled: true,
			},
			{
				uid: "evil-use-regex",
				keys: ["a+b"],
				secondaryKeys: [],
				comment: "Adversarial useRegex key",
				content: "Should not hang either",
				constant: false,
				selective: false,
				useRegex: true,
				insertionOrder: 101,
				enabled: true,
			},
			{
				uid: "legit-rx",
				keys: ["/dragon\\s+slayer/i"],
				secondaryKeys: [],
				comment: "Normal regex key",
				content: "Dragon lore",
				constant: false,
				selective: false,
				insertionOrder: 102,
				enabled: true,
			},
		];

		const t0 = Date.now();
		const res = matchLorebookEntries(entries, [evil]);
		const elapsed = Date.now() - t0;
		expect(elapsed).toBeLessThan(500);
		expect(res.dynamicEntries).toHaveLength(0);

		const legitRes = matchLorebookEntries(entries, ["The DRAGON  SLAYER arrives."]);
		expect(legitRes.dynamicEntries.map((e) => e.uid)).toEqual(["legit-rx"]);
	});
});
