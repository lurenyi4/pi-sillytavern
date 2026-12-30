/**
 * Builtin prototype and constructor guards for `RegExp.prototype`,
 * `Error.prototype`, `Date.prototype`, `Number.prototype`, `Object.prototype`,
 * `Set.prototype`, and `URLSearchParams` in the pure-TypeScript prompt-template
 * sandbox interpreter.
 */

import {
	assertSafeArrayLength,
	assertSafeStringLength,
	getArrayLikeLength,
	safeCoerceArrayOperand,
	safeToNumber,
	safeToString,
	sanitizeSandboxError,
} from "./sandbox-bounds.ts";
import {
	createSafeURLSearchParams,
	guardURLSearchParamsPrototypeCall,
	URL_SEARCH_PARAMS_PROTOTYPE_FUNCTIONS,
} from "./sandbox-url-params-guards.ts";

export { createSafeURLSearchParams, URL_SEARCH_PARAMS_PROTOTYPE_FUNCTIONS };

type BuiltinFn = (...args: unknown[]) => unknown;

function collectPrototypeFunctions(proto: object, names: readonly string[]): ReadonlySet<BuiltinFn> {
	const set = new Set<BuiltinFn>();
	for (const name of names) {
		const fn = Object.getOwnPropertyDescriptor(proto, name)?.value;
		if (typeof fn === "function") {
			set.add(fn as BuiltinFn);
		}
	}
	return set;
}

const REGEXP_COMPILE: BuiltinFn | undefined = (RegExp.prototype as { compile?: BuiltinFn }).compile;

const DATE_SETTER_FUNCTIONS: ReadonlySet<BuiltinFn> = collectPrototypeFunctions(Date.prototype, [
	"setTime",
	"setFullYear",
	"setMonth",
	"setDate",
	"setHours",
	"setMinutes",
	"setSeconds",
	"setMilliseconds",
	"setUTCFullYear",
	"setUTCMonth",
	"setUTCDate",
	"setUTCHours",
	"setUTCMinutes",
	"setUTCSeconds",
	"setUTCMilliseconds",
	"setYear",
]);

const DATE_LOCALE_FUNCTIONS: ReadonlySet<BuiltinFn> = collectPrototypeFunctions(Date.prototype, [
	"toLocaleString",
	"toLocaleDateString",
	"toLocaleTimeString",
]);

const SET_ALGEBRA_FUNCTIONS: ReadonlySet<BuiltinFn> = collectPrototypeFunctions(Set.prototype, [
	"union",
	"intersection",
	"difference",
	"symmetricDifference",
	"isSubsetOf",
	"isSupersetOf",
	"isDisjointFrom",
]);

const SET_UNION: BuiltinFn | undefined = (Set.prototype as { union?: BuiltinFn }).union;
const SET_SYMMETRIC_DIFFERENCE: BuiltinFn | undefined = (Set.prototype as { symmetricDifference?: BuiltinFn })
	.symmetricDifference;

export const BUILTIN_GUARDED_PROTOTYPE_FUNCTIONS: ReadonlyArray<BuiltinFn> = [
	RegExp.prototype.test,
	RegExp.prototype.exec,
	RegExp.prototype.toString,
	...(REGEXP_COMPILE ? [REGEXP_COMPILE] : []),
	Error.prototype.toString,
	Number.prototype.toFixed,
	Number.prototype.toPrecision,
	Number.prototype.toExponential,
	Number.prototype.toString,
	Number.prototype.toLocaleString,
	Object.prototype.hasOwnProperty,
	Object.prototype.propertyIsEnumerable,
	Object.prototype.toLocaleString,
	...DATE_SETTER_FUNCTIONS,
	...DATE_LOCALE_FUNCTIONS,
	...SET_ALGEBRA_FUNCTIONS,
	...URL_SEARCH_PARAMS_PROTOTYPE_FUNCTIONS,
] as BuiltinFn[];

export function sanitizeLocaleArgs(args: unknown[], context: string): unknown[] {
	if (args.length === 0) return [];
	const out: unknown[] = [];
	const rawLocales = args[0];
	if (rawLocales === undefined) {
		out.push(undefined);
	} else if (typeof rawLocales === "string") {
		assertSafeStringLength(rawLocales.length, context);
		out.push(rawLocales);
	} else if (rawLocales !== null && typeof rawLocales === "object") {
		if (typeof Intl !== "undefined" && typeof Intl.Locale === "function" && rawLocales instanceof Intl.Locale) {
			const tag = rawLocales.toString();
			assertSafeStringLength(tag.length, context);
			out.push(tag);
		} else {
			const len = getArrayLikeLength(rawLocales);
			assertSafeArrayLength(len, context);
			const locales: string[] = [];
			const obj = rawLocales as Record<number, unknown>;
			for (let i = 0; i < len; i++) {
				if (!(i in obj)) continue;
				const item = obj[i];
				if (typeof item !== "string" && (item === null || typeof item !== "object")) {
					throw sanitizeSandboxError(new TypeError("Language ID should be string or object"));
				}
				locales.push(safeToString(item, context));
			}
			out.push(locales);
		}
	} else {
		out.push(rawLocales);
	}

	if (args.length > 1) {
		const rawOptions = args[1];
		if (rawOptions !== null && typeof rawOptions === "object") {
			const entries = Object.entries(rawOptions as Record<string, unknown>);
			assertSafeArrayLength(entries.length, context);
			const safeOpts: Record<string, unknown> = {};
			for (const [k, v] of entries) {
				safeOpts[k] = safeCoerceArrayOperand(v, context);
			}
			out.push(safeOpts);
		} else {
			out.push(rawOptions);
		}
	}
	return out;
}

