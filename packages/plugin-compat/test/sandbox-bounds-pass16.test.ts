import { describe, expect, it } from "vitest";
import { createExecutionBudget, evaluateSafeProgram } from "../src/prompt-template/safe-interpreter.ts";

function run(code: string, timeoutMs = 200) {
	return evaluateSafeProgram(code, {}, createExecutionBudget({ maxSteps: 150_000, timeoutMs }));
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
			expect(performance.now() - start).toBeLessThan(600);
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
			expect(performance.now() - start).toBeLessThan(600);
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
			expect(performance.now() - start).toBeLessThan(600);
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
			expect(performance.now() - start).toBeLessThan(600);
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
			expect(performance.now() - start).toBeLessThan(600);
		});

		it("aborts global RegExp replace(/$/gm, URLSearchParams) promptly under timeoutMs: 200", async () => {
			const start = performance.now();
			await expect(
				run(`
					return "\\n".repeat(500000).replace(/$/gm, URLSearchParams);
				`),
			).rejects.toThrow(/timed out|maximum step limit|sandbox limit/i);
			expect(performance.now() - start).toBeLessThan(600);
		});

		it("aborts non-empty string replaceAll('a', URLSearchParams) promptly under timeoutMs: 200", async () => {
			const start = performance.now();
			await expect(
				run(`
					return "a".repeat(500000).replaceAll("a", URLSearchParams);
				`),
			).rejects.toThrow(/timed out|maximum step limit|sandbox limit/i);
			expect(performance.now() - start).toBeLessThan(600);
		});
	});
});
