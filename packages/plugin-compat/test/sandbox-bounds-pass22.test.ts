import { describe, expect, it } from "vitest";
import { evaluateEjs, matchKeys } from "../src/prompt-template/ejs-engine.ts";
import { createExecutionBudget, evaluateSafeProgram } from "../src/prompt-template/safe-interpreter.ts";

describe("Prompt-template sandbox bounds — Pass 22 (node:vm timeout-guarded regex execution)", () => {
	describe("P0: V8 Irregexp backtracking hangs abort cleanly at ExecutionBudget deadline", () => {
		it("aborts unanchored unbounded quantifiers on 100,000-char non-matching inputs around timeoutMs: 200 (< 500ms)", async () => {
			const cases = [
				`<%= /a+b/.test("a".repeat(100000)) %>`,
				`<%= /(a)+b/.test("a".repeat(100000)) %>`,
				`<%= /.*b/.test("a".repeat(100000)) %>`,
				`<%= /a+b/.exec("a".repeat(100000)) %>`,
				`<%= /a{1000}b/.test("a".repeat(100000)) %>`,
				`<%= "a".repeat(100000).match(/a+b/) %>`,
				`<%= "a".repeat(100000).match(/a+b/g) %>`,
				`<%= "a".repeat(100000).search(/a+b/) %>`,
			];

			for (const tpl of cases) {
				const start = performance.now();
				await expect(evaluateEjs(tpl, { timeoutMs: 200 })).rejects.toThrow(/timed out/i);
				expect(performance.now() - start).toBeLessThan(500);
			}
		});

		it("aborts 30,000-char hangs via matchKeys, matchAll, replace, replaceAll, and split around timeoutMs: 200 (< 500ms)", async () => {
			const cases = [
				`<%= matchKeys("a".repeat(30000), ["/a+b/"]) %>`,
				`<%= "a".repeat(30000).matchAll(/a+b/g).next().done %>`,
				`<%= "a".repeat(30000).replace(/a+b/, "x") %>`,
				`<%= "a".repeat(30000).replaceAll(/a+b/g, "x") %>`,
				`<%= "a".repeat(30000).split(/a+b/).length %>`,
			];

			for (const tpl of cases) {
				const start = performance.now();
				await expect(evaluateEjs(tpl, { timeoutMs: 200 })).rejects.toThrow(/timed out/i);
				expect(performance.now() - start).toBeLessThan(500);
			}
		});

		it("statically rejects fixed quantifiers above tightened MAX_REGEX_QUANTIFIER_BOUND (1,000) in < 100ms", async () => {
			const start = performance.now();
			await expect(evaluateEjs(`<%= /a{10000}b/.test("a".repeat(100000)) %>`, { timeoutMs: 200 })).rejects.toThrow(
				/Unsafe regular expression|quantifier bound exceeds maximum/i,
			);
			expect(performance.now() - start).toBeLessThan(100);
		});

		it("Pass 23: preserves ExecutionBudget across syntactic matchAll consumption and iterator helpers under timeoutMs: 200 (< 600ms)", async () => {
			const cases = [
				`<%= [...("a".repeat(100000).matchAll(/((((((((((((((((a))))))))))))))))+b/g))] %>`,
				`<% for (const m of "a".repeat(100000).matchAll(/a+b/g)) {} %>`,
				`<% const [m] = "a".repeat(100000).matchAll(/a+b/g); %>`,
				`<%= ((...a) => a.length)(...("a".repeat(100000).matchAll(/a+b/g))) %>`,
				`<%= [...("a".repeat(100000).matchAll(/a+b/g).take(1))] %>`,
				`<%= [...("a".repeat(100000).matchAll(/a+b/g).drop(1))] %>`,
				`<% try { [...("a".repeat(100000).matchAll(/a+b/g))]; } catch {} %>`,
				`<% try { for (const m of "a".repeat(100000).matchAll(/a+b/g)) {} } catch {} %>`,
			];

			for (const tpl of cases) {
				const start = performance.now();
				await expect(evaluateEjs(tpl, { timeoutMs: 200 })).rejects.toThrow(/EJS template execution timed out/i);
				expect(performance.now() - start).toBeLessThan(600);
			}
		});
	});

	describe("Cross-realm safety: zero VM objects or constructors escape to host/sandbox", () => {
		it("returns host-realm Array and null-prototype groups for exec, match, and matchAll on >= 128-char inputs", async () => {
			const subject = `${"x".repeat(200)}hello-42${"y".repeat(200)}`;

			const execRes = await evaluateSafeProgram<RegExpExecArray | null>(
				`const rx = /(?<word>hello)-(?<num>\\d+)/d; return rx.exec(subject);`,
				{ subject },
				{ budget: createExecutionBudget({ timeoutMs: 500 }) },
			);
			expect(execRes).not.toBeNull();
			expect(Array.isArray(execRes)).toBe(true);
			expect(Object.getPrototypeOf(execRes)).toBe(Array.prototype);
			expect(execRes?.constructor).toBe(Array);
			expect(execRes?.[0]).toBe("hello-42");
			expect(execRes?.[1]).toBe("hello");
			expect(execRes?.[2]).toBe("42");
			expect(execRes?.index).toBe(200);
			expect(execRes?.input).toBe(subject);
			expect(execRes?.groups).toEqual({ word: "hello", num: "42" });
			expect(Object.getPrototypeOf(execRes?.groups)).toBeNull();
			expect(execRes?.indices).toBeDefined();
			expect(Object.getPrototypeOf(execRes?.indices)).toBe(Array.prototype);
			expect(Object.getPrototypeOf(execRes?.indices?.[0])).toBe(Array.prototype);
			expect(execRes?.indices?.[0]).toEqual([200, 208]);
			expect(Object.getPrototypeOf(execRes?.indices?.groups)).toBeNull();
			expect(execRes?.indices?.groups?.word).toEqual([200, 205]);

			const matchRes = await evaluateSafeProgram<RegExpMatchArray | null>(
				`return subject.match(/(?<word>hello)-(?<num>\\d+)/);`,
				{ subject },
				{ budget: createExecutionBudget({ timeoutMs: 500 }) },
			);
			expect(matchRes).not.toBeNull();
			expect(Object.getPrototypeOf(matchRes)).toBe(Array.prototype);
			expect(Object.getPrototypeOf(matchRes?.groups)).toBeNull();
			expect(matchRes?.groups).toEqual({ word: "hello", num: "42" });

			const matchAllRes = await evaluateSafeProgram<RegExpExecArray[]>(
				`return [...subject.matchAll(/(?<word>hello)-(?<num>\\d+)/g)];`,
				{ subject },
				{ budget: createExecutionBudget({ timeoutMs: 500 }) },
			);
			expect(matchAllRes).toHaveLength(1);
			expect(Object.getPrototypeOf(matchAllRes[0])).toBe(Array.prototype);
			expect(Object.getPrototypeOf(matchAllRes[0]?.groups)).toBeNull();
			expect(matchAllRes[0]?.groups).toEqual({ word: "hello", num: "42" });
		});
	});

	describe("Semantic preservation across all regex entry points (short and >= 128-char inputs)", () => {
		it("preserves RegExp test/exec lastIndex semantics for global and sticky regexes", async () => {
			const res = await evaluateEjs(
				`<%
					const pad = ".".repeat(150);
					const s = pad + "foo bar foo";
					const g = /foo/g;
					const first = g.exec(s);
					const idx1 = g.lastIndex;
					const second = g.test(s);
					const idx2 = g.lastIndex;
					const third = g.exec(s);
					const idx3 = g.lastIndex;
				%><%= first[0] %>:<%= first.index %>:<%= idx1 %>:<%= second %>:<%= idx2 %>:<%= String(third) %>:<%= idx3 %>`,
			);
			expect(res.output).toBe("foo:150:153:true:161:null:0");
		});

		it("preserves String match (global, non-global, named groups, zero-width), matchAll, search, replace, replaceAll, split, and matchKeys", async () => {
			const res = await evaluateEjs(
				`<%
					const pad = "z".repeat(150);
					const s = pad + "a1,b2,c3";
					const gMatch = s.match(/[a-c]\\d/g);
					const ngMatch = s.match(/(?<ch>[a-c])(?<num>\\d)/);
					const allMatches = [...s.matchAll(/([a-c])(\\d)/g)].map(m => m[1] + "=" + m[2]);
					const searchIdx = s.search(/b2/);
					const rep1 = s.replace(/([a-c])(\\d)/, "$2$1");
					const repAll = s.replaceAll(/([a-c])(\\d)/g, "$2$1");
					const sp1 = (pad + "a,b,c").split(/,/);
					const spCap = "a1b2c".split(/(\\d)/);
					const spLim = (pad + "a,b,c").split(/,/, 2);
					const spEmpty = "".split(/(?:)/);
					const spEnd = "ab".split(/$/);
					const spZero = "ab".split(/(?:)/);
					const mk1 = matchKeys(s, ["/b2/"]);
					const mk2 = matchKeys(s, ["/notfound/"]);
				%><%- JSON.stringify({
					gMatch,
					ngGroup: ngMatch.groups.ch + ngMatch.groups.num,
					allMatches,
					searchIdx,
					rep1Tail: rep1.slice(150),
					repAllTail: repAll.slice(150),
					sp1Len: sp1.length,
					sp1Tail: sp1.slice(1),
					spCap,
					spLimLen: spLim.length,
					spEmpty,
					spEnd,
					spZero,
					mk1,
					mk2,
				}) %>`,
			);
			expect(JSON.parse(res.output)).toEqual({
				gMatch: ["a1", "b2", "c3"],
				ngGroup: "a1",
				allMatches: ["a=1", "b=2", "c=3"],
				searchIdx: 153,
				rep1Tail: "1a,b2,c3",
				repAllTail: "1a,2b,3c",
				sp1Len: 3,
				sp1Tail: ["b", "c"],
				spCap: ["a", "1", "b", "2", "c"],
				spLimLen: 2,
				spEmpty: [],
				spEnd: ["ab"],
				spZero: ["a", "b"],
				mk1: true,
				mk2: false,
			});
			expect(matchKeys(`${"z".repeat(200)}Clocktower`, ["/clocktower/i"])).toBe(true);
		});
	});
});
