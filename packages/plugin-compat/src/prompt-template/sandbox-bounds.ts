/**
 * Memory DoS bounds for the pure-TypeScript prompt-template sandbox interpreter.
 *
 * Enforces `MAX_SANDBOX_STRING_LENGTH` and `MAX_SANDBOX_ARRAY_LENGTH` across
 * string/array construction, concatenation, template literals, spread operations,
 * and native String/Array prototype methods so untrusted templates cannot OOM.
 */

import { boundedJsonStringify } from "./sandbox-json.ts";
import { boundedArrayJoinWithBudget, boundedStringReplace, safeToStringWithBudget } from "./sandbox-string-replace.ts";

export const MAX_SANDBOX_ARRAY_LENGTH = 10_000;
export const MAX_SANDBOX_STRING_LENGTH = 1_000_000;

export const ARRAY_TO_SPLICED: ((...args: unknown[]) => unknown) | undefined = (
	Array.prototype as { toSpliced?: (...args: unknown[]) => unknown }
).toSpliced;

export function sanitizeSandboxError<T extends Error>(err: T): T {
	try {
		err.stack = `${err.name}: ${err.message}\n    at <sandbox>`;
	} catch {
		// Ignore non-writable stack properties
	}
	return err;
}

export function assertSafeStringLength(length: number, context = "String"): void {
	if (length > MAX_SANDBOX_STRING_LENGTH) {
		throw sanitizeSandboxError(
			new RangeError(`${context} exceeds maximum sandbox limit (${MAX_SANDBOX_STRING_LENGTH} chars)`),
		);
	}
}

export function assertSafeArrayLength(length: number, context = "Array"): void {
	if (!Number.isFinite(length) || length < 0 || length > MAX_SANDBOX_ARRAY_LENGTH) {
		throw sanitizeSandboxError(
			new RangeError(`${context} exceeds maximum sandbox limit (${MAX_SANDBOX_ARRAY_LENGTH})`),
		);
	}
}

const STRING_COERCION_OPTIONS = {
	maxStringLength: MAX_SANDBOX_STRING_LENGTH,
	maxArrayLength: MAX_SANDBOX_ARRAY_LENGTH,
	sanitizeError: sanitizeSandboxError,
};

export function safeToString(value: unknown, context = "String"): string {
	return safeToStringWithBudget(value, context, { total: 0 }, new Set(), STRING_COERCION_OPTIONS);
}

export function safeJsonStringify(val: unknown, replacer?: unknown, space?: string | number): string | undefined {
	return boundedJsonStringify(val, replacer, space, {
		maxLength: MAX_SANDBOX_STRING_LENGTH,
		sanitizeError: sanitizeSandboxError,
	});
}

/**
 * Safe `+` / `+=` operator enforcing `MAX_SANDBOX_STRING_LENGTH` on string concatenation
 * while preserving JavaScript numeric addition semantics.
 */
export function safeAddOperator(l: unknown, r: unknown): unknown {
	// Convert objects to primitives via JS `+` when neither is a string or array;
	// if either operand is already a string or array, coerce with bounded safeToString first.
	if (typeof l === "string" || typeof r === "string" || Array.isArray(l) || Array.isArray(r)) {
		const ls = typeof l === "string" ? l : safeToString(l, "String concatenation");
		const rs = typeof r === "string" ? r : safeToString(r, "String concatenation");
		assertSafeStringLength(ls.length + rs.length, "String concatenation");
		return ls + rs;
	}
	const res = (l as any) + (r as any);
	if (typeof res === "string") {
		assertSafeStringLength(res.length, "String concatenation");
	}
	return res;
}

export function appendTemplatePart(acc: string, exprValue: unknown, nextQuasi: string): string {
	const piece = safeToString(exprValue, "Template literal");
	assertSafeStringLength(acc.length + piece.length + nextQuasi.length, "Template literal");
	return acc + piece + nextQuasi;
}

export function appendSpreadIntoArray(target: unknown[], iterable: unknown, context = "Array spread"): void {
	if (iterable === null || iterable === undefined) {
		throw sanitizeSandboxError(new TypeError("Spread syntax requires an iterable"));
	}
	if (Array.isArray(iterable)) {
		assertSafeArrayLength(target.length + iterable.length, context);
		for (let i = 0; i < iterable.length; i++) {
			target.push(iterable[i]);
		}
		return;
	}
	if (typeof iterable === "string") {
		// Fast check before iterating code points (UTF-16 length >= code point count / 2)
		if (target.length + Math.ceil(iterable.length / 2) > MAX_SANDBOX_ARRAY_LENGTH) {
			assertSafeArrayLength(target.length + iterable.length, context);
		}
	}
	const iteratorMethod = (iterable as Record<PropertyKey, unknown>)[Symbol.iterator];
	if (typeof iteratorMethod !== "function") {
		throw sanitizeSandboxError(new TypeError("Spread syntax requires an iterable"));
	}
	const iter: Iterable<unknown> = {
		[Symbol.iterator]: () => (iteratorMethod as () => Iterator<unknown>).call(iterable),
	};
	for (const item of iter) {
		if (target.length >= MAX_SANDBOX_ARRAY_LENGTH) {
			assertSafeArrayLength(target.length + 1, context);
		}
		target.push(item);
	}
}

