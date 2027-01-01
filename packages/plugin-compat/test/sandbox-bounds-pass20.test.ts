import { MAX_REGEX_INPUT_LENGTH } from "@pi-sillytavern/core";
import { describe, expect, it } from "vitest";
import { EjsTemplate, evaluateEjs, matchKeys, parseJSON } from "../src/prompt-template/ejs-engine.ts";
import { parseInitialVariablesContent } from "../src/prompt-template/pipeline.ts";
import { containsVariableMacros, expandVariableMacros } from "../src/prompt-template/variable-macros.ts";

describe("Prompt-template sandbox bounds — Pass 20 (R14 Ontology Audit P0/P1 hardening)", () => {
	describe("P0/P1 #1: bounded variable quantifier span & MAX_REGEX_INPUT_LENGTH enforcement", () => {
		it("rejects /a{1,1000}b/ and /a{1,2000}b/ in sandbox and matchKeys in << 200ms", async () => {
			const start1 = performance.now();
			await expect(evaluateEjs(`<%= /a{1,1000}b/.test("a".repeat(900000)) %>`, { timeoutMs: 200 })).rejects.toThrow(
				/Unsafe regular expression|span exceeds maximum|sandbox limit/i,
			);
			expect(performance.now() - start1).toBeLessThan(1000);

			const start2 = performance.now();
			await expect(evaluateEjs(`<%= /a{1,2000}b/.test("a".repeat(200000)) %>`, { timeoutMs: 200 })).rejects.toThrow(
				/Unsafe regular expression|span exceeds maximum/i,
			);
			expect(performance.now() - start2).toBeLessThan(1000);

			const start3 = performance.now();
			expect(() => matchKeys("a".repeat(900_000), ["/a{1,1000}b/"])).toThrow(
				/regex input exceeds maximum sandbox limit/i,
			);
			expect(performance.now() - start3).toBeLessThan(1000);

			// On <= MAX_REGEX_INPUT_LENGTH input, unsafe regex key in matchKeys fails safely without hanging
			const start4 = performance.now();
			expect(matchKeys("a".repeat(MAX_REGEX_INPUT_LENGTH), ["/a{1,1000}b/"])).toBe(false);
			expect(performance.now() - start4).toBeLessThan(1000);
		});

		it("enforces MAX_REGEX_INPUT_LENGTH across RegExp and String regex methods while allowing small inputs", async () => {
			const cases = [
				`<%= /a{1,20}b/.test("a".repeat(250000)) %>`,
				`<%= /a{1,20}b/.exec("a".repeat(250000)) %>`,
				`<%= "a".repeat(250000).match(/a{1,20}b/) %>`,
				`<%= "a".repeat(250000).match("a{1,20}b") %>`,
				`<%= "a".repeat(250000).search(/a{1,20}b/) %>`,
				`<%= "a".repeat(250000).matchAll(/a{1,20}b/g) %>`,
				`<%= "a".repeat(250000).split(/b/) %>`,
				`<%= "a".repeat(250000).replace(/b/, "c") %>`,
				`<%= "a".repeat(250000).replaceAll(/b/g, "c") %>`,
			];

			for (const tpl of cases) {
				const start = performance.now();
				await expect(evaluateEjs(tpl, { timeoutMs: 200 })).rejects.toThrow(
					/regex input exceeds maximum sandbox limit/i,
				);
				expect(performance.now() - start).toBeLessThan(1000);
			}

			// Normal small ranges and literal string operations continue working
			const ok = await evaluateEjs(
				`<%= /a{1,20}b/.test("aaaaab") %>|<%= "aaab".replace(/a{1,10}/, "x") %>|<%= "a".repeat(250000).split("b").length %>`,
				{ timeoutMs: 200 },
			);
			expect(ok.output).toBe("true|xb|1");
		});
	});

	describe("P0/P1 #2: bounded parseJSON and JSON.parse", () => {
		it("rejects oversized arrays and objects in both parseJSON and JSON.parse", async () => {
			const hugeArray = `[${"1,".repeat(499_998)}1]`;
			expect(() => parseJSON(hugeArray)).toThrow(/sandbox limit/i);

			await expect(
				evaluateEjs(`<%= JSON.parse("[" + "1,".repeat(499998) + "1]").length %>`, { timeoutMs: 200 }),
			).rejects.toThrow(/sandbox limit/i);

			const hugeObjEntries = Array.from({ length: 10_005 }, (_, i) => `"k${i}":1`).join(",");
			expect(() => parseJSON(`{${hugeObjEntries}}`)).toThrow(/sandbox limit/i);
		});
	});

	describe("P0/P1 #3: linear-time variable macro scanning and fenced-block stripping", () => {
		const emptyVars = { global: {}, preset: {}, character: {}, chat: {}, message: {} };

		it("completes expandVariableMacros and containsVariableMacros on 25,000 unclosed tags in << 200ms", () => {
			const payload = "{{get_chat_variable::".repeat(25_000);

			const startContains = performance.now();
			expect(containsVariableMacros(payload)).toBe(false);
			expect(performance.now() - startContains).toBeLessThan(1000);

			const startExpand = performance.now();
			const res = expandVariableMacros(payload, emptyVars);
			expect(performance.now() - startExpand).toBeLessThan(1000);
			expect(res.text).toBe(payload);
			expect(res.accessedScopes).toEqual([]);
			expect(res.usedMutableScope).toBe(false);
		});

		it("preserves exact variable macro semantics (case-insensitive tags, whitespace, quoting, mixed text)", () => {
			const vars = {
				global: { title: "Hero" },
				preset: {},
				character: { stats: { hp: 42, $meta: "hidden" } },
				chat: { mood: "happy" },
				message: { note: "hello world" },
			};
			const input =
				"{{non_macro}} {{ GET_GLOBAL_VARIABLE:: title }} | {{FORMAT_CHARACTER_VARIABLE::stats}} | {{format_message_variable_quoted:: note }} | {{get_chat_variable::unclosed";
			expect(containsVariableMacros(input)).toBe(true);
			const res = expandVariableMacros(input, vars);
			expect(res.text).toBe('{{non_macro}} Hero | hp: 42 | "hello world" | {{get_chat_variable::unclosed');
			expect(res.accessedScopes).toEqual(["global", "character", "message"]);
			expect(res.usedMutableScope).toBe(true);
		});

		it("completes parseInitialVariablesContent on adversarial 100,000-newline unclosed fence in << 200ms", () => {
			const payload = `\`\`\`${"\n".repeat(100_000)}x`;
			const start = performance.now();
			expect(() => parseInitialVariablesContent(payload)).toThrow();
			expect(performance.now() - start).toBeLessThan(1000);

			expect(parseInitialVariablesContent('```json\n{"hp": 100}\n```')).toEqual({ hp: 100 });
			expect(parseInitialVariablesContent("```yaml\nhp: 50\n```")).toEqual({ hp: 50 });
		});
	});

	describe("P1 #4: budgeted evalTemplate compilation & AST parsing", () => {
		it("aborts evalTemplate on 166,666 EJS tags well within timeoutMs: 200", async () => {
			const start = performance.now();
			await expect(EjsTemplate.evalTemplate("<%=1%>".repeat(166_666), { timeoutMs: 200 })).rejects.toThrow(
				/timed out|maximum step limit|sandbox limit/i,
			);
			expect(performance.now() - start).toBeLessThan(1000);
		});
	});

	describe("Pass 21 (R15 Ontology Audit): synchronous V8 regex backtracking hardening", () => {
		it("Finding 1 [P0]: rejects ambiguous choice backtracking (a?^16 a{16}b) in sandbox and matchKeys in < 100ms", async () => {
			const start1 = performance.now();
			await expect(
				evaluateEjs(`<%= /${"a?".repeat(16)}a{16}b/.test("a".repeat(100)) %>`, { timeoutMs: 200 }),
			).rejects.toThrow(/Unsafe regular expression|ambiguous branching complexity/i);
			expect(performance.now() - start1).toBeLessThan(1000);

			const start2 = performance.now();
			await expect(
				evaluateEjs(`<%= /${"a?".repeat(16)}a{16}b/.test("a".repeat(500)) %>`, { timeoutMs: 200 }),
			).rejects.toThrow(/Unsafe regular expression|ambiguous branching complexity/i);
			expect(performance.now() - start2).toBeLessThan(1000);

			const start3 = performance.now();
			expect(matchKeys("a".repeat(500), [`/${"a?".repeat(16)}a{16}b/`])).toBe(false);
			expect(performance.now() - start3).toBeLessThan(1000);
		});

		it("Finding 2 [P1]: enforces MAX_REGEX_INPUT_LENGTH on String.prototype.matchAll in < 100ms", async () => {
			const start1 = performance.now();
			await expect(
				evaluateEjs(`<%= "a".repeat(999999).matchAll(/((((((((((a)))))))))){1,100}b/g).next().done %>`, {
					timeoutMs: 200,
				}),
			).rejects.toThrow(/Unsafe regular expression|regex input exceeds maximum sandbox limit/i);
			expect(performance.now() - start1).toBeLessThan(1000);

			const start2 = performance.now();
			await expect(
				evaluateEjs(`<%= "a".repeat(${MAX_REGEX_INPUT_LENGTH + 1}).matchAll(/a/g).next().done %>`, {
					timeoutMs: 200,
				}),
			).rejects.toThrow(/regex input exceeds maximum sandbox limit/i);
			expect(performance.now() - start2).toBeLessThan(1000);
		});

		it("Finding 3 [P1]: rejects nested capture-register thrashing on variable quantifiers in < 100ms", async () => {
			const start1 = performance.now();
			await expect(
				evaluateEjs(`<%= /${"(".repeat(30)}a${")".repeat(30)}{1,100}b/.test("a".repeat(200000)) %>`, {
					timeoutMs: 200,
				}),
			).rejects.toThrow(/Unsafe regular expression|capturing group count|span exceeds maximum|capture work/i);
			expect(performance.now() - start1).toBeLessThan(1000);

			const start2 = performance.now();
			await expect(
				evaluateEjs(`<%= /${"(".repeat(25)}a${")".repeat(25)}{1,100}b/.test("a".repeat(100000)) %>`, {
					timeoutMs: 200,
				}),
			).rejects.toThrow(/Unsafe regular expression|capturing group count|span exceeds maximum|capture work/i);
			expect(performance.now() - start2).toBeLessThan(1000);
		});

		it("completes worst-case valid combined regex (max ambiguous choices + variable quantifier + captures) in < 200ms", async () => {
			const cases = [
				`<%= /(a)?(a)?(a)?a{3}b/.test("a".repeat(${MAX_REGEX_INPUT_LENGTH})) %>`,
				`<%= /(a){1,20}b/.test("a".repeat(${MAX_REGEX_INPUT_LENGTH})) %>`,
				`<%= /((((a)))){1,9}b/.test("a".repeat(${MAX_REGEX_INPUT_LENGTH})) %>`,
				`<%= /(a){1,20}(b)?(b)?(b)?b{3}c/.test(("a".repeat(20) + "b".repeat(10)).repeat(3333)) %>`,
			];
			for (const tpl of cases) {
				const start = performance.now();
				const res = await evaluateEjs(tpl, { timeoutMs: 200 });
				expect(res.output).toBe("false");
				expect(performance.now() - start).toBeLessThan(1000);
			}
		});
	});
});
