import { createSafeRegExp } from "@pi-sillytavern/core";
import {
	assertSafeArrayLength,
	boundedObjectKeys,
	boundedObjectValues,
	MAX_SANDBOX_ARRAY_LENGTH,
	mapWithCoercionBudget,
	safeToNumber,
	safeToString,
	sanitizeSandboxError,
	tickActiveExecution,
} from "./sandbox-bounds.ts";

/**
 * Safe, zero-dependency subset of lodash utilities exposed as `_` inside
 * ST-Prompt-Template EJS scripts and reused for dot-path variable manipulation.
 */

const FORBIDDEN_PATH_SEGMENTS = new Set(["__proto__", "constructor", "prototype"]);
const MAX_CLONE_NODES = MAX_SANDBOX_ARRAY_LENGTH;
const MAX_CLONE_DEPTH = 512;

interface CloneBudget {
	nodes: number;
}

function consumeCloneBudget(budget: CloneBudget, count: number, context: string): void {
	tickActiveExecution();
	if (!Number.isFinite(count) || count < 0 || budget.nodes + count > MAX_CLONE_NODES) {
		throw sanitizeSandboxError(
			new RangeError(`${context} exceeds maximum sandbox object graph limit (${MAX_CLONE_NODES} nodes)`),
		);
	}
	budget.nodes += count;
}

function assertSafeArrayIndexAssignment(target: unknown, key: string, value: unknown, context: string): void {
	if (!Array.isArray(target)) return;
	if (key === "length") {
		const nextLen = safeToNumber(value, context);
		assertSafeArrayLength(nextLen, context);
		return;
	}
	if (/^\d+$/.test(key)) {
		const idx = Number(key);
		assertSafeArrayLength(idx + 1, context);
	}
}

export type PathInput = string | readonly (string | number)[];

/**
 * Splits a dot/bracket path (e.g. `"stats.hp"`, `"party[0].name"`, `"a['b.c']"`) into safe path segments.
 * Throws if any segment attempts prototype pollution (`__proto__`, `constructor`, `prototype`).
 */
export function parsePath(path: PathInput): string[] {
	if (Array.isArray(path)) {
		assertSafeArrayLength(path.length, "_.parsePath");
		const segments = mapWithCoercionBudget(path, (seg) => safeToString(seg, "_.parsePath"));
		for (const seg of segments) {
			if (FORBIDDEN_PATH_SEGMENTS.has(seg)) {
				throw new Error(`Forbidden property path segment: "${seg}"`);
			}
		}
		return segments;
	}

	const str = safeToString(path, "_.parsePath").trim();
	if (str === "") return [];

	const segments: string[] = [];
	let i = 0;
	while (i < str.length) {
		if (str[i] === ".") {
			i++;
			continue;
		}
		if (str[i] === "[") {
			i++;
			const quote = str[i] === "'" || str[i] === '"' ? str[i] : null;
			let seg = "";
			if (quote) {
				i++;
				while (i < str.length && str[i] !== quote) {
					if (str[i] === "\\" && i + 1 < str.length) {
						i++;
					}
					seg += str[i++];
				}
				if (str[i] === quote) i++;
				while (i < str.length && str[i] !== "]") i++;
				if (str[i] === "]") i++;
			} else {
				while (i < str.length && str[i] !== "]") {
					seg += str[i++];
				}
				if (str[i] === "]") i++;
				seg = seg.trim();
			}
			if (seg.length > 0) segments.push(seg);
		} else {
			let seg = "";
			while (i < str.length && str[i] !== "." && str[i] !== "[") {
				seg += str[i++];
			}
			if (seg.length > 0) segments.push(seg);
		}
	}

	for (const seg of segments) {
		if (FORBIDDEN_PATH_SEGMENTS.has(seg)) {
			throw new Error(`Forbidden property path segment: "${seg}"`);
		}
	}
	assertSafeArrayLength(segments.length, "_.parsePath");
	return segments;
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
	const proto = Object.getPrototypeOf(value);
	return proto === Object.prototype || proto === null;
}

export function get(obj: unknown, path: PathInput, defaultValue?: unknown): unknown {
	if (obj === null || obj === undefined) return defaultValue;
	const segments = parsePath(path);
	if (segments.length === 0) return defaultValue;

	let current: unknown = obj;
	for (const seg of segments) {
		if (current === null || current === undefined || (typeof current !== "object" && typeof current !== "function")) {
			return defaultValue;
		}
		if (!Object.hasOwn(current as object, seg)) {
			return defaultValue;
		}
		current = (current as Record<string, unknown>)[seg];
	}
	return current === undefined ? defaultValue : current;
}

