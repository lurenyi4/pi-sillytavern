/**
 * Prototype method guards for `String.prototype` and `Array.prototype`
 * in the pure-TypeScript prompt-template sandbox interpreter.
 *
 * Ensures every own function on `String.prototype` and `Array.prototype`
 * (excluding `constructor`) enforces bounded receiver coercion, argument
 * coercion (preventing DAG-array native ToString/ToNumber OOM), and output
 * length limits.
 */

import {
	assertSafeArrayLength,
	assertSafeRegExpArg,
	assertSafeStringLength,
	boundedIterableToArray,
	isConcatSpreadable,
	MAX_SANDBOX_ARRAY_LENGTH,
	MAX_SANDBOX_STRING_LENGTH,
	STRING_COERCION_OPTIONS,
	safeCoerceArrayOperand,
	safeToNumber,
	safeToString,
	sanitizeArrayLikeLength,
	sanitizeLocaleArgs,
	sanitizeSandboxError,
} from "./sandbox-bounds.ts";
import { boundedArrayJoinWithBudget, withCoercionBudget } from "./sandbox-coercion.ts";
import { createBoundedArrayIterator, createBoundedIterator } from "./sandbox-iterator-guards.ts";
import { boundedStringReplace } from "./sandbox-string-replace.ts";

type AnyFn = (...args: unknown[]) => unknown;
export const ARRAY_TO_SPLICED: AnyFn | undefined = (Array.prototype as { toSpliced?: AnyFn }).toSpliced;
export const ARRAY_TO_SORTED: AnyFn | undefined = (Array.prototype as { toSorted?: AnyFn }).toSorted;
export const ARRAY_WITH: AnyFn | undefined = (Array.prototype as { with?: AnyFn }).with;

export const STRING_PROTOTYPE_FUNCTIONS: ReadonlySet<AnyFn> = new Set([
	...Object.getOwnPropertyNames(String.prototype)
		.filter((name) => name !== "constructor")
		.map((name) => (String.prototype as unknown as Record<string, unknown>)[name])
		.filter((val): val is AnyFn => typeof val === "function"),
	String.prototype[Symbol.iterator] as unknown as AnyFn,
]);

export const ARRAY_PROTOTYPE_FUNCTIONS: ReadonlySet<AnyFn> = new Set(
	Object.getOwnPropertyNames(Array.prototype)
		.filter((name) => name !== "constructor")
		.map((name) => (Array.prototype as unknown as Record<string, unknown>)[name])
		.filter((val): val is AnyFn => typeof val === "function"),
);

const MAX_FLAT_RECURSION_DEPTH = 512;

function consumeFlatNode(budget: { nodes: number }): void {
	budget.nodes++;
	if (budget.nodes > MAX_SANDBOX_ARRAY_LENGTH) {
		throw sanitizeSandboxError(
			new RangeError(`Array.flat exceeds maximum sandbox limit (${MAX_SANDBOX_ARRAY_LENGTH} nodes)`),
		);
	}
}

function boundedFlatInto(
	source: unknown[],
	depth: number,
	out: unknown[],
	budget: { nodes: number },
	active: Set<unknown[]>,
	recursionDepth: number,
): void {
	assertSafeArrayLength(source.length, "Array.flat");
	if (recursionDepth > 0 || source.length === 0) {
		consumeFlatNode(budget);
	}
	if (active.has(source) && depth > 0) {
		throw sanitizeSandboxError(new RangeError("Array.flat circular reference exceeds sandbox limit"));
	}
	if (recursionDepth > MAX_FLAT_RECURSION_DEPTH) {
		throw sanitizeSandboxError(
			new RangeError(`Array.flat nesting depth exceeds sandbox limit (${MAX_FLAT_RECURSION_DEPTH})`),
		);
	}
	active.add(source);
	try {
		for (let i = 0; i < source.length; i++) {
			consumeFlatNode(budget);
			if (!(i in source)) continue;
			const item = source[i];
			if (depth > 0 && Array.isArray(item)) {
				boundedFlatInto(item, depth - 1, out, budget, active, recursionDepth + 1);
			} else {
				if (out.length >= MAX_SANDBOX_ARRAY_LENGTH) {
					assertSafeArrayLength(out.length + 1, "Array.flat");
				}
				out.push(item);
			}
		}
	} finally {
		active.delete(source);
	}
}

