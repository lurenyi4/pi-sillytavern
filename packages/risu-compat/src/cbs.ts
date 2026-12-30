import { createHash } from "node:crypto";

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

function toStringRecord(input?: Record<string, string | number | boolean>): Record<string, string> {
	const out: Record<string, string> = {};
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
		lower === "#if_pure" ||
		lower.startsWith("#if_pure ") ||
		lower.startsWith("#if_pure\t") ||
		lower.startsWith("#if_pure\n") ||
		lower === "#when" ||
		lower.startsWith("#when ") ||
		lower.startsWith("#when\t") ||
		lower.startsWith("#when\n") ||
		lower.startsWith("#when::")
	);
}

function isEachOpenTag(lower: string): boolean {
	return (
		lower === "#each" ||
		lower.startsWith("#each ") ||
		lower.startsWith("#each\t") ||
		lower.startsWith("#each\n") ||
		lower.startsWith("#each::")
	);
}

/**
 * Scans forward from `startPos` (right after `{{#if ...}}` or `{{#when ...}}`) to find the matching
 * `{{/if}}` / `{{/when}}` / `{{/}}` and optional top-level `{{:else}}` / `{{else}}`.
 */
function findMatchingIfEnd(input: string, startPos: number): IfBlockMatch | null {
	let nesting = 0;
	let elseStart = -1;
	let elseEnd = -1;
	let i = startPos;

	while (i < input.length - 1) {
		if (input[i] === "{" && input[i + 1] === "{") {
			const closeIdx = findMatchingClose(input, i);
			if (closeIdx === -1) return null;
			const rawInner = input.slice(i + 2, closeIdx).trim();
			const lower = rawInner.toLowerCase();

			if (isConditionalOpenTag(lower) || isEachOpenTag(lower)) {
				nesting++;
			} else if (lower === "/if" || lower === "/if_pure" || lower === "/when" || lower === "/each" || lower === "/") {
				if (nesting === 0) {
					if (elseStart !== -1) {
						return {
							trueBranch: input.slice(startPos, elseStart),
							falseBranch: input.slice(elseEnd, i),
							endIndex: closeIdx + 2,
						};
					}
					return {
						trueBranch: input.slice(startPos, i),
						falseBranch: "",
						endIndex: closeIdx + 2,
					};
				}
				nesting--;
			} else if (nesting === 0 && elseStart === -1 && (lower === ":else" || lower === "else")) {
				elseStart = i;
				elseEnd = closeIdx + 2;
			}

			i = closeIdx + 2;
			continue;
		}
		i++;
	}

	return null;
}

/**
 * Scans forward from `startPos` (right after `{{#each ...}}`) to find the matching `{{/each}}` or `{{/}}`.
 */
