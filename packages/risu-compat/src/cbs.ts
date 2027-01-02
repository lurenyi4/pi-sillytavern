import { createHash } from "node:crypto";
import { evaluateWhenCondition } from "./cbs-when.ts";

/**
 * Context passed to the CBS (Curly Braced Syntax) macro evaluator.
 */
export interface CbsContext {
	char?: string;
	user?: string;
	persona?: string;
	description?: string;
	personality?: string;
	scenario?: string;
	original?: string;
	lastMessage?: string;
	lastUserMessage?: string;
	lastCharMessage?: string;
	/** Mutable chat/character variables (updated in place by setvar/addvar if desired, or cloned). */
	variables?: Record<string, string | number | boolean>;
	/** Read-only global variables for {{getglobalvar::key}}. */
	globalVariables?: Record<string, string | number | boolean>;
	/** Temporary variables scoped to the current evaluation pass. */
	tempVariables?: Record<string, string | number | boolean>;
	/**
	 * Deterministic seed used by {{pick::...}} (and by volatile macros when deterministicMode is true).
	 * Defaults to "pi-sillytavern".
	 */
	seed?: string;
	/** Optional fixed Date used for {{date}}, {{time}}, {{isodate}}, {{isotime}}. */
	now?: Date;
	/** Optional current message index for {{chat_index}}. */
	chatIndex?: number;
	/** Optional first message / greeting index for {{first_msg_index}}. */
	firstMsgIndex?: number;
	/** Optional named position payloads for {{position::<name>}}. */
	positions?: Record<string, string>;
	/** Optional asset resolver for {{asset::<name>}}, {{img::<name>}}, {{raw::<name>}}. */
	resolveAsset?: (name: string) => string | undefined;
	/**
	 * Optional post-processor applied to each top-level substituted macro value (e.g. SillyTavern
	 * `sanitizeRegexMacro` for `substitute_find_regex.ESCAPED`), leaving surrounding text untouched.
	 */
	macroValueTransform?: (value: string) => string;
	/**
	 * Cache-safety mode for Tier 0 / Tier 1 prompt compilation.
	 * When true:
	 * - Volatile macros ({{time}}, {{date}}, {{isotime}}, {{isodate}}, {{random}}, {{roll}}, mutable vars)
	 *   are stabilized deterministically (never calling Math.random() or current wall-clock time)
	 * - Every volatile macro encountered is recorded in `usedVolatileMacros` and `isCacheSafe` becomes `false`.
	 */
	deterministicMode?: boolean;
}

export interface CbsEvalResult {
	text: string;
	/** Deduplicated list of volatile macro names encountered during evaluation. */
	usedVolatileMacros: string[];
	/** True iff no cache-breaking volatile macros were used. */
	isCacheSafe: boolean;
	/** Final state of variables after evaluation. */
	variables: Record<string, string>;
	/** Final state of temp variables after evaluation. */
	tempVariables: Record<string, string>;
}

const TRIM_SENTINEL = "\uE000TRIM\uE001";
export const MAX_CBS_EACH_ITERATIONS = 10_000;
export const MAX_CBS_OUTPUT_LENGTH = 1_000_000;
export const MAX_CBS_SCANNED_CHARS = 5_000_000;
const MAX_CBS_EVAL_DEPTH = 64;

function toStringRecord(input?: Record<string, string | number | boolean>): Record<string, string> {
	const out: Record<string, string> = Object.create(null) as Record<string, string>;
	if (!input) return out;
	for (const [k, v] of Object.entries(input)) {
		if (v !== undefined && v !== null) {
			out[k] = String(v);
		}
	}
	return out;
}

function deterministicIndex(seed: string, salt: string, count: number): number {
	if (count <= 1) return 0;
	const digest = createHash("sha256").update(`${seed}\0${salt}`).digest();
	return digest.readUInt32BE(0) % count;
}

function isTruthy(value: string): boolean {
	const trimmed = value.trim().toLowerCase();
	if (trimmed === "" || trimmed === "0" || trimmed === "false" || trimmed === "null" || trimmed === "undefined") {
		return false;
	}
	return true;
}

function toNumber(value: string): number {
	const n = Number(value.trim());
	return Number.isFinite(n) ? n : 0;
}

/**
 * Splits a CBS macro body on top-level `::` separators (ignoring `::` inside nested `{{...}}`).
 */
function splitTopLevelArgs(body: string): string[] {
	const parts: string[] = [];
	let depth = 0;
	let start = 0;
	let i = 0;

	while (i < body.length) {
		if (body[i] === "{" && body[i + 1] === "{") {
			depth++;
			i += 2;
			continue;
		}
		if (body[i] === "}" && body[i + 1] === "}") {
			if (depth > 0) depth--;
			i += 2;
			continue;
		}
		if (depth === 0 && body[i] === ":" && body[i + 1] === ":") {
			parts.push(body.slice(start, i));
			i += 2;
			start = i;
			continue;
		}
		i++;
	}

	parts.push(body.slice(start));
	return parts;
}

/**
 * Finds the matching `}}` for a `{{` starting at `openPos`, respecting nested `{{...}}`.
 * Returns the index of the first `}` in the matching `}}`, or -1 if unclosed.
 */
function findMatchingClose(input: string, openPos: number): number {
	let depth = 0;
	let i = openPos;
	while (i < input.length - 1) {
		if (input[i] === "{" && input[i + 1] === "{") {
			depth++;
			i += 2;
			continue;
		}
		if (input[i] === "}" && input[i + 1] === "}") {
			depth--;
			if (depth === 0) return i;
			i += 2;
			continue;
		}
		i++;
	}
	return -1;
}

interface IfBlockMatch {
	trueBranch: string;
	falseBranch: string;
	endIndex: number; // index right after closing {{/if}} or {{/when}}
}

interface EachBlockMatch {
	body: string;
	endIndex: number; // index right after closing {{/each}}
}

