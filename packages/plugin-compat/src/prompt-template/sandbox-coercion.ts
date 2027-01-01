/**
 * Bounded string coercion and guarded-function wrapper unwrapping for the
 * pure-TypeScript prompt-template sandbox interpreter.
 *
 * Shares a cumulative char + visited-node budget across recursive Array,
 * Error, RegExp, and URLSearchParams string coercions so zero-char DAGs
 * fail fast instead of traversing exponentially.
 */

export const MAX_COERCION_DEPTH = 256;

export interface BoundedStringCoercionOptions {
	maxStringLength: number;
	maxArrayLength: number;
	maxDepth?: number;
	sanitizeError: <T extends Error>(err: T) => T;
}

export interface StringCoercionBudget {
	total: number;
	nodes: number;
	depth: number;
}

export interface ActiveCoercionState {
	budget: StringCoercionBudget;
	visited: Set<object>;
}

let activeCoercionState: ActiveCoercionState | null = null;
let activeExecutionTick: (() => void) | undefined;
let activeExecutionRemainingMs: (() => number) | undefined;

export function withExecutionTick<T>(tick: (() => void) | undefined, fn: () => T, getRemainingMs?: () => number): T {
	const nextTick = tick ?? activeExecutionTick;
	const nextRemaining = getRemainingMs ?? activeExecutionRemainingMs;
	if (nextTick === activeExecutionTick && nextRemaining === activeExecutionRemainingMs) {
		return fn();
	}
	const prevTick = activeExecutionTick;
	const prevRemaining = activeExecutionRemainingMs;
	activeExecutionTick = nextTick;
	activeExecutionRemainingMs = nextRemaining;
	try {
		return fn();
	} finally {
		activeExecutionTick = prevTick;
		activeExecutionRemainingMs = prevRemaining;
	}
}

export interface ExecutionTickContext {
	tick: (() => void) | undefined;
	getRemainingMs: (() => number) | undefined;
}

export function captureExecutionTickContext(): ExecutionTickContext {
	return {
		tick: activeExecutionTick,
		getRemainingMs: activeExecutionRemainingMs,
	};
}

export function tickActiveExecution(): void {
	activeExecutionTick?.();
}

export function getActiveExecutionRemainingMs(): number | undefined {
	return activeExecutionRemainingMs?.();
}

export function withCoercionBudget<T>(fn: (state: ActiveCoercionState) => T): T {
	if (activeCoercionState !== null) {
		return fn(activeCoercionState);
	}
	const state: ActiveCoercionState = {
		budget: { total: 0, nodes: 0, depth: 0 },
		visited: new Set(),
	};
	activeCoercionState = state;
	try {
		return fn(state);
	} finally {
		activeCoercionState = null;
	}
}

export function mapWithCoercionBudget<T, R>(items: readonly T[], fn: (item: T, index: number) => R): R[] {
	return withCoercionBudget(() =>
		items.map((item, i) => {
			tickActiveExecution();
			return fn(item, i);
		}),
	);
}

export function isGuardedCoercionFunction(rawFn: unknown): boolean {
	return (
		rawFn === Array.prototype.toString ||
		rawFn === Array.prototype.toLocaleString ||
		rawFn === Array.prototype.join ||
		rawFn === Error.prototype.toString ||
		rawFn === RegExp.prototype.toString ||
		rawFn === Object.prototype.toLocaleString ||
		rawFn === URLSearchParams.prototype.toString
	);
}

export function dispatchKnownCoercionMethod(
	rawFn: unknown,
	obj: Record<PropertyKey, unknown>,
	context: string,
	budget: StringCoercionBudget,
	visited: Set<object>,
	options: BoundedStringCoercionOptions,
): string | undefined {
	if (rawFn === Array.prototype.toString || rawFn === Array.prototype.join) {
		return boundedArrayJoinWithBudget(obj, ",", context, budget, visited, false, [], options);
	}
	if (rawFn === Array.prototype.toLocaleString) {
		return boundedArrayJoinWithBudget(obj, ",", context, budget, visited, true, [], options);
	}
	if (rawFn === Error.prototype.toString) {
		return boundedErrorToStringWithBudget(obj, context, budget, visited, options);
	}
	if (rawFn === RegExp.prototype.toString) {
		return boundedRegExpToStringWithBudget(obj, context, budget, visited, options);
	}
	return undefined;
}

