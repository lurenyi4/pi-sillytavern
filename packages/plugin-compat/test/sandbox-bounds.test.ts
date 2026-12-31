import { describe, expect, it } from "vitest";
import { evaluateEjs } from "../src/prompt-template/ejs-engine.ts";
import {
	evaluateSafeProgram,
	MAX_SANDBOX_ARRAY_LENGTH,
	MAX_SANDBOX_STRING_LENGTH,
} from "../src/prompt-template/safe-interpreter.ts";

describe("SafeInterpreter sandbox memory DoS bounds", () => {
	it("enforces MAX_SANDBOX_STRING_LENGTH on +, +=, template literals, concat, repeat, padStart/padEnd, join, replaceAll, and JSON.stringify", async () => {
		expect(MAX_SANDBOX_STRING_LENGTH).toBe(1_000_000);

		// Exponential string doubling via binary `+`
		await expect(
			evaluateSafeProgram(
				`let s = "a";
				for (let i = 0; i < 25; i++) { s = s + s; }
				return s.length;`,
				{},
			),
		).rejects.toThrow(/sandbox limit/i);

		// Exponential string doubling via compound `+=`
		await expect(
			evaluateSafeProgram(
				`let s = "a";
				for (let i = 0; i < 25; i++) { s += s; }
				return s.length;`,
				{},
			),
		).rejects.toThrow(/sandbox limit/i);

		// Exponential string doubling via template literal
		await expect(
			evaluateSafeProgram(
				`let s = "a";
				for (let i = 0; i < 25; i++) { s = \`\${s}\${s}\`; }
				return s.length;`,
				{},
			),
		).rejects.toThrow(/sandbox limit/i);

		// String.prototype.concat doubling
		await expect(
			evaluateSafeProgram(
				`let s = "a";
				for (let i = 0; i < 25; i++) { s = s.concat(s); }
				return s.length;`,
				{},
			),
		).rejects.toThrow(/sandbox limit/i);

		// String.prototype.repeat, padStart, padEnd
		await expect(evaluateSafeProgram(`return "x".repeat(2_000_000);`, {})).rejects.toThrow(/sandbox limit/i);
		await expect(evaluateSafeProgram(`return "x".padStart(2_000_000, "0");`, {})).rejects.toThrow(/sandbox limit/i);
		await expect(evaluateSafeProgram(`return "x".padEnd(2_000_000, "0");`, {})).rejects.toThrow(/sandbox limit/i);

		// Array.prototype.join string amplification (both element-driven and separator-driven)
		await expect(evaluateSafeProgram(`return new Array(5000).fill("x".repeat(300)).join("");`, {})).rejects.toThrow(
			/sandbox limit/i,
		);
		await expect(evaluateSafeProgram(`return new Array(5000).join("x".repeat(300));`, {})).rejects.toThrow(
			/sandbox limit/i,
		);

		// String.prototype.replaceAll amplification
		await expect(evaluateSafeProgram(`return "a".repeat(5000).replaceAll("a", "b".repeat(300));`, {})).rejects.toThrow(
			/sandbox limit/i,
		);

		// JSON.stringify amplification
		await expect(
			evaluateSafeProgram(`const arr = new Array(5000).fill("x".repeat(300)); return JSON.stringify(arr);`, {}),
		).rejects.toThrow(/sandbox limit/i);

		// Sync callback fast-path also enforces string bounds
		await expect(
			evaluateSafeProgram(
				`return [1].map(() => {
					let s = "a";
					for (let i = 0; i < 25; i++) { s += s; }
					return s;
				});`,
				{},
			),
		).rejects.toThrow(/sandbox limit/i);
	});

	it("enforces MAX_SANDBOX_ARRAY_LENGTH on spread, concat, push/unshift/splice, fill, flat/flatMap, Array.from, and split", async () => {
		expect(MAX_SANDBOX_ARRAY_LENGTH).toBe(10_000);

		// Array spread doubling `[...a, ...a]`
		await expect(
			evaluateSafeProgram(
				`let a = [1];
				for (let i = 0; i < 16; i++) { a = [...a, ...a]; }
				return a.length;`,
				{},
			),
		).rejects.toThrow(/sandbox limit/i);

		// Spreading a large string into an array literal
		await expect(evaluateSafeProgram(`return [..."a".repeat(20000)].length;`, {})).rejects.toThrow(/sandbox limit/i);

		// Array.prototype.concat doubling
		await expect(
			evaluateSafeProgram(
				`let a = [1];
				for (let i = 0; i < 16; i++) { a = a.concat(a); }
				return a.length;`,
				{},
			),
		).rejects.toThrow(/sandbox limit/i);

		// Array.prototype.push / unshift / splice exceeding cap
		await expect(
			evaluateSafeProgram(
				`const a = new Array(6000).fill(1);
				a.push(...a);
				return a.length;`,
				{},
			),
		).rejects.toThrow(/sandbox limit/i);
		await expect(
			evaluateSafeProgram(
				`const a = new Array(6000).fill(1);
				a.unshift(...a);
				return a.length;`,
				{},
			),
		).rejects.toThrow(/sandbox limit/i);
		await expect(
			evaluateSafeProgram(
				`const a = new Array(6000).fill(1);
				a.splice(0, 0, ...a);
				return a.length;`,
				{},
			),
		).rejects.toThrow(/sandbox limit/i);

		// Array.prototype.fill on huge array-like object via detached method reference
		await expect(
			evaluateSafeProgram(`const obj = { length: 1_000_000, fill: [].fill }; return obj.fill(0);`, {}),
		).rejects.toThrow(/sandbox limit/i);

		// Array.prototype.flat and flatMap exceeding cap
		await expect(
			evaluateSafeProgram(`const chunk = new Array(200).fill(1); return new Array(100).fill(chunk).flat().length;`, {}),
		).rejects.toThrow(/sandbox limit/i);
		await expect(
			evaluateSafeProgram(
				`const chunk = new Array(200).fill(1); return new Array(100).fill(0).flatMap(() => chunk).length;`,
				{},
			),
		).rejects.toThrow(/sandbox limit/i);

		// Array.from oversized array-like and iterable
		await expect(evaluateSafeProgram(`return Array.from({ length: 50000 }).length;`, {})).rejects.toThrow(
			/sandbox limit/i,
		);
		await expect(evaluateSafeProgram(`return Array.from("a".repeat(20000)).length;`, {})).rejects.toThrow(
			/sandbox limit/i,
		);

		// String.prototype.split exceeding array cap
		await expect(evaluateSafeProgram(`return "a".repeat(20000).split("").length;`, {})).rejects.toThrow(
			/sandbox limit/i,
		);

		// Sync callback fast-path also enforces array spread bounds
		await expect(
			evaluateSafeProgram(
				`return [1].map(() => {
					let a = [1];
					for (let i = 0; i < 16; i++) { a = [...a, ...a]; }
					return a.length;
				});`,
				{},
			),
		).rejects.toThrow(/sandbox limit/i);
	});

	it("blocks Array.toString/toLocaleString/String(arr), replace/replaceAll RegExp & $' blowup, DAG JSON.stringify, pad Infinity, Array.toSpliced, and Object.assign(arr)", async () => {
		// Array.prototype.toString / toLocaleString / String(arr) / arr + "" / `${arr}` bypasses
		await expect(evaluateSafeProgram(`return new Array(5000).fill("x".repeat(300)).toString();`, {})).rejects.toThrow(
			/sandbox limit/i,
		);
		await expect(
			evaluateSafeProgram(`return new Array(5000).fill("x".repeat(300)).toLocaleString();`, {}),
		).rejects.toThrow(/sandbox limit/i);
		await expect(evaluateSafeProgram(`return String(new Array(5000).fill("x".repeat(300)));`, {})).rejects.toThrow(
			/sandbox limit/i,
		);
		await expect(evaluateSafeProgram(`return "" + new Array(5000).fill("x".repeat(300));`, {})).rejects.toThrow(
			/sandbox limit/i,
		);
		await expect(evaluateSafeProgram(`return new Array(5000).fill("x".repeat(300)) + 1;`, {})).rejects.toThrow(
			/sandbox limit/i,
		);
		await expect(
			evaluateSafeProgram(`const a = new Array(5000).fill("x".repeat(300)); return \`\${a}\`;`, {}),
		).rejects.toThrow(/sandbox limit/i);

		// Pre-check OOM in String.prototype.replace / replaceAll (RegExp and $' / $& / $` expansions)
		await expect(
			evaluateSafeProgram(`return "a".repeat(5000).replace(/a/g, "b".repeat(500_000));`, {}),
		).rejects.toThrow(/sandbox limit/i);
		await expect(evaluateSafeProgram(`return "a".repeat(100_000).replaceAll("a", "$'");`, {})).rejects.toThrow(
			/sandbox limit/i,
		);
		await expect(evaluateSafeProgram(`return "a".repeat(100_000).replace(/a/g, "$\`");`, {})).rejects.toThrow(
			/sandbox limit/i,
		);
		await expect(evaluateSafeProgram(`return "a".repeat(5000).replace(/(a)/g, "$1".repeat(500));`, {})).rejects.toThrow(
			/sandbox limit/i,
		);

		// DAG / exponential nested-array JSON.stringify must throw immediately without OOM
		await expect(
			evaluateSafeProgram(
				`let x = ["a"];
				for (let i = 0; i < 30; i++) { x = [x, x]; }
				return JSON.stringify(x);`,
				{},
			),
		).rejects.toThrow(/sandbox limit/i);

		// padStart / padEnd with Infinity
		await expect(evaluateSafeProgram(`return "x".padStart(Infinity, "0");`, {})).rejects.toThrow(/sandbox limit/i);
		await expect(evaluateSafeProgram(`return "x".padEnd(Infinity, "0");`, {})).rejects.toThrow(/sandbox limit/i);

		// Array.prototype.toSpliced exceeding MAX_SANDBOX_ARRAY_LENGTH
		if (typeof (Array.prototype as { toSpliced?: unknown }).toSpliced === "function") {
			await expect(
				evaluateSafeProgram(
					`const a = new Array(6000).fill(1);
					return a.toSpliced(0, 0, ...a).length;`,
					{},
				),
			).rejects.toThrow(/sandbox limit/i);
		}

		// Object.assign(arr, { length: ... }) and huge numeric index
		await expect(evaluateSafeProgram(`return Object.assign([], { length: 1_000_000 }).length;`, {})).rejects.toThrow(
			/sandbox limit/i,
		);
		await expect(evaluateSafeProgram(`return Object.assign([], { "50000": "x" }).length;`, {})).rejects.toThrow(
			/sandbox limit/i,
		);
	});

	it("blocks DAG array ToString coercions, URI expansion, detached Array.prototype methods, and valueOf() TOCTOU bypasses", async () => {
		const dagPrefix = `let x = ["a".repeat(1000)]; for (let i = 0; i < 14; i++) { x = [x, x]; }`;

		// Property-key, RegExp, URI, JSON.parse, Number/parseInt/parseFloat, unary/relational DAG coercions
		const dagSnippets = [
			`${dagPrefix} const o = {}; return o[x];`,
			`${dagPrefix} const o = {}; o[x] = 1; return o;`,
			`${dagPrefix} const o = {}; return delete o[x];`,
			`${dagPrefix} return ({ [x]: 1 });`,
			`${dagPrefix} return Object.fromEntries([[x, 1]]);`,
			`${dagPrefix} return Object.hasOwn({}, x);`,
			`${dagPrefix} return x in {};`,
			`${dagPrefix} return new RegExp(x);`,
			`${dagPrefix} return encodeURIComponent(x);`,
			`${dagPrefix} return decodeURIComponent(x);`,
			`${dagPrefix} return encodeURI(x);`,
			`${dagPrefix} return decodeURI(x);`,
			`${dagPrefix} return JSON.parse(x);`,
			`${dagPrefix} return Number(x);`,
			`${dagPrefix} return parseInt(x);`,
			`${dagPrefix} return parseFloat(x);`,
			`${dagPrefix} return +x;`,
			`${dagPrefix} return -x;`,
			`${dagPrefix} return ~x;`,
			`${dagPrefix} return x == "a";`,
			`${dagPrefix} return x < "a";`,
		];
		for (const code of dagSnippets) {
			await expect(evaluateSafeProgram(code, {})).rejects.toThrow(/sandbox limit/i);
		}

		// URI post-encoding length amplification
		await expect(evaluateSafeProgram(`return encodeURIComponent(" ".repeat(500_000));`, {})).rejects.toThrow(
			/sandbox limit/i,
		);
		await expect(evaluateSafeProgram(`return encodeURI(" ".repeat(500_000));`, {})).rejects.toThrow(/sandbox limit/i);

		// Detached Array.prototype methods on oversized array-like objects
		const detachedMethods = [
			"slice",
			"map",
			"filter",
			"toReversed",
			"toSorted",
			"with",
			"copyWithin",
			"reverse",
			"sort",
			"forEach",
			"reduce",
			"reduceRight",
			"every",
			"some",
			"find",
			"findIndex",
			"findLast",
			"findLastIndex",
			"includes",
			"indexOf",
			"lastIndexOf",
		];
		for (const method of detachedMethods) {
			if (typeof (Array.prototype as unknown as Record<string, unknown>)[method] !== "function") continue;
			const callExpr =
				method === "map" ||
				method === "filter" ||
				method === "forEach" ||
				method === "every" ||
				method === "some" ||
				method === "find" ||
				method === "findIndex" ||
				method === "findLast" ||
				method === "findLastIndex"
					? `o.${method}(() => true)`
					: method === "reduce" || method === "reduceRight"
						? `o.${method}((acc) => acc, 0)`
						: method === "with"
							? `o.with(0, 1)`
							: method === "copyWithin"
								? `o.copyWithin(0, 1)`
								: `o.${method}()`;
			await expect(
				evaluateSafeProgram(`const o = { length: 1_000_000, ${method}: [].${method} }; return ${callExpr};`, {}),
			).rejects.toThrow(/sandbox limit/i);
		}

		// valueOf() TOCTOU bypasses on splice, toSpliced, Object.assign(arr, { length }), arr.length = ..., and detached slice
		const spliceResult = await evaluateSafeProgram(
			`const a = new Array(6000).fill(1);
			let calls = 0;
			const tricky = { valueOf() { return calls++ === 0 ? 6000 : 0; } };
			a.splice(0, tricky, ...a);
			return a.length;`,
			{},
		);
		expect(spliceResult).toBe(6000);

		if (typeof (Array.prototype as { toSpliced?: unknown }).toSpliced === "function") {
			const toSplicedResult = await evaluateSafeProgram(
				`const a = new Array(6000).fill(1);
				let calls = 0;
				const tricky = { valueOf() { return calls++ === 0 ? 6000 : 0; } };
				return a.toSpliced(0, tricky, ...a).length;`,
				{},
			);
			expect(toSplicedResult).toBe(6000);
		}

		const assignResult = await evaluateSafeProgram(
			`let calls = 0;
			const tricky = { valueOf() { return calls++ === 0 ? 5 : 1_000_000; } };
			return Object.assign([], { length: tricky }).length;`,
			{},
		);
		expect(assignResult).toBe(5);

		const setLenResult = await evaluateSafeProgram(
			`const a = [];
			let calls = 0;
			const tricky = { valueOf() { return calls++ === 0 ? 5 : 1_000_000; } };
			a.length = tricky;
			return a.length;`,
			{},
		);
		expect(setLenResult).toBe(5);

		const detachedToctou = await evaluateSafeProgram(
			`let calls = 0;
			const tricky = { valueOf() { return calls++ === 0 ? 3 : 1_000_000; } };
			const o = { length: tricky, slice: [].slice };
			return o.slice().length;`,
			{},
		);
		expect(detachedToctou).toBe(3);
	});

	it("preserves normal bounded string and array operations", async () => {
		const res = await evaluateSafeProgram(
			`const base = ["a", "b", "c"];
			const combined = [...base, "d"].concat(["e"]);
			combined.push("f");
			const joined = combined.join("-");
			const padded = joined.padStart(15, "*");
			const msg = \`[\${padded}]\` + "!";
			const replaced = "foo123bar".replace(/(?<word>foo)(\\d+)/, "$<word>-$2-$$-$&");
			const json = JSON.stringify({ a: 1, b: [true, null, undefined, "hi"] }, null, 2);
			return { len: combined.length, msg, flat: [[1, 2], [3]].flat(), str: String([1, 2]), replaced, json };`,
			{},
		);
		expect(res).toEqual({
			len: 6,
			msg: "[****a-b-c-d-e-f]!",
			flat: [1, 2, 3],
			str: "1,2",
			replaced: "foo-123-$-foo123bar",
			json: JSON.stringify({ a: 1, b: [true, null, undefined, "hi"] }, null, 2),
		});
	});

	it("enforces MAX_PARSER_DEPTH on deeply chained unary and exponentiation expressions", async () => {
		const overflowCases = [
			{ label: "chained !", code: `return ${"!".repeat(1000)}true;` },
			{ label: "chained -", code: `return ${"-".repeat(1000)}1;` },
			{ label: "chained +", code: `return ${"+".repeat(1000)}1;` },
			{ label: "chained ~", code: `return ${"~".repeat(1000)}1;` },
			{ label: "chained typeof", code: `return ${"typeof ".repeat(1000)}1;` },
			{ label: "chained void", code: `return ${"void ".repeat(1000)}1;` },
			{ label: "chained await", code: `return ${"await ".repeat(1000)}1;` },
			{ label: "chained prefix ++", code: `let x = 0; return ${"++".repeat(300)}x;` },
			{ label: "chained **", code: `return ${"2 ** ".repeat(1000)}2;` },
		];

		for (const tc of overflowCases) {
			await expect(evaluateSafeProgram(tc.code, {}), tc.label).rejects.toThrow(
				/Script nesting depth exceeds maximum sandbox limit \(256\)/,
			);
		}

		// Normal chained unary and right-associative exponentiation remain functional
		const ok = await evaluateSafeProgram(
			`const a = !!true;
			const b = -(-5);
			const c = 2 ** 3 ** 2;
			return { a, b, c };`,
			{},
		);
		expect(ok).toEqual({ a: true, b: 5, c: 512 });
	});

	it("bounds left-associative chains (12,000 ops) in Parser and Evaluator without V8 stack overflow", async () => {
		const chainCases = [
			{ label: "async additive +", code: `return ${"1+".repeat(12000)}1;` },
			{ label: "sync additive + in map", code: `return [1].map(() => ${"1+".repeat(12000)}1);` },
			{ label: "member .a chain", code: `const o = {}; o.a = o; return o${".a".repeat(12000)};` },
			{ label: "optional member ?.a chain", code: `const o = {}; o.a = o; return o${"?.a".repeat(12000)};` },
			{ label: "computed member [0] chain", code: `const o = []; o[0] = o; return o${"[0]".repeat(12000)};` },
			{ label: "logical || chain", code: `return ${"0||".repeat(12000)}1;` },
			{ label: "logical && chain", code: `return ${"1&&".repeat(12000)}1;` },
			{ label: "nullish ?? chain", code: `return ${"null??".repeat(12000)}1;` },
			{ label: "call () chain", code: `const f = () => f; return f${"()".repeat(12000)};` },
			{ label: "new member chain", code: `const o = {}; o.a = o; return new o${".a".repeat(12000)}();` },
			{ label: "multiplicative * chain", code: `return ${"1*".repeat(1000)}1;` },
			{ label: "bitwise | chain", code: `return ${"1|".repeat(1000)}1;` },
			{ label: "bitwise ^ chain", code: `return ${"1^".repeat(1000)}1;` },
			{ label: "bitwise & chain", code: `return ${"1&".repeat(1000)}1;` },
			{ label: "equality === chain", code: `return ${"1===".repeat(1000)}1;` },
			{ label: "relational < chain", code: `return ${"1<".repeat(1000)}2;` },
			{ label: "shift << chain", code: `return ${"1<<".repeat(1000)}0;` },
		];

		for (const tc of chainCases) {
			await expect(evaluateSafeProgram(tc.code, {}), tc.label).rejects.toThrow(
				/Script nesting depth exceeds maximum sandbox limit \(256\)/,
			);
		}

		// Evaluator enforces explicit maxEvalDepth independently of Parser in both async and sync paths
		await expect(
			evaluateSafeProgram(`return ${"1+".repeat(40)}1;`, {}, { maxEvalDepth: 20 }),
			"async Evaluator maxEvalDepth",
		).rejects.toThrow(/Maximum evaluation depth exceeded \(20\)/);

		await expect(
			evaluateSafeProgram(`return [1].map(() => ${"1+".repeat(40)}1);`, {}, { maxEvalDepth: 20 }),
			"sync Evaluator maxEvalDepth",
		).rejects.toThrow(/Maximum evaluation depth exceeded \(20\)/);

		// Deep _.cloneDeep / _.merge nesting is bounded without V8 stack overflow
		const { cloneDeep, merge } = await import("../src/prompt-template/lodash-lite.ts");
		let deepObj: Record<string, unknown> = { leaf: 1 };
		for (let i = 0; i < 600; i++) {
			deepObj = { next: deepObj };
		}
		expect(() => cloneDeep(deepObj)).toThrow(/_\.cloneDeep nesting depth exceeds maximum sandbox limit \(512\)/);
		expect(() => merge({}, deepObj)).toThrow(/_\.cloneDeep nesting depth exceeds maximum sandbox limit \(512\)/);

		// Legitimate moderate chains (e.g. 50 ops) remain fully functional
		const moderate = await evaluateSafeProgram(
			`const sum = ${"1+".repeat(50)}1;
			const o = {}; o.a = o;
			const mem = o${".a".repeat(50)} === o;
			const logic = ${"0||".repeat(50)}42;
			const f = () => f;
			const calls = f${"()".repeat(50)} === f;
			const syncSum = [1].map(() => ${"1+".repeat(50)}1)[0];
			return { sum, mem, logic, calls, syncSum };`,
			{},
		);
		expect(moderate).toEqual({ sum: 51, mem: true, logic: 42, calls: true, syncSum: 51 });
	});

	it("bounds 4,000-deep nested array, Error, and RegExp coercions without V8 stack overflow or host path leaks", async () => {
		const coercionCases = [
			{
				label: "4000-deep String(a)",
				code: `let a = [1]; for (let i = 0; i < 4000; i++) a = [a]; return String(a);`,
			},
			{
				label: "4000-deep a.join(',')",
				code: `let a = [1]; for (let i = 0; i < 4000; i++) a = [a]; return a.join(",");`,
			},
			{
				label: "4000-deep a.toLocaleString()",
				code: `let a = [1]; for (let i = 0; i < 4000; i++) a = [a]; return a.toLocaleString();`,
			},
			{
				label: "4000-deep a + 1",
				code: `let a = [1]; for (let i = 0; i < 4000; i++) a = [a]; return a + 1;`,
			},
			{
				label: "4000-deep a == 1",
				code: `let a = [1]; for (let i = 0; i < 4000; i++) a = [a]; return a == 1;`,
			},
			{
				label: "4000-deep a < 1",
				code: `let a = [1]; for (let i = 0; i < 4000; i++) a = [a]; return a < 1;`,
			},
			{
				label: "4000-deep Error-like toString chain",
				code: `let e = new Error("leaf"); for (let i = 0; i < 4000; i++) e = { name: "E", message: e, toString: e.toString }; return String(e);`,
			},
			{
				label: "4000-deep RegExp-like toString chain",
				code: `let r = /a/; for (let i = 0; i < 4000; i++) r = { source: r, flags: "", toString: r.toString }; return String(r);`,
			},
		];

		for (const tc of coercionCases) {
			let caught: unknown;
			try {
				await evaluateSafeProgram(tc.code, {});
			} catch (err) {
				caught = err;
			}
			expect(caught, tc.label).toBeInstanceOf(RangeError);
			expect((caught as Error).message, tc.label).toMatch(/nesting depth exceeds maximum sandbox limit \(256\)/);
			expect((caught as Error).stack ?? "", tc.label).not.toMatch(/sandbox-coercion\.ts|safe-interpreter\.ts/);
		}

		// Moderate nesting (e.g. 40 levels) remains functional
		const moderate = await evaluateSafeProgram(
			`let a = [42]; for (let i = 0; i < 40; i++) a = [a];
			let e = new Error("ok"); for (let i = 0; i < 10; i++) e = { name: "E", message: e, toString: e.toString };
			return { arr: String(a), err: String(e) };`,
			{},
		);
		expect(moderate).toEqual({
			arr: "42",
			err: `${"E: ".repeat(10)}Error: ok`,
		});
	});

	it("pre-scans JSON.parse nesting depth before V8 reviver internalization without falsely rejecting string brackets", async () => {
		const deepCases = [
			{
				label: "4000-deep array with reviver",
				code: `const s = "[".repeat(4000) + "1" + "]".repeat(4000); return JSON.parse(s, (k, v) => v);`,
			},
			{
				label: "4000-deep object with reviver",
				code: `const s = '{"a":'.repeat(4000) + "1" + "}".repeat(4000); return JSON.parse(s, (k, v) => v);`,
			},
			{
				label: "4000-deep array without reviver",
				code: `const s = "[".repeat(4000) + "1" + "]".repeat(4000); return JSON.parse(s);`,
			},
		];

		for (const tc of deepCases) {
			let caught: unknown;
			try {
				await evaluateSafeProgram(tc.code, {});
			} catch (err) {
				caught = err;
			}
			expect(caught, tc.label).toBeInstanceOf(RangeError);
			expect((caught as Error).message, tc.label).toMatch(/JSON\.parse nesting depth exceeds sandbox limit \(512\)/);
			expect((caught as Error).stack ?? "", tc.label).not.toMatch(/sandbox-json\.ts|Maximum call stack/);
		}

		// Strings containing `[` / `{` and escaped quotes/backslashes must NOT be falsely rejected
		const ok = await evaluateSafeProgram(
			`const s1 = JSON.parse('"' + '['.repeat(1000) + '"', (k, v) => v);
			const s2 = JSON.parse('{"x":"\\\\\\"\\\\\\\\' + '{'.repeat(1000) + '"}', (k, v) => v);
			const nested = JSON.parse("[".repeat(50) + "7" + "]".repeat(50), (k, v) => (v === 7 ? 8 : v));
			let leaf = nested;
			for (let i = 0; i < 50; i++) leaf = leaf[0];
			return { len1: s1.length, len2: s2.x.length, leaf };`,
			{},
		);
		expect(ok).toEqual({ len1: 1000, len2: 1002, leaf: 8 });
	});

	it("bounds 4,000-deep lazy iterator helper chains (.drop, .take, .map, .filter, .flatMap, .return) with sanitized RangeError", async () => {
		const chainCases = [
			{
				label: "4000-deep .drop(0).next()",
				code: `let it = [1].values(); for (let i = 0; i < 4000; i++) it = it.drop(0); return it.next();`,
			},
			{
				label: "4000-deep .drop(0).toArray()",
				code: `let it = [1].values(); for (let i = 0; i < 4000; i++) it = it.drop(0); return it.toArray();`,
			},
			{
				label: "4000-deep .take(1).next()",
				code: `let it = [1].values(); for (let i = 0; i < 4000; i++) it = it.take(1); return it.next();`,
			},
			{
				label: "4000-deep .map(x => x).next()",
				code: `let it = [1].values(); for (let i = 0; i < 4000; i++) it = it.map((x) => x); return it.next();`,
			},
			{
				label: "4000-deep .filter(() => true).next()",
				code: `let it = [1].values(); for (let i = 0; i < 4000; i++) it = it.filter(() => true); return it.next();`,
			},
			{
				label: "4000-deep .flatMap(x => [x]).next()",
				code: `let it = [1].values(); for (let i = 0; i < 4000; i++) it = it.flatMap((x) => [x]); return it.next();`,
			},
			{
				label: "4000-deep .drop(0).return()",
				code: `let it = [1].values(); for (let i = 0; i < 4000; i++) it = it.drop(0); return it.return();`,
			},
			{
				label: "4000-deep detached wrapper-object { next, return, drop }.drop(0)",
				code: `const drop = [1].values().drop; let it = [1].values(); for (let i = 0; i < 4000; i++) it = { next: it.next, return: it.return, drop }.drop(0); return it.next();`,
			},
			{
				label: "runtime nested flatMap inner helper chain exceeding 256",
				code: `let it = [1].values();
				it = it.flatMap((x) => {
					let inner = [x].values();
					for (let j = 0; j < 170; j++) inner = inner.drop(0);
					return inner;
				});
				for (let i = 0; i < 100; i++) it = it.drop(0);
				return it.next();`,
			},
		];

		for (const tc of chainCases) {
			let caught: unknown;
			try {
				await evaluateSafeProgram(tc.code, {});
			} catch (err) {
				caught = err;
			}
			expect(caught, tc.label).toBeInstanceOf(RangeError);
			expect((caught as Error).message, tc.label).toMatch(/nesting depth exceeds maximum sandbox limit \(256\)/);
			expect((caught as Error).stack ?? "", tc.label).not.toMatch(
				/sandbox-iterator-guards\.ts|safe-interpreter\.ts|Maximum call stack/,
			);
		}

		// Normal chains (depth <= 16) still work cleanly
		const normal = await evaluateSafeProgram(
			`let it = [1, 2, 3, 4, 5].values();
			for (let i = 0; i < 4; i++) it = it.drop(0).take(5).map((x) => x + 1).filter((x) => x > 0);
			const arr = it.flatMap((x) => [x]).toArray();
			const closed = [1, 2, 3].values().drop(1).take(2).map((x) => x * 10).return();
			return { arr, closed };`,
			{},
		);
		expect(normal).toEqual({
			arr: [5, 6, 7, 8, 9],
			closed: { value: undefined, done: true },
		});
	});

	it("deduplicates mutable-scope Proxy wrappers in EJS templates to prevent native Proxy stack overflow", async () => {
		const res = await evaluateEjs(
			`<%
				setvar("box", { count: 1 });
				let x = getvar("box");
				for (let i = 0; i < 2500; i++) {
					x.self = x;
					x = x.self;
				}
				x.count = 42;
			%><%= getvar("box.count") %>`,
		);
		expect(res.output).toBe("42");
	});
});
