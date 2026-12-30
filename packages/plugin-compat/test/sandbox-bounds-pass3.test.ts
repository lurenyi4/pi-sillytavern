import { describe, expect, it } from "vitest";
import { evaluateSafeProgram, MAX_SANDBOX_STRING_LENGTH } from "../src/prompt-template/safe-interpreter.ts";

/**
 * Helper snippet that builds a compact 2^12 * 1024 = 4.2M-char DAG array
 * using tiny array lengths (each level has length 2).
 */
const BUILD_DAG_SNIPPET = `
	let dag = ["x".repeat(1024)];
	for (let i = 0; i < 12; i++) dag = [dag, dag];
`;

describe("Sandbox Memory Bounds — Pass 3 Native Coercion & URLSearchParams Hardening", () => {
	describe("String.prototype complete receiver, argument, and return bounds", () => {
		it("blocks detached String.prototype.toLowerCase / trim on DAG arrays", async () => {
			for (const method of ["toLowerCase", "toUpperCase", "trim", "trimStart", "trimEnd"]) {
				await expect(
					evaluateSafeProgram(`${BUILD_DAG_SNIPPET} dag.${method} = "".${method}; return dag.${method}();`, {}),
				).rejects.toThrow(/sandbox limit/i);
			}
		});

		it("blocks String.prototype.split limit coercion on DAG array", async () => {
			await expect(evaluateSafeProgram(`${BUILD_DAG_SNIPPET} return "a,b,c".split(",", dag);`, {})).rejects.toThrow(
				/sandbox limit/i,
			);
		});

		it("blocks fallthrough String.prototype methods with DAG array arguments", async () => {
			const expressions = [
				`"hello".indexOf(dag)`,
				`"hello".lastIndexOf(dag)`,
				`"hello".includes(dag)`,
				`"hello".startsWith(dag)`,
				`"hello".endsWith(dag)`,
				`"hello".slice(dag)`,
				`"hello".substring(dag)`,
				`"hello".charAt(dag)`,
			];
			for (const expr of expressions) {
				await expect(evaluateSafeProgram(`${BUILD_DAG_SNIPPET} return ${expr};`, {})).rejects.toThrow(/sandbox limit/i);
			}
		});

		it("preserves normal String.prototype operations", async () => {
			const out = await evaluateSafeProgram(
				`return "  Hello World  ".trim().toLowerCase().slice(0, 5) + "|" + "a,b,c".split(",", 2).join("-");`,
				{},
			);
			expect(out).toBe("hello|a-b");
		});
	});

	describe("Array.prototype sort/toSorted and numeric index/offset coercions", () => {
		it("blocks Array.prototype.sort and toSorted default comparator OOM on DAG arrays", async () => {
			await expect(evaluateSafeProgram(`${BUILD_DAG_SNIPPET} return [dag, dag].sort();`, {})).rejects.toThrow(
				/sandbox limit/i,
			);

			await expect(evaluateSafeProgram(`${BUILD_DAG_SNIPPET} return [dag, dag].toSorted();`, {})).rejects.toThrow(
				/sandbox limit/i,
			);
		});

		it("blocks DAG array numeric index/offset args on slice, fill, copyWithin, at, with, indexOf, lastIndexOf, includes", async () => {
			const expressions = [
				`[1, 2, 3].slice(dag)`,
				`[1, 2, 3].slice(0, dag)`,
				`[1, 2, 3].fill(0, dag)`,
				`[1, 2, 3].fill(0, 0, dag)`,
				`[1, 2, 3].copyWithin(dag, 0)`,
				`[1, 2, 3].at(dag)`,
				`[1, 2, 3].with(dag, 9)`,
				`[1, 2, 3].indexOf(1, dag)`,
				`[1, 2, 3].lastIndexOf(1, dag)`,
				`[1, 2, 3].includes(1, dag)`,
			];
			for (const expr of expressions) {
				await expect(evaluateSafeProgram(`${BUILD_DAG_SNIPPET} return ${expr};`, {})).rejects.toThrow(/sandbox limit/i);
			}
		});

		it("preserves normal Array.prototype sort, toSorted, slice, fill, at, and with", async () => {
			const out = await evaluateSafeProgram(
				`return ["c", "a", "b"].toSorted().join("") + "|" + [3, 1, 2].sort().join("") + "|" + [10, 20, 30].slice(1, 3).with(0, 99).at(0);`,
				{},
			);
			expect(out).toBe("abc|123|99");
		});
	});

	describe("Math, Date, RegExp, Number, and Object.prototype.hasOwnProperty DAG coercions", () => {
		it("blocks DAG array arguments in Math builtins", async () => {
			for (const expr of [
				`Math.abs(dag)`,
				`Math.max(1, dag)`,
				`Math.min(1, dag)`,
				`Math.pow(dag, 2)`,
				`Math.atan2(dag, 1)`,
			]) {
				await expect(evaluateSafeProgram(`${BUILD_DAG_SNIPPET} return ${expr};`, {})).rejects.toThrow(/sandbox limit/i);
			}
		});

		it("blocks DAG array arguments in Date, new Date, and Date.UTC", async () => {
			for (const expr of [`new Date(dag)`, `new Date(2025, dag)`, `Date(dag)`, `Date.UTC(2025, dag)`]) {
				await expect(evaluateSafeProgram(`${BUILD_DAG_SNIPPET} return ${expr};`, {})).rejects.toThrow(/sandbox limit/i);
			}
		});

		it("blocks DAG array arguments in RegExp.prototype.test and exec", async () => {
			await expect(evaluateSafeProgram(`${BUILD_DAG_SNIPPET} return /x/.test(dag);`, {})).rejects.toThrow(
				/sandbox limit/i,
			);
			await expect(evaluateSafeProgram(`${BUILD_DAG_SNIPPET} return /x/.exec(dag);`, {})).rejects.toThrow(
				/sandbox limit/i,
			);
		});

		it("blocks DAG array arguments in Number.prototype formatting methods", async () => {
			for (const expr of [
				`(1.234).toFixed(dag)`,
				`(1.234).toPrecision(dag)`,
				`(1.234).toExponential(dag)`,
				`(255).toString(dag)`,
			]) {
				await expect(evaluateSafeProgram(`${BUILD_DAG_SNIPPET} return ${expr};`, {})).rejects.toThrow(/sandbox limit/i);
			}
		});

		it("blocks DAG array key in Object.prototype.hasOwnProperty", async () => {
			await expect(evaluateSafeProgram(`${BUILD_DAG_SNIPPET} return ({}).hasOwnProperty(dag);`, {})).rejects.toThrow(
				/sandbox limit/i,
			);

			const ok = await evaluateSafeProgram(
				`return String(({ a: 1 }).hasOwnProperty("a")) + "|" + String(({ a: 1 }).hasOwnProperty("b"));`,
				{},
			);
			expect(ok).toBe("true|false");
		});
	});

	describe("URLSearchParams amplification and DAG coercion bounds", () => {
		it("blocks 30 x 50k URLSearchParams.append amplification beyond MAX_SANDBOX_STRING_LENGTH", async () => {
			expect(30 * 50_000).toBeGreaterThan(MAX_SANDBOX_STRING_LENGTH);
			await expect(
				evaluateSafeProgram(
					`const p = new URLSearchParams();
					const s = "a".repeat(50000);
					for (let i = 0; i < 30; i++) {
						p.append("k", s);
					}
					return p.toString().length;`,
					{},
				),
			).rejects.toThrow(/sandbox limit/i);
		});

		it("blocks DAG array inputs to URLSearchParams constructor and mutators/queries", async () => {
			const expressions = [
				`new URLSearchParams(dag)`,
				`new URLSearchParams([[dag, "v"]])`,
				`new URLSearchParams({ k: dag })`,
				`const p = new URLSearchParams(); p.append(dag, "v")`,
				`const p = new URLSearchParams(); p.set("k", dag)`,
				`const p = new URLSearchParams(); p.get(dag)`,
				`const p = new URLSearchParams(); p.has(dag)`,
				`const p = new URLSearchParams(); p.delete(dag)`,
			];
			for (const expr of expressions) {
				await expect(evaluateSafeProgram(`${BUILD_DAG_SNIPPET} ${expr};`, {})).rejects.toThrow(/sandbox limit/i);
			}
		});

		it("preserves normal URLSearchParams operations", async () => {
			const out = await evaluateSafeProgram(
				`const p = new URLSearchParams({ a: "1" });
				p.append("b", "2");
				p.set("a", "3");
				return p.get("a") + "|" + String(p.has("b")) + "|" + p.toString();`,
				{},
			);
			expect(out).toBe("3|true|a=3&b=2");
		});
	});
});