const guardedWrapperToRaw = new WeakMap<object, unknown>();

export function registerGuardedFunctionWrapper(wrapped: object, raw: unknown): void {
	guardedWrapperToRaw.set(wrapped, raw);
}

export function unwrapGuardedFunction(fn: unknown): unknown {
	if (typeof fn !== "function") return fn;
	return guardedWrapperToRaw.get(fn) ?? fn;
}

function safeToNumberWithBudget(
	value: unknown,
	context: string,
	budget: StringCoercionBudget,
	visited: Set<object>,
	options: BoundedStringCoercionOptions,
): number {
	if (value === null || value === undefined || (typeof value !== "object" && typeof value !== "function")) {
		return Number(value);
	}
	const obj = value as Record<PropertyKey, unknown>;
	return withCoercionDepth(budget, context, options, () => {
		if (typeof obj.valueOf === "function") {
			const rawValueOf = unwrapGuardedFunction(obj.valueOf);
			if (rawValueOf !== Object.prototype.valueOf) {
				const knownValueOf = dispatchKnownCoercionMethod(rawValueOf, obj, context, budget, visited, options);
				if (knownValueOf !== undefined) {
					return Number(knownValueOf);
				}
				consumeNodeBudget(budget, context, options);
				const prim = (obj.valueOf as () => unknown).call(value);
				if (prim === null || (typeof prim !== "object" && typeof prim !== "function")) {
					return Number(prim);
				}
			}
		}
		return Number(safeToStringWithBudget(value, context, budget, visited, options));
	});
}

function getArrayLikeLengthLocal(
	target: unknown,
	context: string,
	budget: StringCoercionBudget,
	visited: Set<object>,
	options: BoundedStringCoercionOptions,
): number {
	if (Array.isArray(target)) return target.length;
	if (target === null || target === undefined) return 0;
	const rawLen = safeToNumberWithBudget(
		(target as Record<PropertyKey, unknown>).length,
		context,
		budget,
		visited,
		options,
	);
	if (Number.isNaN(rawLen) || rawLen <= 0) return 0;
	return Math.floor(rawLen);
}

function assertArrayCap(len: number, context: string, options: BoundedStringCoercionOptions): void {
	if (!Number.isFinite(len) || len < 0 || len > options.maxArrayLength) {
		throw options.sanitizeError(new RangeError(`${context} exceeds maximum sandbox limit (${options.maxArrayLength})`));
	}
}

function consumeNodeBudget(budget: StringCoercionBudget, context: string, options: BoundedStringCoercionOptions): void {
	tickActiveExecution();
	budget.nodes++;
	if (budget.nodes > options.maxArrayLength) {
		throw options.sanitizeError(
			new RangeError(`${context} exceeds maximum sandbox limit (${options.maxArrayLength} nodes)`),
		);
	}
}

function addBudgetLength(
	budget: StringCoercionBudget,
	delta: number,
	context: string,
	options: BoundedStringCoercionOptions,
): void {
	budget.total += delta;
	if (budget.total > options.maxStringLength) {
		throw options.sanitizeError(
			new RangeError(`${context} exceeds maximum sandbox limit (${options.maxStringLength} chars)`),
		);
	}
}

function withCoercionDepth<T>(
	budget: StringCoercionBudget,
	context: string,
	options: BoundedStringCoercionOptions,
	fn: () => T,
): T {
	const maxDepth = options.maxDepth ?? MAX_COERCION_DEPTH;
	budget.depth++;
	if (budget.depth > maxDepth) {
		budget.depth--;
		throw options.sanitizeError(new RangeError(`${context} nesting depth exceeds maximum sandbox limit (${maxDepth})`));
	}
	try {
		return fn();
	} finally {
		budget.depth--;
	}
}

