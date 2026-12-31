import {
	applyRegexScripts,
	getRegexedString,
	normalizeSillyTavernRegexScript,
	parseRegexFromString,
	REGEX_PLACEMENT,
	SUBSTITUTE_FIND_REGEX,
	sanitizeRegexMacro,
} from "@pi-sillytavern/risu-compat";
import { describe, expect, it } from "vitest";

describe("Upstream SillyTavern Regex Engine Parity", () => {
	it("maps placement codes (0..6) and migrates legacy MD_DISPLAY (0) and sendAs (4)", () => {
		expect(REGEX_PLACEMENT).toEqual({
			MD_DISPLAY: 0,
			USER_INPUT: 1,
			AI_OUTPUT: 2,
			SLASH_COMMAND: 3,
			WORLD_INFO: 5,
			REASONING: 6,
		});
		expect(SUBSTITUTE_FIND_REGEX).toEqual({
			NONE: 0,
			RAW: 1,
			ESCAPED: 2,
		});

		const reasoningScript = normalizeSillyTavernRegexScript({
			id: "r-6",
			scriptName: "Reasoning Cleaner",
			findRegex: "/secret/g",
			replaceString: "[redacted]",
			placement: [REGEX_PLACEMENT.REASONING],
			markdownOnly: false,
			promptOnly: true,
		});
		expect(reasoningScript.placement).toEqual(["reasoning"]);

		const legacySendAs = normalizeSillyTavernRegexScript({
			id: "r-4",
			findRegex: "/x/g",
			replaceString: "y",
			placement: [4],
		});
		expect(legacySendAs.placement).toEqual(["slash_command"]);

		const legacyMdOnly = normalizeSillyTavernRegexScript({
			id: "r-0",
			findRegex: "/a/g",
			replaceString: "b",
			placement: [REGEX_PLACEMENT.MD_DISPLAY],
			markdownOnly: false,
			promptOnly: false,
		});
		expect(legacyMdOnly.markdownOnly).toBe(true);
		expect(legacyMdOnly.promptOnly).toBe(true);
		expect(legacyMdOnly.placement).toEqual(["user_input", "ai_output", "slash_command", "world_info", "reasoning"]);
	});

	it("escapes ONLY substituted macro values in substituteRegex=ESCAPED (2) while preserving findRegex syntax", () => {
		expect(sanitizeRegexMacro("A.I.+[1]\n")).toBe("A\\.I\\.\\+\\[1\\]\\n");

		const escapedScript = normalizeSillyTavernRegexScript({
			id: "sub-escaped",
			findRegex: "/\\b{{char}}\\b\\s*:/g",
			replaceString: "[SPEAKER]",
			placement: [REGEX_PLACEMENT.AI_OUTPUT],
			substituteRegex: SUBSTITUTE_FIND_REGEX.ESCAPED,
		});
		const cbsContext = { char: "Dr. A+B", variables: { pat: "cat|dog" } };

		// Regex metacharacters (\b, \s*) in findRegex still work, while `.` and `+` in {{char}} are escaped
		expect(
			getRegexedString("Dr. A+B : hello; DrX AAB : keep", REGEX_PLACEMENT.AI_OUTPUT, {
				scripts: [escapedScript],
				cbsContext,
			}),
		).toBe("[SPEAKER] hello; DrX AAB : keep");

		const rawScript = normalizeSillyTavernRegexScript({
			id: "sub-raw",
			findRegex: "/\\b({{getvar::pat}})\\b/g",
			replaceString: "<pet:$1>",
			placement: [REGEX_PLACEMENT.AI_OUTPUT],
			substituteRegex: SUBSTITUTE_FIND_REGEX.RAW,
		});
		expect(
			getRegexedString("a cat and a dog", REGEX_PLACEMENT.AI_OUTPUT, {
				scripts: [rawScript],
				cbsContext,
			}),
		).toBe("a <pet:cat> and a <pet:dog>");
	});

	it("resolves {{match}} as $0 in a single pass with named groups, unmatched groups -> '', and macro-substituted trimStrings", () => {
		const singlePassScript = normalizeSillyTavernRegexScript({
			id: "single-pass",
			findRegex: "/PRICE:(?<amount>\\$\\d+)/g",
			replaceString: "[{{match}} | amt=$<amount> | empty=$2]",
			trimStrings: ["{{char}}:"],
			placement: [REGEX_PLACEMENT.AI_OUTPUT],
		});

		// Matched text contains `$100` — single-pass $0 substitution must NOT re-expand `$1` inside matched text!
		expect(
			getRegexedString("PRICE:$100", REGEX_PLACEMENT.AI_OUTPUT, {
				scripts: [singlePassScript],
				characterOverride: "PRICE",
			}),
		).toBe("[$100 | amt=$100 | empty=]");
	});

	it("enforces exact upstream SillyTavern mode gating matrix (markdownOnly, promptOnly, both, neither)", () => {
		const scripts = [
			normalizeSillyTavernRegexScript({
				id: "md-only",
				findRegex: "/A/g",
				replaceString: "[MD]",
				placement: [REGEX_PLACEMENT.AI_OUTPUT],
				markdownOnly: true,
				promptOnly: false,
			}),
			normalizeSillyTavernRegexScript({
				id: "prompt-only",
				findRegex: "/B/g",
				replaceString: "[PROMPT]",
				placement: [REGEX_PLACEMENT.AI_OUTPUT],
				markdownOnly: false,
				promptOnly: true,
			}),
			normalizeSillyTavernRegexScript({
				id: "both-flags",
				findRegex: "/C/g",
				replaceString: "[BOTH]",
				placement: [REGEX_PLACEMENT.AI_OUTPUT],
				markdownOnly: true,
				promptOnly: true,
			}),
			normalizeSillyTavernRegexScript({
				id: "permanent-only",
				findRegex: "/D/g",
				replaceString: "[PERM]",
				placement: [REGEX_PLACEMENT.AI_OUTPUT],
				markdownOnly: false,
				promptOnly: false,
			}),
		];

		// Display pass (isMarkdown: true, isPrompt: false): runs md-only & both-flags ONLY
		expect(getRegexedString("A B C D", REGEX_PLACEMENT.AI_OUTPUT, { scripts, isMarkdown: true })).toBe(
			"[MD] B [BOTH] D",
		);
		// Prompt pass (isMarkdown: false, isPrompt: true): runs prompt-only & both-flags ONLY (NOT permanent-only!)
		expect(getRegexedString("A B C D", REGEX_PLACEMENT.AI_OUTPUT, { scripts, isPrompt: true })).toBe(
			"A [PROMPT] [BOTH] D",
		);
		// Permanent mutation pass (isMarkdown: false, isPrompt: false): runs permanent-only ONLY
		expect(getRegexedString("A B C D", REGEX_PLACEMENT.AI_OUTPUT, { scripts })).toBe("A B C [PERM]");
	});

	it("enforces exact upstream minDepth (>=-1), maxDepth (>=0, negative=unbounded), and runOnEdit", () => {
		const scripts = [
			normalizeSillyTavernRegexScript({
				id: "neg-max-depth",
				findRegex: "/X/g",
				replaceString: "Y",
				placement: [REGEX_PLACEMENT.AI_OUTPUT],
				minDepth: -1,
				maxDepth: -1,
				runOnEdit: false,
			}),
			normalizeSillyTavernRegexScript({
				id: "edit-allowed",
				findRegex: "/Z/g",
				replaceString: "W",
				placement: [REGEX_PLACEMENT.AI_OUTPUT],
				runOnEdit: true,
			}),
		];

		// maxDepth: -1 means unbounded (must still run at depth 5!)
		expect(applyRegexScripts("X Z", scripts, { placement: "ai_output", depth: 5 })).toBe("Y W");
		// isEdit: true skips runOnEdit: false (`neg-max-depth`) and runs runOnEdit: true (`edit-allowed`)
		expect(applyRegexScripts("X Z", scripts, { placement: "ai_output", depth: 0, isEdit: true })).toBe("X W");
	});

	it("matches upstream regexFromString parsing for /pattern/flags, plain strings, and invalid flags", () => {
		expect(parseRegexFromString("/foo/gi")).toEqual({ body: "foo", flags: "gi" });
		expect(parseRegexFromString("/foo/")).toEqual({ body: "foo", flags: "" });
		// Plain string without /.../ has empty flags (not implicit 'g')
		expect(parseRegexFromString("foo")).toEqual({ body: "foo", flags: "" });
		// Invalid/duplicate flags fall back to literal pattern with empty flags
		expect(parseRegexFromString("/foo/gg")).toEqual({ body: "/foo/gg", flags: "" });
		expect(parseRegexFromString("/foo/xyz")).toEqual({ body: "/foo/xyz", flags: "" });

		// Verify plain string without /.../g only replaces first match (matching upstream RegExp(input))
		const plainScript = normalizeSillyTavernRegexScript({
			id: "plain",
			findRegex: "foo",
			replaceString: "bar",
			placement: [REGEX_PLACEMENT.AI_OUTPUT],
		});
		expect(getRegexedString("foo foo", REGEX_PLACEMENT.AI_OUTPUT, { scripts: [plainScript] })).toBe("bar foo");
	});

	it("allows standard SillyTavern whitespace+capture regexes while still rejecting catastrophic ReDoS patterns (P1-5)", () => {
		const tagScript = normalizeSillyTavernRegexScript({
			id: "st-tag",
			findRegex: "/<tag[^>]*>\\s*([\\s\\S]*?)<\\/tag>/g",
			replaceString: "[TAG:$1]",
			placement: [REGEX_PLACEMENT.AI_OUTPUT],
		});
		const kvScript = normalizeSillyTavernRegexScript({
			id: "st-kv",
			findRegex: "/^\\s*([^:]+):\\s*(.+)$/gm",
			replaceString: "$1=$2",
			placement: [REGEX_PLACEMENT.AI_OUTPUT],
		});
		const trimWrapScript = normalizeSillyTavernRegexScript({
			id: "st-trim-wrap",
			findRegex: "/\\s*([\\s\\S]+?)\\s*/g",
			replaceString: "<$1>",
			placement: [REGEX_PLACEMENT.AI_OUTPUT],
		});
		const statusScript = normalizeSillyTavernRegexScript({
			id: "st-status",
			findRegex: "/<status[^>]*>\\s*([\\s\\S]*?)<\\/status>/gi",
			replaceString: "STATUS($1)",
			placement: [REGEX_PLACEMENT.AI_OUTPUT],
		});
		const multiTagScript = normalizeSillyTavernRegexScript({
			id: "st-multi-tag",
			findRegex: "/<p>([\\s\\S]*?)<\\/p>\\s*<div>([\\s\\S]*?)<\\/div>/g",
			replaceString: "$1|$2",
			placement: [REGEX_PLACEMENT.AI_OUTPUT],
		});

		expect(
			getRegexedString('<tag class="x">  hello\nworld</tag>', REGEX_PLACEMENT.AI_OUTPUT, { scripts: [tagScript] }),
		).toBe("[TAG:hello\nworld]");
		expect(getRegexedString("  HP:   100\n  MP: 50", REGEX_PLACEMENT.AI_OUTPUT, { scripts: [kvScript] })).toBe(
			"HP=100\nMP=50",
		);
		expect(getRegexedString("  abc  ", REGEX_PLACEMENT.AI_OUTPUT, { scripts: [trimWrapScript] })).toContain("a");
		expect(
			getRegexedString('<STATUS id="1">\n  HP: 99\n</STATUS>', REGEX_PLACEMENT.AI_OUTPUT, { scripts: [statusScript] }),
		).toBe("STATUS(HP: 99\n)");
		expect(
			getRegexedString("<p>one</p>\n<div>two</div>", REGEX_PLACEMENT.AI_OUTPUT, { scripts: [multiTagScript] }),
		).toBe("one|two");

		// Catastrophic / identical adjacent ReDoS patterns must still be rejected with diagnostics
		const diagnostics: Array<{ scriptId: string; scriptName: string; reason: string }> = [];
		const redosScripts = [
			normalizeSillyTavernRegexScript({
				id: "redos-nested",
				findRegex: "/(?=.)(a+)+$/g",
				replaceString: "BOOM",
				placement: [REGEX_PLACEMENT.AI_OUTPUT],
			}),
			normalizeSillyTavernRegexScript({
				id: "redos-adjacent",
				findRegex: "/(a+)(a+)/g",
				replaceString: "BOOM",
				placement: [REGEX_PLACEMENT.AI_OUTPUT],
			}),
		];
		const evil = `${"a".repeat(26)}!`;
		expect(getRegexedString(evil, REGEX_PLACEMENT.AI_OUTPUT, { scripts: redosScripts, diagnostics })).toBe(evil);
		expect(diagnostics).toHaveLength(2);
	});
});
