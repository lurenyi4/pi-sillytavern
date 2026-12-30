import { createSafeRegExp } from "@pi-sillytavern/core";

/**
 * Safe, zero-dependency subset of lodash utilities exposed as `_` inside
 * ST-Prompt-Template EJS scripts and reused for dot-path variable manipulation.
 */

const FORBIDDEN_PATH_SEGMENTS = new Set(["__proto__", "constructor", "prototype"]);

export type PathInput = string | readonly (string | number)[];

/**
 * Splits a dot/bracket path (e.g. `"stats.hp"`, `"party[0].name"`, `"a['b.c']"`) into safe path segments.
 * Throws if any segment attempts prototype pollution (`__proto__`, `constructor`, `prototype`).
 */
export function parsePath(path: PathInput): string[] {
	if (Array.isArray(path)) {
		const segments = path.map((seg) => String(seg));
		for (const seg of segments) {
			if (FORBIDDEN_PATH_SEGMENTS.has(seg)) {
				throw new Error(`Forbidden property path segment: "${seg}"`);
			}
		}
		return segments;
	}

	const str = String(path).trim();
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
			current[seg] = /^\d+$/.test(nextSeg) ? [] : {};
		}
		current = current[seg] as Record<string, unknown>;
	}
	if (Object.isFrozen(current)) throw new TypeError("Cannot mutate read-only object");
	current[segments[segments.length - 1]] = value;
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

export function cloneDeep<T>(value: T): T {
	if (value === null || typeof value !== "object") return value;
	if (value instanceof Date) return new Date(value.getTime()) as unknown as T;
	if (value instanceof RegExp) return createSafeRegExp(value.source, value.flags) as unknown as T;
	if (Array.isArray(value)) {
		return value.map((item) => cloneDeep(item)) as unknown as T;
	}
	if (value instanceof Map) {
		const copy = new Map();
		for (const [k, v] of value.entries()) {
			copy.set(cloneDeep(k), cloneDeep(v));
		}
		return copy as unknown as T;
	}
	if (value instanceof Set) {
		const copy = new Set();
		for (const item of value.values()) {
			copy.add(cloneDeep(item));
		}
		return copy as unknown as T;
	}
	const result: Record<string, unknown> = {};
	for (const key of Object.keys(value as Record<string, unknown>)) {
		if (FORBIDDEN_PATH_SEGMENTS.has(key)) continue;
		result[key] = cloneDeep((value as Record<string, unknown>)[key]);
	}
	return result as T;
}

export function merge<T extends Record<string, unknown>>(target: T, ...sources: unknown[]): T {
	if (target === null || target === undefined || typeof target !== "object") {
		return target;
	}
	if (Object.isFrozen(target)) {
		throw new TypeError("Cannot mutate read-only object");
	}
	for (const source of sources) {
		if (!isPlainObject(source)) continue;
		for (const key of Object.keys(source)) {
			if (FORBIDDEN_PATH_SEGMENTS.has(key)) continue;
			const srcVal = source[key];
			if (srcVal === undefined) continue;
			const dstVal = target[key];
			if (isPlainObject(srcVal) && isPlainObject(dstVal)) {
				merge(dstVal, srcVal);
			} else {
				(target as Record<string, unknown>)[key] = cloneDeep(srcVal);
			}
		}
	}
	return target;
}

export function isEmpty(value: unknown): boolean {
	if (value === null || value === undefined) return true;
	if (typeof value === "string" || Array.isArray(value)) return value.length === 0;
	if (value instanceof Map || value instanceof Set) return value.size === 0;
	if (typeof value === "object") return Object.keys(value).length === 0;
	return true;
}

export function clamp(number: number, lower: number, upper?: number): number {
	const num = Number(number);
	if (Number.isNaN(num)) return Number.NaN;
	if (upper === undefined) {
		return Math.min(num, Number(lower));
	}
	const lo = Number(lower);
	const hi = Number(upper);
	return Math.min(Math.max(num, lo), hi);
}

export function sample<T>(collection: readonly T[] | Record<string, T> | null | undefined): T | undefined {
	if (!collection) return undefined;
	const items = Array.isArray(collection) ? collection : Object.values(collection);
	if (items.length === 0) return undefined;
	const idx = Math.floor(Math.random() * items.length);
	return items[idx];
}

export function uniq<T>(array: readonly T[] | null | undefined): T[] {
	if (!Array.isArray(array)) return [];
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
