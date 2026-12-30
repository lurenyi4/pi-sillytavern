/**
 * Builtin prototype and constructor guards for `RegExp.prototype`,
 * `Number.prototype`, `Object.prototype.hasOwnProperty`, and `URLSearchParams`
 * in the pure-TypeScript prompt-template sandbox interpreter.
 */

import {
	assertSafeArrayLength,
	assertSafeStringLength,
	boundedIterableToArray,
	MAX_SANDBOX_ARRAY_LENGTH,
	MAX_SANDBOX_STRING_LENGTH,
	safeToNumber,
	safeToString,
	sanitizeSandboxError,
} from "./sandbox-bounds.ts";

export const URL_SEARCH_PARAMS_PROTOTYPE_FUNCTIONS: ReadonlySet<(...args: unknown[]) => unknown> = new Set(
	Object.getOwnPropertyNames(URLSearchParams.prototype)
		.filter((name) => name !== "constructor")
		.map((name) => Object.getOwnPropertyDescriptor(URLSearchParams.prototype, name)?.value)
		.filter((val): val is (...args: unknown[]) => unknown => typeof val === "function"),
);

export const BUILTIN_GUARDED_PROTOTYPE_FUNCTIONS: ReadonlyArray<(...args: unknown[]) => unknown> = [
	RegExp.prototype.test,
	RegExp.prototype.exec,
	Number.prototype.toFixed,
	Number.prototype.toPrecision,
	Number.prototype.toExponential,
	Number.prototype.toString,
	Object.prototype.hasOwnProperty,
	...URL_SEARCH_PARAMS_PROTOTYPE_FUNCTIONS,
] as Array<(...args: unknown[]) => unknown>;

const urlParamsEncodedLengthCache = new WeakMap<URLSearchParams, number>();

function encodedPairLength(key: string, value: string): number {
	return new URLSearchParams([[key, value]]).toString().length;
}

function measureURLSearchParamsEncodedLength(params: URLSearchParams, context: string): number {
	const cached = urlParamsEncodedLengthCache.get(params);
	if (cached !== undefined) {
		assertSafeStringLength(cached, context);
		return cached;
	}
	let total = 0;
	let count = 0;
	for (const [k, v] of params) {
		count++;
		assertSafeArrayLength(count, context);
		const pairLen = encodedPairLength(k, v);
		total += (count > 1 ? 1 : 0) + pairLen;
		assertSafeStringLength(total, context);
	}
	urlParamsEncodedLengthCache.set(params, total);
	return total;
}

function appendBoundedParam(
	params: URLSearchParams,
	key: string,
	value: string,
	currentLen: number,
	context: string,
): number {
	assertSafeArrayLength(params.size + 1, context);
	const pairLen = encodedPairLength(key, value);
	const nextLen = currentLen + (params.size > 0 ? 1 : 0) + pairLen;
	assertSafeStringLength(nextLen, context);
	params.append(key, value);
	urlParamsEncodedLengthCache.set(params, nextLen);
	return nextLen;
}

export function createSafeURLSearchParams(init?: unknown): URLSearchParams {
	if (init === undefined) {
		const params = new URLSearchParams();
		urlParamsEncodedLengthCache.set(params, 0);
		return params;
	}

	if (typeof init === "string") {
		assertSafeStringLength(init.length, "URLSearchParams");
		const params = new URLSearchParams(init);
		measureURLSearchParamsEncodedLength(params, "URLSearchParams");
		return params;
	}

	if (init instanceof URLSearchParams) {
		const params = new URLSearchParams();
		let total = 0;
		for (const [k, v] of init) {
			total = appendBoundedParam(params, k, v, total, "URLSearchParams");
		}
		return params;
	}

	if (init !== null && typeof init === "object") {
		const iterMethod = (init as Record<PropertyKey, unknown>)[Symbol.iterator];
		if (typeof iterMethod === "function") {
			const params = new URLSearchParams();
			let total = 0;
			let count = 0;
			const iter: Iterable<unknown> = {
				[Symbol.iterator]: () => (iterMethod as () => Iterator<unknown>).call(init),
			};
			for (const entry of iter) {
				count++;
				if (count > MAX_SANDBOX_ARRAY_LENGTH) {
					assertSafeArrayLength(count, "URLSearchParams");
				}
				const pair = boundedIterableToArray(entry, "URLSearchParams entry");
				if (pair.length !== 2) {
					throw sanitizeSandboxError(
						new TypeError(
							"Failed to construct 'URLSearchParams': Sequence initializer must only contain pair elements",
						),
					);
				}
				const k = safeToString(pair[0], "URLSearchParams key");
				const v = safeToString(pair[1], "URLSearchParams value");
				total = appendBoundedParam(params, k, v, total, "URLSearchParams");
			}
			return params;
		}

		const params = new URLSearchParams();
		let total = 0;
		const entries = Object.entries(init as Record<string, unknown>);
		assertSafeArrayLength(entries.length, "URLSearchParams");
		for (const [k, rawVal] of entries) {
			const v = safeToString(rawVal, "URLSearchParams value");
			total = appendBoundedParam(params, k, v, total, "URLSearchParams");
		}
		return params;
	}

	const coerced = safeToString(init, "URLSearchParams");
	const params = new URLSearchParams(coerced);
	measureURLSearchParamsEncodedLength(params, "URLSearchParams");
	return params;
}

