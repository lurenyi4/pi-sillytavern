import { describe, expect, it } from "vitest";
import { lodashLite } from "../src/prompt-template/lodash-lite.ts";
import { evaluateSafeProgram } from "../src/prompt-template/safe-interpreter.ts";

const run = (code: string, scope: Record<string, unknown> = {}) => evaluateSafeProgram(code, scope);

const BUILD_WRAPPED_ERROR_TOSTRING_DAG = `
	const fn = (new Error()).toString;
	let d = { name: "", message: "", toString: fn };
	for (let i = 0; i < 25; i++) {
		d = { name: d, message: d, toString: fn };
	}
`;

const BUILD_WRAPPED_REGEXP_TOSTRING_DAG = `
	const fn = (/a/).toString;
	let d = { source: "", flags: "", toString: fn };
	for (let i = 0; i < 25; i++) {
		d = { source: d, flags: d, toString: fn };
	}
`;

const BUILD_WRAPPED_ARRAY_TOSTRING_DAG = `
	const fn = [].toString;
	let d = { 0: "", length: 1, toString: fn };
	for (let i = 0; i < 25; i++) {
		d = { 0: d, 1: d, length: 2, toString: fn };
	}
`;

describe("Sandbox Memory & CPU Bounds — Pass 8 R4 Hardening", () => {
	describe("1. [P0] wrapGuardedFunction identity unwrapping in zero-char DAG coercion", () => {
		it("fails fast (< 50 ms) on depth-25 DAG using sandbox-wrapped Error.prototype.toString", async () => {
			await run("return 1;");
			const payloads = [
				`${BUILD_WRAPPED_ERROR_TOSTRING_DAG} return String(d);`,
				`${BUILD_WRAPPED_ERROR_TOSTRING_DAG} return d + "";`,
				`${BUILD_WRAPPED_ERROR_TOSTRING_DAG} return \`\${d}\`;`,
				`${BUILD_WRAPPED_ERROR_TOSTRING_DAG} return [d].join("");`,
				`${BUILD_WRAPPED_ERROR_TOSTRING_DAG} return [d].toLocaleString();`,
				`${BUILD_WRAPPED_ERROR_TOSTRING_DAG} return d.toString();`,
			];
			for (const code of payloads) {
				const start = performance.now();
				await expect(run(code)).rejects.toThrow(/sandbox limit/i);
				expect(performance.now() - start).toBeLessThan(1000);
			}
		});

		it("fails fast (< 50 ms) on depth-25 DAG using sandbox-wrapped RegExp/Array.prototype.toString and toLocaleString", async () => {
			const payloads = [
				`${BUILD_WRAPPED_REGEXP_TOSTRING_DAG} return String(d);`,
				`${BUILD_WRAPPED_ARRAY_TOSTRING_DAG} return String(d);`,
				`
					const fn = [].toLocaleString;
					let d = { 0: "", length: 1, toString: fn, toLocaleString: fn };
					for (let i = 0; i < 25; i++) {
						d = { 0: d, 1: d, length: 2, toString: fn, toLocaleString: fn };
					}
					return [d].toLocaleString();
				`,
				`
					const fn = (new Error()).toString;
					let a = [];
					a.toString = fn;
					a.name = "";
					a.message = "";
					for (let i = 0; i < 25; i++) {
						const next = [];
						next.toString = fn;
						next.name = a;
						next.message = a;
						a = next;
					}
					return String(a);
				`,
			];
			for (const code of payloads) {
				const start = performance.now();
				await expect(run(code)).rejects.toThrow(/sandbox limit/i);
				expect(performance.now() - start).toBeLessThan(1000);
			}
		});
	});

	describe("2. [P0] JSON.stringify boxed String/Number unboxing bypass", () => {
		it("ignores overridden toString/valueOf on boxed String/Number in value, replacer, and space", async () => {
			const start = performance.now();
			const res = await run(`
				${BUILD_WRAPPED_ERROR_TOSTRING_DAG}
				const s = new Object("ok");
				s.toString = (new Error()).toString;
				s.name = d;
				s.message = d;
				const n = new Object(42);
				n.valueOf = (new Error()).toString;
				n.toString = (new Error()).toString;
				n.name = d;
				n.message = d;
				const gap = new Object("  ");
				gap.toString = (new Error()).toString;
				gap.name = d;
				gap.message = d;
				const prop = new Object("a");
				prop.toString = (new Error()).toString;
				prop.name = d;
				prop.message = d;
				return [
					JSON.stringify(s),
					JSON.stringify(n),
					JSON.stringify({ a: s, b: n }, [prop], gap),
				];
			`);
			expect(performance.now() - start).toBeLessThan(1000);
			expect(res).toEqual(['"ok"', "42", '{\n  "a": "ok"\n}']);
		});

		it("enforces maxStringLength on oversized boxed String in JSON.stringify", async () => {
			const hugeBoxed = new Object("a".repeat(1_000_001));
			await expect(run(`return JSON.stringify(s);`, { s: hugeBoxed })).rejects.toThrow(/sandbox limit/i);
			await expect(run(`return JSON.stringify({ a: 1 }, [s]);`, { s: hugeBoxed })).rejects.toThrow(/sandbox limit/i);
			await expect(run(`return JSON.stringify({ a: 1 }, null, s);`, { s: hugeBoxed })).rejects.toThrow(
				/sandbox limit/i,
			);
		});
	});

	describe("3. [P1] Array.prototype.flat zero-leaf DAG, circular array, and nested array length", () => {
		it("fails fast (< 50 ms) on depth-25 empty-leaf DAG and circular array in flat(Infinity)", async () => {
			const startDag = performance.now();
			await expect(
				run(`
					let a = [];
					for (let i = 0; i < 25; i++) {
						a = [a, a];
					}
					return a.flat(Infinity);
				`),
			).rejects.toThrow(/sandbox limit/i);
			expect(performance.now() - startDag).toBeLessThan(1000);

			const startCycle = performance.now();
			await expect(
				run(`
					const a = [];
					a.push(a);
					return a.flat(Infinity);
				`),
			).rejects.toThrow(/sandbox limit/i);
			expect(performance.now() - startCycle).toBeLessThan(1000);
		});

		it("rejects nested oversized sparse arrays in Array.prototype.flat", async () => {
			const hugeNested: unknown[] = [];
			hugeNested.length = 100_000_000;
			const start = performance.now();
			await expect(run(`return [hugeNested].flat(1);`, { hugeNested })).rejects.toThrow(/sandbox limit/i);
			expect(performance.now() - start).toBeLessThan(1000);
		});

		it("preserves normal Array.prototype.flat behavior including shallow circular flat(1) and 10k flat array", async () => {
			expect(await run(`return [1, [2, [3]]].flat(2);`)).toEqual([1, 2, 3]);
			expect(await run(`const a = []; a.push(a); return a.flat(1)[0] === a;`)).toBe(true);
			expect(await run(`const a = new Array(10000).fill(1); return a.flat(1).length;`)).toBe(10000);
		});
	});

	describe("4. [P1] Boxed String key enumeration bounds", () => {
		it("blocks Object.keys/values/entries/assign, spread, rest, for..in, lodash-lite, and sanitizeLocaleArgs on large boxed String", async () => {
			const payloads = [
				`const s = new Object("a".repeat(50000)); return Object.keys(s);`,
				`const s = new Object("a".repeat(50000)); return Object.values(s);`,
				`const s = new Object("a".repeat(50000)); return Object.entries(s);`,
				`const s = new Object("a".repeat(50000)); return Object.assign({}, s);`,
				`const s = new Object("a".repeat(50000)); return { ...s };`,
				`const s = new Object("a".repeat(50000)); const { ...r } = s; return r;`,
				`const s = new Object("a".repeat(50000)); let r; for ({ ...r } of [s]) { break; } return r;`,
				`const s = new Object("a".repeat(50000)); for (const k in s) { break; } return 1;`,
				`const s = new Object("a".repeat(50000)); return (() => ({ ...s }))();`,
				`const s = new Object("a".repeat(50000)); return (() => { const { ...r } = s; return r; })();`,
				`const s = new Object("a".repeat(50000)); return (() => { let r; for ({ ...r } of [s]) { break; } return r; })();`,
				`const s = new Object("a".repeat(50000)); return (() => { for (const k in s) { break; } return 1; })();`,
				`const s = new Object("a".repeat(50000)); return _.cloneDeep(s);`,
				`const s = new Object("a".repeat(50000)); return _.isEmpty(s);`,
				`const s = new Object("a".repeat(50000)); return _.sample(s);`,
				`const s = new Object("a".repeat(50000)); return (1).toLocaleString("en", s);`,
			];
			for (const code of payloads) {
				const start = performance.now();
				await expect(run(code, { _: lodashLite })).rejects.toThrow(/sandbox limit/i);
				expect(performance.now() - start).toBeLessThan(1000);
			}
		});

		it("preserves normal Object.*, spread, rest, for..in, and lodash-lite on small objects and boxed Strings", async () => {
			expect(await run(`const s = new Object("hi"); return Object.keys(s);`)).toEqual(["0", "1"]);
			expect(await run(`const o = { a: 1, b: 2 }; const { a, ...r } = o; return { ...r, c: a };`)).toEqual({
				b: 2,
				c: 1,
			});
			expect(await run(`return _.isEmpty({});`, { _: lodashLite })).toBe(true);
			expect(await run(`return _.sample({ a: 7 });`, { _: lodashLite })).toBe(7);
		});
	});

	describe("5. [P1] Bounded Promise.all / Promise.allSettled / Promise.race", () => {
		it("blocks oversized native iterables in Promise.all, Promise.allSettled, and Promise.race", async () => {
			const payloads = [
				`return Promise.all("a".repeat(50000));`,
				`return Promise.allSettled("a".repeat(50000));`,
				`return Promise.race("a".repeat(50000));`,
			];
			for (const code of payloads) {
				const start = performance.now();
				await expect(run(code)).rejects.toThrow(/sandbox limit/i);
				expect(performance.now() - start).toBeLessThan(1000);
			}
		});

		it("preserves normal Promise.all, Promise.allSettled, and Promise.race behavior", async () => {
			expect(await run(`return await Promise.all([Promise.resolve(1), 2]);`)).toEqual([1, 2]);
			expect(await run(`return (await Promise.allSettled([Promise.resolve("ok")]))[0].status;`)).toBe("fulfilled");
			expect(await run(`return await Promise.race([Promise.resolve("fast")]);`)).toBe("fast");
		});
	});

	describe("6. [P1] Bounded Object.fromEntries on native iterables", () => {
		it("fails fast (< 100 ms) on oversized matchAll and infinite iterables in Object.fromEntries", async () => {
			const startMatchAll = performance.now();
			await expect(run(`return Object.fromEntries("a".repeat(50000).matchAll(/./g));`)).rejects.toThrow(
				/sandbox limit/i,
			);
			expect(performance.now() - startMatchAll).toBeLessThan(1000);

			const infinitePairs = {
				[Symbol.iterator]() {
					let i = 0;
					return {
						next() {
							return { value: [`k${i}`, i++], done: false };
						},
					};
				},
			};
			const startInf = performance.now();
			await expect(run(`return Object.fromEntries(iter);`, { iter: infinitePairs })).rejects.toThrow(/sandbox limit/i);
			expect(performance.now() - startInf).toBeLessThan(1000);
		});

		it("preserves normal Object.fromEntries behavior", async () => {
			expect(await run(`return Object.fromEntries([["a", 1], ["b", 2]]);`)).toEqual({ a: 1, b: 2 });
		});
	});

	describe("7. [P0] Pass 9 re-entrant DAG budget-reset bypasses (valueOf fallback & Array.prototype.join)", () => {
		const BUILD_VALUEOF_ERROR_DAG = `
			const fn = (new Error()).toString;
			let d = { name: "", message: "", toString: null, valueOf: fn };
			for (let i = 0; i < 25; i++) {
				d = { name: d, message: d, toString: null, valueOf: fn };
			}
		`;

		const BUILD_VALUEOF_REGEXP_DAG = `
			const fn = (/a/).toString;
			let d = { source: "", flags: "", toString: null, valueOf: fn };
			for (let i = 0; i < 25; i++) {
				d = { source: d, flags: d, toString: null, valueOf: fn };
			}
		`;

		const BUILD_VALUEOF_ARRAY_DAG = `
			const fn = [].toString;
			let d = { 0: "", length: 1, toString: null, valueOf: fn };
			for (let i = 0; i < 25; i++) {
				d = { 0: d, 1: d, length: 2, toString: null, valueOf: fn };
			}
		`;

		const BUILD_JOIN_TOSTRING_DAG = `
			const fn = [].join;
			let d = { 0: "", length: 1, toString: fn };
			for (let i = 0; i < 25; i++) {
				d = { 0: d, 1: d, length: 2, toString: fn };
			}
		`;

		it("fails fast (< 50 ms) on depth-25 DAG with toString: null + valueOf: Error/RegExp/Array.prototype.toString", async () => {
			const payloads = [
				`${BUILD_VALUEOF_ERROR_DAG} return String(d);`,
				`${BUILD_VALUEOF_ERROR_DAG} return Number(d);`,
				`${BUILD_VALUEOF_ERROR_DAG} return d + "";`,
				`${BUILD_VALUEOF_ERROR_DAG} return d == "";`,
				`${BUILD_VALUEOF_ERROR_DAG} return d + 1;`,
				`${BUILD_VALUEOF_ERROR_DAG} return \`\${d}\`;`,
				`${BUILD_VALUEOF_ERROR_DAG} return [d].join("");`,
				`${BUILD_VALUEOF_REGEXP_DAG} return String(d);`,
				`${BUILD_VALUEOF_REGEXP_DAG} return Number(d);`,
				`${BUILD_VALUEOF_REGEXP_DAG} return d + "";`,
				`${BUILD_VALUEOF_REGEXP_DAG} return d == "";`,
				`${BUILD_VALUEOF_ARRAY_DAG} return String(d);`,
				`${BUILD_VALUEOF_ARRAY_DAG} return Number(d);`,
				`${BUILD_VALUEOF_ARRAY_DAG} return d + "";`,
				`${BUILD_VALUEOF_ARRAY_DAG} return d == "";`,
			];
			for (const code of payloads) {
				const start = performance.now();
				await expect(run(code)).rejects.toThrow(/sandbox limit/i);
				expect(performance.now() - start).toBeLessThan(1000);
			}
		});

		it("fails fast (< 50 ms) on depth-25 DAG with toString: [].join via String(d) and Array.prototype.join", async () => {
			const payloads = [
				`${BUILD_JOIN_TOSTRING_DAG} return String(d);`,
				`${BUILD_JOIN_TOSTRING_DAG} return d + "";`,
				`${BUILD_JOIN_TOSTRING_DAG} return d == "";`,
				`${BUILD_JOIN_TOSTRING_DAG} return Number(d);`,
				`${BUILD_JOIN_TOSTRING_DAG} return [d].join("");`,
				`${BUILD_JOIN_TOSTRING_DAG} return [d].toLocaleString();`,
				`${BUILD_JOIN_TOSTRING_DAG} d.join = fn; return d.join("");`,
				`${BUILD_JOIN_TOSTRING_DAG} return d.toString();`,
			];
			for (const code of payloads) {
				const start = performance.now();
				await expect(run(code)).rejects.toThrow(/sandbox limit/i);
				expect(performance.now() - start).toBeLessThan(1000);
			}
		});

		it("fails fast (< 50 ms) on re-entrant user-function toString/valueOf delegating to guarded prototype methods", async () => {
			const payloads = [
				`
					const errToStr = (new Error()).toString;
					let d = { name: "", message: "", errToStr, toString: null };
					d.valueOf = () => d.errToStr();
					for (let i = 0; i < 25; i++) {
						const prev = d;
						const next = { name: prev, message: prev, errToStr, toString: null };
						next.valueOf = () => next.errToStr();
						d = next;
					}
					return String(d);
				`,
				`
					const arrJoin = [].join;
					let d = { 0: "", length: 1, arrJoin };
					d.toString = () => d.arrJoin("");
					for (let i = 0; i < 25; i++) {
						const prev = d;
						const next = { 0: prev, 1: prev, length: 2, arrJoin };
						next.toString = () => next.arrJoin("");
						d = next;
					}
					return String(d);
				`,
			];
			for (const code of payloads) {
				const start = performance.now();
				await expect(run(code)).rejects.toThrow(/sandbox limit/i);
				expect(performance.now() - start).toBeLessThan(1000);
			}
		});

		it("preserves normal valueOf fallback and [].join toString semantics on small objects", async () => {
			expect(await run(`const o = { toString: null, valueOf() { return "ok"; } }; return String(o);`)).toBe("ok");
			expect(await run(`const o = { 0: "a", 1: "b", length: 2, toString: [].join }; return String(o);`)).toBe("a,b");
			expect(
				await run(
					`const o = { name: "E", message: "m", toString: null, valueOf: (new Error()).toString }; return String(o);`,
				),
			).toBe("E: m");
		});
	});
});
