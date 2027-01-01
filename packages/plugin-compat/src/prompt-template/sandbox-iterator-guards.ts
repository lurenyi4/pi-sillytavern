/** Bounded iterator wrappers and ES2025 `Iterator.prototype` helper guards. */

import {
	assertSafeArrayLength,
	getArrayLikeLength,
	MAX_SANDBOX_ARRAY_LENGTH,
	safeToNumber,
	sanitizeSandboxError,
} from "./sandbox-bounds.ts";

import { captureExecutionTickContext, MAX_COERCION_DEPTH, withExecutionTick } from "./sandbox-coercion.ts";

export const MAX_ITERATOR_CHAIN_DEPTH = MAX_COERCION_DEPTH;

const HELPER_ITERATOR_CHAIN_DEPTH = new WeakMap<object, number>();
const ITERATOR_DEPTH_LIMIT_ERRORS = new WeakSet<Error>();
let activeIteratorStepDepth = 0;
let activeIteratorCloseDepth = 0;

function createIteratorDepthError(context: string): RangeError {
	const err = sanitizeSandboxError(
		new RangeError(`${context} nesting depth exceeds maximum sandbox limit (${MAX_ITERATOR_CHAIN_DEPTH})`),
	);
	ITERATOR_DEPTH_LIMIT_ERRORS.add(err);
	return err;
}

function getUnderlyingChainDepth(record?: IteratorRecord): number {
	if (!record) return 0;
	let depth = HELPER_ITERATOR_CHAIN_DEPTH.get(record.iterator) ?? 0;
	const nextDepth = HELPER_ITERATOR_CHAIN_DEPTH.get(record.nextMethod) ?? 0;
	if (nextDepth > depth) depth = nextDepth;
	try {
		const returnMethod = record.iterator.return;
		if (typeof returnMethod === "function") {
			const returnDepth = HELPER_ITERATOR_CHAIN_DEPTH.get(returnMethod) ?? 0;
			if (returnDepth > depth) depth = returnDepth;
		}
	} catch {
		// Ignore getter errors while inspecting chain depth
	}
	return depth;
}

type BuiltinFn = (...args: unknown[]) => unknown;

interface IteratorRecord {
	iterator: Record<PropertyKey, unknown>;
	nextMethod: () => unknown;
}

const ITERATOR_PROTOTYPE: object | null = (() => {
	const fromGlobal = (globalThis as { Iterator?: { prototype?: object } }).Iterator?.prototype;
	if (fromGlobal && typeof fromGlobal === "object") return fromGlobal;
	try {
		const arrayIterProto = Object.getPrototypeOf([][Symbol.iterator]());
		const iterProto = arrayIterProto ? Object.getPrototypeOf(arrayIterProto) : null;
		return iterProto && iterProto !== Object.prototype ? iterProto : null;
	} catch {
		return null;
	}
})();

const ITERATOR_HELPER_NAMES = [
	"toArray",
	"drop",
	"take",
	"forEach",
	"reduce",
	"find",
	"some",
	"every",
	"map",
	"filter",
	"flatMap",
] as const;

type IteratorHelperName = (typeof ITERATOR_HELPER_NAMES)[number];

const ITERATOR_HELPER_MAP = new Map<BuiltinFn, IteratorHelperName>();
if (ITERATOR_PROTOTYPE) {
	for (const name of ITERATOR_HELPER_NAMES) {
		const fn = Object.getOwnPropertyDescriptor(ITERATOR_PROTOTYPE, name)?.value;
		if (typeof fn === "function") ITERATOR_HELPER_MAP.set(fn as BuiltinFn, name);
	}
}

export const ITERATOR_PROTOTYPE_FUNCTIONS: ReadonlyArray<BuiltinFn> = Array.from(ITERATOR_HELPER_MAP.keys());

const DONE_RESULT: IteratorResult<unknown> = { value: undefined, done: true };

