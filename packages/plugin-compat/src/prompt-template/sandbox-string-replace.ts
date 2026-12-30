/**
 * Bounded incremental implementation of `String.prototype.replace` and
 * `String.prototype.replaceAll` for the prompt-template sandbox.
 *
 * Enforces `maxLength` before each slice/expansion allocation (including
 * `$&`, `$'`, `` $` ``, `$$`, `$1`..`$99`, and `$<name>` substitutions) so
 * RegExp or backreference-driven replacements cannot OOM V8 before returning.
 */

export interface BoundedStringCoercionOptions {
	maxStringLength: number;
	maxArrayLength: number;
	sanitizeError: <T extends Error>(err: T) => T;
}

export interface StringCoercionBudget {
	total: number;
	nodes: number;
}

function getArrayLikeLengthLocal(target: unknown): number {
	if (Array.isArray(target)) return target.length;
	if (target === null || target === undefined) return 0;
	const rawLen = Number((target as Record<PropertyKey, unknown>).length);
	if (Number.isNaN(rawLen) || rawLen <= 0) return 0;
	return Math.floor(rawLen);
}

function assertArrayCap(len: number, context: string, options: BoundedStringCoercionOptions): void {
	if (!Number.isFinite(len) || len < 0 || len > options.maxArrayLength) {
		throw options.sanitizeError(new RangeError(`${context} exceeds maximum sandbox limit (${options.maxArrayLength})`));
	}
}