function coerceNumericArgPositions(args: unknown[], positions: readonly number[], context: string): unknown[] {
	const coerced = [...args];
	for (const idx of positions) {
		if (idx < coerced.length && coerced[idx] !== undefined) {
			coerced[idx] = safeToNumber(coerced[idx], context);
		}
	}
	return coerced;
}

export function guardStringPrototypeCall(
	calleeFn: unknown,
	callThis: unknown,
	effectiveArgs: unknown[],
	assertSafeRegexFn: (pattern: string) => void,
): { handled: boolean; result?: unknown } {
	if (!STRING_PROTOTYPE_FUNCTIONS.has(calleeFn as (...args: unknown[]) => unknown)) {
		return { handled: false };
	}

	if (callThis === null || callThis === undefined) {
		throw sanitizeSandboxError(new TypeError("String.prototype method called on null or undefined"));
	}
	// Coerce receiver once to primitive string (closes detached/generic TOCTOU & DAG bypasses)
	const strThis = typeof callThis === "string" ? callThis : safeToString(callThis, "String receiver");
	assertSafeStringLength(strThis.length, "String receiver");

	if (calleeFn === String.prototype[Symbol.iterator]) {
		const rawIter = String.prototype[Symbol.iterator].call(strThis);
		return { handled: true, result: createBoundedIterator(rawIter, "String[Symbol.iterator]") };
	}

	if (calleeFn === String.prototype.repeat) {
		const count = safeToNumber(effectiveArgs[0], "String.repeat");
		if (
			count === Number.POSITIVE_INFINITY ||
			(Number.isFinite(count) && count > 0 && strThis.length * count > MAX_SANDBOX_STRING_LENGTH)
		) {
			throw sanitizeSandboxError(
				new RangeError(`String.repeat result exceeds sandbox limit (${MAX_SANDBOX_STRING_LENGTH} chars)`),
			);
		}
		return { handled: true, result: strThis.repeat(count) };
	}

	if (calleeFn === String.prototype.padStart || calleeFn === String.prototype.padEnd) {
		const targetLen = safeToNumber(effectiveArgs[0], "String.pad");
		if (targetLen === Number.POSITIVE_INFINITY || targetLen > MAX_SANDBOX_STRING_LENGTH) {
			throw sanitizeSandboxError(
				new RangeError(`String pad length exceeds sandbox limit (${MAX_SANDBOX_STRING_LENGTH} chars)`),
			);
		}
		const padStr = effectiveArgs[1] === undefined ? undefined : safeToString(effectiveArgs[1], "String.pad");
		const result =
			calleeFn === String.prototype.padStart ? strThis.padStart(targetLen, padStr) : strThis.padEnd(targetLen, padStr);
		assertSafeStringLength(result.length, "String.pad");
		return { handled: true, result };
	}

	if (calleeFn === String.prototype.concat) {
		let totalLen = strThis.length;
		const parts: string[] = new Array(effectiveArgs.length);
		for (let i = 0; i < effectiveArgs.length; i++) {
			const s = safeToString(effectiveArgs[i], "String.concat");
			totalLen += s.length;
			assertSafeStringLength(totalLen, "String.concat");
			parts[i] = s;
		}
		return { handled: true, result: strThis.concat(...parts) };
	}

	if (
		calleeFn === String.prototype.match ||
		calleeFn === String.prototype.matchAll ||
		calleeFn === String.prototype.search
	) {
		const ctx =
			calleeFn === String.prototype.match
				? "String.match"
				: calleeFn === String.prototype.matchAll
					? "String.matchAll"
					: "String.search";
		if (effectiveArgs.length > 0 && effectiveArgs[0] !== undefined) {
			if (effectiveArgs[0] instanceof RegExp) {
				assertSafeRegExpArg(effectiveArgs[0], ctx);
			} else {
				const coercedPattern = safeToString(effectiveArgs[0], "String.match pattern");
				try {
					assertSafeRegexFn(coercedPattern);
				} catch (err) {
					throw sanitizeSandboxError(err instanceof Error ? err : new Error(String(err)));
				}
				effectiveArgs[0] = coercedPattern;
			}
		}
		const res = (calleeFn as (...a: unknown[]) => unknown).apply(strThis, effectiveArgs);
		if (calleeFn === String.prototype.matchAll && res !== null && typeof res === "object") {
			return { handled: true, result: createBoundedIterator(res as Iterator<unknown>, "String.matchAll") };
		}
		if (Array.isArray(res)) {
			assertSafeArrayLength(res.length, "String.match");
		}
		return { handled: true, result: res };
	}

	if (calleeFn === String.prototype.replace || calleeFn === String.prototype.replaceAll) {
		const result = boundedStringReplace(
			strThis,
			effectiveArgs[0],
			effectiveArgs[1],
			calleeFn === String.prototype.replaceAll,
			{
				maxLength: MAX_SANDBOX_STRING_LENGTH,
				sanitizeError: sanitizeSandboxError,
				coerceToString: safeToString,
				coerceToNumber: safeToNumber,
			},
		);
		return { handled: true, result };
	}

	if (calleeFn === String.prototype.split) {
		if (effectiveArgs.length > 1 && effectiveArgs[1] !== undefined) {
			effectiveArgs[1] = safeToNumber(effectiveArgs[1], "String.split limit");
		}
		if (effectiveArgs.length > 0 && effectiveArgs[0] !== undefined) {
			if (effectiveArgs[0] instanceof RegExp) {
				assertSafeRegExpArg(effectiveArgs[0], "String.split");
			} else if (typeof effectiveArgs[0] !== "string") {
				effectiveArgs[0] = safeToString(effectiveArgs[0], "String.split separator");
			}
		}
		const splitResult = (calleeFn as (...a: unknown[]) => unknown[]).apply(strThis, effectiveArgs);
		assertSafeArrayLength(splitResult.length, "String.split");
		return { handled: true, result: splitResult };
	}

	if (calleeFn === String.prototype.toLocaleLowerCase || calleeFn === String.prototype.toLocaleUpperCase) {
		const ctx =
			calleeFn === String.prototype.toLocaleLowerCase ? "String.toLocaleLowerCase" : "String.toLocaleUpperCase";
		const safeLocaleArgs = sanitizeLocaleArgs(effectiveArgs.slice(0, 1), ctx);
		const res = (calleeFn as (...a: unknown[]) => string).apply(strThis, safeLocaleArgs);
		assertSafeStringLength(res.length, ctx);
		return { handled: true, result: res };
	}

	if (calleeFn === String.prototype.localeCompare) {
		const compareStr = safeToString(effectiveArgs[0], "String.localeCompare");
		const safeLocaleArgs = sanitizeLocaleArgs(effectiveArgs.slice(1), "String.localeCompare");
		const res = strThis.localeCompare(
			compareStr,
			...(safeLocaleArgs as [Intl.LocalesArgument?, Intl.CollatorOptions?]),
		);
		return { handled: true, result: res };
	}

	// Fallthrough for all other String.prototype methods (toLowerCase, toUpperCase, trim, indexOf,
	// includes, slice, substring, startsWith, endsWith, charAt, at, normalize, etc.)
	const coercedArgs = effectiveArgs.map((arg) => safeCoerceArrayOperand(arg, "String method argument"));
	const res = (calleeFn as (...a: unknown[]) => unknown).apply(strThis, coercedArgs);
	if (typeof res === "string") {
		assertSafeStringLength(res.length, "String method");
	}
	return { handled: true, result: res };
}

