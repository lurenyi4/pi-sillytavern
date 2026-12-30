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

import vm from "node:vm";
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

const VM_FAST_PATH_LENGTH = 128;
const DEFAULT_REGEX_TIMEOUT_MS = 2_000;

interface RegexVmContext {
	__source: string;
	__flags: string;
	__lastIndex: number;
	__input: string;
	__matched: boolean;
	__nextLastIndex: number;
	__index: number;
	__len: number;
	__captures: Record<number, unknown> | null;
	__groups: Record<string, unknown> | null | undefined;
	__indices: (Record<number, unknown> & { groups?: Record<string, unknown> | null }) | null | undefined;
}

const REGEX_VM_CTX = vm.createContext(Object.create(null) as Record<string, unknown>) as unknown as RegexVmContext;

const REGEX_TEST_SCRIPT = new vm.Script(
	`{
	const rx = new RegExp(__source, __flags);
	rx.lastIndex = __lastIndex;
	__matched = rx.test(__input);
	__nextLastIndex = rx.lastIndex;
}`,
	{ filename: "sandbox-regex-test.vm" },
);

const REGEX_EXEC_SCRIPT = new vm.Script(
	`{
	const rx = new RegExp(__source, __flags);
	rx.lastIndex = __lastIndex;
	const m = rx.exec(__input);
	__nextLastIndex = rx.lastIndex;
	if (m === null) {
		__matched = false;
		__index = 0;
		__len = 0;
		__captures = null;
		__groups = undefined;
		__indices = undefined;
	} else {
		__matched = true;
		__index = m.index;
		__len = m.length;
		__captures = m;
		__groups = m.groups;
		__indices = m.indices;
	}
}`,
	{ filename: "sandbox-regex-exec.vm" },
);

function clearVmContext(): void {
	REGEX_VM_CTX.__source = "";
	REGEX_VM_CTX.__flags = "";
	REGEX_VM_CTX.__lastIndex = 0;
	REGEX_VM_CTX.__input = "";
	REGEX_VM_CTX.__matched = false;
	REGEX_VM_CTX.__nextLastIndex = 0;
	REGEX_VM_CTX.__index = 0;
	REGEX_VM_CTX.__len = 0;
	REGEX_VM_CTX.__captures = null;
	REGEX_VM_CTX.__groups = undefined;
	REGEX_VM_CTX.__indices = undefined;
}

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
	const code = typeof err === "object" && err !== null ? (err as { code?: unknown }).code : undefined;
	const msg =
		typeof err === "object" && err !== null && typeof (err as { message?: unknown }).message === "string"
			? (err as { message: string }).message
			: String(err);
	if (code === "ERR_SCRIPT_EXECUTION_TIMEOUT" || msg.includes("Script execution timed out")) {
		tickActiveExecution();
		throw sanitizeSandboxError(new Error("Regex execution timed out"));
	}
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

function marshalVmExecResult(input: string): RegExpExecArray {
	const len = Number(REGEX_VM_CTX.__len);
	const vmCaptures = REGEX_VM_CTX.__captures;
	const rawOut = new Array<string | undefined>(len);
	for (let i = 0; i < len; i++) {
		const val = vmCaptures ? vmCaptures[i] : undefined;
		rawOut[i] = val === undefined ? undefined : String(val);
	}
	const out = rawOut as RegExpExecArray;
	out.index = Number(REGEX_VM_CTX.__index);
	out.input = input;

	const vmGroups = REGEX_VM_CTX.__groups;
	if (vmGroups !== undefined && vmGroups !== null) {
		const hostGroups: Record<string, string> = Object.create(null);
		for (const key of Object.keys(vmGroups)) {
			const val = vmGroups[key];
			hostGroups[key] = (val === undefined ? undefined : String(val)) as string;
		}
		out.groups = hostGroups;
	} else {
		out.groups = undefined;
	}

	const vmIndices = REGEX_VM_CTX.__indices;
	if (vmIndices !== undefined && vmIndices !== null) {
		const rawIndices = new Array<[number, number] | undefined>(len);
		for (let i = 0; i < len; i++) {
			const pair = vmIndices[i] as Record<number, unknown> | undefined;
			rawIndices[i] = pair === undefined ? undefined : [Number(pair[0]), Number(pair[1])];
		}
		const hostIndices = rawIndices as RegExpIndicesArray;
		if (vmIndices.groups !== undefined && vmIndices.groups !== null) {
			const hostIdxGroups: Record<string, [number, number]> = Object.create(null);
			for (const key of Object.keys(vmIndices.groups)) {
				const pair = vmIndices.groups[key] as Record<number, unknown> | undefined;
				hostIdxGroups[key] = (pair === undefined ? undefined : [Number(pair[0]), Number(pair[1])]) as [number, number];
			}
			hostIndices.groups = hostIdxGroups;
		} else {
			hostIndices.groups = undefined;
		}
		out.indices = hostIndices;
	}

	return out;
}