function escapeHtmlAttr(value: string): string {
	return value
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;")
		.replace(/'/g, "&#39;");
}

function isConditionalOpenTag(lower: string): boolean {
	return (
		lower === "#if" ||
		lower.startsWith("#if ") ||
		lower.startsWith("#if\t") ||
		lower.startsWith("#if\n") ||
		lower.startsWith("#if\r") ||
		lower === "#if_pure" ||
		lower.startsWith("#if_pure ") ||
		lower.startsWith("#if_pure\t") ||
		lower.startsWith("#if_pure\n") ||
		lower.startsWith("#if_pure\r") ||
		lower === "#when" ||
		lower.startsWith("#when ") ||
		lower.startsWith("#when\t") ||
		lower.startsWith("#when\n") ||
		lower.startsWith("#when\r") ||
		lower.startsWith("#when::")
	);
}

function isEachOpenTag(lower: string): boolean {
	return (
		lower === "#each" ||
		lower.startsWith("#each ") ||
		lower.startsWith("#each\t") ||
		lower.startsWith("#each\n") ||
		lower.startsWith("#each\r") ||
		lower.startsWith("#each::")
	);
}

function isTrimWhitespaceCode(code: number): boolean {
	return code === 32 || code === 9 || code === 10 || code === 13;
}

/**
 * Strips `[ \t\r\n]*` immediately surrounding each `TRIM_SENTINEL` in strict O(N) time
 * without regex backtracking.
 */
function applyTrimSentinels(rawOut: string): string {
	if (!rawOut.includes(TRIM_SENTINEL)) {
		return rawOut;
	}
	const segments = rawOut.split(TRIM_SENTINEL);
	const lastIdx = segments.length - 1;
	for (let idx = 0; idx <= lastIdx; idx++) {
		const seg = segments[idx];
		let start = 0;
		let end = seg.length;
		if (idx > 0) {
			while (start < end && isTrimWhitespaceCode(seg.charCodeAt(start))) {
				start++;
			}
		}
		if (idx < lastIdx) {
			while (end > start && isTrimWhitespaceCode(seg.charCodeAt(end - 1))) {
				end--;
			}
		}
		if (start !== 0 || end !== seg.length) {
			segments[idx] = seg.slice(start, end);
		}
	}
	return segments.join("");
}

interface CbsBlockIndex {
	ifBlocks: Map<number, IfBlockMatch>;
	eachBlocks: Map<number, EachBlockMatch>;
}

interface OpenBlockFrame {
	kind: "if" | "each";
	bodyStart: number;
	elseStart: number;
	elseEnd: number;
}

/**
 * Computes exact matching closing tags for all `{{#if}}`, `{{#if_pure}}`, `{{#when}}`,
 * and `{{#each}}` blocks in `input` (from `scanStart`) in a single O(N) stack pass.
 * Eliminates O(N^2) rescans on repeated unclosed block tags while preserving nested
 * block matching semantics even when outer tags are unclosed.
 */
function buildBlockIndex(input: string, scanStart: number): CbsBlockIndex {
	const ifBlocks = new Map<number, IfBlockMatch>();
	const eachBlocks = new Map<number, EachBlockMatch>();
	const stack: OpenBlockFrame[] = [];
	let i = scanStart;

	while (i < input.length - 1) {
		const openIdx = input.indexOf("{{", i);
		if (openIdx === -1) break;
		const closeIdx = findMatchingClose(input, openIdx);
		if (closeIdx === -1) break;

		const rawInner = input.slice(openIdx + 2, closeIdx).trim();
		const lower = rawInner.toLowerCase();

		if (isConditionalOpenTag(lower)) {
			stack.push({ kind: "if", bodyStart: closeIdx + 2, elseStart: -1, elseEnd: -1 });
		} else if (isEachOpenTag(lower)) {
			stack.push({ kind: "each", bodyStart: closeIdx + 2, elseStart: -1, elseEnd: -1 });
		} else if (lower === "/if" || lower === "/if_pure" || lower === "/when" || lower === "/each" || lower === "/") {
			const frame = stack.pop();
			if (frame) {
				if (frame.kind === "if") {
					if (frame.elseStart !== -1) {
						ifBlocks.set(frame.bodyStart, {
							trueBranch: input.slice(frame.bodyStart, frame.elseStart),
							falseBranch: input.slice(frame.elseEnd, openIdx),
							endIndex: closeIdx + 2,
						});
					} else {
						ifBlocks.set(frame.bodyStart, {
							trueBranch: input.slice(frame.bodyStart, openIdx),
							falseBranch: "",
							endIndex: closeIdx + 2,
						});
					}
				} else {
					eachBlocks.set(frame.bodyStart, {
						body: input.slice(frame.bodyStart, openIdx),
						endIndex: closeIdx + 2,
					});
				}
			}
		} else if (lower === ":else" || lower === "else") {
			const top = stack[stack.length - 1];
			if (top && top.kind === "if" && top.elseStart === -1) {
				top.elseStart = openIdx;
				top.elseEnd = closeIdx + 2;
			}
		}

		i = closeIdx + 2;
	}

	return { ifBlocks, eachBlocks };
}

/**
 * Splits `#each <arrayExpr> [as] [itemVar]` while respecting nested `{{...}}` inside `<arrayExpr>`.
 */
function parseEachHeader(rawRest: string): { arrayExpr: string; itemVar?: string } {
	const trimmed = rawRest.trim();
	if (!trimmed) return { arrayExpr: "" };

	// Support `{{#each::arr::itemVar}}` style as well as `{{#each arr itemVar}}`
	if (trimmed.startsWith("::")) {
		const parts = splitTopLevelArgs(trimmed.slice(2));
		const arrayExpr = (parts[0] ?? "").trim();
		const itemVar = parts[1]?.trim() || undefined;
		return { arrayExpr, itemVar };
	}

	const tokens: string[] = [];
	let depth = 0;
	let current = "";
	let i = 0;
	while (i < trimmed.length) {
		if (trimmed[i] === "{" && trimmed[i + 1] === "{") {
			depth++;
			current += "{{";
			i += 2;
			continue;
		}
		if (trimmed[i] === "}" && trimmed[i + 1] === "}") {
			if (depth > 0) depth--;
			current += "}}";
			i += 2;
			continue;
		}
		if (depth === 0 && /\s/.test(trimmed[i])) {
			if (current) {
				tokens.push(current);
				current = "";
			}
			i++;
			continue;
		}
		current += trimmed[i++];
	}
	if (current) tokens.push(current);

	if (tokens.length === 1) {
		return { arrayExpr: tokens[0] };
	}
	if (tokens.length >= 3 && tokens[tokens.length - 2].toLowerCase() === "as") {
		return {
			arrayExpr: tokens.slice(0, -2).join(" "),
			itemVar: tokens[tokens.length - 1],
		};
	}
	return {
		arrayExpr: tokens.slice(0, -1).join(" "),
		itemVar: tokens[tokens.length - 1],
	};
}

function parseCbsArray(raw: string): unknown[] {
	const trimmed = raw.trim();
	if (!trimmed) return [];
	if (trimmed.startsWith("[")) {
		try {
			const parsed = JSON.parse(trimmed) as unknown;
			if (Array.isArray(parsed)) return parsed;
		} catch {
			// Fallback below
		}
	}
	if (trimmed.includes("::")) {
		return trimmed.split("::");
	}
	if (trimmed.includes(",")) {
		return trimmed.split(",").map((s) => s.trim());
	}
	return [trimmed];
}

function parseCbsDict(raw: string): Record<string, unknown> {
	const trimmed = raw.trim();
	if (!trimmed) return {};
	if (trimmed.startsWith("{")) {
		try {
			const parsed = JSON.parse(trimmed) as unknown;
			if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
				return parsed as Record<string, unknown>;
			}
		} catch {
			// Fallback below
		}
	}
	return {};
}