export function guardArrayPrototypeCall(
	calleeFn: unknown,
	callThis: unknown,
	effectiveArgs: unknown[],
): { handled: boolean; result?: unknown } {
	if (!ARRAY_PROTOTYPE_FUNCTIONS.has(calleeFn as (...args: unknown[]) => unknown)) {
		return { handled: false };
	}

	if (callThis === null || callThis === undefined) {
		throw sanitizeSandboxError(new TypeError("Array.prototype method called on null or undefined"));
	}

	const len = sanitizeArrayLikeLength(callThis, "Array receiver");

	if (
		calleeFn === Array.prototype.join ||
		calleeFn === Array.prototype.toString ||
		calleeFn === Array.prototype.toLocaleString
	) {
		const isLocale = calleeFn === Array.prototype.toLocaleString;
		const ctx = isLocale
			? "Array.toLocaleString"
			: calleeFn === Array.prototype.toString
				? "Array.toString"
				: "Array.join";
		return {
			handled: true,
			result: withCoercionBudget((state) => {
				const sep =
					calleeFn === Array.prototype.join && effectiveArgs[0] !== undefined
						? safeToString(effectiveArgs[0], "Array.join")
						: ",";
				const safeLocaleArgs = isLocale ? sanitizeLocaleArgs(effectiveArgs, ctx) : [];
				return boundedArrayJoinWithBudget(
					callThis,
					sep,
					ctx,
					state.budget,
					state.visited,
					isLocale,
					safeLocaleArgs,
					STRING_COERCION_OPTIONS,
				);
			}),
		};
	}

	if (calleeFn === Array.prototype.concat) {
		for (let i = 0; i < effectiveArgs.length; i++) {
			const arg = effectiveArgs[i];
			if (isConcatSpreadable(arg)) {
				sanitizeArrayLikeLength(arg, "Array.concat");
			}
		}
		const postReceiverLen = sanitizeArrayLikeLength(callThis, "Array.concat");
		let totalLen = isConcatSpreadable(callThis) ? postReceiverLen : 1;
		assertSafeArrayLength(totalLen, "Array.concat");
		for (let i = 0; i < effectiveArgs.length; i++) {
			const arg = effectiveArgs[i];
			totalLen += isConcatSpreadable(arg) ? sanitizeArrayLikeLength(arg, "Array.concat") : 1;
			assertSafeArrayLength(totalLen, "Array.concat");
		}
		return { handled: true, result: Array.prototype.concat.apply(callThis as unknown[], effectiveArgs) };
	}

	if (calleeFn === Array.prototype.fill) {
		const coerced = coerceNumericArgPositions(effectiveArgs, [1, 2], "Array.fill");
		sanitizeArrayLikeLength(callThis, "Array.fill");
		return { handled: true, result: Array.prototype.fill.apply(callThis as unknown[], coerced as [unknown]) };
	}

	if (calleeFn === Array.prototype.push || calleeFn === Array.prototype.unshift) {
		assertSafeArrayLength(
			len + effectiveArgs.length,
			calleeFn === Array.prototype.push ? "Array.push" : "Array.unshift",
		);
		return { handled: true, result: (calleeFn as (...a: unknown[]) => unknown).apply(callThis, effectiveArgs) };
	}

	if (calleeFn === Array.prototype.splice || (ARRAY_TO_SPLICED && calleeFn === ARRAY_TO_SPLICED)) {
		const isToSpliced = ARRAY_TO_SPLICED !== undefined && calleeFn === ARRAY_TO_SPLICED;
		const ctx = isToSpliced ? "Array.toSpliced" : "Array.splice";
		if (effectiveArgs.length === 0) {
			return {
				handled: true,
				result: (calleeFn as (...a: unknown[]) => unknown).apply(callThis, []),
			};
		}
		const rawStart = safeToNumber(effectiveArgs[0], ctx);
		const rawDeleteCount = effectiveArgs.length >= 2 ? safeToNumber(effectiveArgs[1], ctx) : undefined;
		const postLen = sanitizeArrayLikeLength(callThis, ctx);
		const start = Number.isNaN(rawStart)
			? 0
			: rawStart < 0
				? Math.max(postLen + Math.trunc(rawStart), 0)
				: Math.min(Math.trunc(rawStart), postLen);
		if (effectiveArgs.length === 1) {
			return {
				handled: true,
				result: (calleeFn as (...a: unknown[]) => unknown).apply(callThis, [start]),
			};
		}
		const deleteCount = Math.min(Math.max(Math.trunc(rawDeleteCount || 0), 0), postLen - start);
		const insertCount = Math.max(0, effectiveArgs.length - 2);
		assertSafeArrayLength(postLen - deleteCount + insertCount, ctx);
		const coercedArgs = [start, deleteCount, ...effectiveArgs.slice(2)];
		return {
			handled: true,
			result: (calleeFn as (...a: unknown[]) => unknown).apply(callThis, coercedArgs),
		};
	}

	if (calleeFn === Array.prototype.flat) {
		const rawDepth = effectiveArgs[0] === undefined ? 1 : safeToNumber(effectiveArgs[0], "Array.flat");
		const depth = Number.isNaN(rawDepth) ? 0 : Math.max(rawDepth, 0);
		const src = Array.isArray(callThis) ? callThis : boundedIterableToArray(callThis, "Array.flat");
		const out: unknown[] = [];
		boundedFlatInto(src, depth, out, { nodes: 0 }, new Set(), 0);
		return { handled: true, result: out };
	}

	if (calleeFn === Array.prototype.flatMap) {
		const callback = effectiveArgs[0];
		if (typeof callback !== "function") {
			throw sanitizeSandboxError(new TypeError("Array.flatMap callback is not a function"));
		}
		const thisArg = effectiveArgs[1];
		const src = Array.isArray(callThis) ? callThis : boundedIterableToArray(callThis, "Array.flatMap");
		const out: unknown[] = [];
		for (let i = 0; i < src.length; i++) {
			if (!(i in src)) continue;
			const mapped = (callback as (v: unknown, idx: number, arr: unknown[]) => unknown).call(thisArg, src[i], i, src);
			if (Array.isArray(mapped)) {
				assertSafeArrayLength(out.length + mapped.length, "Array.flatMap");
				for (let j = 0; j < mapped.length; j++) {
					out.push(mapped[j]);
				}
			} else {
				assertSafeArrayLength(out.length + 1, "Array.flatMap");
				out.push(mapped);
			}
		}
		return { handled: true, result: out };
	}

	if (calleeFn === Array.prototype.sort || (ARRAY_TO_SORTED && calleeFn === ARRAY_TO_SORTED)) {
		const ctx = ARRAY_TO_SORTED && calleeFn === ARRAY_TO_SORTED ? "Array.toSorted" : "Array.sort";
		const compareArg = effectiveArgs[0];
		if (compareArg === undefined) {
			const boundedDefaultComparator = (a: unknown, b: unknown): number => {
				const sa = safeToString(a, ctx);
				const sb = safeToString(b, ctx);
				if (sa < sb) return -1;
				if (sa > sb) return 1;
				return 0;
			};
			return {
				handled: true,
				result: (calleeFn as (...a: unknown[]) => unknown).call(callThis, boundedDefaultComparator),
			};
		}
		if (typeof compareArg === "function") {
			const boundedCustomComparator = (a: unknown, b: unknown): number =>
				safeToNumber((compareArg as (x: unknown, y: unknown) => unknown)(a, b), ctx);
			return {
				handled: true,
				result: (calleeFn as (...a: unknown[]) => unknown).call(callThis, boundedCustomComparator),
			};
		}
		return {
			handled: true,
			result: (calleeFn as (...a: unknown[]) => unknown).apply(callThis, effectiveArgs),
		};
	}

	if (calleeFn === Array.prototype.slice) {
		const coerced = coerceNumericArgPositions(effectiveArgs, [0, 1], "Array.slice");
		sanitizeArrayLikeLength(callThis, "Array.slice");
		return { handled: true, result: Array.prototype.slice.apply(callThis as unknown[], coerced as [number?, number?]) };
	}

	if (calleeFn === Array.prototype.copyWithin) {
		const coerced = coerceNumericArgPositions(effectiveArgs, [0, 1, 2], "Array.copyWithin");
		sanitizeArrayLikeLength(callThis, "Array.copyWithin");
		return {
			handled: true,
			result: Array.prototype.copyWithin.apply(callThis as unknown[], coerced as [number, number, number?]),
		};
	}

	if (calleeFn === Array.prototype.at || (ARRAY_WITH && calleeFn === ARRAY_WITH)) {
		const ctx = calleeFn === Array.prototype.at ? "Array.at" : "Array.with";
		const coerced = coerceNumericArgPositions(effectiveArgs, [0], ctx);
		sanitizeArrayLikeLength(callThis, ctx);
		return { handled: true, result: (calleeFn as (...a: unknown[]) => unknown).apply(callThis, coerced) };
	}

	if (
		calleeFn === Array.prototype.indexOf ||
		calleeFn === Array.prototype.lastIndexOf ||
		calleeFn === Array.prototype.includes
	) {
		const ctx =
			calleeFn === Array.prototype.indexOf
				? "Array.indexOf"
				: calleeFn === Array.prototype.lastIndexOf
					? "Array.lastIndexOf"
					: "Array.includes";
		const coerced = coerceNumericArgPositions(effectiveArgs, [1], ctx);
		sanitizeArrayLikeLength(callThis, ctx);
		return { handled: true, result: (calleeFn as (...a: unknown[]) => unknown).apply(callThis, coerced) };
	}

	if (
		calleeFn === Array.prototype.values ||
		calleeFn === Array.prototype.keys ||
		calleeFn === Array.prototype.entries
	) {
		const kind =
			calleeFn === Array.prototype.keys ? "keys" : calleeFn === Array.prototype.entries ? "entries" : "values";
		return { handled: true, result: createBoundedArrayIterator(callThis, kind) };
	}

	// All remaining Array.prototype methods (map, filter, toReversed, reverse, forEach, reduce,
	// reduceRight, every, some, find*, etc.) have already had their receiver length validated.
	return {
		handled: true,
		result: (calleeFn as (...a: unknown[]) => unknown).apply(callThis, effectiveArgs),
	};
}