function closeIteratorSafely(iterator: Record<PropertyKey, unknown>): void {
	if (activeIteratorCloseDepth >= MAX_ITERATOR_CHAIN_DEPTH) {
		throw createIteratorDepthError("Iterator.return");
	}
	activeIteratorCloseDepth++;
	try {
		const returnMethod = iterator.return;
		if (typeof returnMethod === "function") (returnMethod as () => unknown).call(iterator);
	} catch (err) {
		if (err instanceof Error && ITERATOR_DEPTH_LIMIT_ERRORS.has(err)) {
			throw err;
		}
		// Suppress secondary error during abrupt iterator close
	} finally {
		activeIteratorCloseDepth--;
	}
}

function assertIteratorObject(callThis: unknown, context: string): Record<PropertyKey, unknown> {
	if (callThis === null || (typeof callThis !== "object" && typeof callThis !== "function")) {
		throw sanitizeSandboxError(new TypeError(`${context} called on non-object receiver`));
	}
	return callThis as Record<PropertyKey, unknown>;
}

function getIteratorDirect(callThis: unknown, context: string): IteratorRecord {
	const iterator = assertIteratorObject(callThis, context);
	const nextMethod = iterator.next;
	if (typeof nextMethod !== "function") {
		throw sanitizeSandboxError(new TypeError(`${context} requires an iterator with a callable .next() method`));
	}
	return { iterator, nextMethod: nextMethod as () => unknown };
}

function stepIterator(
	record: IteratorRecord,
	context: string,
): { done: true; value: unknown } | { done: false; value: unknown } {
	if (activeIteratorStepDepth >= MAX_ITERATOR_CHAIN_DEPTH) {
		throw createIteratorDepthError(context);
	}
	activeIteratorStepDepth++;
	try {
		const result = record.nextMethod.call(record.iterator);
		if (result === null || (typeof result !== "object" && typeof result !== "function")) {
			throw sanitizeSandboxError(new TypeError(`${context} iterator .next() did not return an object`));
		}
		const rec = result as { done?: unknown; value?: unknown };
		return rec.done ? { done: true, value: rec.value } : { done: false, value: rec.value };
	} finally {
		activeIteratorStepDepth--;
	}
}

function makeHelperIterator(
	onNext: () => IteratorResult<unknown>,
	onClose: () => void,
	underlyingRecord?: IteratorRecord,
	context = "Iterator",
): IterableIterator<unknown> {
	const nextDepth = getUnderlyingChainDepth(underlyingRecord) + 1;
	if (nextDepth > MAX_ITERATOR_CHAIN_DEPTH) {
		if (underlyingRecord) {
			closeIteratorSafely(underlyingRecord.iterator);
		}
		throw createIteratorDepthError(context);
	}
	const capturedCtx = captureExecutionTickContext();
	let closed = false;
	const closeOnce = () => {
		if (!closed) {
			closed = true;
			withExecutionTick(capturedCtx.tick, onClose, capturedCtx.getRemainingMs);
		}
	};
	const wrapper = (ITERATOR_PROTOTYPE ? Object.create(ITERATOR_PROTOTYPE) : {}) as Record<PropertyKey, unknown>;
	const nextFn = () => {
		if (closed) return DONE_RESULT;
		try {
			const res = withExecutionTick(capturedCtx.tick, onNext, capturedCtx.getRemainingMs);
			if (res.done) closed = true;
			return res;
		} catch (err) {
			closeOnce();
			throw err;
		}
	};
	const returnFn = () => {
		closeOnce();
		return DONE_RESULT;
	};
	wrapper.next = nextFn;
	wrapper.return = returnFn;
	wrapper[Symbol.iterator] = function (this: unknown) {
		return this;
	};
	HELPER_ITERATOR_CHAIN_DEPTH.set(wrapper, nextDepth);
	HELPER_ITERATOR_CHAIN_DEPTH.set(nextFn, nextDepth);
	HELPER_ITERATOR_CHAIN_DEPTH.set(returnFn, nextDepth);
	return wrapper as unknown as IterableIterator<unknown>;
}

/**
 * Wraps a live native iterator (`Array.prototype.values`/`keys`/`entries`,
 * `String.prototype.matchAll`, `String.prototype[Symbol.iterator]`, `Set`,
 * `Map`, `URLSearchParams`) so it can never yield more than `maxSteps` items,
 * even if the underlying container or array-like `.length` is mutated later.
 */