export function boundedIterableToArray(value: unknown, context = "Iterable conversion"): unknown[] {
	if (Array.isArray(value)) {
		assertSafeArrayLength(value.length, context);
		return [...value];
	}
	if (value === null || value === undefined) {
		return [];
	}
	const obj = Object(value) as Record<PropertyKey, unknown>;
	if (typeof obj[Symbol.iterator] === "function") {
		const out: unknown[] = [];
		appendSpreadIntoArray(out, value, context);
		return out;
	}
	const rawLen = Number(obj.length);
	const safeLen = Number.isNaN(rawLen) || rawLen <= 0 ? 0 : Math.floor(rawLen);
	assertSafeArrayLength(safeLen, context);
	const out: unknown[] = new Array(safeLen);
	for (let i = 0; i < safeLen; i++) {
		out[i] = obj[i];
	}
	return out;
}

function getArrayLikeLength(target: unknown): number {
	if (Array.isArray(target)) return target.length;
	if (target === null || target === undefined) return 0;
	const rawLen = Number((target as Record<PropertyKey, unknown>).length);
	if (Number.isNaN(rawLen) || rawLen <= 0) return 0;
	return Math.floor(rawLen);
}

function isConcatSpreadable(val: unknown): boolean {
	if (val === null || typeof val !== "object") return false;
	const spreadable = (val as Record<PropertyKey, unknown>)[Symbol.isConcatSpreadable];
	if (spreadable !== undefined) return Boolean(spreadable);
	return Array.isArray(val);
}

function boundedFlatInto(source: unknown[], depth: number, out: unknown[]): void {
	for (let i = 0; i < source.length; i++) {
		if (!(i in source)) continue;
		const item = source[i];
		if (depth > 0 && Array.isArray(item)) {
			boundedFlatInto(item, depth - 1, out);
		} else {
			if (out.length >= MAX_SANDBOX_ARRAY_LENGTH) {
				assertSafeArrayLength(out.length + 1, "Array.flat");
			}
			out.push(item);
		}
	}
}

export function guardStringPrototypeCall(
	calleeFn: unknown,
	callThis: unknown,
	effectiveArgs: unknown[],
	assertSafeRegexFn: (pattern: string) => void,
): { handled: boolean; result?: unknown } {
	if (
		calleeFn !== String.prototype.repeat &&
		calleeFn !== String.prototype.padStart &&
		calleeFn !== String.prototype.padEnd &&
		calleeFn !== String.prototype.concat &&
		calleeFn !== String.prototype.match &&
		calleeFn !== String.prototype.matchAll &&
		calleeFn !== String.prototype.search &&
		calleeFn !== String.prototype.replace &&
		calleeFn !== String.prototype.replaceAll &&
		calleeFn !== String.prototype.split
	) {
		return { handled: false };
	}

	if (callThis === null || callThis === undefined) {
		throw sanitizeSandboxError(new TypeError("String.prototype method called on null or undefined"));
	}
	// Coerce receiver once to primitive string (closes detached/generic TOCTOU bypasses)
	const strThis = typeof callThis === "string" ? callThis : safeToString(callThis, "String receiver");
	assertSafeStringLength(strThis.length, "String receiver");

	if (calleeFn === String.prototype.repeat) {
		const count = Number(effectiveArgs[0]);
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
		const targetLen = Number(effectiveArgs[0]);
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
		if (effectiveArgs.length > 0 && effectiveArgs[0] !== undefined && !(effectiveArgs[0] instanceof RegExp)) {
			const coercedPattern = safeToString(effectiveArgs[0], "String.match pattern");
			try {
				assertSafeRegexFn(coercedPattern);
			} catch (err) {
				throw sanitizeSandboxError(err instanceof Error ? err : new Error(String(err)));
			}
			effectiveArgs[0] = coercedPattern;
		}
		const res = (calleeFn as (...a: unknown[]) => unknown).apply(strThis, effectiveArgs);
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
			},
		);
		return { handled: true, result };
	}

	// String.prototype.split
	if (
		effectiveArgs.length > 0 &&
		effectiveArgs[0] !== undefined &&
		!(effectiveArgs[0] instanceof RegExp) &&
		typeof effectiveArgs[0] !== "string"
	) {
		effectiveArgs[0] = safeToString(effectiveArgs[0], "String.split separator");
	}
	const splitResult = (calleeFn as (...a: unknown[]) => unknown[]).apply(strThis, effectiveArgs);
	assertSafeArrayLength(splitResult.length, "String.split");
	return { handled: true, result: splitResult };
}