export function boundedArrayJoinWithBudget(
	target: unknown,
	sep: string,
	context: string,
	budget: StringCoercionBudget,
	visited: Set<object>,
	useLocale: boolean,
	localeArgs: unknown[],
	options: BoundedStringCoercionOptions,
): string {
	return withCoercionDepth(budget, context, options, () => {
		consumeNodeBudget(budget, context, options);
		const objRef = (typeof target === "object" || typeof target === "function") && target !== null ? target : null;
		if (objRef) {
			if (visited.has(objRef)) return "";
			visited.add(objRef);
		}
		try {
			const len = getArrayLikeLengthLocal(target, context, budget, visited, options);
			assertArrayCap(len, context, options);
			if (len > 1) addBudgetLength(budget, (len - 1) * sep.length, context, options);
			const arrObj = target as Record<number, unknown>;
			const parts: string[] = new Array(len);
			for (let i = 0; i < len; i++) {
				tickActiveExecution();
				const el = arrObj[i];
				if (el === null || el === undefined) {
					parts[i] = "";
					continue;
				}
				if (useLocale) {
					const toLocaleFn = (el as { toLocaleString?: unknown }).toLocaleString;
					const rawToLocaleFn = unwrapGuardedFunction(toLocaleFn);
					if (Array.isArray(el) || rawToLocaleFn === Array.prototype.toLocaleString) {
						parts[i] = boundedArrayJoinWithBudget(el, ",", context, budget, visited, true, localeArgs, options);
					} else if (
						typeof toLocaleFn !== "function" ||
						rawToLocaleFn === Object.prototype.toLocaleString ||
						rawToLocaleFn === URLSearchParams.prototype.toString ||
						el instanceof Error ||
						el instanceof RegExp ||
						el instanceof URLSearchParams
					) {
						parts[i] = safeToStringWithBudget(el, context, budget, visited, options);
					} else if (rawToLocaleFn === Array.prototype.toString || rawToLocaleFn === Array.prototype.join) {
						parts[i] = boundedArrayJoinWithBudget(el, ",", context, budget, visited, false, [], options);
					} else if (rawToLocaleFn === Error.prototype.toString && typeof el === "object") {
						parts[i] = boundedErrorToStringWithBudget(
							el as Record<PropertyKey, unknown>,
							context,
							budget,
							visited,
							options,
						);
					} else if (rawToLocaleFn === RegExp.prototype.toString && typeof el === "object") {
						parts[i] = boundedRegExpToStringWithBudget(
							el as Record<PropertyKey, unknown>,
							context,
							budget,
							visited,
							options,
						);
					} else {
						const loc = (toLocaleFn as (...a: unknown[]) => unknown).apply(el, localeArgs);
						parts[i] = safeToStringWithBudget(loc, context, budget, visited, options);
					}
				} else {
					parts[i] = safeToStringWithBudget(el, context, budget, visited, options);
				}
			}
			return parts.join(sep);
		} finally {
			if (objRef) visited.delete(objRef);
		}
	});
}

export function boundedErrorToStringWithBudget(
	obj: Record<PropertyKey, unknown>,
	context: string,
	budget: StringCoercionBudget,
	visited: Set<object>,
	options: BoundedStringCoercionOptions,
): string {
	return withCoercionDepth(budget, context, options, () => {
		consumeNodeBudget(budget, context, options);
		if (visited.has(obj)) return "";
		visited.add(obj);
		try {
			const rawName = obj.name;
			const name = rawName === undefined ? "Error" : safeToStringWithBudget(rawName, context, budget, visited, options);
			if (rawName === undefined) {
				addBudgetLength(budget, name.length, context, options);
			}
			const rawMsg = obj.message;
			const msg = rawMsg === undefined ? "" : safeToStringWithBudget(rawMsg, context, budget, visited, options);
			if (name === "") return msg;
			if (msg === "") return name;
			addBudgetLength(budget, 2, context, options);
			return `${name}: ${msg}`;
		} finally {
			visited.delete(obj);
		}
	});
}