function consumeNodeBudget(budget: StringCoercionBudget, context: string, options: BoundedStringCoercionOptions): void {
	budget.nodes++;
	if (budget.nodes > options.maxArrayLength) {
		throw options.sanitizeError(
			new RangeError(`${context} exceeds maximum sandbox limit (${options.maxArrayLength} nodes)`),
		);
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
	consumeNodeBudget(budget, context, options);
	const len = getArrayLikeLengthLocal(target);
	assertArrayCap(len, context, options);
	const objRef = typeof target === "object" && target !== null ? target : null;
	if (objRef) {
		if (visited.has(objRef)) return "";
		visited.add(objRef);
	}
	try {
		if (len > 1) addBudgetLength(budget, (len - 1) * sep.length, context, options);
		const arrObj = target as Record<number, unknown>;
		const parts: string[] = new Array(len);
		for (let i = 0; i < len; i++) {
			const el = arrObj[i];
			if (el === null || el === undefined) {
				parts[i] = "";
				continue;
			}
			if (useLocale) {
				const toLocaleFn = (el as { toLocaleString?: unknown }).toLocaleString;
				if (Array.isArray(el) || toLocaleFn === Array.prototype.toLocaleString) {
					parts[i] = boundedArrayJoinWithBudget(el, ",", context, budget, visited, true, localeArgs, options);
				} else if (
					typeof toLocaleFn !== "function" ||
					toLocaleFn === Object.prototype.toLocaleString ||
					el instanceof Error ||
					el instanceof RegExp ||
					el instanceof URLSearchParams
				) {
					parts[i] = safeToStringWithBudget(el, context, budget, visited, options);
				} else if (toLocaleFn === Array.prototype.toString) {
					parts[i] = boundedArrayJoinWithBudget(el, ",", context, budget, visited, false, [], options);
				} else if (toLocaleFn === Error.prototype.toString && typeof el === "object") {
					parts[i] = boundedErrorToStringWithBudget(
						el as Record<PropertyKey, unknown>,
						context,
						budget,
						visited,
						options,
					);
				} else if (toLocaleFn === RegExp.prototype.toString && typeof el === "object") {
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

export function boundedErrorToStringWithBudget(
	obj: Record<PropertyKey, unknown>,
	context: string,
	budget: StringCoercionBudget,
	visited: Set<object>,
	options: BoundedStringCoercionOptions,
): string {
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
}

export function boundedRegExpToStringWithBudget(
	obj: Record<PropertyKey, unknown>,
	context: string,
	budget: StringCoercionBudget,
	visited: Set<object>,
	options: BoundedStringCoercionOptions,
): string {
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
	if (Array.isArray(value)) {
		if (value.toString !== Array.prototype.toString && typeof value.toString === "function") {
			consumeNodeBudget(budget, context, options);
			return safeToStringWithBudget(value.toString(), context, budget, visited, options);
		}
		return boundedArrayJoinWithBudget(value, ",", context, budget, visited, false, [], options);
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
	if (typeof value === "object") {
		const obj = value as Record<PropertyKey, unknown>;
		if (obj.toString === Array.prototype.toString) {
			return boundedArrayJoinWithBudget(obj, ",", context, budget, visited, false, [], options);
		}
		if (obj.toString === Error.prototype.toString) {
			return boundedErrorToStringWithBudget(obj, context, budget, visited, options);
		}
		if (obj.toString === RegExp.prototype.toString) {
			return boundedRegExpToStringWithBudget(obj, context, budget, visited, options);
		}
		consumeNodeBudget(budget, context, options);
		if (value instanceof Error && typeof obj.toString === "function") {
			return safeToStringWithBudget((obj.toString as () => unknown).call(value), context, budget, visited, options);
		}
	}
	const s = String(value);
	addLen(s.length);
	return s;
}

export interface BoundedReplaceOptions {
	maxLength: number;
	sanitizeError: <T extends Error>(err: T) => T;
	coerceToString: (val: unknown, context: string) => string;
}

interface CharBudget {
	total: number;
	readonly max: number;
	readonly context: string;
	readonly sanitizeError: <T extends Error>(err: T) => T;
}

function consumeBudget(budget: CharBudget, delta: number): void {
	budget.total += delta;
	if (budget.total > budget.max) {
		throw budget.sanitizeError(new RangeError(`${budget.context} exceeds maximum sandbox limit (${budget.max} chars)`));
	}
}

function pushSlice(chunks: string[], str: string, start: number, end: number, budget: CharBudget): void {
	const len = end - start;
	if (len <= 0) return;
	consumeBudget(budget, len);
	chunks.push(str.slice(start, end));
}

function pushString(chunks: string[], s: string, budget: CharBudget): void {
	if (s.length === 0) return;
	consumeBudget(budget, s.length);
	chunks.push(s);
}

function isAsciiDigit(code: number): boolean {
	return code >= 48 && code <= 57;
}

function expandReplacementTemplate(
	template: string,
	matched: string,
	str: string,
	position: number,
	captures: Array<string | undefined>,
	namedGroups: Record<string, string | undefined> | undefined,
	chunks: string[],
	budget: CharBudget,
): void {
	const tailPos = position + matched.length;
	let i = 0;
	let literalStart = 0;

	const flushLiteral = (end: number) => {
		if (end > literalStart) {
			pushSlice(chunks, template, literalStart, end, budget);
		}
	};

	while (i < template.length) {
		const dollar = template.indexOf("$", i);
		if (dollar === -1 || dollar + 1 >= template.length) {
			break;
		}
		const next = template[dollar + 1];

		if (next === "$") {
			flushLiteral(dollar);
			pushString(chunks, "$", budget);
			i = dollar + 2;
			literalStart = i;
			continue;
		}
		if (next === "&") {
			flushLiteral(dollar);
			pushString(chunks, matched, budget);
			i = dollar + 2;
			literalStart = i;
			continue;
		}
		if (next === "`") {
			flushLiteral(dollar);
			pushSlice(chunks, str, 0, position, budget);
			i = dollar + 2;
			literalStart = i;
			continue;
		}
		if (next === "'") {
			flushLiteral(dollar);
			pushSlice(chunks, str, tailPos, str.length, budget);
			i = dollar + 2;
			literalStart = i;
			continue;
		}
		if (next === "<" && namedGroups !== undefined) {
			const closeAngle = template.indexOf(">", dollar + 2);
			if (closeAngle !== -1) {
				flushLiteral(dollar);
				const groupName = template.slice(dollar + 2, closeAngle);
				const groupVal = namedGroups[groupName];
				if (groupVal !== undefined) {
					pushString(chunks, groupVal, budget);
				}
				i = closeAngle + 1;
				literalStart = i;
				continue;
			}
		}

		const nextCode = template.charCodeAt(dollar + 1);
		if (isAsciiDigit(nextCode) && captures.length > 0) {
			const d1 = nextCode - 48;
			const hasD2 = dollar + 2 < template.length && isAsciiDigit(template.charCodeAt(dollar + 2));
			if (hasD2) {
				const nn = d1 * 10 + (template.charCodeAt(dollar + 2) - 48);
				if (nn >= 1 && nn <= captures.length) {
					flushLiteral(dollar);
					const cap = captures[nn - 1];
					if (cap !== undefined) pushString(chunks, cap, budget);
					i = dollar + 3;
					literalStart = i;
					continue;
				}
			}
			if (d1 >= 1 && d1 <= captures.length) {
				flushLiteral(dollar);
				const cap = captures[d1 - 1];
				if (cap !== undefined) pushString(chunks, cap, budget);
				i = dollar + 2;
				literalStart = i;
				continue;
			}
		}

		i = dollar + 1;
	}

	flushLiteral(template.length);
}

function advanceStringIndex(str: string, index: number, unicode: boolean): number {
	if (!unicode || index + 1 >= str.length) return index + 1;
	const first = str.charCodeAt(index);
	if (first < 0xd800 || first > 0xdbff) return index + 1;
	const second = str.charCodeAt(index + 1);
	if (second < 0xdc00 || second > 0xdfff) return index + 1;
	return index + 2;
}

export function boundedStringReplace(
	str: string,
	rawSearch: unknown,
	rawReplacer: unknown,
	isReplaceAll: boolean,
	options: BoundedReplaceOptions,
): string {
	const context = isReplaceAll ? "String.replaceAll" : "String.replace";
	const budget: CharBudget = {
		total: 0,
		max: options.maxLength,
		context,
		sanitizeError: options.sanitizeError,
	};

	const isRegExp = rawSearch instanceof RegExp;
	if (isReplaceAll && isRegExp && !rawSearch.global) {
		throw options.sanitizeError(new TypeError("String.prototype.replaceAll called with a non-global RegExp argument"));
	}

	const isFnReplacer = typeof rawReplacer === "function";
	const replStr = isFnReplacer ? "" : options.coerceToString(rawReplacer, `${context} replacement`);

	const appendReplacement = (
		chunks: string[],
		matched: string,
		position: number,
		captures: Array<string | undefined>,
		namedGroups: Record<string, string | undefined> | undefined,
	) => {
		if (isFnReplacer) {
			const fnArgs: unknown[] = [matched, ...captures, position, str];
			if (namedGroups !== undefined) fnArgs.push(namedGroups);
			const out = options.coerceToString((rawReplacer as (...a: unknown[]) => unknown)(...fnArgs), context);
			pushString(chunks, out, budget);
		} else {
			expandReplacementTemplate(replStr, matched, str, position, captures, namedGroups, chunks, budget);
		}
	};

	if (isRegExp) {
		const rx = rawSearch;
		const chunks: string[] = [];
		if (rx.global) {
			rx.lastIndex = 0;
			let lastCopy = 0;
			while (true) {
				const match = rx.exec(str);
				if (!match) break;
				const matchIndex = match.index;
				const matched = match[0];
				pushSlice(chunks, str, lastCopy, matchIndex, budget);
				appendReplacement(chunks, matched, matchIndex, match.slice(1), match.groups);
				lastCopy = matchIndex + matched.length;
				if (matched.length === 0) {
					rx.lastIndex = advanceStringIndex(str, rx.lastIndex, rx.unicode);
				}
			}
			pushSlice(chunks, str, lastCopy, str.length, budget);
			return chunks.join("");
		}
		const match = rx.exec(str);
		if (!match) return str;
		const matchIndex = match.index;
		const matched = match[0];
		pushSlice(chunks, str, 0, matchIndex, budget);
		appendReplacement(chunks, matched, matchIndex, match.slice(1), match.groups);
		pushSlice(chunks, str, matchIndex + matched.length, str.length, budget);
		return chunks.join("");
	}

	const search = typeof rawSearch === "string" ? rawSearch : options.coerceToString(rawSearch, `${context} search`);
	const chunks: string[] = [];

	if (!isReplaceAll) {
		const idx = str.indexOf(search);
		if (idx === -1) return str;
		pushSlice(chunks, str, 0, idx, budget);
		appendReplacement(chunks, search, idx, [], undefined);
		pushSlice(chunks, str, idx + search.length, str.length, budget);
		return chunks.join("");
	}

	if (search.length === 0) {
		for (let pos = 0; pos <= str.length; pos++) {
			appendReplacement(chunks, "", pos, [], undefined);
			if (pos < str.length) {
				pushSlice(chunks, str, pos, pos + 1, budget);
			}
		}
		return chunks.join("");
	}

	let lastCopy = 0;
	while (true) {
		const idx = str.indexOf(search, lastCopy);
		if (idx === -1) break;
		pushSlice(chunks, str, lastCopy, idx, budget);
		appendReplacement(chunks, search, idx, [], undefined);
		lastCopy = idx + search.length;
	}
	pushSlice(chunks, str, lastCopy, str.length, budget);
	return chunks.join("");
}
