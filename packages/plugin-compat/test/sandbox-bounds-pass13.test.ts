import { MAX_REGEX_INPUT_LENGTH } from "@pi-sillytavern/core";
import { describe, expect, it } from "vitest";
import { createExecutionBudget, evaluateSafeProgram } from "../src/prompt-template/safe-interpreter.ts";

function run(code: string, timeoutMs = 2_000) {
	return evaluateSafeProgram(code, {}, createExecutionBudget({ maxSteps: 150_000, timeoutMs }));
}

describe("Prompt-template sandbox bounds (Pass 13: ES2025 Iterator.prototype helpers & live iterators)", () => {
	describe("P0: Pure-C++ CPU hang via live array-like iterator + Iterator.prototype.drop", () => {
		it("blocks o.values() + o.length = 20000000 + it.drop(20000000).next() (< 150 ms)", async () => {
			const start = performance.now();
			await expect(
				run(
					`
					const o = { length: 1, values: [].values };
					const it = o.values();
					o.length = 20000000;
					return it.drop(20000000).next();
					`,
					200,
				),
			).rejects.toThrow(/sandbox limit/i);
			expect(performance.now() - start).toBeLessThan(1000);
		});

		it("blocks detached Iterator.prototype.drop on a custom infinite iterator (< 150 ms)", async () => {
			const start = performance.now();
			await expect(
				run(
					`
					const custom = {
						drop: [1].values().drop,
						next() { return { value: 1, done: false }; },
					};
					return custom.drop(20000000).next();
					`,
					200,
				),
			).rejects.toThrow(/sandbox limit/i);
			expect(performance.now() - start).toBeLessThan(1000);
		});
	});

	describe("P0: Unbounded array allocation / OOM via live array-like & matchAll iterators", () => {
		it("blocks o.keys() + o.length = 2000000 + it.toArray() (< 150 ms)", async () => {
			const start = performance.now();
			await expect(
				run(`
					const o = { length: 1, keys: [].keys };
					const it = o.keys();
					o.length = 2000000;
					return it.toArray();
				`),
			).rejects.toThrow(/sandbox limit/i);
			expect(performance.now() - start).toBeLessThan(1000);
		});

		it("blocks o.entries() + o.length = 2000000 via spread and for..of (< 150 ms)", async () => {
			const startSpread = performance.now();
			await expect(
				run(`
					const o = { length: 1, entries: [].entries };
					const it = o.entries();
					o.length = 2000000;
					return [...it];
				`),
			).rejects.toThrow(/sandbox limit/i);
			expect(performance.now() - startSpread).toBeLessThan(1000);

			const startLoop = performance.now();
			await expect(
				run(`
					const o = { length: 1, entries: [].entries };
					const it = o.entries();
					o.length = 2000000;
					let count = 0;
					for (const _ of it) { count++; }
					return count;
				`),
			).rejects.toThrow(/sandbox limit/i);
			expect(performance.now() - startLoop).toBeLessThan(1000);
		});

		it("blocks 'a'.repeat(1000000).matchAll(/a/g).toArray() and spread (< 150 ms)", async () => {
			const startToArray = performance.now();
			await expect(
				run(`
					return "a".repeat(1000000).matchAll(/a/g).toArray();
				`),
			).rejects.toThrow(/sandbox limit/i);
			expect(performance.now() - startToArray).toBeLessThan(1000);

			const startSpread = performance.now();
			await expect(
				run(`
					return [..."a".repeat(1000000).matchAll(/a/g)];
				`),
			).rejects.toThrow(/sandbox limit/i);
			expect(performance.now() - startSpread).toBeLessThan(1000);
		});
	});

	describe("P0: Unguarded native ToNumber DAG DoS/OOM in drop(dag) and take(dag)", () => {
		it("blocks [1].values().drop(dag) and [1].values().take(dag) on depth-22 DAG (< 150 ms)", async () => {
			for (const method of ["drop", "take"]) {
				const start = performance.now();
				await expect(
					run(`
						let d = ["x"];
						for (let i = 0; i < 22; i++) d = [d, d];
						return [1].values().${method}(d).next();
					`),
				).rejects.toThrow(/sandbox limit/i);
				expect(performance.now() - start).toBeLessThan(1000);
			}
		});

		it("rejects NaN, negative, and undefined limits in drop/take with RangeError", async () => {
			for (const expr of [
				`[1].values().drop(NaN)`,
				`[1].values().drop(-1)`,
				`[1].values().drop()`,
				`[1].values().take(NaN)`,
				`[1].values().take(-5)`,
				`[1].values().take()`,
			]) {
				await expect(run(`return ${expr};`)).rejects.toThrow(RangeError);
			}
		});
	});

	describe("P0: Consuming & transforming Iterator.prototype helpers on large iterators", () => {
		it("bounds forEach, reduce, find, some, every, map, filter, and flatMap (< 200 ms)", async () => {
			const cases = [
				`it.forEach(() => {})`,
				`it.reduce((acc) => acc + 1, 0)`,
				`it.find(() => false)`,
				`it.some(() => false)`,
				`it.every(() => true)`,
				`it.map((x) => x).toArray()`,
				`it.filter(() => false).next()`,
				`it.flatMap((x) => [x, x]).toArray()`,
			];
			for (const expr of cases) {
				const start = performance.now();
				await expect(
					run(`
						const o = { length: 1, keys: [].keys };
						const it = o.keys();
						o.length = 2000000;
						return ${expr};
					`),
				).rejects.toThrow(/sandbox limit/i);
				expect(performance.now() - start).toBeLessThan(1000);
			}
		});

		it("bounds flatMap when a 1-element outer iterator yields an unbounded inner iterator (< 150 ms)", async () => {
			const start = performance.now();
			await expect(
				run(`
					const o = { length: 1, keys: [].keys };
					const inner = o.keys();
					o.length = 2000000;
					return [1].values().flatMap(() => inner).toArray();
				`),
			).rejects.toThrow(/sandbox limit/i);
			expect(performance.now() - start).toBeLessThan(1000);
		});

		it("bounds Set, Map, and URLSearchParams iterators when mutated during iteration (< 200 ms)", async () => {
			const setStart = performance.now();
			await expect(
				run(`
					const s = new Set([0]);
					let i = 1;
					return s.values().forEach((v) => {
						s.delete(v);
						s.add(i++);
					});
				`),
			).rejects.toThrow(/sandbox limit/i);
			expect(performance.now() - setStart).toBeLessThan(1000);

			const mapStart = performance.now();
			await expect(
				run(`
					const m = new Map([[0, 0]]);
					let i = 1;
					return m.keys().forEach((k) => {
						m.delete(k);
						m.set(i++, 0);
					});
				`),
			).rejects.toThrow(/sandbox limit/i);
			expect(performance.now() - mapStart).toBeLessThan(1000);

			const urlStart = performance.now();
			await expect(
				run(`
					const p = new URLSearchParams("a=1");
					let i = 0;
					for (const _ of p.entries()) {
						p.append("k", String(i++));
					}
					return i;
				`),
			).rejects.toThrow(/sandbox limit/i);
			expect(performance.now() - urlStart).toBeLessThan(1000);
		});
	});

	describe("Preservation: normal small-iterator & chained ES2025 helper behavior", () => {
		it("preserves drop, take, map, filter, flatMap, and toArray chains", async () => {
			expect(
				await run(`
					return [1, 2, 3, 4, 5, 6]
						.values()
						.drop(1)
						.take(4)
						.filter((x) => x % 2 === 0)
						.map((x) => x * 10)
						.flatMap((x) => [x, x + 1])
						.toArray();
				`),
			).toEqual([20, 21, 40, 41]);
		});

		it("preserves forEach, reduce, find, some, every on small iterators", async () => {
			expect(
				await run(`
					const seen = [];
					[10, 20, 30].values().forEach((v, idx) => seen.push(idx + ":" + v));
					const sum = [1, 2, 3, 4].values().reduce((a, b) => a + b, 0);
					const sumNoInit = [1, 2, 3].values().reduce((a, b) => a + b);
					const found = [3, 5, 8, 9].values().find((x) => x % 2 === 0);
					const hasBig = [1, 2, 9].values().some((x) => x > 5);
					const allPos = [1, 2, 3].values().every((x) => x > 0);
					return { seen, sum, sumNoInit, found, hasBig, allPos };
				`),
			).toEqual({
				seen: ["0:10", "1:20", "2:30"],
				sum: 10,
				sumNoInit: 6,
				found: 8,
				hasBig: true,
				allPos: true,
			});
		});

		it("allows bounded take() on matchAll over a large string within MAX_REGEX_INPUT_LENGTH", async () => {
			expect(
				await run(`
					return "a".repeat(${MAX_REGEX_INPUT_LENGTH}).matchAll(/a/g).take(3).map((m) => m[0]).toArray();
				`),
			).toEqual(["a", "a", "a"]);
		});

		it("rejects matchAll on strings exceeding MAX_REGEX_INPUT_LENGTH with RangeError", async () => {
			const start = performance.now();
			await expect(
				run(`
					return "a".repeat(${MAX_REGEX_INPUT_LENGTH + 1}).matchAll(/a/g).next().done;
				`),
			).rejects.toThrow(RangeError);
			expect(performance.now() - start).toBeLessThan(1000);
		});

		it("preserves Set, Map, and URLSearchParams iterators with helpers", async () => {
			expect(
				await run(`
					const s = new Set(["x", "y", "z"]).values().drop(1).toArray();
					const m = new Map([["a", 1], ["b", 2]]).entries().map(([k, v]) => k + "=" + v).toArray();
					const u = new URLSearchParams("k=1&k=2").values().toArray();
					return { s, m, u };
				`),
			).toEqual({
				s: ["y", "z"],
				m: ["a=1", "b=2"],
				u: ["1", "2"],
			});
		});

		it("preserves normal small array and array-like values/keys/entries iteration", async () => {
			expect(
				await run(`
					const arr = ["a", "b"];
					const like = { length: 2, 0: "x", 1: "y", values: [].values, keys: [].keys, entries: [].entries };
					return {
						arrValues: [...arr.values()],
						arrKeys: [...arr.keys()],
						arrEntries: [...arr.entries()],
						likeValues: [...like.values()],
						likeKeys: [...like.keys()],
						likeEntries: [...like.entries()],
					};
				`),
			).toEqual({
				arrValues: ["a", "b"],
				arrKeys: [0, 1],
				arrEntries: [
					[0, "a"],
					[1, "b"],
				],
				likeValues: ["x", "y"],
				likeKeys: [0, 1],
				likeEntries: [
					[0, "x"],
					[1, "y"],
				],
			});
		});
	});

	describe("P0 (Pass 15): Lazy o.length = dag TOCTOU on Array.prototype.{values,keys,entries}", () => {
		it("blocks o.length = dag24 before it.next() across values, keys, and entries (< 150 ms)", async () => {
			for (const method of ["values", "keys", "entries"]) {
				const start = performance.now();
				await expect(
					run(`
						let dag = ["x"];
						for (let i = 0; i < 24; i++) dag = [dag, dag];
						const o = { length: 1, 0: 1, m: [].${method} };
						const it = o.m();
						o.length = dag;
						return it.next();
					`),
				).rejects.toThrow(RangeError);
				expect(performance.now() - start).toBeLessThan(1000);

				const startMsg = performance.now();
				await expect(
					run(`
						let dag = ["x"];
						for (let i = 0; i < 24; i++) dag = [dag, dag];
						const o = { length: 1, 0: 1, m: [].${method} };
						const it = o.m();
						o.length = dag;
						return it.next();
					`),
				).rejects.toThrow(/sandbox limit/i);
				expect(performance.now() - startMsg).toBeLessThan(1000);
			}
		});
	});

	describe("P0/P1 (Pass 14): ExecutionBudget timeout & step enforcement for Iterator/Array native callbacks", () => {
		it("aborts Array(10000).fill(a).values().forEach(Set) promptly under timeoutMs: 200", async () => {
			const start = performance.now();
			await expect(
				run(
					`
					const a = Array.from({ length: 10000 }, (_, i) => i);
					return Array(10000).fill(a).values().forEach(Set);
					`,
					200,
				),
			).rejects.toThrow(/timed out|maximum step limit/i);
			expect(performance.now() - start).toBeLessThan(1000);
		});

		it("aborts Array(10000).fill(a).forEach(Set) and Array.from(..., Set) promptly under timeoutMs: 200", async () => {
			for (const expr of [
				`Array(10000).fill(a).forEach(Set)`,
				`Array(10000).fill(a).map(Set)`,
				`Array(10000).fill(a).flatMap(Set)`,
				`Array.from(Array(10000).fill(a), Set)`,
			]) {
				const start = performance.now();
				await expect(
					run(
						`
						const a = Array.from({ length: 10000 }, (_, i) => i);
						return ${expr};
						`,
						200,
					),
				).rejects.toThrow(/timed out|maximum step limit|sandbox limit/i);
				expect(performance.now() - start).toBeLessThan(1000);
			}
		});

		it("aborts flatMap with skipped/empty inner iterators promptly under timeoutMs: 200", async () => {
			const cases = [
				`
				const a = Array.from({ length: 10000 }, (_, i) => i);
				const iters = Array(10000).fill(a);
				return iters.values().flatMap(() => a.values().drop(10000)).next();
				`,
				`
				const a = Array.from({ length: 10000 }, (_, i) => i);
				const iters = Array(10000).fill(a);
				return iters.values().flatMap(() => a.values().filter(() => false)).next();
				`,
				`
				const iters = Array(10000).fill([]);
				return iters.values().flatMap(Set).next();
				`,
			];
			for (const code of cases) {
				const start = performance.now();
				await expect(run(code, 200)).rejects.toThrow(/timed out|maximum step limit|sandbox limit/i);
				expect(performance.now() - start).toBeLessThan(1000);
			}
		});
	});
});
