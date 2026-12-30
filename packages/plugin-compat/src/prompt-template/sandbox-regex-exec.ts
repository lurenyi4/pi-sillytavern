/**
 * Timeout-guarded `node:vm` RegExp execution for the pure-TypeScript
 * prompt-template sandbox interpreter.
 *
 * V8's backtracking Irregexp engine can spend Θ(N^2) uninterruptible C++ CPU
 * time on even a single unanchored unbounded quantifier (e.g. `/a+b/`, `/.*b/`,
 * `/(a)+b/`) against non-matching inputs. Executing non-trivial regex subjects
 * inside a reused, isolated `vm.createContext(Object.create(null))` with
 * `{ timeout: remainingMs }` lets V8 cleanly interrupt Irregexp backtracking at
 * the active `ExecutionBudget` deadline.
 *
 * Security invariant (No Cross-Realm Leak):
 * Every object/array returned to the sandbox is freshly allocated in the host
 * realm from marshaled primitive fields (`string | number | undefined`), and
 * all temporary VM context properties are cleared in `finally`.
 */

import { execSafeRegExpWithTimeout, SafeRegexTimeoutError, testSafeRegExpWithTimeout } from "@pi-sillytavern/core";
import {
	assertSafeArrayLength,
	assertSafeRegExpArg,
	assertSafeRegexInputLength,
	MAX_SANDBOX_ARRAY_LENGTH,
	safeToNumber,
	safeToString,
	sanitizeSandboxError,
} from "./sandbox-bounds.ts";
import {
	captureExecutionTickContext,
	getActiveExecutionRemainingMs,
	tickActiveExecution,
	withExecutionTick,
} from "./sandbox-coercion.ts";
import { createBoundedIterator } from "./sandbox-iterator-guards.ts";

const DEFAULT_REGEX_TIMEOUT_MS = 2_000;

function resolveVmTimeoutMs(): number {
	const remainingMs = getActiveExecutionRemainingMs();
	if (remainingMs !== undefined) {
		if (remainingMs < 0) {
			tickActiveExecution();
			throw sanitizeSandboxError(new Error("Regex execution timed out"));
		}
		return Math.max(1, Math.ceil(remainingMs) + 2);
	}
	return DEFAULT_REGEX_TIMEOUT_MS;
}

function handleVmError(err: unknown): never {
	if (err instanceof SafeRegexTimeoutError) {
		tickActiveExecution();
		throw sanitizeSandboxError(new Error("Regex execution timed out"));
	}
	const msg = err instanceof Error ? err.message : String(err);
	throw sanitizeSandboxError(err instanceof Error ? err : new Error(msg));
}

function advanceStringIndex(str: string, index: number, unicode: boolean): number {
	if (!unicode || index + 1 >= str.length) return index + 1;
	const first = str.charCodeAt(index);
	if (first < 0xd800 || first > 0xdbff) return index + 1;
	const second = str.charCodeAt(index + 1);
	if (second < 0xdc00 || second > 0xdfff) return index + 1;
	return index + 2;
}

export function timedRegexTest(rx: RegExp, input: string): boolean {
	const timeoutMs = resolveVmTimeoutMs();
	try {
		return testSafeRegExpWithTimeout(rx, input, timeoutMs);
	} catch (err) {
		handleVmError(err);
	}
}

export function timedRegexExec(rx: RegExp, input: string): RegExpExecArray | null {
	const timeoutMs = resolveVmTimeoutMs();
	try {
		return execSafeRegExpWithTimeout(rx, input, timeoutMs);
	} catch (err) {
		handleVmError(err);
	}
}

export function guardRegExpPrototypeExecOrTest(
	isTest: boolean,
	callThis: unknown,
	effectiveArgs: unknown[],
): boolean | RegExpExecArray | null {
	if (!(callThis instanceof RegExp)) {
		throw sanitizeSandboxError(new TypeError("RegExp.prototype method called on incompatible receiver"));
	}
	const ctx = isTest ? "RegExp.test" : "RegExp.exec";
	const input = safeToString(effectiveArgs[0], ctx);
	assertSafeRegexInputLength(input.length, ctx);
	if (typeof callThis.lastIndex !== "number") {
		const rawLastIndex = safeToNumber(callThis.lastIndex, ctx);
		callThis.lastIndex =
			Number.isNaN(rawLastIndex) || rawLastIndex <= 0 ? 0 : Math.min(Math.trunc(rawLastIndex), Number.MAX_SAFE_INTEGER);
		if (typeof callThis.lastIndex !== "number") {
			throw sanitizeSandboxError(new TypeError(`${ctx} requires numeric RegExp.lastIndex in sandbox`));
		}
	}
	return isTest ? timedRegexTest(callThis, input) : timedRegexExec(callThis, input);
}

function resolveStringRegexArg(
	rawArg: unknown,
	ctx: string,
	assertSafeRegexFn: (pattern: string) => void,
	defaultFlags = "",
): RegExp {
	if (rawArg instanceof RegExp) {
		assertSafeRegExpArg(rawArg, ctx);
		return rawArg;
	}
	const pattern = rawArg === undefined ? "" : safeToString(rawArg, `${ctx} pattern`);
	try {
		assertSafeRegexFn(pattern);
		return new RegExp(pattern, defaultFlags);
	} catch (err) {
		throw sanitizeSandboxError(err instanceof Error ? err : new Error(String(err)));
	}
}

