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
});