const MAX_CBS_JSON_DEPTH = 32;
const MAX_CBS_JSON_NODES = 10_000;
const MAX_CBS_JSON_CHARS = 256 * 1024;

function sanitizeForCbsJson(
	val: unknown,
	ancestors: Set<object>,
	depth: number,
	budget: { nodes: number; chars: number },
): unknown {
	if (val === null || val === undefined) {
		budget.nodes++;
		budget.chars += 4;
		return val;
	}
	const t = typeof val;
	if (t === "string") {
		budget.nodes++;
		const str = val as string;
		const remaining = MAX_CBS_JSON_CHARS - budget.chars;
		if (remaining <= 0) return "[Truncated]";
		if (str.length > remaining) {
			budget.chars = MAX_CBS_JSON_CHARS;
			return `${str.slice(0, remaining)}...[Truncated]`;
		}
		budget.chars += str.length;
		return str;
	}
	if (t === "bigint") {
		budget.nodes++;
		const str = String(val);
		budget.chars += str.length;
		return str;
	}
	if (t === "number" || t === "boolean") {
		budget.nodes++;
		budget.chars += 8;
		return val;
	}
	if (t !== "object") {
		budget.nodes++;
		budget.chars += 4;
		return undefined;
	}

	const obj = val as object;
	if (ancestors.has(obj)) return "[Circular]";
	if (depth >= MAX_CBS_JSON_DEPTH) return "[MaxDepth]";
	if (budget.nodes >= MAX_CBS_JSON_NODES || budget.chars >= MAX_CBS_JSON_CHARS) return "[Truncated]";
	budget.nodes++;
	budget.chars += 2;

	ancestors.add(obj);
	try {
		if (Array.isArray(val)) {
			const arr: unknown[] = [];
			for (let i = 0; i < val.length; i++) {
				if (budget.nodes >= MAX_CBS_JSON_NODES || budget.chars >= MAX_CBS_JSON_CHARS) {
					arr.push("[Truncated]");
					break;
				}
				arr.push(sanitizeForCbsJson(val[i], ancestors, depth + 1, budget));
			}
			return arr;
		}
		const out: Record<string, unknown> = {};
		for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
			if (k === "__proto__" || k === "constructor" || k === "prototype") continue;
			if (budget.nodes >= MAX_CBS_JSON_NODES || budget.chars >= MAX_CBS_JSON_CHARS) {
				out["…"] = "[Truncated]";
				break;
			}
			budget.chars += k.length + 4;
			out[k] = sanitizeForCbsJson(v, ancestors, depth + 1, budget);
		}
		return out;
	} finally {
		ancestors.delete(obj);
	}
}

function stringifyCbsValue(val: unknown): string {
	if (val === undefined || val === null) return "";
	if (typeof val === "string") return val;
	if (typeof val === "number" || typeof val === "boolean") return String(val);
	try {
		const safe = sanitizeForCbsJson(val, new Set<object>(), 0, { nodes: 0, chars: 0 });
		const serialized = JSON.stringify(safe);
		if (serialized === undefined) return "";
		return serialized.length > MAX_CBS_JSON_CHARS
			? `${serialized.slice(0, MAX_CBS_JSON_CHARS)}...[Truncated]`
			: serialized;
	} catch {
		return "[Unserializable]";
	}
}

// ==================== SAFE MATH EXPRESSION PARSER (NO eval / Function) ====================

const MAX_MATH_DEPTH = 64;
const MAX_MATH_TOKENS = 4096;

type MathToken =
	| { type: "num"; value: number }
	| { type: "ident"; value: string }
	| { type: "op"; value: string }
	| { type: "lparen" }
	| { type: "rparen" };

