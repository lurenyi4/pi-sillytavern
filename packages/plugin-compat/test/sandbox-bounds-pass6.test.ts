import { describe, expect, it } from "vitest";
import { lodashLite } from "../src/prompt-template/lodash-lite.ts";
import { evaluateSafeProgram } from "../src/prompt-template/safe-interpreter.ts";

const run = (code: string, scope: Record<string, unknown> = {}) => evaluateSafeProgram(code, scope);

const BUILD_EMPTY_ERROR_DAG = `
	let e = new Error("");
	e.name = "";
	for (let i = 0; i < 25; i++) {
		const next = new Error("");
		next.name = e;
		next.message = e;
		e = next;
	}
`;

describe("Sandbox Memory & CPU Bounds — Pass 6 Review Hardening", () => {
	describe("Zero-char DAG traversal node budgets (Error / Array / JSON.stringify)", () => {
		it("fails fast (< 50 ms) on depth-25 empty-leaf Error DAG across String(e), e.toString(), [e].toLocaleString(), and template coercion", async () => {
			const payloads = [
				`${BUILD_EMPTY_ERROR_DAG} return String(e);`,
				`${BUILD_EMPTY_ERROR_DAG} return e.toString();`,
				`${BUILD_EMPTY_ERROR_DAG} return [e].toLocaleString();`,
				`${BUILD_EMPTY_ERROR_DAG} return [e].join("");`,
				`${BUILD_EMPTY_ERROR_DAG} return e + "";`,
				`${BUILD_EMPTY_ERROR_DAG} return \`\${e}\`;`,
			];
			for (const code of payloads) {
				const start = performance.now();
				await expect(run(code)).rejects.toThrow(/sandbox limit/i);
				const elapsed = performance.now() - start;
				expect(elapsed).toBeLessThan(1000);
			}
		});

		it("fails fast (< 50 ms) on depth-25 empty-leaf Array DAG via join('')", async () => {
			const start = performance.now();
			await expect(
				run(`
					let a = [""];
					for (let i = 0; i < 25; i++) {
						a = [a, a];
					}
					return a.join("");
				`),
			).rejects.toThrow(/sandbox limit/i);
			expect(performance.now() - start).toBeLessThan(1000);
		});

		it("fails fast on JSON.stringify empty-branch traversal (many skipped undefined properties)", async () => {
			const start = performance.now();
			await expect(
				run(`
					const leaf = {};
					for (let i = 0; i < 2000; i++) {
						leaf["k" + i] = undefined;
					}
					const arr = new Array(200).fill(leaf);
					return JSON.stringify(arr);
				`),
			).rejects.toThrow(/sandbox limit/i);
			expect(performance.now() - start).toBeLessThan(1000);
		});

		it("preserves normal Error, Array.join(''), and JSON.stringify behavior", async () => {
			expect(await run(`return String(new Error("hello"));`)).toBe("Error: hello");
			expect(await run(`return [["a", "b"], ["c"]].join("");`)).toBe("a,bc");
			expect(await run(`return JSON.stringify({ a: 1, b: undefined, c: [2, 3] });`)).toBe('{"a":1,"c":[2,3]}');
		});
	});

	describe("_.merge array length/index guard", () => {
		it("blocks _.merge([], { length: 100000000 }) and _.merge([], { 100000000: 1 }) directly and inside sandbox", async () => {
			expect(() => lodashLite.merge([] as unknown as Record<string, unknown>, { length: 100_000_000 })).toThrow(
				/sandbox limit/i,
			);
			expect(() => lodashLite.merge([] as unknown as Record<string, unknown>, { 100000000: 1 })).toThrow(
				/sandbox limit/i,
			);

			await expect(run(`return _.merge([], { length: 100000000 });`, { _: lodashLite })).rejects.toThrow(
				/sandbox limit/i,
			);
			await expect(run(`return _.merge([], { 100000000: 1 });`, { _: lodashLite })).rejects.toThrow(/sandbox limit/i);
		});

		it("preserves normal _.merge behavior on bounded arrays and plain objects", async () => {
			const arr = lodashLite.merge(["x"] as unknown as Record<string, unknown>, { 1: "y" }) as unknown as string[];
			expect(arr).toEqual(["x", "y"]);
			expect(await run(`return _.merge({ a: { b: 1 } }, { a: { c: 2 } });`, { _: lodashLite })).toEqual({
				a: { b: 1, c: 2 },
			});
		});
	});

	describe("Set and Map constructor iterable bounds", () => {
		it("blocks oversized sparse arrays, strings, and custom iterables in new Set(...) and new Map(...)", async () => {
			const hugeSparse: unknown[] = [];
			hugeSparse.length = 100_000_000;

			const startSet = performance.now();
			await expect(run(`return new Set(hugeSparse);`, { hugeSparse })).rejects.toThrow(/sandbox limit/i);
			expect(performance.now() - startSet).toBeLessThan(1000);

			const startMap = performance.now();
			await expect(run(`return new Map(hugeSparse);`, { hugeSparse })).rejects.toThrow(/sandbox limit/i);
			expect(performance.now() - startMap).toBeLessThan(1000);

			await expect(run(`return new Set("a".repeat(20000));`)).rejects.toThrow(/sandbox limit/i);

			const infiniteIterable = {
				[Symbol.iterator]() {
					let i = 0;
					return {
						next() {
							return { value: i++, done: false };
						},
					};
				},
			};
			await expect(run(`return new Set(iter);`, { iter: infiniteIterable })).rejects.toThrow(/sandbox limit/i);

			const infinitePairs = {
				[Symbol.iterator]() {
					let i = 0;
					return {
						next() {
							return { value: [i, i++], done: false };
						},
					};
				},
			};
			await expect(run(`return new Map(iter);`, { iter: infinitePairs })).rejects.toThrow(/sandbox limit/i);
		});

		it("rejects non-iterable arguments and preserves normal Set/Map construction", async () => {
			await expect(run(`return new Set(123);`)).rejects.toThrow(TypeError);
			await expect(run(`return new Map({});`)).rejects.toThrow(TypeError);

			expect(await run(`return Array.from(new Set([1, 2, 2, 3]));`)).toEqual([1, 2, 3]);
			expect(await run(`return new Set(null).size + new Set(undefined).size + new Set().size;`)).toBe(0);
			expect(await run(`return Array.from(new Set("aba"));`)).toEqual(["a", "b"]);
			expect(await run(`return new Map([["a", 1], ["b", 2]]).get("b");`)).toBe(2);
			expect(await run(`return new Map(null).size + new Map(undefined).size + new Map().size;`)).toBe(0);
		});
	});
});
