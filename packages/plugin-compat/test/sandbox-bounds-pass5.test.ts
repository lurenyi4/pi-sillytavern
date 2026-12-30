import { createScopedVariables } from "@pi-sillytavern/core";
import { describe, expect, it } from "vitest";
import { evaluateEjs } from "../src/prompt-template/ejs-engine.ts";
import { lodashLite } from "../src/prompt-template/lodash-lite.ts";
import { evaluateSafeProgram } from "../src/prompt-template/safe-interpreter.ts";

const run = (code: string) => evaluateSafeProgram(code, {});

const BUILD_DAG = `
	let dag = ["x".repeat(1024)];
	for (let i = 0; i < 12; i++) dag = [dag, dag];
`;

describe("Sandbox Memory & Security Bounds — Pass 4 Review Builtin Prototype Hardening", () => {
	describe("RegExp.prototype.compile & RegExp.prototype.toString", () => {
		it("blocks RegExp.prototype.compile outright (ReDoS bypass & DAG coercion)", async () => {
			await expect(
				run(`
					const r = /a/;
					r.compile("(a+)+$");
					return r.test("a".repeat(35) + "!");
				`),
			).rejects.toThrow(/compile is disabled/i);

			await expect(
				run(`
					${BUILD_DAG}
					const r = /a/;
					r.compile(dag);
				`),
			).rejects.toThrow(/compile is disabled/i);

			await expect(
				run(`
					const compileFn = (/a/).compile;
					compileFn("(a+)+$");
				`),
			).rejects.toThrow(/compile is disabled/i);

			await expect(
				run(`
					const r = /b/;
					r.c = (/a/).compile;
					r.c("(a+)+$");
				`),
			).rejects.toThrow(/compile is disabled/i);
		});

		it("bounds generic RegExp.prototype.toString against DAG OOM across direct call and coercion", async () => {
			const payloads = [
				`${BUILD_DAG} const o = { source: dag, flags: "", toString: (/a/).toString }; return o.toString();`,
				`${BUILD_DAG} const o = { source: "a", flags: dag, toString: (/a/).toString }; return o.toString();`,
				`${BUILD_DAG} const o = { source: dag, flags: "", toString: (/a/).toString }; return String(o);`,
				`${BUILD_DAG} const o = { source: dag, flags: "", toString: (/a/).toString }; return o + "";`,
				`${BUILD_DAG} const o = { source: dag, flags: "", toString: (/a/).toString }; return o.toLocaleString();`,
			];
			for (const code of payloads) {
				await expect(run(code)).rejects.toThrow(/sandbox limit/i);
			}
		});

		it("preserves normal RegExp.prototype.toString behavior", async () => {
			expect(await run(`return (/abc/gi).toString();`)).toBe("/abc/gi");
			expect(
				await run(`
					const o = { source: "abc", flags: "i", toString: (/a/).toString };
					return o.toString();
				`),
			).toBe("/abc/i");
		});
	});

	describe("Error.prototype.toString & safeToStringWithBudget DAG protection", () => {
		it("blocks mutated Error message/name DAG OOM across toString, String, +, template, and toLocaleString", async () => {
			const payloads = [
				`${BUILD_DAG} const e = new Error("ok"); e.message = dag; return e.toString();`,
				`${BUILD_DAG} const e = new Error("ok"); e.message = dag; return String(e);`,
				`${BUILD_DAG} const e = new Error("ok"); e.message = dag; return e + "";`,
				`${BUILD_DAG} const e = new Error("ok"); e.message = dag; return e + 1;`,
				`${BUILD_DAG} const e = new Error("ok"); e.message = dag; return \`\${e}\`;`,
				`${BUILD_DAG} const e = new Error("ok"); e.message = dag; return e.toLocaleString();`,
				`${BUILD_DAG} const e = new Error("ok"); e.name = dag; return e.toString();`,
				`${BUILD_DAG} const e = new Error("ok"); e.name = dag; return e + "";`,
				`${BUILD_DAG} const fake = { name: "Custom", message: dag, toString: new Error().toString }; return fake.toString();`,
			];
			for (const code of payloads) {
				await expect(run(code)).rejects.toThrow(/sandbox limit/i);
			}
		});

		it("handles normal and cyclic Error formatting safely", async () => {
			expect(await run(`return new Error("boom").toString();`)).toBe("Error: boom");
			expect(await run(`return String(new Error("boom"));`)).toBe("Error: boom");
			expect(await run(`return new Error("boom") + "";`)).toBe("Error: boom");
			expect(await run(`return new Error().toString();`)).toBe("Error");
			expect(
				await run(`
					const e = new Error("boom");
					e.name = "";
					return e.toString();
				`),
			).toBe("boom");
			expect(
				await run(`
					const e = new Error("ok");
					e.message = e;
					return String(e);
				`),
			).toBe("Error");
		});
	});

	describe("Date.prototype setters, locale formatters, Object.propertyIsEnumerable, and Set algebra", () => {
		it("blocks DAG coercion in all Date.prototype setters", async () => {
			const setters = [
				"setTime",
				"setFullYear",
				"setMonth",
				"setDate",
				"setHours",
				"setMinutes",
				"setSeconds",
				"setMilliseconds",
				"setUTCFullYear",
				"setUTCMonth",
				"setUTCDate",
				"setUTCHours",
				"setUTCMinutes",
				"setUTCSeconds",
				"setUTCMilliseconds",
				"setYear",
			];
			for (const setter of setters) {
				await expect(
					run(`
						${BUILD_DAG}
						const d = new Date(0);
						return d.${setter}(dag);
					`),
				).rejects.toThrow(/sandbox limit/i);
			}

			expect(
				await run(`
					const d = new Date(0);
					d.setTime(123456);
					return d.getTime();
				`),
			).toBe(123456);
		});

		it("blocks DAG coercion in Number/Date/Array/String toLocale* and localeCompare methods", async () => {
			const payloads = [
				`${BUILD_DAG} return (1).toLocaleString(dag);`,
				`${BUILD_DAG} return (1).toLocaleString("en-US", { currency: dag });`,
				`${BUILD_DAG} return new Date(0).toLocaleString(dag);`,
				`${BUILD_DAG} return new Date(0).toLocaleDateString(dag);`,
				`${BUILD_DAG} return new Date(0).toLocaleTimeString(dag);`,
				`${BUILD_DAG} return [1].toLocaleString(dag);`,
				`${BUILD_DAG} return "a".toLocaleLowerCase({ length: 1, 0: dag });`,
				`${BUILD_DAG} return "a".toLocaleUpperCase({ length: 1, 0: dag });`,
				`${BUILD_DAG} return "a".localeCompare("b", { length: 1, 0: dag });`,
				`${BUILD_DAG} return "a".localeCompare("b", "en-US", { usage: dag });`,
				`${BUILD_DAG} return "a".localeCompare(dag);`,
			];
			for (const code of payloads) {
				await expect(run(code)).rejects.toThrow(/sandbox limit/i);
			}

			expect(await run(`return (1234.5).toLocaleString("en-US");`)).toBe("1,234.5");
			expect(typeof (await run(`return new Date(0).toLocaleDateString("en-US");`))).toBe("string");
			expect(await run(`return "ABC".toLocaleLowerCase("en-US");`)).toBe("abc");
			expect(await run(`return "abc".toLocaleUpperCase("en-US");`)).toBe("ABC");
			expect(await run(`return "a".localeCompare("b", "en-US", { sensitivity: "base" });`)).toBeLessThan(0);
		});

		it("blocks DAG coercion in Object.prototype.propertyIsEnumerable", async () => {
			await expect(
				run(`
					${BUILD_DAG}
					return ({}).propertyIsEnumerable(dag);
				`),
			).rejects.toThrow(/sandbox limit/i);

			expect(await run(`return ({ a: 1 }).propertyIsEnumerable("a");`)).toBe(true);
			expect(await run(`return ({ a: 1 }).propertyIsEnumerable("b");`)).toBe(false);
		});

		it("blocks DAG size coercion and unbounded iterators in ES2025 Set.prototype set-algebra methods", async () => {
			const methods = [
				"union",
				"intersection",
				"difference",
				"symmetricDifference",
				"isSubsetOf",
				"isSupersetOf",
				"isDisjointFrom",
			];
			for (const method of methods) {
				await expect(
					run(`
						${BUILD_DAG}
						const s = new Set([1]);
						return s.${method}({
							size: dag,
							has: () => false,
							keys: () => ({ next: () => ({ done: true }) }),
						});
					`),
				).rejects.toThrow(/sandbox limit/i);
			}

			// Oversized declared size on union
			await expect(
				run(`
					return new Set([1]).union({
						size: 1000000,
						has: () => false,
						keys: () => ({ next: () => ({ done: true }) }),
					});
				`),
			).rejects.toThrow(/sandbox limit/i);

			// Lying small size with unbounded keys() iterator
			await expect(
				run(`
					let i = 0;
					return new Set([1]).union({
						size: 1,
						has: () => false,
						keys: () => ({ next: () => ({ value: i++, done: false }) }),
					});
				`),
			).rejects.toThrow(/sandbox limit/i);

			// Legitimate Set set-algebra operations still work
			expect(
				await run(`
					const a = new Set([1, 2]);
					const b = new Set([2, 3]);
					return {
						union: [...a.union(b)],
						intersection: [...a.intersection(b)],
						difference: [...a.difference(b)],
						symDiff: [...a.symmetricDifference(b)],
						subset: new Set([1]).isSubsetOf(a),
						superset: a.isSupersetOf(new Set([1])),
						disjoint: new Set([4]).isDisjointFrom(a),
					};
				`),
			).toEqual({
				union: [1, 2, 3],
				intersection: [2],
				difference: [1],
				symDiff: [1, 3],
				subset: true,
				superset: true,
				disjoint: true,
			});
		});
	});

	describe("Pass 5 Review: [e].toLocaleString(), _.cloneDeep/_.merge quadratic DAG, and wrapScopedValue internal-slot getters", () => {
		it("blocks [e].toLocaleString() OOM via native Object.prototype.toLocaleString on Error/RegExp/URLSearchParams", async () => {
			await expect(
				run(`
					${BUILD_DAG}
					const e = new Error("ok");
					e.message = dag;
					return [e].toLocaleString();
				`),
			).rejects.toThrow(/sandbox limit/i);

			await expect(
				run(`
					${BUILD_DAG}
					return [{ toString: (new Error()).toString, name: "E", message: dag }].toLocaleString();
				`),
			).rejects.toThrow(/sandbox limit/i);

			await expect(
				run(`
					${BUILD_DAG}
					return [{ toString: (/a/).toString, source: dag, flags: "" }].toLocaleString();
				`),
			).rejects.toThrow(/sandbox limit/i);

			// Legitimate [Error, RegExp, URLSearchParams, Number, Date].toLocaleString() still works
			const ok = await run(`
				const params = new URLSearchParams("a=1&b=2");
				return [new Error("ok"), /abc/i, params, 42, new Date(0)].toLocaleString("en-US");
			`);
			expect(typeof ok).toBe("string");
			expect(ok).toContain("Error: ok");
			expect(ok).toContain("/abc/i");
			expect(ok).toContain("a=1&b=2");
			expect(ok).toContain("42");
		});

		it("rejects quadratic 2-level DAG memory amplification in _.cloneDeep and _.merge", () => {
			const innerArr = new Array(10_000).fill(1);
			const outerArr = new Array(1_000).fill(innerArr);
			expect(() => lodashLite.cloneDeep(outerArr)).toThrow(/sandbox object graph limit/i);

			const innerObj: Record<string, number> = {};
			for (let i = 0; i < 500; i++) innerObj[`k${i}`] = i;
			const outerObj: Record<string, unknown> = {};
			for (let i = 0; i < 50; i++) outerObj[`b${i}`] = innerObj;
			expect(() => lodashLite.cloneDeep(outerObj)).toThrow(/sandbox object graph limit/i);
			expect(() => lodashLite.merge({}, outerObj)).toThrow(/sandbox object graph limit/i);

			const bigMap = new Map<number, number[]>();
			for (let i = 0; i < 50; i++) bigMap.set(i, new Array(500).fill(i));
			expect(() => lodashLite.cloneDeep(bigMap)).toThrow(/sandbox object graph limit/i);

			const bigSet = new Set<number[]>();
			for (let i = 0; i < 50; i++) bigSet.add(new Array(500).fill(i));
			expect(() => lodashLite.cloneDeep(bigSet)).toThrow(/sandbox object graph limit/i);

			// Legitimate bounded cloneDeep / merge still works
			expect(lodashLite.cloneDeep({ a: [1, 2, 3], b: new Set([4, 5]) })).toEqual({
				a: [1, 2, 3],
				b: new Set([4, 5]),
			});
			expect(lodashLite.merge({ a: { x: 1 } }, { a: { y: 2 } })).toEqual({ a: { x: 1, y: 2 } });
		});

		it("allows reading internal-slot getters (Set.size, Map.size, URLSearchParams.size, RegExp.source) on mutable-scope EJS variables", async () => {
			const variables = createScopedVariables({
				chat: {
					mySet: new Set([1, 2, 3]),
					myMap: new Map([
						["a", 1],
						["b", 2],
					]),
					params: new URLSearchParams("x=1&y=2&z=3&w=4"),
					rx: /hello/gi,
					dt: new Date(1_700_000_000_000),
				},
			});

			const res = await evaluateEjs(
				`<%- [variables.mySet.size, variables.myMap.size, variables.params.size, variables.rx.source, variables.rx.flags, variables.dt.getTime()].join("|") %>`,
				{ variables },
			);
			expect(res.output).toBe("3|2|4|hello|gi|1700000000000");
		});
	});
});