function tokenizeMath(expr: string): MathToken[] | null {
	const tokens: MathToken[] = [];
	let i = 0;
	while (i < expr.length) {
		if (tokens.length >= MAX_MATH_TOKENS) {
			return null;
		}
		const ch = expr[i];
		if (/\s/.test(ch)) {
			i++;
			continue;
		}
		if (ch === "(") {
			tokens.push({ type: "lparen" });
			i++;
			continue;
		}
		if (ch === ")") {
			tokens.push({ type: "rparen" });
			i++;
			continue;
		}
		// Numbers (including decimals and scientific notation)
		if (/\d/.test(ch) || (ch === "." && i + 1 < expr.length && /\d/.test(expr[i + 1]))) {
			const start = i;
			while (i < expr.length && /[\d.]/.test(expr[i])) i++;
			if (i < expr.length && (expr[i] === "e" || expr[i] === "E")) {
				const expPos = i;
				i++;
				if (i < expr.length && (expr[i] === "+" || expr[i] === "-")) i++;
				if (i < expr.length && /\d/.test(expr[i])) {
					while (i < expr.length && /\d/.test(expr[i])) i++;
				} else {
					i = expPos;
				}
			}
			const num = Number(expr.slice(start, i));
			tokens.push({ type: "num", value: Number.isFinite(num) ? num : 0 });
			continue;
		}
		// Two-character operators
		const two = expr.slice(i, i + 2);
		if (two === "==" || two === "!=" || two === "<=" || two === ">=" || two === "&&" || two === "||" || two === "**") {
			tokens.push({ type: "op", value: two === "**" ? "^" : two });
			i += 2;
			continue;
		}
		// Single-character operators
		if ("+-*/%^<>!=".includes(ch)) {
			tokens.push({ type: "op", value: ch === "=" ? "==" : ch });
			i++;
			continue;
		}
		// Identifiers (variable names)
		if (/[a-zA-Z_$]/.test(ch)) {
			const start = i;
			while (i < expr.length && /[a-zA-Z0-9_$.]/.test(expr[i])) i++;
			tokens.push({ type: "ident", value: expr.slice(start, i) });
			continue;
		}
		// Skip unrecognized characters safely
		i++;
	}
	return tokens;
}

function evaluateSafeMath(expr: string, resolveVar: (name: string) => number): number {
	const tokens = tokenizeMath(expr);
	if (!tokens || tokens.length === 0) return 0;
	let pos = 0;
	let depth = 0;
	let depthExceeded = false;

	const peek = (): MathToken | undefined => tokens[pos];
	const consume = (): MathToken | undefined => tokens[pos++];
	const withDepth = (fn: () => number): number => {
		if (depthExceeded || depth >= MAX_MATH_DEPTH) {
			depthExceeded = true;
			return 0;
		}
		depth++;
		try {
			return fn();
		} finally {
			depth--;
		}
	};

	const parseOr = (): number => {
		let left = parseAnd();
		while (peek()?.type === "op" && (peek() as { value: string }).value === "||") {
			consume();
			const right = parseAnd();
			left = left !== 0 || right !== 0 ? 1 : 0;
		}
		return left;
	};

	const parseAnd = (): number => {
		let left = parseComparison();
		while (peek()?.type === "op" && (peek() as { value: string }).value === "&&") {
			consume();
			const right = parseComparison();
			left = left !== 0 && right !== 0 ? 1 : 0;
		}
		return left;
	};

	const parseComparison = (): number => {
		let left = parseAdditive();
		while (peek()?.type === "op") {
			const op = (peek() as { value: string }).value;
			if (op !== "==" && op !== "!=" && op !== "<" && op !== "<=" && op !== ">" && op !== ">=") {
				break;
			}
			consume();
			const right = parseAdditive();
			switch (op) {
				case "==":
					left = left === right ? 1 : 0;
					break;
				case "!=":
					left = left !== right ? 1 : 0;
					break;
				case "<":
					left = left < right ? 1 : 0;
					break;
				case "<=":
					left = left <= right ? 1 : 0;
					break;
				case ">":
					left = left > right ? 1 : 0;
					break;
				case ">=":
					left = left >= right ? 1 : 0;
					break;
			}
		}
		return left;
	};

	const parseAdditive = (): number => {
		let left = parseMultiplicative();
		while (peek()?.type === "op") {
			const op = (peek() as { value: string }).value;
			if (op !== "+" && op !== "-") break;
			consume();
			const right = parseMultiplicative();
			left = op === "+" ? left + right : left - right;
		}
		return left;
	};

	const parseMultiplicative = (): number => {
		let left = parsePower();
		while (peek()?.type === "op") {
			const op = (peek() as { value: string }).value;
			if (op !== "*" && op !== "/" && op !== "%") break;
			consume();
			const right = parsePower();
			if (op === "*") left = left * right;
			else if (op === "/") left = right !== 0 ? left / right : 0;
			else left = right !== 0 ? left % right : 0;
		}
		return left;
	};

	const parsePower = (): number => {
		const base = parseUnary();
		if (peek()?.type === "op" && (peek() as { value: string }).value === "^") {
			consume();
			const exp = withDepth(() => parsePower()); // right-associative
			const res = base ** exp;
			return Number.isFinite(res) ? res : 0;
		}
		return base;
	};

	const parseUnary = (): number => {
		const tok = peek();
		if (tok?.type === "op") {
			if (tok.value === "+") {
				consume();
				return withDepth(() => parseUnary());
			}
			if (tok.value === "-") {
				consume();
				return -withDepth(() => parseUnary());
			}
			if (tok.value === "!") {
				consume();
				return withDepth(() => parseUnary()) === 0 ? 1 : 0;
			}
		}
		return parsePrimary();
	};

	const parsePrimary = (): number => {
		const tok = consume();
		if (!tok) return 0;
		if (tok.type === "num") return tok.value;
		if (tok.type === "ident") {
			if (tok.value === "true") return 1;
			if (tok.value === "false") return 0;
			return resolveVar(tok.value);
		}
		if (tok.type === "lparen") {
			const val = withDepth(() => parseOr());
			if (peek()?.type === "rparen") consume();
			return val;
		}
		return 0;
	};

	const result = parseOr();
	return !depthExceeded && Number.isFinite(result) ? result : 0;
}