function tickOrClose(onTick: (() => void) | undefined, iterator: Record<PropertyKey, unknown>): void {
	if (!onTick) return;
	try {
		onTick();
	} catch (err) {
		closeIteratorSafely(iterator);
		throw err;
	}
}

export function createBoundedIterator(
	rawIter: Iterator<unknown>,
	context: string,
	maxSteps = MAX_SANDBOX_ARRAY_LENGTH,
	onTick?: () => void,
): IterableIterator<unknown> {
	const record = getIteratorDirect(rawIter, context);
	let yielded = 0;

	return makeHelperIterator(
		() => {
			onTick?.();
			const step = stepIterator(record, context);
			if (step.done) return { value: step.value, done: true };
			yielded++;
			if (yielded > maxSteps) {
				throw sanitizeSandboxError(new RangeError(`${context} exceeds maximum sandbox limit (${maxSteps})`));
			}
			return { value: step.value, done: false };
		},
		() => closeIteratorSafely(record.iterator),
		record,
		context,
	);
}

/** Pure-TS bounded array/array-like iterator for `Array.prototype.{values,keys,entries}`. */
export function createBoundedArrayIterator(
	target: unknown,
	kind: "values" | "keys" | "entries",
	maxSteps = MAX_SANDBOX_ARRAY_LENGTH,
	onTick?: () => void,
): IterableIterator<unknown> {
	let index = 0;
	let done = false;
	const rec = target as Record<number, unknown>;

	return makeHelperIterator(
		() => {
			if (done) return DONE_RESULT;
			onTick?.();
			const len = Array.isArray(target) ? target.length : getArrayLikeLength(target);
			if (index >= len) {
				done = true;
				return DONE_RESULT;
			}
			const i = index;
			index++;
			if (index > maxSteps) {
				throw sanitizeSandboxError(new RangeError(`Array iterator exceeds maximum sandbox limit (${maxSteps})`));
			}
			const value = kind === "keys" ? i : kind === "entries" ? [i, rec[i]] : rec[i];
			return { value, done: false };
		},
		() => {
			done = true;
		},
		undefined,
		"Array iterator",
	);
}

function coerceIteratorLimit(rawLimit: unknown, iterator: Record<PropertyKey, unknown>, context: string): number {
	let numLimit: number;
	try {
		numLimit = safeToNumber(rawLimit, context);
	} catch (err) {
		closeIteratorSafely(iterator);
		throw err;
	}
	if (Number.isNaN(numLimit)) {
		closeIteratorSafely(iterator);
		throw sanitizeSandboxError(new RangeError(`${context} limit must not be NaN`));
	}
	const intLimit =
		numLimit === Number.POSITIVE_INFINITY || numLimit === Number.NEGATIVE_INFINITY ? numLimit : Math.trunc(numLimit);
	if (intLimit < 0) {
		closeIteratorSafely(iterator);
		throw sanitizeSandboxError(new RangeError(`${context} limit must be non-negative`));
	}
	return intLimit === 0 ? 0 : intLimit;
}

function assertCallableCallback(
	callback: unknown,
	iterator: Record<PropertyKey, unknown>,
	context: string,
): (...args: unknown[]) => unknown {
	if (typeof callback !== "function") {
		closeIteratorSafely(iterator);
		throw sanitizeSandboxError(new TypeError(`${context} callback must be a function`));
	}
	return callback as (...args: unknown[]) => unknown;
}

function getFlattenableIterator(mapped: unknown, context: string): IteratorRecord {
	if (mapped === null || (typeof mapped !== "object" && typeof mapped !== "function")) {
		throw sanitizeSandboxError(new TypeError(`${context} mapper must return an iterable or iterator object`));
	}
	const mappedRec = mapped as Record<PropertyKey, unknown>;
	const iterMethod = mappedRec[Symbol.iterator];
	if (iterMethod !== undefined && iterMethod !== null) {
		if (typeof iterMethod !== "function") {
			throw sanitizeSandboxError(new TypeError(`${context} mapper result [Symbol.iterator] is not callable`));
		}
		return getIteratorDirect((iterMethod as () => unknown).call(mapped), context);
	}
	return getIteratorDirect(mapped, context);
}

