/**
 * Memory DoS bounds for the pure-TypeScript prompt-template sandbox interpreter.
 *
 * Enforces `MAX_SANDBOX_STRING_LENGTH` and `MAX_SANDBOX_ARRAY_LENGTH` across
 * string/array construction, concatenation, template literals, spread operations,
 * and native String/Array prototype methods so untrusted templates cannot OOM.
 */

import { MAX_REGEX_INPUT_LENGTH } from "@pi-sillytavern/core";
import { guardBuiltinPrototypeCall } from "./sandbox-builtin-guards.ts";
import {
	dispatchKnownCoercionMethod,
	getActiveExecutionRemainingMs,
	isGuardedCoercionFunction,
	mapWithCoercionBudget,
	registerGuardedFunctionWrapper,
	safeToStringWithBudget,
	tickActiveExecution,
	unwrapGuardedFunction,
	withCoercionBudget,
	withExecutionTick,
} from "./sandbox-coercion.ts";
import { boundedJsonParse, boundedJsonStringify } from "./sandbox-json.ts";

export {
	BUILTIN_GUARDED_PROTOTYPE_FUNCTIONS,
	createSafeURLSearchParams,
	guardBuiltinPrototypeCall,
	sanitizeLocaleArgs,
	URL_SEARCH_PARAMS_PROTOTYPE_FUNCTIONS,
} from "./sandbox-builtin-guards.ts";
export {
	ARRAY_PROTOTYPE_FUNCTIONS,
	ARRAY_TO_SORTED,
	ARRAY_TO_SPLICED,
	ARRAY_WITH,
	guardArrayPrototypeCall,
	guardStringPrototypeCall,
	STRING_PROTOTYPE_FUNCTIONS,
} from "./sandbox-prototype-guards.ts";
export {
	getActiveExecutionRemainingMs,
	mapWithCoercionBudget,
	registerGuardedFunctionWrapper,
	tickActiveExecution,
	unwrapGuardedFunction,
	withCoercionBudget,
	withExecutionTick,
};

export const MAX_SANDBOX_ARRAY_LENGTH = 10_000;
export const MAX_SANDBOX_STRING_LENGTH = 1_000_000;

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