function formatMathResult(n: number): string {
	if (!Number.isFinite(n)) return "0";
	if (Object.is(n, -0)) return "0";
	return String(n);
}

interface LoopSlotFrame {
	value: unknown;
	itemVar?: string;
}

class CbsEvaluator {
	private readonly ctx: CbsContext;
	private readonly variables: Record<string, string>;
	private readonly globalVariables: Record<string, string>;
	private readonly tempVariables: Record<string, string>;
	private readonly loopStack: LoopSlotFrame[] = [];
	private readonly volatileSet = new Set<string>();
	private readonly volatileOrder: string[] = [];
	private readonly seed: string;
	private totalIterations = 0;
	private totalOutputLength = 0;
	private totalScannedChars = 0;
	private evalDepth = 0;

	constructor(ctx: CbsContext) {
		this.ctx = ctx;
		this.variables = toStringRecord(ctx.variables);
		this.globalVariables = toStringRecord(ctx.globalVariables);
		this.tempVariables = toStringRecord(ctx.tempVariables);
		this.seed = ctx.seed ?? "pi-sillytavern";
	}

	private markVolatile(macroName: string): void {
		if (!this.volatileSet.has(macroName)) {
			this.volatileSet.add(macroName);
			this.volatileOrder.push(macroName);
		}
	}

	private getDate(): Date | undefined {
		return this.ctx.now ?? (this.ctx.deterministicMode ? undefined : new Date());
	}

	private resolveMathVar(name: string): number {
		if (Object.hasOwn(this.tempVariables, name)) {
			const val = this.tempVariables[name];
			this.chargeScannedChars(val.length);
			return toNumber(val);
		}
		if (Object.hasOwn(this.variables, name)) {
			this.markVolatile("getvar");
			if (this.ctx.deterministicMode) return 0;
			const val = this.variables[name];
			this.chargeScannedChars(val.length);
			return toNumber(val);
		}
		if (Object.hasOwn(this.globalVariables, name)) {
			this.markVolatile("getglobalvar");
			if (this.ctx.deterministicMode) return 0;
			const val = this.globalVariables[name];
			this.chargeScannedChars(val.length);
			return toNumber(val);
		}
		return 0;
	}

	private chargeScannedChars(count: number): void {
		if (count <= 0) return;
		this.totalScannedChars += count;
		if (this.totalScannedChars > MAX_CBS_SCANNED_CHARS) {
			throw new RangeError(`CBS evaluation exceeded maximum work budget (${MAX_CBS_SCANNED_CHARS} scanned chars)`);
		}
	}

	private appendBounded(current: string, chunk: string): string {
		if (chunk.length === 0) return current;
		this.totalOutputLength += chunk.length;
		if (this.totalOutputLength > MAX_CBS_OUTPUT_LENGTH || current.length + chunk.length > MAX_CBS_OUTPUT_LENGTH) {
			throw new RangeError(`CBS evaluation exceeded maximum output length (${MAX_CBS_OUTPUT_LENGTH} chars)`);
		}
		return current + chunk;
	}

	private evalWhenCondition(rawCond: string): { passed: boolean; keepWhitespace: boolean } {
		return evaluateWhenCondition(rawCond, {
			evalSegment: (seg) => this.evalSegment(seg),
			splitTopLevelArgs,
			isTruthy,
			toNumber,
			getVariable: (name) => {
				this.markVolatile("getvar");
				if (this.ctx.deterministicMode) return "";
				const val = Object.hasOwn(this.variables, name) ? this.variables[name] : "";
				this.chargeScannedChars(val.length);
				return val;
			},
			getTempVariable: (name) => {
				const val = Object.hasOwn(this.tempVariables, name) ? this.tempVariables[name] : "";
				this.chargeScannedChars(val.length);
				return val;
			},
		});
	}

	evaluate(input: string): CbsEvalResult {
		const rawOut = this.evalSegment(input);
		const text = applyTrimSentinels(rawOut);

		return {
			text,
			usedVolatileMacros: [...this.volatileOrder],
			isCacheSafe: this.volatileOrder.length === 0,
			variables: { ...this.variables },
			tempVariables: { ...this.tempVariables },
		};
	}