function createDropIterator(record: IteratorRecord, intLimit: number, onTick?: () => void): IterableIterator<unknown> {
	let remaining = intLimit;
	let pulled = 0;

	return makeHelperIterator(
		() => {
			while (remaining > 0) {
				onTick?.();
				const skipped = stepIterator(record, "Iterator.drop");
				if (skipped.done) return DONE_RESULT;
				pulled++;
				assertSafeArrayLength(pulled, "Iterator.drop");
				remaining--;
			}
			onTick?.();
			const step = stepIterator(record, "Iterator.drop");
			if (step.done) return DONE_RESULT;
			pulled++;
			assertSafeArrayLength(pulled, "Iterator.drop");
			return { value: step.value, done: false };
		},
		() => closeIteratorSafely(record.iterator),
		record,
		"Iterator.drop",
	);
}

function createTakeIterator(record: IteratorRecord, intLimit: number, onTick?: () => void): IterableIterator<unknown> {
	let remaining = intLimit;
	let pulled = 0;

	return makeHelperIterator(
		() => {
			if (remaining === 0) {
				closeIteratorSafely(record.iterator);
				return DONE_RESULT;
			}
			onTick?.();
			const step = stepIterator(record, "Iterator.take");
			if (step.done) return DONE_RESULT;
			pulled++;
			assertSafeArrayLength(pulled, "Iterator.take");
			remaining--;
			return { value: step.value, done: false };
		},
		() => closeIteratorSafely(record.iterator),
		record,
		"Iterator.take",
	);
}

function createMapIterator(
	record: IteratorRecord,
	mapper: (...args: unknown[]) => unknown,
	onTick?: () => void,
): IterableIterator<unknown> {
	let counter = 0;

	return makeHelperIterator(
		() => {
			onTick?.();
			const step = stepIterator(record, "Iterator.map");
			if (step.done) return DONE_RESULT;
			counter++;
			assertSafeArrayLength(counter, "Iterator.map");
			return { value: mapper(step.value, counter - 1), done: false };
		},
		() => closeIteratorSafely(record.iterator),
		record,
		"Iterator.map",
	);
}

function createFilterIterator(
	record: IteratorRecord,
	predicate: (...args: unknown[]) => unknown,
	onTick?: () => void,
): IterableIterator<unknown> {
	let counter = 0;

	return makeHelperIterator(
		() => {
			while (true) {
				onTick?.();
				const step = stepIterator(record, "Iterator.filter");
				if (step.done) return DONE_RESULT;
				counter++;
				assertSafeArrayLength(counter, "Iterator.filter");
				if (predicate(step.value, counter - 1)) {
					return { value: step.value, done: false };
				}
			}
		},
		() => closeIteratorSafely(record.iterator),
		record,
		"Iterator.filter",
	);
}

function createFlatMapIterator(
	record: IteratorRecord,
	mapper: (...args: unknown[]) => unknown,
	onTick?: () => void,
): IterableIterator<unknown> {
	let outerCounter = 0;
	let totalSteps = 0;
	let totalYielded = 0;
	let innerRecord: IteratorRecord | null = null;

	return makeHelperIterator(
		() => {
			while (true) {
				if (innerRecord !== null) {
					onTick?.();
					totalSteps++;
					assertSafeArrayLength(totalSteps, "Iterator.flatMap");
					const innerStep = stepIterator(innerRecord, "Iterator.flatMap");
					if (!innerStep.done) {
						totalYielded++;
						assertSafeArrayLength(totalYielded, "Iterator.flatMap");
						return { value: innerStep.value, done: false };
					}
					innerRecord = null;
				}
				onTick?.();
				totalSteps++;
				assertSafeArrayLength(totalSteps, "Iterator.flatMap");
				const outerStep = stepIterator(record, "Iterator.flatMap");
				if (outerStep.done) return DONE_RESULT;
				outerCounter++;
				assertSafeArrayLength(outerCounter, "Iterator.flatMap");
				innerRecord = getFlattenableIterator(mapper(outerStep.value, outerCounter - 1), "Iterator.flatMap");
			}
		},
		() => {
			if (innerRecord !== null) {
				closeIteratorSafely(innerRecord.iterator);
				innerRecord = null;
			}
			closeIteratorSafely(record.iterator);
		},
		record,
		"Iterator.flatMap",
	);
}