function isTrivialLinearRegex(source: string): boolean {
	let inCharClass = false;
	for (let i = 0; i < source.length; i++) {
		const ch = source[i];
		if (ch === "\\") {
			i++;
			continue;
		}
		if (inCharClass) {
			if (ch === "]") inCharClass = false;
			continue;
		}
		if (ch === "[") {
			inCharClass = true;
			continue;
		}
		if (ch === "*" || ch === "+" || ch === "{" || ch === "|") {
			return false;
		}
		if (ch === "?" && (i === 0 || source[i - 1] !== "(")) {
			return false;
		}
	}
	return true;
}

export function timedRegexTest(rx: RegExp, input: string): boolean {
	const timeoutMs = resolveVmTimeoutMs();
	if (input.length < VM_FAST_PATH_LENGTH || isTrivialLinearRegex(rx.source)) {
		return RegExp.prototype.test.call(rx, input);
	}
	const stateful = rx.global || rx.sticky;
	const startLastIndex = stateful && typeof rx.lastIndex === "number" ? rx.lastIndex : 0;
	if (stateful && startLastIndex > input.length) {
		rx.lastIndex = 0;
		return false;
	}
	REGEX_VM_CTX.__source = rx.source;
	REGEX_VM_CTX.__flags = rx.flags;
	REGEX_VM_CTX.__lastIndex = startLastIndex;
	REGEX_VM_CTX.__input = input;
	try {
		REGEX_TEST_SCRIPT.runInContext(REGEX_VM_CTX as unknown as vm.Context, { timeout: timeoutMs });
		const matched = Boolean(REGEX_VM_CTX.__matched);
		const nextLastIndex = Number(REGEX_VM_CTX.__nextLastIndex);
		if (stateful) {
			rx.lastIndex = nextLastIndex;
		}
		return matched;
	} catch (err) {
		handleVmError(err);
	} finally {
		clearVmContext();
	}
}

export function timedRegexExec(rx: RegExp, input: string): RegExpExecArray | null {
	const timeoutMs = resolveVmTimeoutMs();
	if (input.length < VM_FAST_PATH_LENGTH || isTrivialLinearRegex(rx.source)) {
		return RegExp.prototype.exec.call(rx, input);
	}
	const stateful = rx.global || rx.sticky;
	const startLastIndex = stateful && typeof rx.lastIndex === "number" ? rx.lastIndex : 0;
	if (stateful && startLastIndex > input.length) {
		rx.lastIndex = 0;
		return null;
	}
	REGEX_VM_CTX.__source = rx.source;
	REGEX_VM_CTX.__flags = rx.flags;
	REGEX_VM_CTX.__lastIndex = startLastIndex;
	REGEX_VM_CTX.__input = input;
	try {
		REGEX_EXEC_SCRIPT.runInContext(REGEX_VM_CTX as unknown as vm.Context, { timeout: timeoutMs });
		const matched = Boolean(REGEX_VM_CTX.__matched);
		const nextLastIndex = Number(REGEX_VM_CTX.__nextLastIndex);
		const result = matched ? marshalVmExecResult(input) : null;
		if (stateful) {
			rx.lastIndex = nextLastIndex;
		}
		return result;
	} catch (err) {
		handleVmError(err);
	} finally {
		clearVmContext();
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