	private evalSegment(input: string): string {
		this.chargeScannedChars(input.length);
		this.evalDepth++;
		if (this.evalDepth > MAX_CBS_EVAL_DEPTH) {
			this.evalDepth--;
			throw new RangeError(`CBS evaluation exceeded maximum nesting depth (${MAX_CBS_EVAL_DEPTH})`);
		}
		try {
			let out = "";
			let i = 0;
			let blockIndex: CbsBlockIndex | null = null;

			while (i < input.length) {
				const openIdx = input.indexOf("{{", i);
				if (openIdx === -1) {
					out = this.appendBounded(out, input.slice(i));
					break;
				}

				out = this.appendBounded(out, input.slice(i, openIdx));
				const closeIdx = findMatchingClose(input, openIdx);
				if (closeIdx === -1) {
					out = this.appendBounded(out, input.slice(openIdx));
					break;
				}

				const inner = input.slice(openIdx + 2, closeIdx);
				const trimmedInner = inner.trim();

				// Handle comments {{// ...}}
				if (trimmedInner.startsWith("//")) {
					i = closeIdx + 2;
					continue;
				}

				// Handle block conditionals {{#if ...}}, {{#if_pure ...}}, {{#when ...}}
				const ifPureMatch = /^#if_pure(?:\s+([\s\S]*))?$/i.exec(trimmedInner);
				const ifMatch = !ifPureMatch ? /^#if(?:\s+([\s\S]*))?$/i.exec(trimmedInner) : null;
				const whenMatch = !ifPureMatch && !ifMatch ? /^#when((?:\s+|::)[\s\S]*)?$/i.exec(trimmedInner) : null;

				if (ifPureMatch || ifMatch || whenMatch) {
					const isPure = Boolean(ifPureMatch);
					const condExpr = (ifPureMatch ? ifPureMatch[1] : ifMatch ? ifMatch[1] : whenMatch?.[1]) ?? "";
					if (!blockIndex) {
						blockIndex = buildBlockIndex(input, openIdx);
					}
					const block = blockIndex.ifBlocks.get(closeIdx + 2) ?? null;
					if (block) {
						let passed: boolean;
						let keepWhitespace = isPure;
						if (whenMatch) {
							const whenRes = this.evalWhenCondition(condExpr);
							passed = whenRes.passed;
							keepWhitespace = keepWhitespace || whenRes.keepWhitespace;
						} else {
							passed = isTruthy(this.evalSegment(condExpr));
						}
						const chosenBranch = passed ? block.trueBranch : block.falseBranch;
						const evaluatedBranch = this.evalSegment(chosenBranch);
						out = this.appendBounded(out, keepWhitespace ? evaluatedBranch : evaluatedBranch.trim());
						i = block.endIndex;
						continue;
					}
				}

				// Handle iteration block {{#each <array> [itemVar]}}...{{/each}}
				const eachMatch = /^#each((?:\s+|::)[\s\S]*)?$/i.exec(trimmedInner);
				if (eachMatch) {
					if (!blockIndex) {
						blockIndex = buildBlockIndex(input, openIdx);
					}
					const block = blockIndex.eachBlocks.get(closeIdx + 2) ?? null;
					if (block) {
						const { arrayExpr, itemVar } = parseEachHeader(eachMatch[1] ?? "");
						const evaluatedArray = this.evalSegment(arrayExpr);
						const items = parseCbsArray(evaluatedArray);
						const hasPrevTemp = itemVar ? Object.hasOwn(this.tempVariables, itemVar) : false;
						const prevTemp = itemVar && hasPrevTemp ? this.tempVariables[itemVar] : undefined;

						try {
							for (const item of items) {
								this.totalIterations++;
								if (this.totalIterations > MAX_CBS_EACH_ITERATIONS) {
									throw new RangeError(`CBS #each exceeded maximum iteration limit (${MAX_CBS_EACH_ITERATIONS})`);
								}
								this.loopStack.push({ value: item, itemVar });
								try {
									if (itemVar) {
										this.tempVariables[itemVar] = stringifyCbsValue(item);
									}
									out = this.appendBounded(out, this.evalSegment(block.body));
								} finally {
									this.loopStack.pop();
								}
							}
						} finally {
							if (itemVar) {
								if (hasPrevTemp && prevTemp !== undefined) {
									this.tempVariables[itemVar] = prevTemp;
								} else {
									delete this.tempVariables[itemVar];
								}
							}
						}

						i = block.endIndex;
						continue;
					}
				}

				const macroResult = this.evalMacro(inner);
				this.chargeScannedChars(macroResult.length);
				const transformedMacro =
					this.evalDepth === 1 && this.ctx.macroValueTransform && macroResult !== `{{${inner}}}`
						? this.ctx.macroValueTransform(macroResult)
						: macroResult;
				out = this.appendBounded(out, transformedMacro);
				i = closeIdx + 2;
			}

			return out;
		} finally {
			this.evalDepth--;
		}
	}