export function guardIteratorPrototypeCall(
	calleeFn: unknown,
	callThis: unknown,
	effectiveArgs: unknown[],
	onTick?: () => void,
): { handled: boolean; result?: unknown } {
	const helperName = ITERATOR_HELPER_MAP.get(calleeFn as BuiltinFn);
	if (!helperName) return { handled: false };

	const ctx = `Iterator.${helperName}`;
	const receiver = assertIteratorObject(callThis, ctx);

	if (helperName === "drop" || helperName === "take") {
		const intLimit = coerceIteratorLimit(effectiveArgs[0], receiver, ctx);
		const record = getIteratorDirect(receiver, ctx);
		const result =
			helperName === "drop"
				? createDropIterator(record, intLimit, onTick)
				: createTakeIterator(record, intLimit, onTick);
		return { handled: true, result };
	}

	if (helperName === "toArray") {
		const record = getIteratorDirect(receiver, ctx);
		const out: unknown[] = [];
		while (true) {
			tickOrClose(onTick, record.iterator);
			const step = stepIterator(record, ctx);
			if (step.done) break;
			if (out.length >= MAX_SANDBOX_ARRAY_LENGTH) {
				closeIteratorSafely(record.iterator);
				assertSafeArrayLength(out.length + 1, ctx);
			}
			out.push(step.value);
		}
		return { handled: true, result: out };
	}

	const callback = assertCallableCallback(effectiveArgs[0], receiver, ctx);
	const record = getIteratorDirect(receiver, ctx);

	if (helperName === "map") return { handled: true, result: createMapIterator(record, callback, onTick) };
	if (helperName === "filter") return { handled: true, result: createFilterIterator(record, callback, onTick) };
	if (helperName === "flatMap") return { handled: true, result: createFlatMapIterator(record, callback, onTick) };

	if (helperName === "reduce") {
		const hasInitial = effectiveArgs.length >= 2;
		let accumulator = hasInitial ? effectiveArgs[1] : undefined;
		let counter = 0;
		if (!hasInitial) {
			tickOrClose(onTick, record.iterator);
			const first = stepIterator(record, ctx);
			if (first.done) {
				throw sanitizeSandboxError(new TypeError("Reduce of empty iterator with no initial value"));
			}
			accumulator = first.value;
			counter = 1;
		}
		while (true) {
			tickOrClose(onTick, record.iterator);
			const step = stepIterator(record, ctx);
			if (step.done) return { handled: true, result: accumulator };
			counter++;
			if (counter > MAX_SANDBOX_ARRAY_LENGTH) {
				closeIteratorSafely(record.iterator);
				assertSafeArrayLength(counter, ctx);
			}
			try {
				accumulator = callback(accumulator, step.value, counter - 1);
			} catch (err) {
				closeIteratorSafely(record.iterator);
				throw err;
			}
		}
	}

	let counter = 0;
	while (true) {
		tickOrClose(onTick, record.iterator);
		const step = stepIterator(record, ctx);
		if (step.done) {
			return { handled: true, result: helperName === "every" ? true : helperName === "some" ? false : undefined };
		}
		counter++;
		if (counter > MAX_SANDBOX_ARRAY_LENGTH) {
			closeIteratorSafely(record.iterator);
			assertSafeArrayLength(counter, ctx);
		}
		let res: unknown;
		try {
			res = callback(step.value, counter - 1);
		} catch (err) {
			closeIteratorSafely(record.iterator);
			throw err;
		}
		if ((helperName === "find" || helperName === "some") && res) {
			closeIteratorSafely(record.iterator);
			return { handled: true, result: helperName === "find" ? step.value : true };
		}
		if (helperName === "every" && !res) {
			closeIteratorSafely(record.iterator);
			return { handled: true, result: false };
		}
	}
}