function findMatchingEachEnd(input: string, startPos: number): EachBlockMatch | null {
	let nesting = 0;
	let i = startPos;

	while (i < input.length - 1) {
		if (input[i] === "{" && input[i + 1] === "{") {
			const closeIdx = findMatchingClose(input, i);
			if (closeIdx === -1) return null;
			const rawInner = input.slice(i + 2, closeIdx).trim();
			const lower = rawInner.toLowerCase();

			if (isEachOpenTag(lower) || isConditionalOpenTag(lower)) {
				nesting++;
			} else if (lower === "/each" || lower === "/if" || lower === "/if_pure" || lower === "/when" || lower === "/") {
				if (nesting === 0) {
					return {
						body: input.slice(startPos, i),
						endIndex: closeIdx + 2,
					};
				}
				nesting--;
			}

			i = closeIdx + 2;
			continue;
		}
		i++;
	}

	return null;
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

function stringifyCbsValue(val: unknown): string {
	if (val === undefined || val === null) return "";
	if (typeof val === "string") return val;
	if (typeof val === "number" || typeof val === "boolean") return String(val);
	return JSON.stringify(val);
}

// ==================== SAFE MATH EXPRESSION PARSER (NO eval / Function) ====================

type MathToken =
	| { type: "num"; value: number }
	| { type: "ident"; value: string }
	| { type: "op"; value: string }
	| { type: "lparen" }
	| { type: "rparen" };

function tokenizeMath(expr: string): MathToken[] {
	const tokens: MathToken[] = [];
	let i = 0;
	while (i < expr.length) {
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
	if (tokens.length === 0) return 0;
	let pos = 0;

	const peek = (): MathToken | undefined => tokens[pos];
	const consume = (): MathToken | undefined => tokens[pos++];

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
			const exp = parsePower(); // right-associative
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
				return parseUnary();
			}
			if (tok.value === "-") {
				consume();
				return -parseUnary();
			}
			if (tok.value === "!") {
				consume();
				return parseUnary() === 0 ? 1 : 0;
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
			const val = parseOr();
			if (peek()?.type === "rparen") consume();
			return val;
		}
		return 0;
	};

	const result = parseOr();
	return Number.isFinite(result) ? result : 0;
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

const WHEN_COMPARISON_OPS = new Set([
	"is",
	"=",
	"==",
	"isnot",
	"!=",
	">",
	"<",
	">=",
	"<=",
	"vis",
	"visnot",
	"tis",
	"tisnot",
]);

function parseWhenExpression(parts: string[]): { clauses: string[][]; operators: Array<"and" | "or"> } {
	const clauses: string[][] = [];
	const operators: Array<"and" | "or"> = [];
	let i = 0;

	while (i < parts.length) {
		const start = i;

		// Consume leading unary modifiers (`not`, `keep`), unless immediately followed by a binary comparison operator
		while (i < parts.length) {
			const lower = parts[i].toLowerCase();
			if (
				(lower === "not" || lower === "keep") &&
				i + 1 < parts.length &&
				!(i + 2 < parts.length && WHEN_COMPARISON_OPS.has(parts[i + 1].toLowerCase()))
			) {
				i++;
			} else {
				break;
			}
		}

		// Consume one atomic clause body
		if (i < parts.length) {
			const headLower = parts[i].toLowerCase();
			if ((headLower === "var" || headLower === "tvar" || headLower === "tempvar") && i + 1 < parts.length) {
				if (i + 3 < parts.length && WHEN_COMPARISON_OPS.has(parts[i + 2].toLowerCase())) {
					i += 4;
				} else {
					i += 2;
				}
			} else if (i + 2 < parts.length && WHEN_COMPARISON_OPS.has(parts[i + 1].toLowerCase())) {
				i += 3;
			} else {
				i += 1;
			}
		}

		clauses.push(parts.slice(start, i));

		// Only treat `and`/`or` as boolean combiners at clause boundaries
		if (i < parts.length) {
			const nextLower = parts[i].toLowerCase();
			if ((nextLower === "and" || nextLower === "or") && i + 1 < parts.length) {
				operators.push(nextLower);
				i++;
			} else {
				clauses[clauses.length - 1] = parts.slice(start);
				break;
			}
		}
	}

	return { clauses, operators };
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

	private getDate(): Date {
		if (this.ctx.now) return this.ctx.now;
		if (this.ctx.deterministicMode) {
			return new Date(0);
		}
		return new Date();
	}

	private resolveMathVar(name: string): number {
		if (Object.hasOwn(this.tempVariables, name)) {
			return toNumber(this.tempVariables[name]);
		}
		if (Object.hasOwn(this.variables, name)) {
			this.markVolatile("getvar");
			return toNumber(this.variables[name]);
		}
		if (Object.hasOwn(this.globalVariables, name)) {
			this.markVolatile("getglobalvar");
			return toNumber(this.globalVariables[name]);
		}
		return 0;
	}

	private evalWhenCondition(rawCond: string): { passed: boolean; keepWhitespace: boolean } {
		const trimmed = rawCond.trim();
		if (!trimmed) return { passed: false, keepWhitespace: false };

		if (trimmed.startsWith("::")) {
			const parts = splitTopLevelArgs(trimmed.slice(2)).map((p) => this.evalSegment(p).trim());
			return this.evalWhenParts(parts);
		}
		const evaluated = this.evalSegment(trimmed);
		return { passed: isTruthy(evaluated), keepWhitespace: false };
	}

	private evalWhenParts(parts: string[]): { passed: boolean; keepWhitespace: boolean } {
		let keepWhitespace = false;
		let remaining = parts;
		while (
			remaining.length > 0 &&
			remaining[0].toLowerCase() === "keep" &&
			!(remaining.length >= 3 && WHEN_COMPARISON_OPS.has(remaining[1].toLowerCase()))
		) {
			keepWhitespace = true;
			remaining = remaining.slice(1);
		}
		if (
			remaining.length >= 2 &&
			remaining[0].toLowerCase() === "not" &&
			remaining[1].toLowerCase() === "keep" &&
			!(remaining.length >= 4 && WHEN_COMPARISON_OPS.has(remaining[2].toLowerCase()))
		) {
			keepWhitespace = true;
			remaining = [remaining[0], ...remaining.slice(2)];
		}
		return { passed: this.evalWhenOperators(remaining), keepWhitespace };
	}

	private evalWhenOperators(parts: string[]): boolean {
		if (parts.length === 0) return false;

		const { clauses, operators } = parseWhenExpression(parts);
		if (clauses.length === 0) return false;

		// Group clauses into OR-separated AND-groups (`and` binds tighter than `or`) with short-circuit evaluation
		const orGroups: string[][][] = [[clauses[0]]];
		for (let i = 0; i < operators.length; i++) {
			if (operators[i] === "or") {
				orGroups.push([clauses[i + 1]]);
			} else {
				orGroups[orGroups.length - 1].push(clauses[i + 1]);
			}
		}

		return orGroups.some((andGroup) => andGroup.every((clause) => this.evalWhenClause(clause)));
	}

	private evalWhenClause(parts: string[]): boolean {
		if (parts.length === 0) return false;
		if (parts.length >= 3 && WHEN_COMPARISON_OPS.has(parts[1].toLowerCase())) {
			return this.evalWhenComparison(parts[0], parts[1], parts[2]);
		}
		const head = parts[0].toLowerCase();
		if (head === "keep") {
			return this.evalWhenClause(parts.slice(1));
		}
		if (head === "not") {
			return !this.evalWhenClause(parts.slice(1));
		}
		if (head === "var" && parts.length >= 2) {
			this.markVolatile("getvar");
			const varValue = this.variables[parts[1]] ?? "";
			if (parts.length === 2) {
				return isTruthy(varValue);
			}
			return this.evalWhenComparison(varValue, parts[2], parts[3] ?? "");
		}
		if ((head === "tvar" || head === "tempvar") && parts.length >= 2) {
			const tempValue = this.tempVariables[parts[1]] ?? "";
			if (parts.length === 2) {
				return isTruthy(tempValue);
			}
			return this.evalWhenComparison(tempValue, parts[2], parts[3] ?? "");
		}
		if (parts.length === 1) {
			return isTruthy(parts[0]);
		}
		if (parts.length >= 3) {
			return this.evalWhenComparison(parts[0], parts[1], parts[2]);
		}
		return isTruthy(parts[0]);
	}

	private evalWhenComparison(left: string, opRaw: string, right: string): boolean {
		const op = opRaw.toLowerCase();
		switch (op) {
			case "is":
			case "=":
			case "==":
				return left === right;
			case "isnot":
			case "!=":
				return left !== right;
			case ">":
				return toNumber(left) > toNumber(right);
			case "<":
				return toNumber(left) < toNumber(right);
			case ">=":
				return toNumber(left) >= toNumber(right);
			case "<=":
				return toNumber(left) <= toNumber(right);
			case "vis": {
				this.markVolatile("getvar");
				return (this.variables[left] ?? "") === right;
			}
			case "visnot": {
				this.markVolatile("getvar");
				return (this.variables[left] ?? "") !== right;
			}
			case "tis":
				return (this.tempVariables[left] ?? "") === right;
			case "tisnot":
				return (this.tempVariables[left] ?? "") !== right;
			default:
				return isTruthy(left);
		}
	}

	evaluate(input: string): CbsEvalResult {
		const rawOut = this.evalSegment(input);
		const text = rawOut.includes(TRIM_SENTINEL)
			? rawOut.replace(new RegExp(`[ \\t\\r\\n]*${TRIM_SENTINEL}[ \\t\\r\\n]*`, "g"), "")
			: rawOut;

		return {
			text,
			usedVolatileMacros: [...this.volatileOrder],
			isCacheSafe: this.volatileOrder.length === 0,
			variables: { ...this.variables },
			tempVariables: { ...this.tempVariables },
		};
	}

	private evalSegment(input: string): string {
		let out = "";
		let i = 0;

		while (i < input.length) {
			const openIdx = input.indexOf("{{", i);
			if (openIdx === -1) {
				out += input.slice(i);
				break;
			}

			out += input.slice(i, openIdx);
			const closeIdx = findMatchingClose(input, openIdx);
			if (closeIdx === -1) {
				out += input.slice(openIdx);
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
				const block = findMatchingIfEnd(input, closeIdx + 2);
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
					out += keepWhitespace ? evaluatedBranch : evaluatedBranch.trim();
					i = block.endIndex;
					continue;
				}
			}

			// Handle iteration block {{#each <array> [itemVar]}}...{{/each}}
			const eachMatch = /^#each((?:\s+|::)[\s\S]*)?$/i.exec(trimmedInner);
			if (eachMatch) {
				const block = findMatchingEachEnd(input, closeIdx + 2);
				if (block) {
					const { arrayExpr, itemVar } = parseEachHeader(eachMatch[1] ?? "");
					const evaluatedArray = this.evalSegment(arrayExpr);
					const items = parseCbsArray(evaluatedArray);
					const hasPrevTemp = itemVar ? Object.hasOwn(this.tempVariables, itemVar) : false;
					const prevTemp = itemVar ? this.tempVariables[itemVar] : undefined;

					for (const item of items) {
						this.loopStack.push({ value: item, itemVar });
						if (itemVar) {
							this.tempVariables[itemVar] = stringifyCbsValue(item);
						}
						out += this.evalSegment(block.body);
						this.loopStack.pop();
					}

					if (itemVar) {
						if (hasPrevTemp && prevTemp !== undefined) {
							this.tempVariables[itemVar] = prevTemp;
						} else {
							delete this.tempVariables[itemVar];
						}
					}

					i = block.endIndex;
					continue;
				}
			}

			out += this.evalMacro(inner);
			i = closeIdx + 2;
		}

		return out;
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
				return key ? (this.ctx.positions?.[key] ?? "") : "";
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
				const obj: Record<string, string> = {};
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
				return str.split(from).join(to);
			}
			case "split": {
				const str = args[0] ?? "";
				const sep = args[1] ?? ",";
				return JSON.stringify(str.split(sep));
			}
			case "join": {
				const arr = parseCbsArray(args[0] ?? "");
				const sep = args[1] ?? ",";
				return arr.map(stringifyCbsValue).join(sep);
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
				const key = (args[0] ?? "").trim();
				return this.variables[key] ?? "";
			}
			case "setvar": {
				this.markVolatile("setvar");
				const key = (args[0] ?? "").trim();
				const value = args[1] ?? "";
				if (key) {
					this.variables[key] = value;
				}
				return "";
			}
			case "addvar": {
				this.markVolatile("addvar");
				const key = (args[0] ?? "").trim();
				const delta = toNumber(args[1] ?? "0");
				if (key) {
					const current = toNumber(this.variables[key] ?? "0");
					this.variables[key] = String(current + delta);
				}
				return "";
			}
			case "getglobalvar": {
				this.markVolatile("getglobalvar");
				const key = (args[0] ?? "").trim();
				return this.globalVariables[key] ?? "";
			}
			case "tempvar":
			case "gettempvar": {
				const key = (args[0] ?? "").trim();
				return this.tempVariables[key] ?? "";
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
					const idx = deterministicIndex(this.seed, `random:${args.join("|")}`, args.length);
					return args[idx];
				}
				return args[Math.floor(Math.random() * args.length)];
			}
			case "pick": {
				if (args.length === 0) return "";
				const idx = deterministicIndex(this.seed, `pick:${args.join("|")}`, args.length);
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
			case "date": {
				this.markVolatile("date");
				const d = this.getDate();
				return d.toISOString().slice(0, 10);
			}
			case "time": {
				this.markVolatile("time");
				const d = this.getDate();
				return d.toISOString().slice(11, 19);
			}
			case "isodate": {
				this.markVolatile("isodate");
				const d = this.getDate();
				return d.toISOString().slice(0, 10);
			}
			case "isotime": {
				this.markVolatile("isotime");
				const d = this.getDate();
				return d.toISOString();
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