	private evalMacro(rawInner: string): string {
		const trimmedRaw = rawInner.trim();

		// Handle shorthand math `{{? <expr>}}` (space-delimited) and `{{?::<expr>}}`
		if (/^\?(?:\s+|::)/.test(trimmedRaw)) {
			const exprRaw = trimmedRaw.replace(/^\?(?:\s+|::)/, "");
			const expandedExpr = this.evalSegment(exprRaw);
			return formatMathResult(evaluateSafeMath(expandedExpr, (n) => this.resolveMathVar(n)));
		}

		const rawParts = splitTopLevelArgs(rawInner);
		const name = this.evalSegment(rawParts[0]).trim().toLowerCase();
		const args = rawParts.slice(1).map((arg) => this.evalSegment(arg));

		switch (name) {
			// Identity & card macros
			case "char":
				return this.ctx.char ?? "";
			case "user":
				return this.ctx.user ?? "";
			case "persona":
				return this.ctx.persona ?? "";
			case "description":
				return this.ctx.description ?? "";
			case "personality":
				return this.ctx.personality ?? "";
			case "scenario":
				return this.ctx.scenario ?? "";
			case "original":
				return this.ctx.original ?? "";
			case "lastmessage":
				this.markVolatile("lastmessage");
				return this.ctx.lastMessage ?? "";
			case "lastusermessage":
				this.markVolatile("lastusermessage");
				return this.ctx.lastUserMessage ?? "";
			case "lastcharmessage":
				this.markVolatile("lastcharmessage");
				return this.ctx.lastCharMessage ?? "";

			// Context & index macros
			case "chat_index":
				this.markVolatile("chat_index");
				return String(this.ctx.chatIndex ?? 0);
			case "first_msg_index":
				this.markVolatile("first_msg_index");
				return String(this.ctx.firstMsgIndex ?? 0);
			case "position": {
				const key = (args[0] ?? "").trim();
				return key && this.ctx.positions && Object.hasOwn(this.ctx.positions, key) ? this.ctx.positions[key] : "";
			}

			// Safe math
			case "calc": {
				const expr = args.join("::");
				return formatMathResult(evaluateSafeMath(expr, (n) => this.resolveMathVar(n)));
			}

			// Array & dict macros
			case "array":
			case "makearray": {
				return JSON.stringify(args);
			}
			case "dict":
			case "makedict": {
				const obj: Record<string, string> = Object.create(null) as Record<string, string>;
				for (const entry of args) {
					const eqIdx = entry.indexOf("=");
					if (eqIdx !== -1) {
						const k = entry.slice(0, eqIdx).trim();
						const v = entry.slice(eqIdx + 1);
						if (k) obj[k] = v;
					}
				}
				return JSON.stringify(obj);
			}
			case "array_element":
			case "arrayelement": {
				const arr = parseCbsArray(args[0] ?? "");
				const rawIdx = Math.trunc(toNumber(args[1] ?? "0"));
				const idx = rawIdx < 0 ? arr.length + rawIdx : rawIdx;
				if (idx < 0 || idx >= arr.length) return "";
				return stringifyCbsValue(arr[idx]);
			}
			case "array_length":
			case "arraylength": {
				const arr = parseCbsArray(args[0] ?? "");
				return String(arr.length);
			}
			case "array_push":
			case "arraypush": {
				const arr = parseCbsArray(args[0] ?? "");
				for (let k = 1; k < args.length; k++) {
					arr.push(args[k]);
				}
				return JSON.stringify(arr);
			}
			case "dict_element":
			case "dictelement":
			case "object_element": {
				const dict = parseCbsDict(args[0] ?? "");
				const key = (args[1] ?? "").trim();
				if (!key || !Object.hasOwn(dict, key)) return "";
				return stringifyCbsValue(dict[key]);
			}
			case "slot": {
				const key = (args[0] ?? "").trim();
				if (this.loopStack.length === 0) {
					return key && Object.hasOwn(this.tempVariables, key) ? this.tempVariables[key] : "";
				}
				if (key) {
					// Check matching named itemVar from innermost loop outward
					for (let idx = this.loopStack.length - 1; idx >= 0; idx--) {
						const frame = this.loopStack[idx];
						if (frame.itemVar === key) {
							return stringifyCbsValue(frame.value);
						}
					}
					const top = this.loopStack[this.loopStack.length - 1].value;
					if (typeof top === "object" && top !== null && !Array.isArray(top) && Object.hasOwn(top, key)) {
						return stringifyCbsValue((top as Record<string, unknown>)[key]);
					}
					return "";
				}
				return stringifyCbsValue(this.loopStack[this.loopStack.length - 1].value);
			}

			// String macros
			case "startswith":
				return (args[0] ?? "").startsWith(args[1] ?? "") ? "1" : "0";
			case "endswith":
				return (args[0] ?? "").endsWith(args[1] ?? "") ? "1" : "0";
			case "contains":
				return (args[0] ?? "").includes(args[1] ?? "") ? "1" : "0";
			case "replace": {
				const str = args[0] ?? "";
				const from = args[1] ?? "";
				const to = args[2] ?? "";
				if (!from) return str;
				const parts = str.split(from);
				const nextLen = str.length - (parts.length - 1) * from.length + (parts.length - 1) * to.length;
				if (nextLen > MAX_CBS_OUTPUT_LENGTH) {
					throw new RangeError(`CBS replace exceeded maximum output length (${MAX_CBS_OUTPUT_LENGTH} chars)`);
				}
				return parts.join(to);
			}
			case "split": {
				const str = args[0] ?? "";
				const sep = args[1] ?? ",";
				const parts = str.split(sep);
				const serialized = JSON.stringify(parts);
				if (serialized.length > MAX_CBS_OUTPUT_LENGTH) {
					throw new RangeError(`CBS split exceeded maximum output length (${MAX_CBS_OUTPUT_LENGTH} chars)`);
				}
				return serialized;
			}
			case "join": {
				const arr = parseCbsArray(args[0] ?? "");
				const sep = args[1] ?? ",";
				const parts = arr.map(stringifyCbsValue);
				let totalLen = parts.length > 1 ? (parts.length - 1) * sep.length : 0;
				for (const part of parts) {
					totalLen += part.length;
					if (totalLen > MAX_CBS_OUTPUT_LENGTH) {
						throw new RangeError(`CBS join exceeded maximum output length (${MAX_CBS_OUTPUT_LENGTH} chars)`);
					}
				}
				return parts.join(sep);
			}
			case "lower":
				return (args[0] ?? "").toLowerCase();
			case "upper":
				return (args[0] ?? "").toUpperCase();
			case "length":
				return String((args[0] ?? "").length);

			// Media & interactive UI macros (deterministic & Tier 0 cache-safe)
			case "raw": {
				const assetName = (args[0] ?? "").trim();
				if (!assetName) return "";
				return this.ctx.resolveAsset?.(assetName) ?? "";
			}
			case "asset": {
				const assetName = (args[0] ?? "").trim();
				if (!assetName) return "";
				const resolved = this.ctx.resolveAsset?.(assetName);
				return resolved !== undefined ? resolved : `[asset:${assetName}]`;
			}
			case "img": {
				const assetName = (args[0] ?? "").trim();
				if (!assetName) return "";
				const resolved = this.ctx.resolveAsset?.(assetName);
				if (resolved) {
					return `<img src="${escapeHtmlAttr(resolved)}" alt="${escapeHtmlAttr(assetName)}" class="risu-asset-img" />`;
				}
				return `<span class="risu-asset-placeholder" data-risu-asset="${escapeHtmlAttr(assetName)}">${escapeHtmlAttr(assetName)}</span>`;
			}
			case "button": {
				const label = args[0] ?? "";
				const triggerData = args[1] ?? label;
				return `<button type="button" class="risu-trigger-btn" data-risu-trigger="${escapeHtmlAttr(triggerData)}">${escapeHtmlAttr(label)}</button>`;
			}

			// Variables
			case "getvar": {
				this.markVolatile("getvar");
				if (this.ctx.deterministicMode) return `{{${rawInner}}}`;
				const key = (args[0] ?? "").trim();
				return key && Object.hasOwn(this.variables, key) ? this.variables[key] : "";
			}
			case "setvar": {
				this.markVolatile("setvar");
				if (this.ctx.deterministicMode) return `{{${rawInner}}}`;
				const key = (args[0] ?? "").trim();
				const value = args[1] ?? "";
				if (key) {
					this.variables[key] = value;
				}
				return "";
			}
			case "addvar": {
				this.markVolatile("addvar");
				if (this.ctx.deterministicMode) return `{{${rawInner}}}`;
				const key = (args[0] ?? "").trim();
				const delta = toNumber(args[1] ?? "0");
				if (key) {
					const rawCurrent = Object.hasOwn(this.variables, key) ? this.variables[key] : "0";
					this.chargeScannedChars(rawCurrent.length);
					const current = toNumber(rawCurrent);
					this.variables[key] = String(current + delta);
				}
				return "";
			}
			case "getglobalvar": {
				this.markVolatile("getglobalvar");
				if (this.ctx.deterministicMode) return `{{${rawInner}}}`;
				const key = (args[0] ?? "").trim();
				return key && Object.hasOwn(this.globalVariables, key) ? this.globalVariables[key] : "";
			}
			case "tempvar":
			case "gettempvar": {
				const key = (args[0] ?? "").trim();
				return key && Object.hasOwn(this.tempVariables, key) ? this.tempVariables[key] : "";
			}
			case "settempvar": {
				const key = (args[0] ?? "").trim();
				const value = args[1] ?? "";
				if (key) {
					this.tempVariables[key] = value;
				}
				return "";
			}

			// Logic & comparison
			case "equal":
				return (args[0] ?? "").trim() === (args[1] ?? "").trim() ? "1" : "0";
			case "not_equal":
				return (args[0] ?? "").trim() !== (args[1] ?? "").trim() ? "1" : "0";
			case "greater":
				return toNumber(args[0] ?? "0") > toNumber(args[1] ?? "0") ? "1" : "0";
			case "less":
				return toNumber(args[0] ?? "0") < toNumber(args[1] ?? "0") ? "1" : "0";
			case "greater_equal":
				return toNumber(args[0] ?? "0") >= toNumber(args[1] ?? "0") ? "1" : "0";
			case "less_equal":
				return toNumber(args[0] ?? "0") <= toNumber(args[1] ?? "0") ? "1" : "0";
			case "and":
				return isTruthy(args[0] ?? "") && isTruthy(args[1] ?? "") ? "1" : "0";
			case "or":
				return isTruthy(args[0] ?? "") || isTruthy(args[1] ?? "") ? "1" : "0";
			case "not":
				return isTruthy(args[0] ?? "") ? "0" : "1";

			// Utilities
			case "random": {
				this.markVolatile("random");
				if (args.length === 0) return "";
				if (this.ctx.deterministicMode) {
					const salt = `random:${args.join("|")}`;
					this.chargeScannedChars(500 + salt.length + this.seed.length);
					const idx = deterministicIndex(this.seed, salt, args.length);
					return args[idx];
				}
				return args[Math.floor(Math.random() * args.length)];
			}
			case "pick": {
				if (args.length === 0) return "";
				const salt = `pick:${args.join("|")}`;
				this.chargeScannedChars(500 + salt.length + this.seed.length);
				const idx = deterministicIndex(this.seed, salt, args.length);
				return args[idx];
			}
			case "roll": {
				this.markVolatile("roll");
				return this.evalRoll(args[0] ?? "1d6");
			}
			case "trim":
				return TRIM_SENTINEL;
			case "br":
			case "newline":
				return "\n";
			case "date":
			case "isodate": {
				this.markVolatile(name);
				const d = this.getDate();
				return d ? d.toISOString().slice(0, 10) : `{{${rawInner}}}`;
			}
			case "time": {
				this.markVolatile("time");
				const d = this.getDate();
				return d ? d.toISOString().slice(11, 19) : `{{${rawInner}}}`;
			}
			case "isotime": {
				this.markVolatile("isotime");
				const d = this.getDate();
				return d ? d.toISOString() : `{{${rawInner}}}`;
			}

			default:
				// Preserve unknown macros verbatim
				return `{{${rawInner}}}`;
		}
	}

