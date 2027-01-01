import { describe, expect, it } from "vitest";
import { lodashLite } from "../src/prompt-template/lodash-lite.ts";
import { createExecutionBudget, evaluateSafeProgram } from "../src/prompt-template/safe-interpreter.ts";

function run(code: string, timeoutMs = 200, env: Record<string, unknown> = {}) {
	return evaluateSafeProgram(code, env, createExecutionBudget({ maxSteps: 150_000, timeoutMs }));
}

describe("Prompt-template sandbox bounds (Pass 16: Map/Set.forEach, Set algebra, String.replace ExecutionBudget)", () => {
	describe("P0: Map.prototype.forEach & Set.prototype.forEach enforce ExecutionBudget", () => {
		it("aborts Map.prototype.forEach(Set) promptly under timeoutMs: 200", async () => {
			const start = performance.now();
			await expect(
				run(`
					const a = Array.from({ length: 10000 }, (_, i) => i);
					const m = new Map(a.map((i) => [i, a]));
					return m.forEach(Set);
				`),
			).rejects.toThrow(/timed out|maximum step limit/i);
			expect(performance.now() - start).toBeLessThan(1000);
		});

		it("aborts Set.prototype.forEach(Set) promptly under timeoutMs: 200", async () => {
			const start = performance.now();
			await expect(
				run(`
					const a = Array.from({ length: 10000 }, (_, i) => i);
					const arrs = Array(1000).fill(0).map(() => a.slice());
					return new Set(arrs).forEach(Set);
				`),
			).rejects.toThrow(/timed out|maximum step limit/i);
			expect(performance.now() - start).toBeLessThan(1000);
		});

		it("preserves normal Map.prototype.forEach and Set.prototype.forEach behavior", async () => {
			expect(
				await run(
					`
					const mapOut = [];
					const m = new Map([["a", 1], ["b", 2]]);
					m.forEach((v, k, self) => {
						mapOut.push(k + "=" + v + ":" + (self === m));
					});
					const setOut = [];
					const s = new Set(["x", "y"]);
					s.forEach((v, v2, self) => {
						setOut.push(v + ":" + (v === v2) + ":" + (self === s));
					});
					return { mapOut, setOut };
					`,
					2_000,
				),
			).toEqual({
				mapOut: ["a=1:true", "b=2:true"],
				setOut: ["x:true:true", "y:true:true"],
			});
		});
	});

	describe("P1: Set.prototype algebra methods enforce ExecutionBudget in boundedOther.has & keys().next()", () => {
		it("aborts Set.prototype.intersection with expensive other.has promptly under timeoutMs: 200", async () => {
			const start = performance.now();
			await expect(
				run(`
					const a = Array.from({ length: 10000 }, (_, i) => i);
					const s = new Set(Array(1500).fill(0).map(() => a.slice()));
					return s.intersection({ size: 1e9, has: Set, keys: () => [].values() });
				`),
			).rejects.toThrow(/timed out|maximum step limit/i);
			expect(performance.now() - start).toBeLessThan(1000);
		});

		it("aborts Set.prototype.intersection with expensive other.keys().next() promptly under timeoutMs: 200", async () => {
			const start = performance.now();
			await expect(
				run(`
					const a = Array.from({ length: 10000 }, (_, i) => i);
					const s = new Set(Array.from({ length: 2000 }, (_, i) => i));
					let n = 0;
					return s.intersection({
						size: 1500,
						has: () => true,
						keys: () => ({
							next() {
								if (n++ >= 1500) return { value: undefined, done: true };
								Set(a);
								return { value: n, done: false };
							},
						}),
					});
				`),
			).rejects.toThrow(/timed out|maximum step limit/i);
			expect(performance.now() - start).toBeLessThan(1000);
		});
	});

	describe("P1: String.prototype.replace & replaceAll enforce ExecutionBudget in match loops", () => {
		it("aborts empty-search replaceAll('', URLSearchParams) promptly under timeoutMs: 200", async () => {
			const start = performance.now();
			await expect(
				run(`
					return "a".repeat(1000000).replaceAll("", URLSearchParams);
				`),
			).rejects.toThrow(/timed out|maximum step limit|sandbox limit/i);
			expect(performance.now() - start).toBeLessThan(1000);
		});

		it("aborts global RegExp replace(/$/gm, URLSearchParams) promptly under timeoutMs: 200", async () => {
			const start = performance.now();
			await expect(
				run(`
					return "\\n".repeat(500000).replace(/$/gm, URLSearchParams);
				`),
			).rejects.toThrow(/timed out|maximum step limit|sandbox limit/i);
			expect(performance.now() - start).toBeLessThan(1000);
		});

		it("aborts non-empty string replaceAll('a', URLSearchParams) promptly under timeoutMs: 200", async () => {
			const start = performance.now();
			await expect(
				run(`
					return "a".repeat(500000).replaceAll("a", URLSearchParams);
				`),
			).rejects.toThrow(/timed out|maximum step limit|sandbox limit/i);
			expect(performance.now() - start).toBeLessThan(1000);
		});
	});

	describe("Pass 17: ambient ExecutionBudget tick hook & shared coercion budget across multi-item loops", () => {
		it("P0 #1: aborts Object.assign multi-source copy loop promptly under timeoutMs: 200", async () => {
			const start = performance.now();
			await expect(
				run(`
					const big5000 = Object.fromEntries(Array.from({ length: 5000 }, (_, i) => ["k" + i, i]));
					return Object.assign({}, ...Array(500).fill(big5000));
				`),
			).rejects.toThrow(/timed out|maximum step limit/i);
			expect(performance.now() - start).toBeLessThan(1000);
		});

		it("P0 #2a: aborts Object.fromEntries multi-item coercion loop promptly", async () => {
			const start = performance.now();
			await expect(
				run(`
					const arr9999 = Array(9999).fill("");
					return Object.fromEntries(Array(10000).fill([arr9999, 1]));
				`),
			).rejects.toThrow(/timed out|maximum step limit|sandbox limit/i);
			expect(performance.now() - start).toBeLessThan(1000);
		});

		it("P0 #2b: aborts Math.max and URLSearchParams multi-item coercion loops promptly", async () => {
			const startMath = performance.now();
			await expect(
				run(`
					const arr9999 = Array(9999).fill("");
					return Math.max(...Array(10000).fill(arr9999));
				`),
			).rejects.toThrow(/timed out|maximum step limit|sandbox limit/i);
			expect(performance.now() - startMath).toBeLessThan(1000);

			const startUrl = performance.now();
			await expect(
				run(`
					const arr9999 = Array(9999).fill("");
					return new URLSearchParams(Array(10000).fill([arr9999, ""]));
				`),
			).rejects.toThrow(/timed out|maximum step limit|sandbox limit/i);
			expect(performance.now() - startUrl).toBeLessThan(1000);
		});

		it("P0 #2c: aborts String.prototype.indexOf and concat multi-arg coercion loops promptly", async () => {
			const startIdx = performance.now();
			await expect(
				run(`
					const arr9999 = Array(9999).fill("");
					return "".indexOf(...Array(10000).fill(arr9999));
				`),
			).rejects.toThrow(/timed out|maximum step limit|sandbox limit/i);
			expect(performance.now() - startIdx).toBeLessThan(1000);

			const startConcat = performance.now();
			await expect(
				run(`
					const arr9999 = Array(9999).fill("");
					return "".concat(...Array(10000).fill(arr9999));
				`),
			).rejects.toThrow(/timed out|maximum step limit|sandbox limit/i);
			expect(performance.now() - startConcat).toBeLessThan(1000);
		});

		it("P0 #2d: aborts Date.prototype.setTime multi-arg coercion loop promptly", async () => {
			const start = performance.now();
			await expect(
				run(`
					const arr9999 = Array(9999).fill("");
					return new Date().setTime(...Array(10000).fill(arr9999));
				`),
			).rejects.toThrow(/timed out|maximum step limit|sandbox limit/i);
			expect(performance.now() - start).toBeLessThan(1000);
		});

		it("P0 #2e: aborts toLocaleString locales array and options object coercion loops promptly", async () => {
			const startLocales = performance.now();
			await expect(
				run(`
					const arr9999 = Array(9999).fill("");
					return new Date().toLocaleString(Array(10000).fill(arr9999));
				`),
			).rejects.toThrow(/timed out|maximum step limit|sandbox limit/i);
			expect(performance.now() - startLocales).toBeLessThan(1000);

			const startOpts = performance.now();
			await expect(
				run(`
					const arr9999 = Array(9999).fill("");
					const opts10000 = Object.fromEntries(Array.from({ length: 10000 }, (_, i) => ["k" + i, arr9999]));
					return (1).toLocaleString("en-US", opts10000);
				`),
			).rejects.toThrow(/timed out|maximum step limit|sandbox limit/i);
			expect(performance.now() - startOpts).toBeLessThan(1000);
		});

		it("P0 #2f: aborts _.get array path coercion loop promptly", async () => {
			const start = performance.now();
			await expect(
				run(
					`
					const arr9999 = Array(9999).fill("");
					return _.get({}, Array(10000).fill(arr9999));
					`,
					200,
					{ _: lodashLite },
				),
			).rejects.toThrow(/timed out|maximum step limit|sandbox limit/i);
			expect(performance.now() - start).toBeLessThan(1000);
		});

		it("P1 #3: aborts Array.prototype.toLocaleString with Date elements promptly under timeoutMs: 200", async () => {
			const start = performance.now();
			await expect(
				run(`
					return Array(10000).fill(new Date()).toLocaleString("en-US", {
						timeZone: "UTC",
						dateStyle: "full",
						timeStyle: "full",
					});
				`),
			).rejects.toThrow(/timed out|maximum step limit|sandbox limit/i);
			expect(performance.now() - start).toBeLessThan(1000);
		});

		it("P1 #4: aborts JSON.stringify with u.toJSON = u.sort promptly under timeoutMs: 200", async () => {
			const start = performance.now();
			await expect(
				run(`
					const u = new URLSearchParams(Array.from({ length: 5000 }, (_, i) => ["k" + (5000 - i), "v"]));
					u.toJSON = u.sort;
					return JSON.stringify(Array(2000).fill(u));
				`),
			).rejects.toThrow(/timed out|maximum step limit|sandbox limit/i);
			expect(performance.now() - start).toBeLessThan(1000);
		});

		it("preserves normal behavior across Object.assign, Object.fromEntries, Math, String, Date, _.get, toLocaleString, and JSON.stringify", async () => {
			expect(
				await run(
					`
					const assigned = Object.assign({ a: 1 }, { b: 2 }, { c: 3 });
					const fromEntries = Object.fromEntries([["x", 10], ["y", 20]]);
					const maxVal = Math.max(1, 7, 3);
					const minVal = Math.min(1, 7, 3);
					const hypotVal = Math.hypot(3, 4);
					const idxVal = "hello world".indexOf("world");
					const concatVal = "hi".concat(" ", "there");
					const d = new Date(0);
					d.setTime(1000);
					const localeNum = (1234.5).toLocaleString("en-US");
					const localeArr = [1, 2].toLocaleString("en-US");
					const urlStr = new URLSearchParams([["a", "1"], ["b", "2"]]).toString();
					const got = _.get({ nested: { ok: 42 } }, ["nested", "ok"]);
					const jsonStr = JSON.stringify({ a: [1, 2], b: "ok" });
					return {
						assigned,
						fromEntries,
						maxVal,
						minVal,
						hypotVal,
						idxVal,
						concatVal,
						time: d.getTime(),
						localeNum,
						localeArr,
						urlStr,
						got,
						jsonStr,
					};
					`,
					2_000,
					{ _: lodashLite },
				),
			).toEqual({
				assigned: { a: 1, b: 2, c: 3 },
				fromEntries: { x: 10, y: 20 },
				maxVal: 7,
				minVal: 1,
				hypotVal: 5,
				idxVal: 6,
				concatVal: "hi there",
				time: 1000,
				localeNum: "1,234.5",
				localeArr: "1,2",
				urlStr: "a=1&b=2",
				got: 42,
				jsonStr: '{"a":[1,2],"b":"ok"}',
			});
		});
	});
});
