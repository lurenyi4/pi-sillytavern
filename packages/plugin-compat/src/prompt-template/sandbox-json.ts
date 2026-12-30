/**
 * Bounded char-budget `JSON.stringify` serializer for the prompt-template sandbox.
 *
 * Streams output into chunks while tracking cumulative character count so DAGs
 * and large nested structures throw `RangeError` immediately upon exceeding
 * `maxLength` instead of allocating unbounded strings in V8.
 */

export interface BoundedJsonOptions {
	maxLength: number;
	maxNodes?: number;
	sanitizeError: <T extends Error>(err: T) => T;
}

const MAX_JSON_DEPTH = 512;
const DEFAULT_MAX_JSON_NODES = 100_000;

function normalizeGap(space: unknown): string {
	if (typeof space === "number" || space instanceof Number) {
		const n = Math.min(10, Math.floor(Number(space)));
		return n > 0 ? " ".repeat(n) : "";
	}
	if (typeof space === "string" || space instanceof String) {
		return String(space).slice(0, 10);
	}
	return "";
}

function normalizePropertyList(replacer: unknown): string[] | null {
	if (!Array.isArray(replacer)) return null;
	const seen = new Set<string>();
	const out: string[] = [];
	for (const item of replacer) {
		let key: string | null = null;
		if (typeof item === "string") key = item;
		else if (typeof item === "number") key = String(item);
		else if (item instanceof String || item instanceof Number) key = String(item);
		if (key !== null && !seen.has(key)) {
			seen.add(key);
			out.push(key);
		}
	}
	return out;
}

function isOmittedJsonValue(val: unknown): boolean {
	return val === undefined || typeof val === "function" || typeof val === "symbol";
}

export function boundedJsonStringify(
	value: unknown,
	replacer: unknown,
	space: string | number | undefined,
	options: BoundedJsonOptions,
): string | undefined {
	const replacerFn =
		typeof replacer === "function" ? (replacer as (this: unknown, key: string, val: unknown) => unknown) : null;
	const propertyList = replacerFn ? null : normalizePropertyList(replacer);
	const gap = normalizeGap(space);

	const chunks: string[] = [];
	let totalLen = 0;
	let visitedNodes = 0;
	const maxNodes = options.maxNodes ?? DEFAULT_MAX_JSON_NODES;
	const ancestors = new Set<object>();

	const consumeNode = (): void => {
		visitedNodes++;
		if (visitedNodes > maxNodes) {
			throw options.sanitizeError(new RangeError(`JSON.stringify exceeds maximum sandbox limit (${maxNodes} nodes)`));
		}
	};

	const failLimit = (): never => {
		throw options.sanitizeError(
			new RangeError(`JSON.stringify exceeds maximum sandbox limit (${options.maxLength} chars)`),
		);
	};

	const emit = (s: string): void => {
		totalLen += s.length;
		if (totalLen > options.maxLength) {
			failLimit();
		}
		chunks.push(s);
	};

	const emitQuotedString = (s: string): void => {
		// Pre-check minimum possible escaped length before calling native JSON.stringify
		if (totalLen + s.length + 2 > options.maxLength) {
			failLimit();
		}
		emit(JSON.stringify(s));
	};

	const prepareValue = (holder: unknown, key: string, rawVal: unknown): unknown => {
		let val = rawVal;
		if (val !== null && (typeof val === "object" || typeof val === "bigint")) {
			const toJson = (val as Record<PropertyKey, unknown>).toJSON;
			if (typeof toJson === "function") {
				val = (toJson as (this: unknown, k: string) => unknown).call(val, key);
			}
		}
		if (replacerFn) {
			val = replacerFn.call(holder, key, val);
		}
		if (val instanceof Number) return Number(val);
		if (val instanceof String) return String(val);
		if (val instanceof Boolean) return val.valueOf();
		return val;
	};

	const serializePrepared = (val: unknown, indent: string, depth: number): void => {
		consumeNode();
		if (val === null) {
			emit("null");
			return;
		}
		if (val === true) {
			emit("true");
			return;
		}
		if (val === false) {
			emit("false");
			return;
		}
		if (typeof val === "string") {
			emitQuotedString(val);
			return;
		}
		if (typeof val === "number") {
			emit(Number.isFinite(val) ? String(val) : "null");
			return;
		}
		if (typeof val === "bigint") {
			throw options.sanitizeError(new TypeError("Do not know how to serialize a BigInt"));
		}
		if (typeof val !== "object") {
			emit("null");
			return;
		}

		if (depth > MAX_JSON_DEPTH) {
			throw options.sanitizeError(
				new RangeError(`JSON.stringify nesting depth exceeds sandbox limit (${MAX_JSON_DEPTH})`),
			);
		}
		if (ancestors.has(val)) {
			throw options.sanitizeError(new TypeError("Converting circular structure to JSON"));
		}

		ancestors.add(val);
		try {
			const nextIndent = indent + gap;
			if (Array.isArray(val)) {
				emit("[");
				if (val.length > 0) {
					for (let i = 0; i < val.length; i++) {
						if (i > 0) emit(",");
						if (gap) emit(`\n${nextIndent}`);
						const prepared = prepareValue(val, String(i), val[i]);
						if (isOmittedJsonValue(prepared)) {
							emit("null");
						} else {
							serializePrepared(prepared, nextIndent, depth + 1);
						}
					}
					if (gap) emit(`\n${indent}`);
				}
				emit("]");
				return;
			}

			const record = val as Record<string, unknown>;
			const keys = propertyList ?? Object.keys(record);
			emit("{");
			let first = true;
			for (const k of keys) {
				consumeNode();
				const prepared = prepareValue(record, k, record[k]);
				if (isOmittedJsonValue(prepared)) continue;
				if (!first) emit(",");
				first = false;
				if (gap) emit(`\n${nextIndent}`);
				emitQuotedString(k);
				emit(gap ? ": " : ":");
				serializePrepared(prepared, nextIndent, depth + 1);
			}
			if (!first && gap) emit(`\n${indent}`);
			emit("}");
		} finally {
			ancestors.delete(val);
		}
	};

	const rootHolder = { "": value };
	const preparedRoot = prepareValue(rootHolder, "", value);
	if (isOmittedJsonValue(preparedRoot)) {
		return undefined;
	}
	serializePrepared(preparedRoot, "", 0);
	return chunks.join("");
}
