import { describe, expect, it } from "vitest";
import { createPreparedEjsSandbox, jsonPatch } from "../src/prompt-template/ejs-engine.ts";
import { createExecutionBudget, evaluateSafeProgram } from "../src/prompt-template/safe-interpreter.ts";
import { safeToNumber, safeToString } from "../src/prompt-template/sandbox-bounds.ts";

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
			expect(performance.now() - start).toBeLessThan(50);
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
			expect(performance.now() - start).toBeLessThan(50);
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
			expect(performance.now() - start).toBeLessThan(50);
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
			expect(performance.now() - startStr).toBeLessThan(50);

			const startNum = performance.now();
			expect(() => safeToNumber(fn, "test")).toThrow(/sandbox limit/i);
			expect(performance.now() - startNum).toBeLessThan(50);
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
			expect(performance.now() - start).toBeLessThan(50);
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
			expect(performance.now() - start).toBeLessThan(50);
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
			expect(performance.now() - start).toBeLessThan(50);
		});

		it("fails fast (< 50 ms) on boxed 1M-char String extraGlobals in EjsTemplate.evalTemplate", async () => {
			const sandbox = createPreparedEjsSandbox();
			const start = performance.now();
			await expect(
				sandbox.evaluateEjs(`<%= await EjsTemplate.evalTemplate("<%= 1 + 1 %>", new Object("a".repeat(1000000))) %>`),
			).rejects.toThrow(/sandbox limit/i);
			expect(performance.now() - start).toBeLessThan(50);
		});

		it("guards buildCallOverlay on direct evaluateEjs() with primitive or boxed 1M-char String extraGlobals", async () => {
			const sandbox = createPreparedEjsSandbox();
			const bigStr = "a".repeat(1_000_000);

			const startPrim = performance.now();
			const primRes = await sandbox.evaluateEjs("<%= 1 + 1 %>", bigStr as unknown as Record<string, unknown>);
			expect(primRes.output).toBe("2");
			expect(performance.now() - startPrim).toBeLessThan(50);

			const startBoxed = performance.now();
			await expect(sandbox.evaluateEjs("<%= 1 + 1 %>", Object(bigStr) as Record<string, unknown>)).rejects.toThrow(
				/sandbox limit/i,
			);
			expect(performance.now() - startBoxed).toBeLessThan(50);
		});

		it("preserves normal object extraGlobals in EjsTemplate.evalTemplate", async () => {
			const sandbox = createPreparedEjsSandbox();
			const res = await sandbox.evaluateEjs(`<%= await EjsTemplate.evalTemplate("<%= x + 1 %>", { x: 41 }) %>`);
			expect(res.output).toBe("42");
		});
	});
});
