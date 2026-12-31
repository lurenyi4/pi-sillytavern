import { describe, expect, it } from "vitest";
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
});
