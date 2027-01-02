import {
	applyRegexScripts,
	applyRegexScriptsWithMetadata,
	normalizeRegexScripts,
	normalizeRisuScript,
	normalizeSillyTavernRegexScript,
	validateSafeRegex,
} from "@pi-sillytavern/risu-compat";
import { describe, expect, it } from "vitest";

describe("Regex / Edit Script Engine", () => {
	it("executes RisuAI customscripts across editinput, editoutput, editprocess, and editdisplay stages", () => {
		const scripts = normalizeRegexScripts([
			{
				comment: "Input alias",
				in: "\\bhi\\b",
				out: "Greetings, {{char}}",
				type: "editinput",
				flag: "gi",
				ableFlag: true,
			},
			{ comment: "Output cleanup", in: "\\s+\\.", out: ".", type: "editoutput", flag: "g", ableFlag: true },
			{ comment: "Prompt strip", in: "<ooc>.*?</ooc>", out: "", type: "editprocess", flag: "gs", ableFlag: true },
			{
				comment: "Display wrap",
				in: "\\*(.*?)\\*",
				out: "<em>$1</em>",
				type: "editdisplay",
				flag: "g",
				ableFlag: true,
			},
		]);

		const cbsContext = { char: "Seraphina", user: "Hero" };

		expect(applyRegexScripts("hi there", scripts, { stage: "editinput", cbsContext })).toBe(
			"Greetings, Seraphina there",
		);
		expect(applyRegexScripts("Hello   .", scripts, { stage: "editoutput", cbsContext })).toBe("Hello.");
		expect(applyRegexScripts("Action <ooc>note</ooc> done", scripts, { stage: "editprocess", cbsContext })).toBe(
			"Action  done",
		);
		expect(applyRegexScripts("She *smiles* softly.", scripts, { stage: "editdisplay", cbsContext })).toBe(
			"She <em>smiles</em> softly.",
		);
		// Display-only script must NOT run during editoutput
		expect(applyRegexScripts("She *smiles* softly.", scripts, { stage: "editoutput", cbsContext })).toBe(
			"She *smiles* softly.",
		);
	});

	it("supports SillyTavern Regex scripts with depth filtering, trimStrings, {{match}}, and substituteRegex", () => {
		const stScript = normalizeSillyTavernRegexScript({
			id: "st-1",
			scriptName: "Highlight Char Name",
			findRegex: "/{{char}}/g",
			replaceString: "[{{match}}]",
			trimStrings: ["!"],
			placement: [2], // ai_output
			disabled: false,
			markdownOnly: false,
			promptOnly: false,
			runOnEdit: true,
			substituteRegex: 2, // escaped CBS substitution
			minDepth: 0,
			maxDepth: 3,
		});

		const cbsContext = { char: "A.I." };

		// Within depth range [0..3], dot in "A.I." is escaped so "AXIX" does not match
		expect(applyRegexScripts("Hello A.I. and AXIX", [stScript], { stage: "editoutput", depth: 2, cbsContext })).toBe(
			"Hello [A.I.] and AXIX",
		);

		// Outside depth range (> maxDepth) -> untouched
		expect(applyRegexScripts("Hello A.I.", [stScript], { stage: "editoutput", depth: 5, cbsContext })).toBe(
			"Hello A.I.",
		);
	});

	it("gracefully skips malformed regex patterns without throwing", () => {
		const bad = normalizeRisuScript({
			comment: "Broken regex",
			in: "[unclosed(",
			out: "replaced",
			type: "editoutput",
			flag: "g",
			ableFlag: true,
		});
		expect(applyRegexScripts("safe text", [bad], { stage: "editoutput" })).toBe("safe text");
	});

	it("supports edittrans stage and RisuAI directives (<cbs>, <no_end_nl>, @@move_top, @@move_bottom, @@emo, @@inject)", () => {
		const scripts = normalizeRegexScripts([
			{
				comment: "Translation stage",
				in: "hello",
				out: "hola",
				type: "edittrans",
				flag: "gi",
				ableFlag: true,
			},
			{
				comment: "CBS and no_end_nl",
				in: "GREET",
				out: "<cbs><no_end_nl>Hi {{char}}\n\n",
				type: "editoutput",
				flag: "g",
				ableFlag: true,
			},
			{
				comment: "Move top",
				in: "\\[TOP:(.*?)\\]",
				out: "@@move_top[HEADER:$1]",
				type: "editoutput",
				flag: "g",
				ableFlag: true,
			},
			{
				comment: "Move bottom",
				in: "\\[BOT:(.*?)\\]",
				out: "@@move_bottom[FOOTER:$1]",
				type: "editoutput",
				flag: "g",
				ableFlag: true,
			},
			{
				comment: "Emotion and inject",
				in: "\\[MOOD:(\\w+)\\]",
				out: "@@emo $1\n@@inject Keep tone $1\n",
				type: "editoutput",
				flag: "g",
				ableFlag: true,
			},
		]);

		// edittrans only runs on translation stage
		expect(applyRegexScripts("Hello world", scripts, { stage: "edittrans" })).toBe("hola world");
		expect(applyRegexScripts("Hello world", scripts, { stage: "editoutput" })).toBe("Hello world");

		// Directives + side effects
		const res = applyRegexScriptsWithMetadata("GREET middle [TOP:Title] [BOT:End] [MOOD:happy]", scripts, {
			stage: "editoutput",
			cbsContext: { char: "Lyra" },
		});
		expect(res.text.startsWith("[HEADER:Title]")).toBe(true);
		expect(res.text).toContain("Hi Lyra");
		expect(res.text.trimEnd().endsWith("[FOOTER:End]")).toBe(true);
		expect(res.emotions).toEqual(["happy"]);
		expect(res.injections).toEqual(["Keep tone happy"]);
	});

	it("rejects catastrophic-backtracking ReDoS regexes immediately (<50ms) while preserving legitimate scripts", () => {
		const redosScripts = normalizeRegexScripts([
			{
				comment: "Nested quantifier bomb",
				in: "(a+)+$",
				out: "BOOM",
				type: "editoutput",
				flag: "g",
				ableFlag: true,
			},
			{
				comment: "Overlapping alternation bomb",
				in: "(a|aa)+$",
				out: "BOOM",
				type: "editoutput",
				flag: "g",
				ableFlag: true,
			},
			{
				comment: "Legitimate script",
				in: "hello",
				out: "greetings",
				type: "editoutput",
				flag: "gi",
				ableFlag: true,
			},
		]);

		const evilInput = `${"a".repeat(24)}!`;
		const start = performance.now();
		const out = applyRegexScripts(evilInput, redosScripts, { stage: "editoutput" });
		const elapsedMs = performance.now() - start;

		expect(out).toBe(evilInput);
		expect(elapsedMs).toBeLessThan(50);

		// Legitimate script still executes normally
		expect(applyRegexScripts("hello world", redosScripts, { stage: "editoutput" })).toBe("greetings world");
	});

	it("blocks grouped adjacent quantifiers, fixed-count overlapping alternations, and nullable repeats while allowing valid delimiter-separated card scripts", () => {
		const evilPatterns = [
			"(.*){5}!",
			"(.*)(.*)(.*)(.*)(.*)!",
			"(a+)(a+)",
			"(?:a+)(?:a+)",
			"(a+)b?(a+)",
			"(a|aa){22}!",
			"(a|ab){12}!",
			"(|a){22}!",
			"(a?){25}a{25}",
		];
		const evilScripts = normalizeRegexScripts(
			evilPatterns.map((pattern, idx) => ({
				comment: `ReDoS bypass #${idx + 1}`,
				in: pattern,
				out: "BOOM",
				type: "editoutput",
				flag: "g",
				ableFlag: true,
			})),
		);

		const evilInput = `${"a".repeat(28)}?`;
		const start = performance.now();
		const out = applyRegexScripts(evilInput, evilScripts, { stage: "editoutput" });
		const elapsedMs = performance.now() - start;

		expect(out).toBe(evilInput);
		expect(elapsedMs).toBeLessThan(50);

		// Valid delimiter-separated card scripts must NOT be falsely rejected
		const validScripts = normalizeRegexScripts([
			{ comment: "Key-value", in: "^([^:]+):(.*)$", out: "[$1]=$2", type: "editoutput", flag: "gm", ableFlag: true },
			{ comment: "Comma pair", in: "(\\w+),\\s*(\\w+)", out: "$2 & $1", type: "editoutput", flag: "g", ableFlag: true },
			{
				comment: "Tag strip",
				in: "<thinking>([\\s\\S]*?)<\\/thinking>",
				out: "",
				type: "editoutput",
				flag: "g",
				ableFlag: true,
			},
			{ comment: "Bracket capture", in: "\\[(.*?)\\]", out: "($1)", type: "editoutput", flag: "g", ableFlag: true },
			{
				comment: "Disjoint fixed alt",
				in: "(?:foo|bar){2}",
				out: "MATCH",
				type: "editoutput",
				flag: "g",
				ableFlag: true,
			},
			{ comment: "Double newline", in: "(\\r?\\n){2}", out: " | ", type: "editoutput", flag: "g", ableFlag: true },
		]);

		expect(applyRegexScripts("Name:Aria", [validScripts[0]], { stage: "editoutput" })).toBe("[Name]=Aria");
		expect(applyRegexScripts("alpha, beta", [validScripts[1]], { stage: "editoutput" })).toBe("beta & alpha");
		expect(applyRegexScripts("<thinking>secret</thinking>Hello", [validScripts[2]], { stage: "editoutput" })).toBe(
			"Hello",
		);
		expect(applyRegexScripts("[HP=10]", [validScripts[3]], { stage: "editoutput" })).toBe("(HP=10)");
		expect(applyRegexScripts("foobar", [validScripts[4]], { stage: "editoutput" })).toBe("MATCH");
		expect(applyRegexScripts("Line1\n\nLine2", [validScripts[5]], { stage: "editoutput" })).toBe("Line1 | Line2");
	});

	it("rejects overlapping optional quantifiers inside repeating quantifiers and high-bound adjacent variable quantifiers", () => {
		expect(validateSafeRegex("(a?a)+$").safe).toBe(false);
		expect(validateSafeRegex("(\\w?\\w)+$").safe).toBe(false);
		expect(validateSafeRegex("(aa?)+$").safe).toBe(false);
		expect(validateSafeRegex("a{0,10000}a{0,10000}a{0,10000}$").safe).toBe(false);

		// Valid card scripts remain safe
		expect(validateSafeRegex("^([^:]+):(.*)$").safe).toBe(true);
		expect(validateSafeRegex("<thinking>([\\s\\S]*?)<\\/thinking>").safe).toBe(true);
		expect(validateSafeRegex("(\\r?\\n)+").safe).toBe(true);
	});

	it("executes complex SillyTavern character-card regexes (KURO_OPENING, multiline tags, lookarounds, backreferences, stringified placement/depth) and reports diagnostics", () => {
		const scripts = normalizeRegexScripts([
			{
				id: "kuro-opening",
				scriptName: "KURO Opening UI",
				findRegex: "/\\[\\[KURO_OPENING\\]\\]/g",
				replaceString: '<style>.kuro-open{color:#f43f5e}</style><div class="kuro-open">欢迎来到绯色库洛录</div>',
				placement: ["2"],
				disabled: false,
				markdownOnly: true,
				promptOnly: false,
				runOnEdit: true,
				minDepth: "0",
				maxDepth: "5",
			},
			{
				id: "kuro-status",
				scriptName: "KURO Status Block",
				findRegex: "/\\s*<KURO>([\\s\\S]*?)<\\/KURO>\\s*/gs",
				replaceString: '<style>.kuro-hud{padding:8px}</style><div class="kuro-hud">$1</div>',
				placement: [2],
				disabled: false,
				markdownOnly: true,
				promptOnly: false,
				runOnEdit: true,
			},
			{
				id: "lookaround-tag",
				scriptName: "Lookaround Formatter",
				findRegex: "/(?<=【)([^】]+)(?=】)/g",
				replaceString: "<strong>$1</strong>",
				placement: [2],
				disabled: false,
				markdownOnly: true,
				promptOnly: false,
			},
			{
				id: "backref-pair",
				scriptName: "Backreference Tag",
				findRegex: "/<(note|tip)>([\\s\\S]*?)<\\/\\1>/g",
				replaceString: "[$1:$2]",
				placement: [2],
				disabled: false,
				markdownOnly: true,
				promptOnly: false,
			},
		]);

		const greeting1 = applyRegexScriptsWithMetadata("[[KURO_OPENING]]", scripts, {
			stage: "editdisplay",
			placement: "ai_output",
			depth: 0,
		});
		expect(greeting1.text).toContain("欢迎来到绯色库洛录");
		expect(greeting1.text).not.toContain("[[KURO_OPENING]]");
		expect(greeting1.diagnostics).toEqual([]);

		const greeting2 = applyRegexScriptsWithMetadata(
			"开场白正文\n<KURO>\nHP: 100 / 100\n好感度: 50\n</KURO>\n【绯色契约】<note>提示</note>",
			scripts,
			{
				stage: "editdisplay",
				placement: "ai_output",
				depth: 0,
			},
		);
		expect(greeting2.text).toContain('<div class="kuro-hud">');
		expect(greeting2.text).toContain("HP: 100 / 100");
		expect(greeting2.text).not.toContain("<KURO>");
		expect(greeting2.text).toContain("【<strong>绯色契约</strong>】");
		expect(greeting2.text).toContain("[note:提示]");
		expect(greeting2.diagnostics).toEqual([]);

		// Unsafe regex emits diagnostic instead of failing silently
		const unsafeResult = applyRegexScriptsWithMetadata(
			"aaaa!",
			normalizeRegexScripts([
				{
					id: "bad-redos",
					scriptName: "ReDoS Script",
					findRegex: "/(a+)+$/g",
					replaceString: "X",
					placement: [2],
					disabled: false,
					markdownOnly: true,
				},
			]),
			{ stage: "editdisplay", placement: "ai_output", depth: 0 },
		);
		expect(unsafeResult.diagnostics.length).toBe(1);
		expect(unsafeResult.diagnostics[0].scriptName).toBe("ReDoS Script");
		expect(unsafeResult.diagnostics[0].reason.length).toBeGreaterThan(0);
	});

	it("blocks ReDoS nested quantifiers hidden behind lookarounds, backreferences, or >2048-char padding on short inputs", () => {
		const paddedBomb = `/(a+)+$|${"x".repeat(2050)}/g`;
		const bypassScripts = normalizeRegexScripts([
			{
				id: "lookaround-redos-bypass",
				scriptName: "Lookaround ReDoS Bypass",
				findRegex: "/(?=.)(a+)+$/g",
				replaceString: "BOOM",
				placement: [2],
				disabled: false,
				markdownOnly: true,
			},
			{
				id: "padded-redos-bypass",
				scriptName: "Padded >2048 ReDoS Bypass",
				findRegex: paddedBomb,
				replaceString: "BOOM",
				placement: [2],
				disabled: false,
				markdownOnly: true,
			},
			{
				id: "backref-redos-bypass",
				scriptName: "Backref ReDoS Bypass",
				findRegex: "/(b)\\1(a+)+$/g",
				replaceString: "BOOM",
				placement: [2],
				disabled: false,
				markdownOnly: true,
			},
			{
				id: "inside-lookaround-redos",
				scriptName: "Inside Lookaround ReDoS",
				findRegex: "/(?=(a+)+$)/g",
				replaceString: "BOOM",
				placement: [2],
				disabled: false,
				markdownOnly: true,
			},
		]);

		const shortEvilInput = `${"a".repeat(28)}!`;
		const start = performance.now();
		const res = applyRegexScriptsWithMetadata(shortEvilInput, bypassScripts, {
			stage: "editdisplay",
			placement: "ai_output",
			depth: 0,
		});
		const elapsedMs = performance.now() - start;

		expect(res.text).toBe(shortEvilInput);
		expect(elapsedMs).toBeLessThan(100);
		expect(res.diagnostics.length).toBe(4);
		for (const diag of res.diagnostics) {
			expect(diag.reason.toLowerCase()).toContain("nested quantifiers");
		}
	});

	it("P1 #2 (58be026f): strips <...> RisuAI directives BEFORE extracting and deduplicating JS regex flags", () => {
		const scripts = normalizeRegexScripts([
			{
				comment: "Move bottom directive must not leak duplicate 'm' flags",
				in: "foo",
				out: "BAR",
				type: "editoutput",
				flag: "g<move_bottom>",
				ableFlag: true,
			},
			{
				comment: "CBS directive must not leak dotAll 's' flag",
				in: "a.b",
				out: "X",
				type: "editoutput",
				flag: "g<cbs>",
				ableFlag: true,
			},
			{
				comment: "Multiple directives and duplicate flags are stripped and deduplicated",
				in: "hello",
				out: "HI",
				type: "editoutput",
				flag: "ggi<order 5><no_end_nl><move_top>",
				ableFlag: true,
			},
		]);

		expect(scripts[0].findRegex).toBe("/foo/g");
		expect(scripts[1].findRegex).toBe("/a.b/g");
		expect(scripts[2].findRegex).toBe("/hello/gi");

		const res0 = applyRegexScriptsWithMetadata("foo and foo", [scripts[0]], { stage: "editoutput" });
		expect(res0.diagnostics).toEqual([]);
		expect(res0.text).toBe("BAR and BAR");

		// Without leaked 's' flag, '.' must NOT match newline
		const res1 = applyRegexScriptsWithMetadata("a\nb aXb", [scripts[1]], { stage: "editoutput" });
		expect(res1.diagnostics).toEqual([]);
		expect(res1.text).toBe("a\nb X");

		const res2 = applyRegexScriptsWithMetadata("Hello HELLO", [scripts[2]], { stage: "editoutput" });
		expect(res2.diagnostics).toEqual([]);
		expect(res2.text).toBe("HI HI");
	});
});