	private evalRoll(expr: string): string {
		const trimmed = expr.trim().toLowerCase();
		const match = /^(\d*)d(\d+)([+-]\d+)?$/.exec(trimmed);
		let count = 1;
		let sides = 6;
		let modifier = 0;

		if (match) {
			count = match[1] ? Math.max(1, Math.min(1000, Number.parseInt(match[1], 10))) : 1;
			sides = Math.max(1, Number.parseInt(match[2], 10));
			modifier = match[3] ? Number.parseInt(match[3], 10) : 0;
		} else {
			const single = Number.parseInt(trimmed, 10);
			if (Number.isFinite(single) && single > 0) {
				sides = single;
			} else {
				return "0";
			}
		}

		this.chargeScannedChars(count * (this.ctx.deterministicMode ? 500 + trimmed.length + this.seed.length : 10));
		if (trimmed.length > 64 || !Number.isFinite(sides) || !Number.isFinite(modifier)) {
			return "0";
		}

		let total = modifier;
		for (let i = 0; i < count; i++) {
			if (this.ctx.deterministicMode) {
				total += deterministicIndex(this.seed, `roll:${trimmed}:${i}`, sides) + 1;
			} else {
				total += Math.floor(Math.random() * sides) + 1;
			}
		}
		return String(total);
	}
}

/**
 * Evaluates RisuAI & SillyTavern CBS (`{{...}}`) macros in a single nested pass.
 */
export function evaluateCbs(input: string, context: CbsContext = {}): CbsEvalResult {
	const evaluator = new CbsEvaluator(context);
	return evaluator.evaluate(input);
}
