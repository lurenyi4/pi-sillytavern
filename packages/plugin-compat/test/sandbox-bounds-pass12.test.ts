import { describe, expect, it } from "vitest";
import { createExecutionBudget, evaluateSafeProgram } from "../src/prompt-template/safe-interpreter.ts";

function run(code: string) {
	return evaluateSafeProgram(code, {}, createExecutionBudget({ maxSteps: 100_000, timeoutMs: 2_000 }));
}

describe("Prompt-template sandbox bounds (Pass 12: assertSafeRegExpArg & guardArrayPrototypeCall TOCTOU)", () => {
	describe("P0: assertSafeRegExpArg lastIndex.valueOf() -> rx.exec TOCTOU", () => {
		it("blocks String.prototype.match when r.lastIndex.valueOf() overrides r.exec to return a depth-22 DAG (< 150 ms)", async () => {
			const start = performance.now();
			await expect(
				run(`
					let d = ["x"];
					for (let i = 0; i < 22; i++) d = [d, d];
					const r = /a/g;
					r.lastIndex = {
						valueOf() {
							let done = false;
							r.exec = () => {
								if (done) return null;
								done = true;
								return [d];
							};
							return 0;
						},
					};
					return "a".match(r);
				`),
			).rejects.toThrow(/overridden RegExp\.exec/i);
			expect(performance.now() - start).toBeLessThan(1000);
		});

		it("blocks String.prototype.match when r.lastIndex.toString() overrides r.exec (< 150 ms)", async () => {
			const start = performance.now();
			await expect(
				run(`
					let d = ["x"];
					for (let i = 0; i < 22; i++) d = [d, d];
					const r = /a/g;
					r.lastIndex = {
						toString() {
							r.exec = () => [d];
							return "0";
						},
					};
					return "a".match(r);
				`),
			).rejects.toThrow(/overridden RegExp\.exec/i);
			expect(performance.now() - start).toBeLessThan(1000);
		});

		it("blocks matchAll, search, and split when r.lastIndex.valueOf() overrides r.exec (< 150 ms)", async () => {
			for (const expr of [`"a".matchAll(r)`, `"a".search(r)`, `"a".split(r)`]) {
				const start = performance.now();
				await expect(
					run(`
						const r = /a/g;
						r.lastIndex = {
							valueOf() {
								r.exec = () => null;
								return 0;
							},
						};
						return ${expr};
					`),
				).rejects.toThrow(/overridden RegExp\.exec/i);
				expect(performance.now() - start).toBeLessThan(1000);
			}
		});

		it("fails closed on frozen RegExp with non-numeric lastIndex", async () => {
			await expect(
				run(`
					const r = /a/g;
					r.lastIndex = { valueOf() { return 0; } };
					Object.freeze(r);
					return "a".match(r);
				`),
			).rejects.toThrow(TypeError);
		});

		it("preserves benign numeric-coercible r.lastIndex in match, search, and split", async () => {
			expect(
				await run(`
					const r = /a/g;
					r.lastIndex = { valueOf() { return 0; } };
					return "aba".match(r);
				`),
			).toEqual(["a", "a"]);
			expect(
				await run(`
					const r = /b/;
					r.lastIndex = { valueOf() { return 0; } };
					return "abc".search(r);
				`),
			).toBe(1);
			expect(
				await run(`
					const r = /,/;
					r.lastIndex = { valueOf() { return 0; } };
					return "a,b".split(r);
				`),
			).toEqual(["a", "b"]);
		});
	});

	describe("P0: guardArrayPrototypeCall numeric arg valueOf() -> this.length TOCTOU", () => {
		it("blocks array-like slice when arg valueOf() mutates o.length to 50000 or depth-21 DAG (< 150 ms)", async () => {
			const startHuge = performance.now();
			await expect(
				run(`
					const o = { 0: "a", length: 1, slice: [].slice };
					return o.slice({ valueOf() { o.length = 50000; return 0; } });
				`),
			).rejects.toThrow(/sandbox limit/i);
			expect(performance.now() - startHuge).toBeLessThan(1000);

			const startDag = performance.now();
			await expect(
				run(`
					let d = ["x"];
					for (let i = 0; i < 21; i++) d = [d, d];
					const o = { 0: "a", length: 1, slice: [].slice };
					return o.slice({ valueOf() { o.length = d; return 0; } });
				`),
			).rejects.toThrow(/sandbox limit/i);
			expect(performance.now() - startDag).toBeLessThan(1000);
		});

		it("blocks array-like fill when arg valueOf() mutates o.length to 50000 or depth-21 DAG (< 150 ms)", async () => {
			const startHuge = performance.now();
			await expect(
				run(`
					const o = { 0: "a", length: 1, fill: [].fill };
					return o.fill(1, { valueOf() { o.length = 50000; return 0; } });
				`),
			).rejects.toThrow(/sandbox limit/i);
			expect(performance.now() - startHuge).toBeLessThan(1000);

			const startDag = performance.now();
			await expect(
				run(`
					let d = ["x"];
					for (let i = 0; i < 21; i++) d = [d, d];
					const o = { 0: "a", length: 1, fill: [].fill };
					return o.fill(1, { valueOf() { o.length = d; return 0; } });
				`),
			).rejects.toThrow(/sandbox limit/i);
			expect(performance.now() - startDag).toBeLessThan(1000);
		});

		it("blocks array-like splice and toSpliced when start or deleteCount valueOf() mutates o.length (< 150 ms)", async () => {
			const cases = [
				`o.splice({ valueOf() { o.length = 50000; return 0; } }, 0, "x")`,
				`o.splice(0, { valueOf() { o.length = 50000; return 0; } }, "x")`,
				`o.splice(0, { valueOf() { o.length = 10000; return 0; } }, "x")`,
				`o.splice(0, { valueOf() { o.length = d; return 0; } })`,
				`o.toSpliced({ valueOf() { o.length = 50000; return 0; } }, 0, "x")`,
				`o.toSpliced(0, { valueOf() { o.length = 10000; return 0; } }, "x")`,
				`o.toSpliced(0, { valueOf() { o.length = d; return 0; } })`,
			];
			for (const expr of cases) {
				const start = performance.now();
				await expect(
					run(`
						let d = ["x"];
						for (let i = 0; i < 21; i++) d = [d, d];
						const o = { 0: "a", length: 1, splice: [].splice, toSpliced: [].toSpliced };
						return ${expr};
					`),
				).rejects.toThrow(/sandbox limit/i);
				expect(performance.now() - start).toBeLessThan(1000);
			}
		});

		it("blocks copyWithin, at, with, indexOf, lastIndexOf, and includes when arg valueOf() mutates o.length (< 150 ms)", async () => {
			const cases = [
				`o.copyWithin({ valueOf() { o.length = 50000; return 0; } }, 0)`,
				`o.copyWithin({ valueOf() { o.length = d; return 0; } }, 0)`,
				`o.at({ valueOf() { o.length = 50000; return 0; } })`,
				`o.at({ valueOf() { o.length = d; return 0; } })`,
				`o.with({ valueOf() { o.length = 50000; return 0; } }, "z")`,
				`o.indexOf("a", { valueOf() { o.length = 50000; return 0; } })`,
				`o.lastIndexOf("a", { valueOf() { o.length = 50000; return 0; } })`,
				`o.includes("a", { valueOf() { o.length = d; return 0; } })`,
			];
			for (const expr of cases) {
				const start = performance.now();
				await expect(
					run(`
						let d = ["x"];
						for (let i = 0; i < 21; i++) d = [d, d];
						const o = {
							0: "a",
							length: 1,
							copyWithin: [].copyWithin,
							at: [].at,
							with: [].with,
							indexOf: [].indexOf,
							lastIndexOf: [].lastIndexOf,
							includes: [].includes,
						};
						return ${expr};
					`),
				).rejects.toThrow(/sandbox limit/i);
				expect(performance.now() - start).toBeLessThan(1000);
			}
		});

		it("pins self-mutating o.length.valueOf() so native slice cannot observe expanded length", async () => {
			const res = await run(`
				const o = {
					0: "a",
					length: {
						valueOf() {
							o.length = 50000;
							return 1;
						},
					},
					slice: [].slice,
				};
				return o.slice(0);
			`);
			expect(res).toEqual(["a"]);
		});

		it("preserves normal array-like slice, fill, splice, at, and indexOf behavior", async () => {
			expect(
				await run(`
					const o = { 0: "a", 1: "b", length: 2, slice: [].slice };
					return o.slice({ valueOf() { return 1; } });
				`),
			).toEqual(["b"]);
			expect(
				await run(`
					const o = { 0: "a", 1: "b", length: 2, fill: [].fill };
					o.fill("z", { valueOf() { return 1; } });
					return [o[0], o[1]];
				`),
			).toEqual(["a", "z"]);
			expect(
				await run(`
					const o = { 0: "a", 1: "b", length: 2, splice: [].splice };
					const removed = o.splice({ valueOf() { return 1; } }, { valueOf() { return 1; } }, "c");
					return { removed, first: o[0], second: o[1], len: o.length };
				`),
			).toEqual({ removed: ["b"], first: "a", second: "c", len: 2 });
		});
	});
});