export function guardBuiltinPrototypeCall(
	calleeFn: unknown,
	callThis: unknown,
	effectiveArgs: unknown[],
): { handled: boolean; result?: unknown } {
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

	if (calleeFn === Object.prototype.hasOwnProperty) {
		if (callThis === null || callThis === undefined) {
			throw sanitizeSandboxError(new TypeError("Cannot convert undefined or null to object"));
		}
		const rawKey = effectiveArgs[0];
		const key: PropertyKey = typeof rawKey === "symbol" ? rawKey : safeToString(rawKey, "Object.hasOwnProperty");
		return {
			handled: true,
			result: Object.hasOwn(callThis, key),
		};
	}

	if (URL_SEARCH_PARAMS_PROTOTYPE_FUNCTIONS.has(calleeFn as (...args: unknown[]) => unknown)) {
		if (!(callThis instanceof URLSearchParams)) {
			throw sanitizeSandboxError(new TypeError("URLSearchParams.prototype method called on incompatible receiver"));
		}
		const params = callThis;

		if (calleeFn === URLSearchParams.prototype.append) {
			if (effectiveArgs.length < 2) {
				throw sanitizeSandboxError(new TypeError("URLSearchParams.append requires 2 arguments"));
			}
			const k = safeToString(effectiveArgs[0], "URLSearchParams.append");
			const v = safeToString(effectiveArgs[1], "URLSearchParams.append");
			const currentLen = measureURLSearchParamsEncodedLength(params, "URLSearchParams.append");
			appendBoundedParam(params, k, v, currentLen, "URLSearchParams.append");
			return { handled: true, result: undefined };
		}

		if (calleeFn === URLSearchParams.prototype.set) {
			if (effectiveArgs.length < 2) {
				throw sanitizeSandboxError(new TypeError("URLSearchParams.set requires 2 arguments"));
			}
			const k = safeToString(effectiveArgs[0], "URLSearchParams.set");
			const v = safeToString(effectiveArgs[1], "URLSearchParams.set");
			const newPairLen = encodedPairLength(k, v);
			let remainingLen = 0;
			let remainingCount = 0;
			for (const [ek, ev] of params) {
				if (ek === k) continue;
				remainingCount++;
				assertSafeArrayLength(remainingCount + 1, "URLSearchParams.set");
				remainingLen += (remainingCount > 1 ? 1 : 0) + encodedPairLength(ek, ev);
				assertSafeStringLength(remainingLen, "URLSearchParams.set");
			}
			const nextLen = remainingLen + (remainingCount > 0 ? 1 : 0) + newPairLen;
			assertSafeStringLength(nextLen, "URLSearchParams.set");
			params.set(k, v);
			urlParamsEncodedLengthCache.set(params, nextLen);
			return { handled: true, result: undefined };
		}

		if (calleeFn === URLSearchParams.prototype.get || calleeFn === URLSearchParams.prototype.getAll) {
			const ctx = calleeFn === URLSearchParams.prototype.get ? "URLSearchParams.get" : "URLSearchParams.getAll";
			if (effectiveArgs.length < 1) {
				throw sanitizeSandboxError(new TypeError(`${ctx} requires 1 argument`));
			}
			const k = safeToString(effectiveArgs[0], ctx);
			const res = calleeFn === URLSearchParams.prototype.get ? params.get(k) : params.getAll(k);
			if (Array.isArray(res)) {
				assertSafeArrayLength(res.length, ctx);
			}
			return { handled: true, result: res };
		}

		if (calleeFn === URLSearchParams.prototype.has) {
			if (effectiveArgs.length < 1) {
				throw sanitizeSandboxError(new TypeError("URLSearchParams.has requires 1 argument"));
			}
			const k = safeToString(effectiveArgs[0], "URLSearchParams.has");
			if (effectiveArgs.length > 1 && effectiveArgs[1] !== undefined) {
				const v = safeToString(effectiveArgs[1], "URLSearchParams.has");
				return { handled: true, result: params.has(k, v) };
			}
			return { handled: true, result: params.has(k) };
		}

		if (calleeFn === URLSearchParams.prototype.delete) {
			if (effectiveArgs.length < 1) {
				throw sanitizeSandboxError(new TypeError("URLSearchParams.delete requires 1 argument"));
			}
			const k = safeToString(effectiveArgs[0], "URLSearchParams.delete");
			if (effectiveArgs.length > 1 && effectiveArgs[1] !== undefined) {
				const v = safeToString(effectiveArgs[1], "URLSearchParams.delete");
				params.delete(k, v);
			} else {
				params.delete(k);
			}
			urlParamsEncodedLengthCache.delete(params);
			return { handled: true, result: undefined };
		}

		if (calleeFn === URLSearchParams.prototype.toString) {
			measureURLSearchParamsEncodedLength(params, "URLSearchParams.toString");
			const str = params.toString();
			assertSafeStringLength(str.length, "URLSearchParams.toString");
			if (str.length <= MAX_SANDBOX_STRING_LENGTH) {
				urlParamsEncodedLengthCache.set(params, str.length);
			}
			return { handled: true, result: str };
		}

		return {
			handled: true,
			result: (calleeFn as (...a: unknown[]) => unknown).apply(params, effectiveArgs),
		};
	}

	return { handled: false };
}