export function guardBuiltinPrototypeCall(
	calleeFn: unknown,
	callThis: unknown,
	effectiveArgs: unknown[],
): { handled: boolean; result?: unknown } {
	if (REGEXP_COMPILE && calleeFn === REGEXP_COMPILE) {
		throw sanitizeSandboxError(new TypeError("RegExp.prototype.compile is disabled in sandbox"));
	}

	if (calleeFn === RegExp.prototype.toString) {
		if (callThis === null || typeof callThis !== "object") {
			throw sanitizeSandboxError(new TypeError("RegExp.prototype.toString requires that 'this' be an Object"));
		}
		if (callThis instanceof RegExp) {
			const str = RegExp.prototype.toString.call(callThis);
			assertSafeStringLength(str.length, "RegExp.toString");
			return { handled: true, result: str };
		}
		const obj = callThis as Record<PropertyKey, unknown>;
		const source = safeToString(obj.source, "RegExp.toString");
		const flags = safeToString(obj.flags, "RegExp.toString");
		assertSafeStringLength(source.length + flags.length + 2, "RegExp.toString");
		return { handled: true, result: `/${source}/${flags}` };
	}

	if (calleeFn === RegExp.prototype.test || calleeFn === RegExp.prototype.exec) {
		if (!(callThis instanceof RegExp)) {
			throw sanitizeSandboxError(new TypeError("RegExp.prototype method called on incompatible receiver"));
		}
		const ctx = calleeFn === RegExp.prototype.test ? "RegExp.test" : "RegExp.exec";
		const input = safeToString(effectiveArgs[0], ctx);
		return {
			handled: true,
			result: (calleeFn as (s: string) => unknown).call(callThis, input),
		};
	}

	if (calleeFn === Error.prototype.toString) {
		if (callThis === null || typeof callThis !== "object") {
			throw sanitizeSandboxError(new TypeError("Error.prototype.toString requires that 'this' be an Object"));
		}
		const obj = callThis as Record<PropertyKey, unknown>;
		const name = obj.name === undefined ? "Error" : safeToString(obj.name, "Error.toString");
		const msg = obj.message === undefined ? "" : safeToString(obj.message, "Error.toString");
		if (name === "") return { handled: true, result: msg };
		if (msg === "") return { handled: true, result: name };
		assertSafeStringLength(name.length + 2 + msg.length, "Error.toString");
		return { handled: true, result: `${name}: ${msg}` };
	}

	if (
		calleeFn === Number.prototype.toFixed ||
		calleeFn === Number.prototype.toPrecision ||
		calleeFn === Number.prototype.toExponential ||
		calleeFn === Number.prototype.toString
	) {
		if (typeof callThis !== "number" && !(callThis instanceof Number)) {
			throw sanitizeSandboxError(new TypeError("Number.prototype method called on incompatible receiver"));
		}
		const coercedArgs =
			effectiveArgs.length > 0 && effectiveArgs[0] !== undefined
				? [safeToNumber(effectiveArgs[0], "Number.prototype method")]
				: [];
		return {
			handled: true,
			result: (calleeFn as (...a: unknown[]) => unknown).apply(callThis, coercedArgs),
		};
	}

	if (calleeFn === Number.prototype.toLocaleString) {
		if (typeof callThis !== "number" && !(callThis instanceof Number)) {
			throw sanitizeSandboxError(new TypeError("Number.prototype method called on incompatible receiver"));
		}
		const coercedArgs = sanitizeLocaleArgs(effectiveArgs, "Number.toLocaleString");
		const res = (calleeFn as (...a: unknown[]) => string).apply(callThis, coercedArgs);
		assertSafeStringLength(res.length, "Number.toLocaleString");
		return { handled: true, result: res };
	}

	if (DATE_SETTER_FUNCTIONS.has(calleeFn as BuiltinFn)) {
		if (!(callThis instanceof Date)) {
			throw sanitizeSandboxError(new TypeError("Date.prototype method called on incompatible receiver"));
		}
		const coercedArgs = effectiveArgs.map((arg) => safeToNumber(arg, "Date.prototype setter"));
		return {
			handled: true,
			result: (calleeFn as (...a: number[]) => number).apply(callThis, coercedArgs),
		};
	}

	if (DATE_LOCALE_FUNCTIONS.has(calleeFn as BuiltinFn)) {
		if (!(callThis instanceof Date)) {
			throw sanitizeSandboxError(new TypeError("Date.prototype method called on incompatible receiver"));
		}
		const coercedArgs = sanitizeLocaleArgs(effectiveArgs, "Date.toLocaleString");
		const res = (calleeFn as (...a: unknown[]) => string).apply(callThis, coercedArgs);
		assertSafeStringLength(res.length, "Date.toLocaleString");
		return { handled: true, result: res };
	}

	if (calleeFn === Object.prototype.hasOwnProperty || calleeFn === Object.prototype.propertyIsEnumerable) {
		if (callThis === null || callThis === undefined) {
			throw sanitizeSandboxError(new TypeError("Cannot convert undefined or null to object"));
		}
		const ctx = calleeFn === Object.prototype.hasOwnProperty ? "Object.hasOwnProperty" : "Object.propertyIsEnumerable";
		const rawKey = effectiveArgs[0];
		const key: PropertyKey = typeof rawKey === "symbol" ? rawKey : safeToString(rawKey, ctx);
		return {
			handled: true,
			result:
				calleeFn === Object.prototype.hasOwnProperty
					? Object.hasOwn(callThis, key)
					: Object.prototype.propertyIsEnumerable.call(callThis, key),
		};
	}

	if (calleeFn === Object.prototype.toLocaleString) {
		if (callThis === null || callThis === undefined) {
			throw sanitizeSandboxError(new TypeError("Cannot convert undefined or null to object"));
		}
		return {
			handled: true,
			result: safeToString(callThis, "Object.toLocaleString"),
		};
	}

	if (SET_ALGEBRA_FUNCTIONS.has(calleeFn as BuiltinFn)) {
		if (!(callThis instanceof Set)) {
			throw sanitizeSandboxError(new TypeError("Set.prototype method called on incompatible receiver"));
		}
		assertSafeArrayLength(callThis.size, "Set receiver");
		const other = effectiveArgs[0];
		if (other === null || (typeof other !== "object" && typeof other !== "function")) {
			throw sanitizeSandboxError(new TypeError("Set.prototype method argument must be an object"));
		}
		const otherRec = other as Record<PropertyKey, unknown>;
		const numSize = safeToNumber(otherRec.size, "Set.prototype method");
		if (Number.isNaN(numSize)) {
			throw sanitizeSandboxError(new TypeError("Set record size is NaN"));
		}
		const intSize = numSize === Number.POSITIVE_INFINITY ? Number.POSITIVE_INFINITY : Math.trunc(numSize);
		if (intSize < 0) {
			throw sanitizeSandboxError(new RangeError("Set record size must be non-negative"));
		}
		const hasFn = otherRec.has;
		if (typeof hasFn !== "function") {
			throw sanitizeSandboxError(new TypeError("Set record .has is not a function"));
		}
		const keysFn = otherRec.keys;
		if (typeof keysFn !== "function") {
			throw sanitizeSandboxError(new TypeError("Set record .keys is not a function"));
		}
		if (calleeFn === SET_UNION || calleeFn === SET_SYMMETRIC_DIFFERENCE) {
			assertSafeArrayLength(intSize, "Set.prototype method");
		}
		const boundedOther = {
			size: intSize,
			has: (v: unknown) => Boolean((hasFn as (x: unknown) => unknown).call(other, v)),
			keys: () => {
				const rawIter = (keysFn as () => Iterator<unknown>).call(other);
				if (rawIter === null || (typeof rawIter !== "object" && typeof rawIter !== "function")) {
					throw sanitizeSandboxError(new TypeError("Set record .keys() did not return an object"));
				}
				const nextFn = (rawIter as { next?: unknown }).next;
				if (typeof nextFn !== "function") {
					throw sanitizeSandboxError(new TypeError("Set record iterator .next is not a function"));
				}
				let count = 0;
				return {
					next: () => {
						const step = (nextFn as () => IteratorResult<unknown>).call(rawIter);
						if (step && !step.done) {
							count++;
							assertSafeArrayLength(count, "Set.prototype method");
						}
						return step;
					},
				};
			},
		};
		const res = (calleeFn as (o: unknown) => unknown).call(callThis, boundedOther);
		if (res instanceof Set) {
			assertSafeArrayLength(res.size, "Set.prototype method");
		}
		return { handled: true, result: res };
	}

	return guardURLSearchParamsPrototypeCall(calleeFn, callThis, effectiveArgs);
}
