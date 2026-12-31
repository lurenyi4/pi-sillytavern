/**
 * Timeout-guarded `node:vm` RegExp execution primitives for untrusted patterns.
 *
 * V8's backtracking Irregexp engine can spend Θ(N^2) uninterruptible C++ CPU
 * time on even a single unanchored unbounded quantifier (e.g. `/a+b/`, `/.*b/`,
 * `/(a)+b/`) against non-matching inputs. Running non-trivial regex subjects
 * inside a reused, isolated `vm.createContext(Object.create(null))` with
 * `{ timeout }` lets V8 cleanly interrupt Irregexp backtracking without
 * hanging the event loop.
 *
 * Security invariant (No Cross-Realm Leak):
 * Every object/array returned to the caller is freshly allocated in the host
 * realm from marshaled primitive fields (`string | number | undefined`), and
 * all temporary VM context properties are cleared in `finally`.
 */

import vm from "node:vm";
import { MAX_REGEX_INPUT_LENGTH } from "./safe-regex.ts";

export const DEFAULT_SAFE_REGEX_TIMEOUT_MS = 200;
export const DEFAULT_SAFE_REGEX_MAX_OUTPUT_LENGTH = 1_000_000;

const VM_FAST_PATH_LENGTH = 128;

export class SafeRegexTimeoutError extends Error {
	constructor(message = "Regex execution timed out") {
		super(message);
		this.name = "SafeRegexTimeoutError";
	}
}

export interface SafeRegexReplaceOptions {
	timeoutMs?: number;
	maxOutputLength?: number;
	maxInputLength?: number;
	/** Always execute inside the timeout-guarded `node:vm` sandbox even for short inputs (< 128 chars). */
	forceVm?: boolean;
}

export type SafeRegexReplacer = string | ((match: string, ...args: unknown[]) => string);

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
	{ filename: "safe-regex-test.vm" },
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
	{ filename: "safe-regex-exec.vm" },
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

function handleVmError(err: unknown): never {
	const code = typeof err === "object" && err !== null ? (err as { code?: unknown }).code : undefined;
	const msg =
		typeof err === "object" && err !== null && typeof (err as { message?: unknown }).message === "string"
			? (err as { message: string }).message
			: String(err);
	if (code === "ERR_SCRIPT_EXECUTION_TIMEOUT" || msg.includes("Script execution timed out")) {
		throw new SafeRegexTimeoutError("Regex execution timed out");
	}
	throw err instanceof Error ? new Error(err.message) : new Error(msg);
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

function advanceRegexIndex(str: string, index: number, unicode: boolean): number {
	if (!unicode || index + 1 >= str.length) return index + 1;
	const first = str.charCodeAt(index);
	if (first < 0xd800 || first > 0xdbff) return index + 1;
	const second = str.charCodeAt(index + 1);
	if (second < 0xdc00 || second > 0xdfff) return index + 1;
	return index + 2;
}

function normalizeTimeoutMs(timeoutMs: number): number {
	if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
		throw new SafeRegexTimeoutError("Regex execution timed out");
	}
	return Math.max(1, Math.ceil(timeoutMs));
}

function normalizeStartLastIndex(rx: RegExp, stateful: boolean): number {
	if (!stateful || typeof rx.lastIndex !== "number" || !Number.isFinite(rx.lastIndex) || rx.lastIndex <= 0) {
		return 0;
	}
	return Math.trunc(rx.lastIndex);
}

/**
 * Executes `rx.test(input)` inside an isolated `node:vm` context with a hard
 * V8 execution timeout, preventing synchronous CPU hangs on adversarial inputs.
 */