export function assertSafeRegexInputLength(length: number, context = "RegExp"): void {
	if (length > MAX_REGEX_INPUT_LENGTH) {
		throw sanitizeSandboxError(
			new RangeError(`${context} regex input exceeds maximum sandbox limit (${MAX_REGEX_INPUT_LENGTH} chars)`),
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

export const STRING_COERCION_OPTIONS = {
	maxStringLength: MAX_SANDBOX_STRING_LENGTH,
	maxArrayLength: MAX_SANDBOX_ARRAY_LENGTH,
	sanitizeError: sanitizeSandboxError,
};

export function safeToString(value: unknown, context = "String"): string {
	return withCoercionBudget((state) =>
		safeToStringWithBudget(value, context, state.budget, state.visited, STRING_COERCION_OPTIONS),
	);
}

export function safeCoerceArrayOperand(value: unknown, context = "Value coercion"): unknown {
	if (value === null || (typeof value !== "object" && typeof value !== "function")) return value;
	const obj = value as Record<PropertyKey, unknown>;
	const rawToString = unwrapGuardedFunction(obj.toString);
	const rawValueOf = unwrapGuardedFunction(obj.valueOf);
	if (
		Array.isArray(value) ||
		value instanceof Error ||
		value instanceof URLSearchParams ||
		isGuardedCoercionFunction(rawToString) ||
		isGuardedCoercionFunction(rawValueOf)
	) {
		return withCoercionBudget((state) => {
			if (typeof obj.valueOf === "function" && rawValueOf !== Object.prototype.valueOf) {
				const knownValueOf = dispatchKnownCoercionMethod(
					rawValueOf,
					obj,
					context,
					state.budget,
					state.visited,
					STRING_COERCION_OPTIONS,
				);
				if (knownValueOf !== undefined) {
					return knownValueOf;
				}
				const prim = (obj.valueOf as () => unknown).call(value);
				if (prim === null || (typeof prim !== "object" && typeof prim !== "function")) {
					return prim;
				}
			}
			return safeToStringWithBudget(value, context, state.budget, state.visited, STRING_COERCION_OPTIONS);
		});
	}
	return value;
}

function assertSafeKeyEnumerationTarget(obj: unknown, context: string): void {
	if (typeof obj === "string") {
		assertSafeArrayLength(obj.length, context);
	} else if (obj instanceof String) {
		assertSafeArrayLength(String.prototype.valueOf.call(obj).length, context);
	}
}

export function boundedObjectKeys(obj: unknown, context = "Object.keys"): string[] {
	if (obj === null || obj === undefined) return [];
	assertSafeKeyEnumerationTarget(obj, context);
	const keys = Object.keys(obj as object);
	assertSafeArrayLength(keys.length, context);
	return keys;
}

export function boundedObjectValues(obj: unknown, context = "Object.values"): unknown[] {
	if (obj === null || obj === undefined) return [];
	assertSafeKeyEnumerationTarget(obj, context);
	const values = Object.values(obj as object);
	assertSafeArrayLength(values.length, context);
	return values;
}

export function boundedObjectEntries(obj: unknown, context = "Object.entries"): Array<[string, unknown]> {
	if (obj === null || obj === undefined) return [];
	assertSafeKeyEnumerationTarget(obj, context);
	const entries = Object.entries(obj as object);
	assertSafeArrayLength(entries.length, context);
	return entries;
}

export function safeToNumber(value: unknown, context = "Number conversion"): number {
	return Number(safeCoerceArrayOperand(value, context));
}

export function safeLooseEquals(l: unknown, r: unknown): boolean {
	const lIsObj = l !== null && (typeof l === "object" || typeof l === "function");
	const rIsObj = r !== null && (typeof r === "object" || typeof r === "function");
	if (lIsObj && !rIsObj && r !== null && r !== undefined) {
		// biome-ignore lint/suspicious/noDoubleEquals: intentional JS == semantics in interpreter
		return safeCoerceArrayOperand(l, "Equality comparison") == r;
	}
	if (rIsObj && !lIsObj && l !== null && l !== undefined) {
		// biome-ignore lint/suspicious/noDoubleEquals: intentional JS == semantics in interpreter
		return l == safeCoerceArrayOperand(r, "Equality comparison");
	}
	// biome-ignore lint/suspicious/noDoubleEquals: intentional JS == semantics in interpreter
	return l == r;
}

export function safeJsonStringify(val: unknown, replacer?: unknown, space?: string | number): string | undefined {
	return boundedJsonStringify(val, replacer, space, {
		maxLength: MAX_SANDBOX_STRING_LENGTH,
		maxNodes: MAX_SANDBOX_ARRAY_LENGTH * 10,
		sanitizeError: sanitizeSandboxError,
		invokeToJson: (toJson, receiver, key) => {
			if (unwrapGuardedFunction(toJson) === Date.prototype.toJSON) {
				const guarded = guardBuiltinPrototypeCall(Date.prototype.toJSON, receiver, [key]);
				if (guarded.handled) return guarded.result;
			}
			return toJson.call(receiver, key);
		},
	});
}

export function safeJsonParse(text: unknown, reviver?: unknown, context = "JSON.parse"): unknown {
	const str = safeToString(text, context);
	assertSafeStringLength(str.length, context);
	return boundedJsonParse(str, reviver, {
		maxStringLength: MAX_SANDBOX_STRING_LENGTH,
		maxArrayLength: MAX_SANDBOX_ARRAY_LENGTH,
		context,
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
	const cl = safeCoerceArrayOperand(l, "String concatenation");
	const cr = safeCoerceArrayOperand(r, "String concatenation");
	if (typeof cl === "string" || typeof cr === "string") {
		const ls = typeof cl === "string" ? cl : safeToString(cl, "String concatenation");
		const rs = typeof cr === "string" ? cr : safeToString(cr, "String concatenation");
		assertSafeStringLength(ls.length + rs.length, "String concatenation");
		return ls + rs;
	}
	const res = (cl as any) + (cr as any);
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
	if (typeof iterable === "string" || iterable instanceof String) {
		const strLen = typeof iterable === "string" ? iterable.length : String.prototype.valueOf.call(iterable).length;
		// Fast check before iterating code points (UTF-16 length >= code point count / 2)
		if (target.length + Math.ceil(strLen / 2) > MAX_SANDBOX_ARRAY_LENGTH) {
			assertSafeArrayLength(target.length + strLen, context);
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
		tickActiveExecution();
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
	const rawLen = safeToNumber(obj.length, context);
	const safeLen = Number.isNaN(rawLen) || rawLen <= 0 ? 0 : Math.floor(rawLen);
	assertSafeArrayLength(safeLen, context);
	const out: unknown[] = new Array(safeLen);
	for (let i = 0; i < safeLen; i++) {
		out[i] = obj[i];
	}
	return out;
}

export function getArrayLikeLength(target: unknown): number {
	if (Array.isArray(target)) return target.length;
	if (target === null || target === undefined) return 0;
	const rawLen = safeToNumber((target as Record<PropertyKey, unknown>).length, "Array length");
	if (Number.isNaN(rawLen) || rawLen <= 0) return 0;
	return Math.floor(rawLen);
}

export function sanitizeArrayLikeLength(callThis: unknown, context = "Array receiver"): number {
	const isArrayLikeObj = !Array.isArray(callThis) && typeof callThis === "object" && callThis !== null;
	const rawLenBefore = isArrayLikeObj ? (callThis as Record<PropertyKey, unknown>).length : undefined;
	const len = getArrayLikeLength(callThis);
	assertSafeArrayLength(len, context);
	// Prevent valueOf() TOCTOU on array-like object.length before delegating to native methods
	if (isArrayLikeObj) {
		const rec = callThis as Record<PropertyKey, unknown>;
		const rawLenAfter = rec.length;
		const wasObjectOrFn =
			rawLenBefore !== null && (typeof rawLenBefore === "object" || typeof rawLenBefore === "function");
		const isObjectOrFn = rawLenAfter !== null && (typeof rawLenAfter === "object" || typeof rawLenAfter === "function");
		if (wasObjectOrFn || isObjectOrFn || rawLenAfter !== rawLenBefore) {
			if (Object.isFrozen(callThis)) {
				throw sanitizeSandboxError(new TypeError("Cannot use non-numeric length object on frozen array-like receiver"));
			}
			rec.length = len;
			if (rec.length !== len) {
				throw sanitizeSandboxError(new TypeError(`${context} requires writable numeric length in sandbox`));
			}
		}
	}
	return len;
}

export function assertSafeRegExpArg(rx: RegExp, context: string, inputLength?: number): void {
	if (inputLength !== undefined) {
		assertSafeRegexInputLength(inputLength, context);
	}
	if (typeof rx.lastIndex !== "number") {
		const rawLastIndex = safeToNumber(rx.lastIndex, context);
		rx.lastIndex =
			Number.isNaN(rawLastIndex) || rawLastIndex <= 0 ? 0 : Math.min(Math.trunc(rawLastIndex), Number.MAX_SAFE_INTEGER);
		if (typeof rx.lastIndex !== "number") {
			throw sanitizeSandboxError(new TypeError(`${context} requires numeric RegExp.lastIndex in sandbox`));
		}
	}
	const ownExecDesc = Object.getOwnPropertyDescriptor(rx, "exec");
	if (ownExecDesc && (ownExecDesc.get !== undefined || ownExecDesc.set !== undefined)) {
		throw sanitizeSandboxError(new TypeError(`${context} does not allow overridden RegExp.exec in sandbox`));
	}
	const rawExec = unwrapGuardedFunction((rx as unknown as Record<PropertyKey, unknown>).exec);
	if (rawExec !== RegExp.prototype.exec) {
		throw sanitizeSandboxError(new TypeError(`${context} does not allow overridden RegExp.exec in sandbox`));
	}
}

export function isConcatSpreadable(val: unknown): boolean {
	if (val === null || typeof val !== "object") return false;
	const spreadable = (val as Record<PropertyKey, unknown>)[Symbol.isConcatSpreadable];
	if (spreadable !== undefined) return Boolean(spreadable);
	return Array.isArray(val);
}

const MAX_FLAT_RECURSION_DEPTH = 512;

function consumeFlatNode(budget: { nodes: number }): void {
	tickActiveExecution();
	budget.nodes++;
	if (budget.nodes > MAX_SANDBOX_ARRAY_LENGTH) {
		throw sanitizeSandboxError(
			new RangeError(`Array.flat exceeds maximum sandbox limit (${MAX_SANDBOX_ARRAY_LENGTH} nodes)`),
		);
	}
}

export function boundedFlatInto(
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
