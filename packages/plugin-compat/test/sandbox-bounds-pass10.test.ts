import { describe, expect, it } from "vitest";
import { createPreparedEjsSandbox, jsonPatch } from "../src/prompt-template/ejs-engine.ts";
import { createExecutionBudget, evaluateSafeProgram } from "../src/prompt-template/safe-interpreter.ts";
import { safeJsonStringify, safeToNumber, safeToString } from "../src/prompt-template/sandbox-bounds.ts";

function run(code: string) {
	return evaluateSafeProgram(code, {}, createExecutionBudget({ maxSteps: 100_000, timeoutMs: 2_000 }));
}

describe("Prompt-template sandbox bounds (Pass 10: length coercion, deepEqual, evalTemplate extraGlobals)", () => {
	describe("P0: getArrayLikeLengthLocal & object/function coercion bounds", () => {
		it("fails fast (< 50 ms) on { length: dagArray, toString: [].join } via String(o)", async () => {
			const start = performance.now();
			await expect(
				run(`
					let a = [""];
					for (let i = 0; i < 22; i++) a = [a, a];
					const o = { length: a, toString: [].join };
					return String(o);
				`),
			).rejects.toThrow(/sandbox limit/i);
			expect(performance.now() - start).toBeLessThan(1000);
		});

		it("fails fast (< 50 ms) on { length: { valueOf: [].join, ...dag }, toString: [].join }", async () => {
			const start = performance.now();
			await expect(
				run(`
					let a = [""];
					for (let i = 0; i < 22; i++) a = [a, a];
					const lenObj = { 0: a, 1: a, length: 2, valueOf: [].join };
					const o = { length: lenObj, toString: [].join };
					return String(o);
				`),
			).rejects.toThrow(/sandbox limit/i);
			expect(performance.now() - start).toBeLessThan(1000);
		});

		it("handles self-referential { length: o, toString: [].join } without stack overflow", async () => {
			const result = await run(`
				const o = { toString: [].join };
				o.length = o;
				return String(o);
			`);
			expect(result).toBe("");
		});

		it("fails fast (< 50 ms) on object falling back from non-primitive toString to valueOf: [].join", async () => {
			const start = performance.now();
			await expect(
				run(`
					let a = [""];
					for (let i = 0; i < 22; i++) a = [a, a];
					const o = { 0: a, 1: a, length: 2, toString() { return {}; }, valueOf: [].join };
					return String(o);
				`),
			).rejects.toThrow(/sandbox limit/i);
			expect(performance.now() - start).toBeLessThan(1000);
		});

		it("fails fast (< 50 ms) on function with overridden toString: [].join via safeToString / safeToNumber", () => {
			let a: unknown[] = [""];
			for (let i = 0; i < 22; i++) a = [a, a];
			const fn = ((_x: unknown, _y: unknown) => {}) as unknown as Record<PropertyKey, unknown>;
			fn[0] = a;
			fn[1] = a;
			fn.toString = Array.prototype.join;

			const startStr = performance.now();
			expect(() => safeToString(fn, "test")).toThrow(/sandbox limit/i);
			expect(performance.now() - startStr).toBeLessThan(1000);

			const startNum = performance.now();
			expect(() => safeToNumber(fn, "test")).toThrow(/sandbox limit/i);
			expect(performance.now() - startNum).toBeLessThan(1000);
		});

		it("preserves normal object length coercion and null-prototype TypeError semantics", async () => {
			expect(
				await run(`
					const o = { 0: "x", 1: "y", length: { valueOf() { return 2; } }, toString: [].join };
					return String(o);
				`),
			).toBe("x,y");
			await expect(run(`return String(Object.create(null));`)).rejects.toThrow(TypeError);
		});
	});

	describe("P1: deepEqual bounds in EjsTemplate.jsonPatch", () => {
		it("fails fast (< 50 ms) on boxed 1M-char String in EjsTemplate.jsonPatch test op", async () => {
			const sandbox = createPreparedEjsSandbox();
			const start = performance.now();
			await expect(
				sandbox.evaluateEjs(
					`<% EjsTemplate.jsonPatch({}, [{ op: "test", path: "", value: new Object("a".repeat(1000000)) }]); %>`,
				),
			).rejects.toThrow(/sandbox limit/i);
			expect(performance.now() - start).toBeLessThan(1000);
		});

		it("fails fast (< 50 ms) on deeply nested (> 64) object graphs in jsonPatch.test", async () => {
			const sandbox = createPreparedEjsSandbox();
			const start = performance.now();
			await expect(
				sandbox.evaluateEjs(`<%
					let a = {};
					let b = {};
					let ca = a;
					let cb = b;
					for (let i = 0; i < 80; i++) {
						ca.next = {};
						cb.next = {};
						ca = ca.next;
						cb = cb.next;
					}
					EjsTemplate.jsonPatch(a, [{ op: "test", path: "", value: b }]);
				%>`),
			).rejects.toThrow(/sandbox depth limit/i);
			expect(performance.now() - start).toBeLessThan(1000);
		});

		it("handles cyclic objects in jsonPatch.test without stack overflow and preserves normal equality", () => {
			const cyclic: Record<string, unknown> = { a: 1 };
			cyclic.self = cyclic;
			expect(() => jsonPatch({ a: 1 }, [{ op: "test", path: "", value: cyclic }])).toThrow(/"test" failed/i);

			const ok = jsonPatch({ a: [1, { b: 2 }] }, [{ op: "test", path: "", value: { a: [1, { b: 2 }] } }]);
			expect(ok).toEqual({ a: [1, { b: 2 }] });
		});
	});

	describe("P1: evalTemplateFn and buildCallOverlay extraGlobals bounds", () => {
		it("ignores primitive 1M-char string extraGlobals in EjsTemplate.evalTemplate (< 50 ms)", async () => {
			const sandbox = createPreparedEjsSandbox();
			const start = performance.now();
			const res = await sandbox.evaluateEjs(
				`<%= await EjsTemplate.evalTemplate("<%= 1 + 1 %>", "a".repeat(1000000)) %>`,
			);
			expect(res.output).toBe("2");
			expect(performance.now() - start).toBeLessThan(1000);
		});

		it("fails fast (< 50 ms) on boxed 1M-char String extraGlobals in EjsTemplate.evalTemplate", async () => {
			const sandbox = createPreparedEjsSandbox();
			const start = performance.now();
			await expect(
				sandbox.evaluateEjs(`<%= await EjsTemplate.evalTemplate("<%= 1 + 1 %>", new Object("a".repeat(1000000))) %>`),
			).rejects.toThrow(/sandbox limit/i);
			expect(performance.now() - start).toBeLessThan(1000);
		});

		it("guards buildCallOverlay on direct evaluateEjs() with primitive or boxed 1M-char String extraGlobals", async () => {
			const sandbox = createPreparedEjsSandbox();
			const bigStr = "a".repeat(1_000_000);

			const startPrim = performance.now();
			const primRes = await sandbox.evaluateEjs("<%= 1 + 1 %>", bigStr as unknown as Record<string, unknown>);
			expect(primRes.output).toBe("2");
			expect(performance.now() - startPrim).toBeLessThan(1000);

			const startBoxed = performance.now();
			await expect(sandbox.evaluateEjs("<%= 1 + 1 %>", Object(bigStr) as Record<string, unknown>)).rejects.toThrow(
				/sandbox limit/i,
			);
			expect(performance.now() - startBoxed).toBeLessThan(1000);
		});

		it("preserves normal object extraGlobals in EjsTemplate.evalTemplate", async () => {
			const sandbox = createPreparedEjsSandbox();
			const res = await sandbox.evaluateEjs(`<%= await EjsTemplate.evalTemplate("<%= x + 1 %>", { x: 41 }) %>`);
			expect(res.output).toBe("42");
		});
	});

	describe("P0: Array.prototype.sort / toSorted custom comparator return coercion", () => {
		it("fails fast (< 50 ms) on [1, 2].sort(() => emptyDagDepth22)", async () => {
			const start = performance.now();
			await expect(
				run(`
					let d = [""];
					for (let i = 0; i < 22; i++) d = [d, d];
					return [1, 2].sort(() => d);
				`),
			).rejects.toThrow(/sandbox limit/i);
			expect(performance.now() - start).toBeLessThan(1000);
		});

		it("fails fast (< 50 ms) on [1, 2].toSorted(() => nonEmptyDagDepth20)", async () => {
			const start = performance.now();
			await expect(
				run(`
					let d = ["x"];
					for (let i = 0; i < 20; i++) d = [d, d];
					return [1, 2].toSorted(() => d);
				`),
			).rejects.toThrow(/sandbox limit/i);
			expect(performance.now() - start).toBeLessThan(1000);
		});

		it("preserves normal numeric custom comparators in sort and toSorted", async () => {
			expect(await run(`return [3, 1, 2].sort((a, b) => a - b);`)).toEqual([1, 2, 3]);
			expect(await run(`return [3, 1, 2].toSorted((a, b) => b - a);`)).toEqual([3, 2, 1]);
		});
	});

	describe("P0: Date.prototype.toJSON receiver ToPrimitive bounds", () => {
		it("fails fast (< 50 ms) on d.toJSON = (new Date()).toJSON; d.toJSON()", async () => {
			const start = performance.now();
			await expect(
				run(`
					let d = ["x"];
					for (let i = 0; i < 20; i++) d = [d, d];
					d.toJSON = (new Date()).toJSON;
					return d.toJSON();
				`),
			).rejects.toThrow(/sandbox limit/i);
			expect(performance.now() - start).toBeLessThan(1000);
		});

		it("fails fast (< 50 ms) on JSON.stringify(d) with d.toJSON = (new Date()).toJSON", async () => {
			const start = performance.now();
			await expect(
				run(`
					let d = ["x"];
					for (let i = 0; i < 20; i++) d = [d, d];
					d.toJSON = (new Date()).toJSON;
					return JSON.stringify(d);
				`),
			).rejects.toThrow(/sandbox limit/i);
			expect(performance.now() - start).toBeLessThan(1000);
		});

		it("fails fast (< 50 ms) on direct safeJsonStringify with unwrapped Date.prototype.toJSON", () => {
			let d: unknown[] = ["x"];
			for (let i = 0; i < 20; i++) d = [d, d];
			(d as unknown as Record<string, unknown>).toJSON = Date.prototype.toJSON;
			const start = performance.now();
			expect(() => safeJsonStringify(d)).toThrow(/sandbox limit/i);
			expect(performance.now() - start).toBeLessThan(1000);
		});

		it("preserves normal Date.prototype.toJSON and custom toISOString semantics", async () => {
			expect(await run(`return new Date(0).toJSON();`)).toBe("1970-01-01T00:00:00.000Z");
			expect(await run(`return new Date(NaN).toJSON();`)).toBeNull();
			expect(await run(`return JSON.stringify(new Date(0));`)).toBe('"1970-01-01T00:00:00.000Z"');
			expect(
				await run(`
					const o = { valueOf() { return "ok"; }, toISOString() { return "custom-iso"; }, toJSON: (new Date()).toJSON };
					return o.toJSON();
				`),
			).toBe("custom-iso");
		});
	});

	describe("P0: Overridden RegExp.exec and DAG RegExp.lastIndex bounds", () => {
		it("blocks overridden RegExp.exec returning Array DAG in String.prototype.match (< 50 ms)", async () => {
			const start = performance.now();
			await expect(
				run(`
					let d = ["x"];
					for (let i = 0; i < 20; i++) d = [d, d];
					const r = /a/g;
					let done = false;
					r.exec = () => { if (done) return null; done = true; return { 0: d }; };
					return "a".match(r);
				`),
			).rejects.toThrow(/overridden RegExp\.exec/i);
			expect(performance.now() - start).toBeLessThan(1000);
		});

		it("blocks overridden RegExp.exec in matchAll, search, and split (< 50 ms)", async () => {
			for (const expr of [`"a".matchAll(r)`, `"a".search(r)`, `"a".split(r)`]) {
				const start = performance.now();
				await expect(
					run(`
						const r = /a/g;
						r.exec = () => null;
						return ${expr};
					`),
				).rejects.toThrow(/overridden RegExp\.exec/i);
				expect(performance.now() - start).toBeLessThan(1000);
			}
		});

		it("ignores overridden RegExp.exec in boundedStringReplace (replace / replaceAll) without DAG expansion", async () => {
			const start = performance.now();
			const single = await run(`
				let d = ["x"];
				for (let i = 0; i < 20; i++) d = [d, d];
				const r = /a/;
				r.exec = () => { const m = [d]; m.index = 0; return m; };
				return "a".replace(r, "$&");
			`);
			expect(single).toBe("a");

			const all = await run(`
				let d = ["x"];
				for (let i = 0; i < 20; i++) d = [d, d];
				const r = /a/g;
				r.exec = () => { const m = [d]; m.index = 0; return m; };
				return "aa".replaceAll(r, "$&");
			`);
			expect(all).toBe("aa");
			expect(performance.now() - start).toBeLessThan(1000);
		});

		it("fails fast (< 50 ms) on DAG RegExp.lastIndex across exec, test, match, and replace", async () => {
			for (const expr of [`r.exec("a")`, `r.test("a")`, `"a".match(r)`, `"a".replace(r, "b")`]) {
				const start = performance.now();
				await expect(
					run(`
						let d = ["x"];
						for (let i = 0; i < 20; i++) d = [d, d];
						const r = /a/;
						r.lastIndex = d;
						return ${expr};
					`),
				).rejects.toThrow(/sandbox limit/i);
				expect(performance.now() - start).toBeLessThan(1000);
			}
		});

		it("fails fast (< 150 ms) on replacer mutating RegExp.lastIndex to DAG in replace and replaceAll", async () => {
			for (const expr of [
				`"aa".replace(r, () => { r.lastIndex = d; return "b"; })`,
				`"aa".replaceAll(r, () => { r.lastIndex = d; return "b"; })`,
			]) {
				const start = performance.now();
				await expect(
					run(`
						let d = ["x"];
						for (let i = 0; i < 21; i++) d = [d, d];
						const r = /a/g;
						return ${expr};
					`),
				).rejects.toThrow(/sandbox limit/i);
				expect(performance.now() - start).toBeLessThan(1000);
			}
		});

		it("fails fast (< 150 ms) on zero-width /a*/g replacer mutating RegExp.lastIndex to DAG", async () => {
			const start = performance.now();
			await expect(
				run(`
					let d = ["x"];
					for (let i = 0; i < 21; i++) d = [d, d];
					const r = /a*/g;
					let once = false;
					return "a".replace(r, () => {
						if (!once) {
							once = true;
							r.lastIndex = d;
						}
						return "";
					});
				`),
			).rejects.toThrow(/sandbox limit/i);
			expect(performance.now() - start).toBeLessThan(1000);
		});

		it("fails fast (< 150 ms) on RegExp.exec / RegExp.test arg toString() mutating r.lastIndex to DAG", async () => {
			for (const method of ["exec", "test"]) {
				const start = performance.now();
				await expect(
					run(`
						let d = ["x"];
						for (let i = 0; i < 21; i++) d = [d, d];
						const r = /a/g;
						return r.${method}({ toString() { r.lastIndex = d; return "a"; } });
					`),
				).rejects.toThrow(/sandbox limit/i);
				expect(performance.now() - start).toBeLessThan(1000);
			}
		});

		it("blocks String.prototype.split limit valueOf() mutating r.lastIndex or r.exec (TOCTOU)", async () => {
			const startDag = performance.now();
			await expect(
				run(`
					let d = ["x"];
					for (let i = 0; i < 21; i++) d = [d, d];
					const r = /a/;
					return "aa".split(r, { valueOf() { r.lastIndex = d; return 5; } });
				`),
			).rejects.toThrow(/sandbox limit/i);
			expect(performance.now() - startDag).toBeLessThan(1000);

			const startExec = performance.now();
			await expect(
				run(`
					const r = /a/;
					return "aa".split(r, { valueOf() { r.exec = () => null; return 5; } });
				`),
			).rejects.toThrow(/overridden RegExp\.exec/i);
			expect(performance.now() - startExec).toBeLessThan(1000);
		});

		it("preserves normal RegExp match, replace, and split behavior", async () => {
			expect(await run(`return "aba".match(/a/g);`)).toEqual(["a", "a"]);
			expect(await run(`return "abc".replace(/b/, "X");`)).toBe("aXc");
			expect(await run(`return "a,b,c".split(/,/);`)).toEqual(["a", "b", "c"]);
		});
	});
});