export function has(obj: unknown, path: PathInput): boolean {
	if (obj === null || obj === undefined) return false;
	const segments = parsePath(path);
	if (segments.length === 0) return false;

	let current: unknown = obj;
	for (const seg of segments) {
		if (current === null || current === undefined || (typeof current !== "object" && typeof current !== "function")) {
			return false;
		}
		if (!Object.hasOwn(current as object, seg)) {
			return false;
		}
		current = (current as Record<string, unknown>)[seg];
	}
	return true;
}

export function set<T extends object>(obj: T, path: PathInput, value: unknown): T {
	if (obj === null || obj === undefined || typeof obj !== "object") return obj;
	if (Object.isFrozen(obj)) throw new TypeError("Cannot mutate read-only object");
	const segments = parsePath(path);
	if (segments.length === 0) return obj;

	let current: Record<string, unknown> = obj as Record<string, unknown>;
	for (let i = 0; i < segments.length - 1; i++) {
		if (Object.isFrozen(current)) throw new TypeError("Cannot mutate read-only object");
		const seg = segments[i];
		const nextSeg = segments[i + 1];
		const existing = Object.hasOwn(current, seg) ? current[seg] : undefined;
		if (existing === null || existing === undefined || typeof existing !== "object") {
			const nextIsIndex = /^\d+$/.test(nextSeg);
			if (nextIsIndex) {
				assertSafeArrayLength(Number(nextSeg) + 1, "_.set");
			}
			const nextContainer: unknown = nextIsIndex ? [] : {};
			assertSafeArrayIndexAssignment(current, seg, nextContainer, "_.set");
			current[seg] = nextContainer;
		}
		current = current[seg] as Record<string, unknown>;
	}
	if (Object.isFrozen(current)) throw new TypeError("Cannot mutate read-only object");
	const lastSeg = segments[segments.length - 1];
	assertSafeArrayIndexAssignment(current, lastSeg, value, "_.set");
	current[lastSeg] = value;
	return obj;
}

export function unset(obj: unknown, path: PathInput): boolean {
	if (obj === null || obj === undefined || typeof obj !== "object") return false;
	const segments = parsePath(path);
	if (segments.length === 0) return false;

	let current: unknown = obj;
	for (let i = 0; i < segments.length - 1; i++) {
		const seg = segments[i];
		if (current === null || current === undefined || typeof current !== "object" || !Object.hasOwn(current, seg)) {
			return false;
		}
		current = (current as Record<string, unknown>)[seg];
	}
	if (current === null || current === undefined || typeof current !== "object") return false;
	const last = segments[segments.length - 1];
	if (!Object.hasOwn(current, last)) return false;
	delete (current as Record<string, unknown>)[last];
	return true;
}

function cloneDeepInternal<T>(value: T, active: WeakSet<object>, budget: CloneBudget, depth = 0): T {
	if (value === null || typeof value !== "object") return value;
	if (depth > MAX_CLONE_DEPTH) {
		throw sanitizeSandboxError(
			new RangeError(`_.cloneDeep nesting depth exceeds maximum sandbox limit (${MAX_CLONE_DEPTH})`),
		);
	}
	const obj = value as object;
	if (active.has(obj)) {
		throw sanitizeSandboxError(new RangeError("Circular reference detected in _.cloneDeep"));
	}
	consumeCloneBudget(budget, 1, "_.cloneDeep");
	if (value instanceof Date) return new Date(value.getTime()) as unknown as T;
	if (value instanceof RegExp) return createSafeRegExp(value.source, value.flags) as unknown as T;

	active.add(obj);
	try {
		if (Array.isArray(value)) {
			assertSafeArrayLength(value.length, "_.cloneDeep");
			consumeCloneBudget(budget, value.length, "_.cloneDeep");
			const out: unknown[] = new Array(value.length);
			for (let i = 0; i < value.length; i++) {
				out[i] = cloneDeepInternal(value[i], active, budget, depth + 1);
			}
			return out as unknown as T;
		}
		if (value instanceof Map) {
			assertSafeArrayLength(value.size, "_.cloneDeep");
			consumeCloneBudget(budget, value.size, "_.cloneDeep");
			const copy = new Map();
			for (const [k, v] of value.entries()) {
				copy.set(cloneDeepInternal(k, active, budget, depth + 1), cloneDeepInternal(v, active, budget, depth + 1));
			}
			return copy as unknown as T;
		}
		if (value instanceof Set) {
			assertSafeArrayLength(value.size, "_.cloneDeep");
			consumeCloneBudget(budget, value.size, "_.cloneDeep");
			const copy = new Set();
			for (const item of value.values()) {
				copy.add(cloneDeepInternal(item, active, budget, depth + 1));
			}
			return copy as unknown as T;
		}
		const keys = boundedObjectKeys(value, "_.cloneDeep");
		consumeCloneBudget(budget, keys.length, "_.cloneDeep");
		const result: Record<string, unknown> = {};
		for (const key of keys) {
			if (FORBIDDEN_PATH_SEGMENTS.has(key)) continue;
			result[key] = cloneDeepInternal((value as Record<string, unknown>)[key], active, budget, depth + 1);
		}
		return result as T;
	} finally {
		active.delete(obj);
	}
}