export function guardArrayPrototypeCall(
	calleeFn: unknown,
	callThis: unknown,
	effectiveArgs: unknown[],
): { handled: boolean; result?: unknown } {
	if (
		calleeFn !== Array.prototype.join &&
		calleeFn !== Array.prototype.toString &&
		calleeFn !== Array.prototype.toLocaleString &&
		calleeFn !== Array.prototype.concat &&
		calleeFn !== Array.prototype.fill &&
		calleeFn !== Array.prototype.push &&
		calleeFn !== Array.prototype.unshift &&
		calleeFn !== Array.prototype.splice &&
		!(ARRAY_TO_SPLICED && calleeFn === ARRAY_TO_SPLICED) &&
		calleeFn !== Array.prototype.flat &&
		calleeFn !== Array.prototype.flatMap
	) {
		return { handled: false };
	}

	if (callThis === null || callThis === undefined) {
		throw sanitizeSandboxError(new TypeError("Array.prototype method called on null or undefined"));
	}

	const len = getArrayLikeLength(callThis);
	assertSafeArrayLength(len, "Array receiver");

	if (calleeFn === Array.prototype.join) {
		const sep = effectiveArgs[0] === undefined ? "," : safeToString(effectiveArgs[0], "Array.join");
		return {
			handled: true,
			result: boundedArrayJoinWithBudget(
				callThis,
				sep,
				"Array.join",
				{ total: 0 },
				new Set(),
				false,
				[],
				STRING_COERCION_OPTIONS,
			),
		};
	}

	if (calleeFn === Array.prototype.toString) {
		return {
			handled: true,
			result: boundedArrayJoinWithBudget(
				callThis,
				",",
				"Array.toString",
				{ total: 0 },
				new Set(),
				false,
				[],
				STRING_COERCION_OPTIONS,
			),
		};
	}

	if (calleeFn === Array.prototype.toLocaleString) {
		return {
			handled: true,
			result: boundedArrayJoinWithBudget(
				callThis,
				",",
				"Array.toLocaleString",
				{ total: 0 },
				new Set(),
				true,
				effectiveArgs,
				STRING_COERCION_OPTIONS,
			),
		};
	}

	if (calleeFn === Array.prototype.concat) {
		let totalLen = isConcatSpreadable(callThis) ? len : 1;
		assertSafeArrayLength(totalLen, "Array.concat");
		for (let i = 0; i < effectiveArgs.length; i++) {
			const arg = effectiveArgs[i];
			totalLen += isConcatSpreadable(arg) ? getArrayLikeLength(arg) : 1;
			assertSafeArrayLength(totalLen, "Array.concat");
		}
		return { handled: true, result: Array.prototype.concat.apply(callThis as unknown[], effectiveArgs) };
	}

	if (calleeFn === Array.prototype.fill) {
		// Receiver length is already bounded <= MAX_SANDBOX_ARRAY_LENGTH above
		return { handled: true, result: Array.prototype.fill.apply(callThis as unknown[], effectiveArgs as [unknown]) };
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
		const rawStart = Number(effectiveArgs[0] ?? 0);
		const start = Number.isNaN(rawStart)
			? 0
			: rawStart < 0
				? Math.max(len + Math.trunc(rawStart), 0)
				: Math.min(Math.trunc(rawStart), len);
		const deleteCount =
			effectiveArgs.length === 0
				? 0
				: effectiveArgs.length < 2
					? len - start
					: Math.min(Math.max(Math.trunc(Number(effectiveArgs[1]) || 0), 0), len - start);
		const insertCount = Math.max(0, effectiveArgs.length - 2);
		assertSafeArrayLength(len - deleteCount + insertCount, isToSpliced ? "Array.toSpliced" : "Array.splice");
		return {
			handled: true,
			result: (calleeFn as (...a: unknown[]) => unknown).apply(callThis, effectiveArgs),
		};
	}

	if (calleeFn === Array.prototype.flat) {
		const rawDepth = effectiveArgs[0] === undefined ? 1 : Number(effectiveArgs[0]);
		const depth = Number.isNaN(rawDepth) ? 0 : Math.max(rawDepth, 0);
		const src = Array.isArray(callThis) ? callThis : boundedIterableToArray(callThis, "Array.flat");
		const out: unknown[] = [];
		boundedFlatInto(src, depth, out);
		return { handled: true, result: out };
	}

	// Array.prototype.flatMap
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