export function timedStringMatch(
	str: string,
	rawArg: unknown,
	assertSafeRegexFn: (pattern: string) => void,
	onTick?: () => void,
): RegExpMatchArray | null {
	assertSafeRegexInputLength(str.length, "String.match");
	const rx = resolveStringRegexArg(rawArg, "String.match", assertSafeRegexFn);
	if (!rx.global) {
		return timedRegexExec(rx, str);
	}
	rx.lastIndex = 0;
	const matches: string[] = [];
	while (true) {
		onTick?.();
		tickActiveExecution();
		const m = timedRegexExec(rx, str);
		if (!m) break;
		const matchStr = m[0];
		assertSafeArrayLength(matches.length + 1, "String.match");
		matches.push(matchStr);
		if (matchStr === "") {
			rx.lastIndex = advanceStringIndex(str, rx.lastIndex, rx.unicode);
		}
	}
	return matches.length === 0 ? null : (matches as RegExpMatchArray);
}

export function timedStringMatchAll(
	str: string,
	rawArg: unknown,
	assertSafeRegexFn: (pattern: string) => void,
	onTick?: () => void,
): IterableIterator<unknown> {
	assertSafeRegexInputLength(str.length, "String.matchAll");
	let rx: RegExp;
	if (rawArg instanceof RegExp) {
		if (!rawArg.global) {
			throw sanitizeSandboxError(new TypeError("String.prototype.matchAll called with a non-global RegExp argument"));
		}
		assertSafeRegExpArg(rawArg, "String.matchAll");
		rx = new RegExp(rawArg.source, rawArg.flags);
		const rawLastIndex =
			typeof rawArg.lastIndex === "number" ? rawArg.lastIndex : safeToNumber(rawArg.lastIndex, "String.matchAll");
		rx.lastIndex =
			Number.isNaN(rawLastIndex) || rawLastIndex <= 0 ? 0 : Math.min(Math.trunc(rawLastIndex), Number.MAX_SAFE_INTEGER);
	} else {
		rx = resolveStringRegexArg(rawArg, "String.matchAll", assertSafeRegexFn, "g");
	}
	const capturedCtx = captureExecutionTickContext();
	let done = false;
	const rawIter: Iterator<RegExpExecArray> = {
		next(): IteratorResult<RegExpExecArray> {
			if (done) return { value: undefined, done: true };
			const m = withExecutionTick(
				capturedCtx.tick ?? onTick,
				() => timedRegexExec(rx, str),
				capturedCtx.getRemainingMs,
			);
			if (!m) {
				done = true;
				return { value: undefined, done: true };
			}
			if (m[0] === "") {
				rx.lastIndex = advanceStringIndex(str, rx.lastIndex, rx.unicode);
			}
			return { value: m, done: false };
		},
	};
	return createBoundedIterator(rawIter, "String.matchAll", MAX_SANDBOX_ARRAY_LENGTH, onTick);
}

export function timedStringSearch(str: string, rawArg: unknown, assertSafeRegexFn: (pattern: string) => void): number {
	assertSafeRegexInputLength(str.length, "String.search");
	const rx = resolveStringRegexArg(rawArg, "String.search", assertSafeRegexFn);
	const prevLastIndex = rx.lastIndex;
	if (prevLastIndex !== 0) {
		rx.lastIndex = 0;
	}
	try {
		const m = timedRegexExec(rx, str);
		return m ? m.index : -1;
	} finally {
		if (rx.lastIndex !== prevLastIndex) {
			rx.lastIndex = prevLastIndex;
		}
	}
}

export function timedStringSplit(
	str: string,
	rawSep: unknown,
	rawLimit: unknown,
	onTick?: () => void,
): Array<string | undefined> {
	const limit = rawLimit === undefined ? 0xffffffff : safeToNumber(rawLimit, "String.split limit") >>> 0;
	if (!(rawSep instanceof RegExp)) {
		const sep =
			rawSep === undefined
				? undefined
				: typeof rawSep === "string"
					? rawSep
					: safeToString(rawSep, "String.split separator");
		const res = sep === undefined ? (limit === 0 ? [] : [str]) : str.split(sep, limit);
		assertSafeArrayLength(res.length, "String.split");
		return res;
	}

	assertSafeRegExpArg(rawSep, "String.split", str.length);
	if (limit === 0) return [];

	const baseFlags = rawSep.flags.replace(/y/g, "");
	const flags = baseFlags.includes("g") ? baseFlags : `${baseFlags}g`;
	const rx = new RegExp(rawSep.source, flags);
	const unicode = rx.unicode;

	if (str.length === 0) {
		const z = timedRegexExec(rx, str);
		return z !== null ? [] : [""];
	}

	const result: Array<string | undefined> = [];
	let p = 0;
	let q = 0;

	while (q < str.length) {
		onTick?.();
		tickActiveExecution();
		rx.lastIndex = q;
		const z = timedRegexExec(rx, str);
		if (!z || z.index === str.length) break;
		const e = z.index + z[0].length;
		if (e === p) {
			q = advanceStringIndex(str, q, unicode);
			continue;
		}
		assertSafeArrayLength(result.length + 1, "String.split");
		result.push(str.slice(p, z.index));
		if (result.length === limit) return result;
		for (let i = 1; i < z.length; i++) {
			assertSafeArrayLength(result.length + 1, "String.split");
			result.push(z[i]);
			if (result.length === limit) return result;
		}
		p = e;
		q = e;
	}

	assertSafeArrayLength(result.length + 1, "String.split");
	result.push(str.slice(p));
	return result;
}