export function cloneDeep<T>(value: T): T {
	return cloneDeepInternal(value, new WeakSet<object>(), { nodes: 0 });
}

function mergeInternal<T extends Record<string, unknown>>(
	target: T,
	sources: readonly unknown[],
	active: WeakSet<object>,
	budget: CloneBudget,
	depth = 0,
): T {
	if (target === null || target === undefined || typeof target !== "object") {
		return target;
	}
	if (depth > MAX_CLONE_DEPTH) {
		throw sanitizeSandboxError(
			new RangeError(`_.merge nesting depth exceeds maximum sandbox limit (${MAX_CLONE_DEPTH})`),
		);
	}
	if (Object.isFrozen(target)) {
		throw new TypeError("Cannot mutate read-only object");
	}
	if (active.has(target)) {
		throw sanitizeSandboxError(new RangeError("Circular reference detected in _.merge"));
	}
	active.add(target);
	try {
		for (const source of sources) {
			if (!isPlainObject(source)) continue;
			if (active.has(source)) {
				throw sanitizeSandboxError(new RangeError("Circular reference detected in _.merge"));
			}
			consumeCloneBudget(budget, 1, "_.merge");
			active.add(source);
			try {
				const keys = boundedObjectKeys(source, "_.merge");
				consumeCloneBudget(budget, keys.length, "_.merge");
				for (const key of keys) {
					if (FORBIDDEN_PATH_SEGMENTS.has(key)) continue;
					const srcVal = source[key];
					if (srcVal === undefined) continue;
					const dstVal = Object.hasOwn(target, key) ? target[key] : undefined;
					if (isPlainObject(srcVal) && isPlainObject(dstVal)) {
						mergeInternal(dstVal, [srcVal], active, budget, depth + 1);
					} else {
						const clonedVal = cloneDeepInternal(srcVal, active, budget, depth + 1);
						assertSafeArrayIndexAssignment(target, key, clonedVal, "_.merge");
						(target as Record<string, unknown>)[key] = clonedVal;
					}
				}
			} finally {
				active.delete(source);
			}
		}
		return target;
	} finally {
		active.delete(target);
	}
}

export function merge<T extends Record<string, unknown>>(target: T, ...sources: unknown[]): T {
	return mergeInternal(target, sources, new WeakSet<object>(), { nodes: 0 });
}

export function isEmpty(value: unknown): boolean {
	if (value === null || value === undefined) return true;
	if (typeof value === "string" || Array.isArray(value)) return value.length === 0;
	if (value instanceof Map || value instanceof Set) return value.size === 0;
	if (typeof value === "object") return boundedObjectKeys(value, "_.isEmpty").length === 0;
	return true;
}

export function clamp(number: number, lower: number, upper?: number): number {
	const num = safeToNumber(number, "_.clamp");
	if (Number.isNaN(num)) return Number.NaN;
	if (upper === undefined) {
		return Math.min(num, safeToNumber(lower, "_.clamp"));
	}
	const lo = safeToNumber(lower, "_.clamp");
	const hi = safeToNumber(upper, "_.clamp");
	return Math.min(Math.max(num, lo), hi);
}

export function sample<T>(collection: readonly T[] | Record<string, T> | null | undefined): T | undefined {
	if (!collection) return undefined;
	const items = Array.isArray(collection) ? collection : (boundedObjectValues(collection, "_.sample") as T[]);
	if (items.length === 0) return undefined;
	const idx = Math.floor(Math.random() * items.length);
	return items[idx];
}

export function uniq<T>(array: readonly T[] | null | undefined): T[] {
	if (!Array.isArray(array)) return [];
	assertSafeArrayLength(array.length, "_.uniq");
	return Array.from(new Set(array));
}

export interface LodashLite {
	get: typeof get;
	set: typeof set;
	has: typeof has;
	merge: typeof merge;
	cloneDeep: typeof cloneDeep;
	isEmpty: typeof isEmpty;
	clamp: typeof clamp;
	sample: typeof sample;
	uniq: typeof uniq;
}

export const lodashLite: LodashLite = Object.freeze({
	get,
	set,
	has,
	merge,
	cloneDeep,
	isEmpty,
	clamp,
	sample,
	uniq,
});
