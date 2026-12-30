import { describe, expect, it } from "vitest";
import { validateSafeRegex } from "../src/safe-regex.ts";

describe("validateSafeRegex Pass 3 hardening", () => {
	it("rejects ReDoS bypasses via inline modifier groups (?i:...) and (?s:...)", () => {
		expect(validateSafeRegex("(?i:a|A)+$", "")).toMatchObject({ safe: false });
		expect(validateSafeRegex("(?s:.|\\n)+$", "")).toMatchObject({ safe: false });
		expect(validateSafeRegex("(?i:a?A)+$", "")).toMatchObject({ safe: false });
		expect(validateSafeRegex("(?i:[a-z]|[A-Z])+$", "")).toMatchObject({ safe: false });

		// Scoped modifier restoration: outer flags and disabled modifiers remain accurate
		expect(validateSafeRegex("(?i:foo)(a|A)+$", "")).toEqual({ safe: true });
		expect(validateSafeRegex("(?-i:a|A)+$", "i")).toEqual({ safe: true });
		expect(validateSafeRegex("(?-s:.|\\n)+$", "s")).toEqual({ safe: true });
	});

	it("rejects unrolled exponential branching via sequential optionals and overlapping/nullable alternations", () => {
		expect(validateSafeRegex(`${"a?".repeat(35)}${"a".repeat(35)}`, "")).toMatchObject({ safe: false });
		expect(validateSafeRegex(`${"(a|a)".repeat(35)}b`, "")).toMatchObject({ safe: false });
		expect(validateSafeRegex(`${"(|a)".repeat(35)}b`, "")).toMatchObject({ safe: false });
	});

	it("continues allowing legitimate delimiter-separated card regex patterns", () => {
		expect(validateSafeRegex("^([^:]+):(.*)$", "")).toEqual({ safe: true });
		expect(validateSafeRegex("(\\w+),\\s*(\\w+)", "")).toEqual({ safe: true });
		expect(validateSafeRegex("\\[(.*?)\\]", "")).toEqual({ safe: true });
		expect(validateSafeRegex("<thinking>([\\s\\S]*?)<\\/thinking>", "gi")).toEqual({ safe: true });
		expect(validateSafeRegex("(.+?)\\n(.+?)", "")).toEqual({ safe: true });
		expect(validateSafeRegex("(?:foo|bar){2}", "")).toEqual({ safe: true });
		expect(validateSafeRegex("(?:http|https):\\/\\/\\S+", "i")).toEqual({ safe: true });
		expect(validateSafeRegex("a+b+a+", "")).toEqual({ safe: true });
	});

	it("structurally rejects all backreferences, lookarounds, separated polynomial quantifier chains, and unclosed constructs", () => {
		// Unquantified & named backreferences (non-regular, NP-complete matching)
		expect(validateSafeRegex("(\\w+)\\1", "")).toMatchObject({ safe: false });
		expect(validateSafeRegex("^(a+)\\1$", "")).toMatchObject({ safe: false });
		expect(validateSafeRegex("(?<word>\\w+)\\k<word>", "")).toMatchObject({ safe: false });

		// All lookarounds (positive/negative lookahead & lookbehind)
		expect(validateSafeRegex("(?=a+)a+b", "")).toMatchObject({ safe: false });
		expect(validateSafeRegex("(?!a+)b", "")).toMatchObject({ safe: false });
		expect(validateSafeRegex("(?<=a+)b", "")).toMatchObject({ safe: false });
		expect(validateSafeRegex("(?<!a+)b", "")).toMatchObject({ safe: false });
		expect(validateSafeRegex("(?=(a+))\\1", "")).toMatchObject({ safe: false });
		expect(validateSafeRegex("(?:(?=a)a)+$", "")).toMatchObject({ safe: false });

		// Non-adjacent / separated polynomial ReDoS chains (O(N^2) / O(N^k))
		expect(validateSafeRegex(".*a.*b", "")).toMatchObject({ safe: false });
		expect(validateSafeRegex(".*a.*a.*a.*b", "")).toMatchObject({ safe: false });
		expect(validateSafeRegex("\\w+a\\w+a\\w+b", "")).toMatchObject({ safe: false });
		expect(validateSafeRegex("a+b*a+", "")).toMatchObject({ safe: false });
		expect(validateSafeRegex("(.+?)\\n(.+?)", "s")).toMatchObject({ safe: false });

		// Grouped and alternation-wrapped separated polynomial ReDoS chains
		expect(validateSafeRegex("(.*a)(.*a)(.*a)(.*a)b", "")).toMatchObject({ safe: false });
		expect(validateSafeRegex("(?:.*a)(?:.*b)", "")).toMatchObject({ safe: false });
		expect(validateSafeRegex(".*(?:a.*b)", "")).toMatchObject({ safe: false });
		expect(validateSafeRegex("(.*a|x)(.*b)", "")).toMatchObject({ safe: false });
		expect(validateSafeRegex(".*(x|a.*b)", "")).toMatchObject({ safe: false });
		expect(validateSafeRegex("(.*a)?(.*b)", "")).toMatchObject({ safe: false });
		expect(validateSafeRegex("a+(?:b*)a+", "")).toMatchObject({ safe: false });

		// ES2024 unicodeSets ('v') flag disallowed
		expect(validateSafeRegex("[\\q{ab|cd}]", "v")).toMatchObject({ safe: false });
		expect(validateSafeRegex("[a-z]", "v")).toMatchObject({ safe: false });

		// Unicode /iu case-folding overlaps (U+017F -> s/S/\w, U+212A -> k/K/\w)
		expect(validateSafeRegex("(\\u017f|s)+$", "iu")).toMatchObject({ safe: false });
		expect(validateSafeRegex("(\\u212a|k)+$", "iu")).toMatchObject({ safe: false });
		expect(validateSafeRegex("(\\u017f|\\w)+$", "iu")).toMatchObject({ safe: false });
		expect(validateSafeRegex("(\\u212a|\\w)+$", "iu")).toMatchObject({ safe: false });
		expect(validateSafeRegex("((?i:\\u017f|s))+$", "u")).toMatchObject({ safe: false });
		expect(validateSafeRegex("([\\u0170-\\u0180]|s)+$", "iu")).toMatchObject({ safe: false });
		// Non-case-folded variants remain allowed
		expect(validateSafeRegex("(\\u017f|s)+$", "u")).toEqual({ safe: true });
		expect(validateSafeRegex("(\\u017f|s)+$", "i")).toEqual({ safe: true });

		// Non-Unicode \u{...} / \p{...} / \P{...} parser desync (without 'u', brace is a V8 quantifier)
		expect(validateSafeRegex("^(\\u{1,})+$", "")).toMatchObject({ safe: false });
		expect(validateSafeRegex("^(\\p{1,})+$", "")).toMatchObject({ safe: false });
		expect(validateSafeRegex("^(\\P{1,})+$", "")).toMatchObject({ safe: false });
		expect(validateSafeRegex("[\\p{](a+)+}]", "")).toMatchObject({ safe: false });
		expect(validateSafeRegex("[\\P{](a+)+}]", "")).toMatchObject({ safe: false });
		expect(validateSafeRegex("[\\u{](a+)+}]", "")).toMatchObject({ safe: false });
		// Legitimate Unicode property and code-point escapes with 'u' flag remain allowed
		expect(validateSafeRegex("^\\p{L}+$", "u")).toEqual({ safe: true });
		expect(validateSafeRegex("^[\\p{L}\\u{41}]+$", "u")).toEqual({ safe: true });

		// Non-Unicode Annex B \c and legacy octal (\0<octal>, [\1..\7]) escape parser desyncs
		expect(validateSafeRegex("(?:\\c([\\\\c]+\\c)+)b", "")).toMatchObject({ safe: false });
		expect(validateSafeRegex("[\\c](a+)+]", "")).toMatchObject({ safe: false });
		expect(validateSafeRegex("^(?:\\\\c|\\c+)+$", "")).toMatchObject({ safe: false });
		expect(validateSafeRegex("^([\\cA]|\\x01)+$", "")).toMatchObject({ safe: false });
		expect(validateSafeRegex("^(\\01|\\x01)+$", "")).toMatchObject({ safe: false });
		expect(validateSafeRegex("^([\\1]|\\x01)+$", "")).toMatchObject({ safe: false });
		expect(validateSafeRegex("^([\\01]|\\x01)+$", "")).toMatchObject({ safe: false });
		expect(validateSafeRegex("^([\\7]|\\x07)+$", "")).toMatchObject({ safe: false });
		expect(validateSafeRegex("^[\\c0]+$", "")).toMatchObject({ safe: false });
		expect(validateSafeRegex("^[\\c_]+$", "")).toMatchObject({ safe: false });
		expect(validateSafeRegex("^([a-\\d]|-)+$", "")).toMatchObject({ safe: false });
		// Legitimate \c[A-Za-z] and standalone \0 NUL escapes remain allowed
		expect(validateSafeRegex("^\\cA+$", "")).toEqual({ safe: true });
		expect(validateSafeRegex("^[\\cA]+$", "")).toEqual({ safe: true });
		expect(validateSafeRegex("^\\0+$", "")).toEqual({ safe: true });
		expect(validateSafeRegex("^[\\0]+$", "")).toEqual({ safe: true });

		// Unclosed / malformed syntax
		expect(validateSafeRegex("(abc", "")).toMatchObject({ safe: false });
		expect(validateSafeRegex("[abc", "")).toMatchObject({ safe: false });
		expect(validateSafeRegex("abc)", "")).toMatchObject({ safe: false });
	});

	it("rejects large variable bounded quantifier spans while preserving small ranges and exact bounds", () => {
		expect(validateSafeRegex("a{1,1000}b", "")).toMatchObject({ safe: false });
		expect(validateSafeRegex("a{1,2000}b", "")).toMatchObject({ safe: false });
		expect(validateSafeRegex("a{0,101}b", "")).toMatchObject({ safe: false });
		expect(validateSafeRegex("a{0,21}b", "")).toMatchObject({ safe: false });

		// Legitimate small variable ranges and exact {N} bounds up to 1,000 remain allowed
		expect(validateSafeRegex("a{1,20}b", "")).toEqual({ safe: true });
		expect(validateSafeRegex("a{0,20}b", "")).toEqual({ safe: true });
		expect(validateSafeRegex("a{1000}b", "")).toEqual({ safe: true });
		expect(validateSafeRegex("a{1001}b", "")).toMatchObject({ safe: false });
		expect(validateSafeRegex("a{10000}b", "")).toMatchObject({ safe: false });
	});

	it("Pass 21: bounds ambiguous choices, capturing groups, and capture-weighted variable quantifier work", () => {
		// Finding 1: tightly bounded MAX_REGEX_AMBIGUOUS_CHOICES (3) + multi-capture amplification penalty
		expect(validateSafeRegex(`${"a?".repeat(16)}a{16}b`, "")).toMatchObject({ safe: false });
		expect(validateSafeRegex(`${"a?".repeat(4)}a{4}b`, "")).toMatchObject({ safe: false });
		expect(validateSafeRegex("((((a))))?((((a))))?a{2}b", "")).toMatchObject({ safe: false });
		expect(validateSafeRegex("((((a)))){0,7}a{7}b", "")).toMatchObject({ safe: false });
		expect(validateSafeRegex(`${"a?".repeat(3)}a{3}b`, "")).toEqual({ safe: true });
		expect(validateSafeRegex("(a)?(a)?(a)?a{3}b", "")).toEqual({ safe: true });

		// Finding 3: capturing group cap (16) and capture-weighted variable quantifier work (span * (1 + captures) <= 40)
		expect(validateSafeRegex(`${"(".repeat(30)}a${")".repeat(30)}{1,100}b`, "")).toMatchObject({ safe: false });
		expect(validateSafeRegex(`${"(".repeat(25)}a${")".repeat(25)}{1,100}b`, "")).toMatchObject({ safe: false });
		expect(validateSafeRegex(`${"(a)".repeat(17)}b`, "")).toMatchObject({ safe: false });
		expect(validateSafeRegex("((((a)))){1,10}b", "")).toMatchObject({ safe: false });
		expect(validateSafeRegex("((((((((((a)))))))))){1,20}b", "")).toMatchObject({ safe: false });

		// Legitimate bounded capturing and non-capturing quantifiers remain allowed
		expect(validateSafeRegex("(a){1,20}b", "")).toEqual({ safe: true });
		expect(validateSafeRegex("((((a)))){1,9}b", "")).toEqual({ safe: true });
		expect(validateSafeRegex(`${"(?:".repeat(10)}a${")".repeat(10)}{1,20}b`, "")).toEqual({ safe: true });
	});
});