export function testSafeRegExpWithTimeout(
	rx: RegExp,
	input: string,
	timeoutMs = DEFAULT_SAFE_REGEX_TIMEOUT_MS,
	forceVm = false,
): boolean {
	const resolvedTimeout = normalizeTimeoutMs(timeoutMs);
	if (!forceVm && (input.length < VM_FAST_PATH_LENGTH || isTrivialLinearRegex(rx.source))) {
		return RegExp.prototype.test.call(rx, input);
	}
	const stateful = rx.global || rx.sticky;
	const startLastIndex = normalizeStartLastIndex(rx, stateful);
	if (stateful && startLastIndex > input.length) {
		rx.lastIndex = 0;
		return false;
	}
	REGEX_VM_CTX.__source = rx.source;
	REGEX_VM_CTX.__flags = rx.flags;
	REGEX_VM_CTX.__lastIndex = startLastIndex;
	REGEX_VM_CTX.__input = input;
	try {
		REGEX_TEST_SCRIPT.runInContext(REGEX_VM_CTX as unknown as vm.Context, { timeout: resolvedTimeout });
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

/**
 * Executes `rx.exec(input)` inside an isolated `node:vm` context with a hard
 * V8 execution timeout, marshaling all match data into fresh host-realm objects.
 */
export function execSafeRegExpWithTimeout(
	rx: RegExp,
	input: string,
	timeoutMs = DEFAULT_SAFE_REGEX_TIMEOUT_MS,
	forceVm = false,
): RegExpExecArray | null {
	const resolvedTimeout = normalizeTimeoutMs(timeoutMs);
	if (!forceVm && (input.length < VM_FAST_PATH_LENGTH || isTrivialLinearRegex(rx.source))) {
		return RegExp.prototype.exec.call(rx, input);
	}
	const stateful = rx.global || rx.sticky;
	const startLastIndex = normalizeStartLastIndex(rx, stateful);
	if (stateful && startLastIndex > input.length) {
		rx.lastIndex = 0;
		return null;
	}
	REGEX_VM_CTX.__source = rx.source;
	REGEX_VM_CTX.__flags = rx.flags;
	REGEX_VM_CTX.__lastIndex = startLastIndex;
	REGEX_VM_CTX.__input = input;
	try {
		REGEX_EXEC_SCRIPT.runInContext(REGEX_VM_CTX as unknown as vm.Context, { timeout: resolvedTimeout });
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

function isAsciiDigit(code: number): boolean {
	return code >= 48 && code <= 57;
}

interface ReplaceBudget {
	total: number;
	readonly max: number;
}

function pushBoundedSlice(chunks: string[], str: string, start: number, end: number, budget: ReplaceBudget): void {
	const len = end - start;
	if (len <= 0) return;
	budget.total += len;
	if (budget.total > budget.max) {
		throw new RangeError(`Regex replacement output exceeds maximum length (${budget.max} chars)`);
	}
	chunks.push(str.slice(start, end));
}

function pushBoundedString(chunks: string[], s: string, budget: ReplaceBudget): void {
	if (s.length === 0) return;
	budget.total += s.length;
	if (budget.total > budget.max) {
		throw new RangeError(`Regex replacement output exceeds maximum length (${budget.max} chars)`);
	}
	chunks.push(s);
}

function expandReplacementTemplate(
	template: string,
	matched: string,
	str: string,
	position: number,
	captures: Array<string | undefined>,
	namedGroups: Record<string, string | undefined> | undefined,
	chunks: string[],
	budget: ReplaceBudget,
): void {
	const tailPos = position + matched.length;
	let i = 0;
	let literalStart = 0;

	const flushLiteral = (end: number) => {
		if (end > literalStart) {
			pushBoundedSlice(chunks, template, literalStart, end, budget);
		}
	};

	while (i < template.length) {
		const dollar = template.indexOf("$", i);
		if (dollar === -1 || dollar + 1 >= template.length) break;
		const next = template[dollar + 1];

		if (next === "$") {
			flushLiteral(dollar);
			pushBoundedString(chunks, "$", budget);
			i = dollar + 2;
			literalStart = i;
			continue;
		}
		if (next === "&") {
			flushLiteral(dollar);
			pushBoundedString(chunks, matched, budget);
			i = dollar + 2;
			literalStart = i;
			continue;
		}
		if (next === "`") {
			flushLiteral(dollar);
			pushBoundedSlice(chunks, str, 0, position, budget);
			i = dollar + 2;
			literalStart = i;
			continue;
		}
		if (next === "'") {
			flushLiteral(dollar);
			pushBoundedSlice(chunks, str, tailPos, str.length, budget);
			i = dollar + 2;
			literalStart = i;
			continue;
		}
		if (next === "<" && namedGroups !== undefined) {
			const closeAngle = template.indexOf(">", dollar + 2);
			if (closeAngle !== -1) {
				flushLiteral(dollar);
				const groupVal = namedGroups[template.slice(dollar + 2, closeAngle)];
				if (groupVal !== undefined) pushBoundedString(chunks, groupVal, budget);
				i = closeAngle + 1;
				literalStart = i;
				continue;
			}
		}
		const d1 = template.charCodeAt(dollar + 1);
		if (isAsciiDigit(d1)) {
			const hasD2 = dollar + 2 < template.length && isAsciiDigit(template.charCodeAt(dollar + 2));
			let idx = hasD2 ? (d1 - 48) * 10 + (template.charCodeAt(dollar + 2) - 48) : d1 - 48;
			let tokenLen = hasD2 ? 3 : 2;
			if (hasD2 && (idx === 0 || idx > captures.length)) {
				const single = d1 - 48;
				if (single >= 1 && single <= captures.length) {
					idx = single;
					tokenLen = 2;
				}
			}
			if (idx >= 1 && idx <= captures.length) {
				flushLiteral(dollar);
				const captureVal = captures[idx - 1];
				if (captureVal !== undefined) pushBoundedString(chunks, captureVal, budget);
				i = dollar + tokenLen;
				literalStart = i;
				continue;
			}
		}
		i = dollar + 1;
	}

	flushLiteral(template.length);
}

/**
 * Timeout- and output-length-bounded RegExp replacement using
 * `execSafeRegExpWithTimeout`. Enforces a shared wall-clock deadline across all
 * global matches, `maxInputLength`, and `maxOutputLength`.
 */
export function replaceSafeRegExpWithTimeout(
	str: string,
	rx: RegExp,
	replacer: SafeRegexReplacer,
	options: SafeRegexReplaceOptions = {},
): string {
	const timeoutMs = normalizeTimeoutMs(options.timeoutMs ?? DEFAULT_SAFE_REGEX_TIMEOUT_MS);
	const maxOutputLength = options.maxOutputLength ?? DEFAULT_SAFE_REGEX_MAX_OUTPUT_LENGTH;
	const maxInputLength = options.maxInputLength ?? MAX_REGEX_INPUT_LENGTH;

	if (str.length > maxInputLength) {
		throw new RangeError(`Regex input length exceeds maximum (${maxInputLength} chars)`);
	}

	const deadline = Date.now() + timeoutMs;
	const budget: ReplaceBudget = { total: 0, max: maxOutputLength };
	const chunks: string[] = [];
	const global = rx.global;
	const unicode = rx.unicode;

	const appendReplacement = (match: RegExpExecArray): void => {
		const captures: Array<string | undefined> = [];
		for (let i = 1; i < match.length; i++) {
			captures.push(match[i]);
		}
		if (typeof replacer === "function") {
			const args: unknown[] = [...captures, match.index, str];
			if (match.groups !== undefined) args.push(match.groups);
			const rendered = String(replacer(match[0], ...args));
			pushBoundedString(chunks, rendered, budget);
		} else {
			expandReplacementTemplate(replacer, match[0], str, match.index, captures, match.groups, chunks, budget);
		}
	};

	const forceVm = Boolean(options.forceVm);

	if (!global) {
		const match = execSafeRegExpWithTimeout(rx, str, timeoutMs, forceVm);
		if (!match) return str;
		pushBoundedSlice(chunks, str, 0, match.index, budget);
		appendReplacement(match);
		pushBoundedSlice(chunks, str, match.index + match[0].length, str.length, budget);
		return chunks.join("");
	}

	rx.lastIndex = 0;
	let lastAppendPos = 0;
	while (true) {
		const remaining = deadline - Date.now();
		if (remaining <= 0) {
			throw new SafeRegexTimeoutError("Regex execution timed out");
		}
		const match = execSafeRegExpWithTimeout(rx, str, remaining, forceVm);
		if (!match) break;
		pushBoundedSlice(chunks, str, lastAppendPos, match.index, budget);
		appendReplacement(match);
		lastAppendPos = match.index + match[0].length;
		if (match[0] === "") {
			rx.lastIndex = advanceRegexIndex(str, rx.lastIndex, unicode);
		}
	}

	if (lastAppendPos === 0 && chunks.length === 0) return str;
	pushBoundedSlice(chunks, str, lastAppendPos, str.length, budget);
	return chunks.join("");
}