export function boundedRegExpToStringWithBudget(
	obj: Record<PropertyKey, unknown>,
	context: string,
	budget: StringCoercionBudget,
	visited: Set<object>,
	options: BoundedStringCoercionOptions,
): string {
	return withCoercionDepth(budget, context, options, () => {
		consumeNodeBudget(budget, context, options);
		if (visited.has(obj)) return "";
		visited.add(obj);
		try {
			const source = safeToStringWithBudget(obj.source, context, budget, visited, options);
			const flags = safeToStringWithBudget(obj.flags, context, budget, visited, options);
			addBudgetLength(budget, 2, context, options);
			return `/${source}/${flags}`;
		} finally {
			visited.delete(obj);
		}
	});
}

export function safeToStringWithBudget(
	value: unknown,
	context: string,
	budget: StringCoercionBudget,
	visited: Set<object>,
	options: BoundedStringCoercionOptions,
): string {
	const addLen = (delta: number) => addBudgetLength(budget, delta, context, options);
	if (typeof value === "string") {
		addLen(value.length);
		return value;
	}
	if (
		value === null ||
		value === undefined ||
		typeof value === "number" ||
		typeof value === "boolean" ||
		typeof value === "bigint" ||
		typeof value === "symbol"
	) {
		const s = String(value);
		addLen(s.length);
		return s;
	}
	if (value instanceof URLSearchParams) {
		consumeNodeBudget(budget, context, options);
		let count = 0;
		for (const [k, v] of value) {
			count++;
			consumeNodeBudget(budget, context, options);
			assertArrayCap(count, context, options);
			addLen((count > 1 ? 1 : 0) + new URLSearchParams([[k, v]]).toString().length);
		}
		return value.toString();
	}
	if (typeof value === "object" || typeof value === "function") {
		return withCoercionDepth(budget, context, options, () => {
			const obj = value as Record<PropertyKey, unknown>;
			if (typeof obj.toString === "function") {
				const rawToString = unwrapGuardedFunction(obj.toString);
				const known = dispatchKnownCoercionMethod(rawToString, obj, context, budget, visited, options);
				if (known !== undefined) return known;
				consumeNodeBudget(budget, context, options);
				if (rawToString === Object.prototype.toString) {
					const s = Object.prototype.toString.call(value);
					addLen(s.length);
					return s;
				}
				const prim = (obj.toString as () => unknown).call(value);
				if (prim === null || (typeof prim !== "object" && typeof prim !== "function")) {
					if (typeof prim === "symbol") {
						throw options.sanitizeError(new TypeError("Cannot convert a Symbol value to a string"));
					}
					return safeToStringWithBudget(prim, context, budget, visited, options);
				}
			}
			if (typeof obj.valueOf === "function") {
				const rawValueOf = unwrapGuardedFunction(obj.valueOf);
				const known = dispatchKnownCoercionMethod(rawValueOf, obj, context, budget, visited, options);
				if (known !== undefined) return known;
				consumeNodeBudget(budget, context, options);
				if (rawValueOf !== Object.prototype.valueOf) {
					const prim = (obj.valueOf as () => unknown).call(value);
					if (prim === null || (typeof prim !== "object" && typeof prim !== "function")) {
						if (typeof prim === "symbol") {
							throw options.sanitizeError(new TypeError("Cannot convert a Symbol value to a string"));
						}
						return safeToStringWithBudget(prim, context, budget, visited, options);
					}
				}
			}
			throw options.sanitizeError(new TypeError("Cannot convert object to primitive value"));
		});
	}
	const s = String(value);
	addLen(s.length);
	return s;
}
