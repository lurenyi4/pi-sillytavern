/**
 * Pure-TypeScript isolated JavaScript/expression AST interpreter for ST-Prompt-Template EJS.
 *
 * Security guarantees:
 * - Zero `node:vm`, zero `eval`, zero `Function` constructor, zero host-realm reachability.
 * - Blocks all prototype/constructor/meta property accesses (`constructor`, `__proto__`,
 *   `prototype`, `caller`, `callee`, `arguments`, `__defineGetter__`, `__defineSetter__`,
 *   `__lookupGetter__`, `__lookupSetter__`).
 * - Blocks dangerous globals (`Function`, `eval`, `globalThis`, `global`, `process`,
 *   `require`, `module`, `exports`, `Proxy`, `Reflect`, `WebAssembly`).
 * - Enforces strict execution budgets: AST step count, wall-clock timeout, and call stack depth.
 */

import { assertSafeRegex, createSafeRegExp } from "@pi-sillytavern/risu-compat";
import {
	ARRAY_PROTOTYPE_FUNCTIONS,
	appendSpreadIntoArray,
	appendTemplatePart,
	assertSafeArrayLength,
	assertSafeStringLength,
	BUILTIN_GUARDED_PROTOTYPE_FUNCTIONS,
	boundedIterableToArray,
	boundedObjectEntries,
	boundedObjectKeys,
	createSafeURLSearchParams,
	guardArrayPrototypeCall,
	guardBuiltinPrototypeCall,
	guardStringPrototypeCall,
	MAX_SANDBOX_ARRAY_LENGTH,
	MAX_SANDBOX_STRING_LENGTH,
	mapWithCoercionBudget,
	registerGuardedFunctionWrapper,
	STRING_PROTOTYPE_FUNCTIONS,
	safeAddOperator,
	safeCoerceArrayOperand,
	safeJsonParse,
	safeJsonStringify,
	safeLooseEquals,
	safeToNumber,
	safeToString,
	sanitizeSandboxError,
	tickActiveExecution,
	unwrapGuardedFunction,
	withCoercionBudget,
	withExecutionTick,
} from "./sandbox-bounds.ts";

export { MAX_SANDBOX_ARRAY_LENGTH, MAX_SANDBOX_STRING_LENGTH };

export const FORBIDDEN_PROPERTY_NAMES: ReadonlySet<string> = new Set([
	"constructor",
	"__proto__",
	"prototype",
	"caller",
	"callee",
	"arguments",
	"__defineGetter__",
	"__defineSetter__",
	"__lookupGetter__",
	"__lookupSetter__",
]);

export const FORBIDDEN_IDENTIFIERS: ReadonlySet<string> = new Set([
	"Function",
	"eval",
	"globalThis",
	"global",
	"process",
	"require",
	"module",
	"exports",
	"Proxy",
	"Reflect",
	"WebAssembly",
]);

export const MAX_PARSER_DEPTH = 256;
export const MAX_EVAL_DEPTH = 512;

export interface ExecutionBudget {
	steps: number;
	maxSteps: number;
	callDepth: number;
	maxCallDepth: number;
	evalDepth: number;
	maxEvalDepth: number;
	deadlineMs: number;
	timeoutMs: number;
}

export function createExecutionBudget(options?: {
	timeoutMs?: number;
	maxSteps?: number;
	maxCallDepth?: number;
	maxEvalDepth?: number;
}): ExecutionBudget {
	const timeoutMs = options?.timeoutMs ?? 2000;
	return {
		steps: 0,
		maxSteps: options?.maxSteps ?? 50_000,
		callDepth: 0,
		maxCallDepth: options?.maxCallDepth ?? 64,
		evalDepth: 0,
		maxEvalDepth: options?.maxEvalDepth ?? MAX_EVAL_DEPTH,
		deadlineMs: Date.now() + timeoutMs,
		timeoutMs,
	};
}

export function tickExecutionBudget(budget: ExecutionBudget, checkDeadline = false): void {
	budget.steps++;
	if (budget.steps > budget.maxSteps) {
		throw new Error(`EJS template execution exceeded maximum step limit (${budget.maxSteps})`);
	}
	if ((checkDeadline || (budget.steps & 63) === 0) && Date.now() > budget.deadlineMs) {
		throw new Error(`EJS template execution timed out after ${budget.timeoutMs}ms`);
	}
}

export interface SafeInterpreterOptions {
	/** Maximum wall-clock execution time in milliseconds. Default: 2000. */
	timeoutMs?: number;
	/** Maximum number of AST evaluation steps. Default: 50_000. */
	maxSteps?: number;
	/** Maximum nested function call depth. Default: 64. */
	maxCallDepth?: number;
	/** Maximum AST evaluation recursion depth. Default: 512. */
	maxEvalDepth?: number;
	/** Shared execution budget across nested template evaluations. */
	budget?: ExecutionBudget;
	/** Read-only object references whose properties cannot be mutated by interpreted code. */
	readOnlyObjects?: WeakSet<object>;
}

function createSandboxRegExp(pattern: unknown, flags?: unknown): RegExp {
	const source = pattern instanceof RegExp ? pattern.source : safeToString(pattern ?? "", "RegExp pattern");
	const resolvedFlags =
		flags !== undefined ? safeToString(flags, "RegExp flags") : pattern instanceof RegExp ? pattern.flags : undefined;
	try {
		return createSafeRegExp(source, resolvedFlags);
	} catch (err) {
		throw sanitizeSandboxError(err instanceof Error ? err : new Error(String(err)));
	}
}

// ==================== LEXER ====================

type TokenKind = "num" | "str" | "tpl_nosub" | "tpl_head" | "tpl_mid" | "tpl_tail" | "regex" | "id" | "punc" | "eof";

interface Token {
	kind: TokenKind;
	value: string;
	pos: number;
	flags?: string;
}

const MULTI_CHAR_OPS = [
	">>>=",
	"===",
	"!==",
	">>>",
	"**=",
	"<<=",
	">>=",
	"&&=",
	"||=",
	"??=",
	"...",
	"==",
	"!=",
	"<=",
	">=",
	"&&",
	"||",
	"??",
	"?.",
	"=>",
	"++",
	"--",
	"**",
	"<<",
	">>",
	"+=",
	"-=",
	"*=",
	"/=",
	"%=",
	"&=",
	"|=",
	"^=",
];

const REGEX_PRECEDING_KEYWORDS = new Set([
	"return",
	"throw",
	"case",
	"typeof",
	"void",
	"delete",
	"in",
	"instanceof",
	"of",
	"new",
	"await",
	"else",
	"do",
]);

const REGEX_PRECEDING_PUNCS = new Set([
	"(",
	"[",
	"{",
	",",
	";",
	":",
	"?",
	"=",
	"+=",
	"-=",
	"*=",
	"/=",
	"%=",
	"&&=",
	"||=",
	"??=",
	"!",
	"~",
	"+",
	"-",
	"*",
	"/",
	"%",
	"**",
	"==",
	"!=",
	"===",
	"!==",
	"<",
	"<=",
	">",
	">=",
	"&&",
	"||",
	"??",
	"&",
	"|",
	"^",
	"<<",
	">>",
	">>>",
	"=>",
]);

function isIdentStart(ch: string): boolean {
	return (ch >= "a" && ch <= "z") || (ch >= "A" && ch <= "Z") || ch === "_" || ch === "$";
}

function isIdentPart(ch: string): boolean {
	return isIdentStart(ch) || (ch >= "0" && ch <= "9");
}

function isDigit(ch: string): boolean {
	return ch >= "0" && ch <= "9";
}

function readEscape(src: string, idx: number): { char: string; nextIdx: number } {
	const ch = src[idx];
	switch (ch) {
		case "n":
			return { char: "\n", nextIdx: idx + 1 };
		case "r":
			return { char: "\r", nextIdx: idx + 1 };
		case "t":
			return { char: "\t", nextIdx: idx + 1 };
		case "b":
			return { char: "\b", nextIdx: idx + 1 };
		case "f":
			return { char: "\f", nextIdx: idx + 1 };
		case "v":
			return { char: "\v", nextIdx: idx + 1 };
		case "0":
			return { char: "\0", nextIdx: idx + 1 };
		case "\\":
		case "'":
		case '"':
		case "`":
		case "$":
			return { char: ch, nextIdx: idx + 1 };
		case "x": {
			const hex = src.slice(idx + 1, idx + 3);
			if (/^[0-9a-fA-F]{2}$/.test(hex)) {
				return { char: String.fromCharCode(Number.parseInt(hex, 16)), nextIdx: idx + 3 };
			}
			return { char: "x", nextIdx: idx + 1 };
		}
		case "u": {
			if (src[idx + 1] === "{") {
				const end = src.indexOf("}", idx + 2);
				if (end > idx + 2) {
					const hex = src.slice(idx + 2, end);
					return { char: String.fromCodePoint(Number.parseInt(hex, 16)), nextIdx: end + 1 };
				}
			}
			const hex = src.slice(idx + 1, idx + 5);
			if (/^[0-9a-fA-F]{4}$/.test(hex)) {
				return { char: String.fromCharCode(Number.parseInt(hex, 16)), nextIdx: idx + 5 };
			}
			return { char: "u", nextIdx: idx + 1 };
		}
		case "\r":
			return { char: "", nextIdx: src[idx + 1] === "\n" ? idx + 2 : idx + 1 };
		case "\n":
			return { char: "", nextIdx: idx + 1 };
		default:
			return { char: ch ?? "", nextIdx: idx + 1 };
	}
}

const MAX_INTERPRETER_TOKENS = 200_000;

function tokenize(src: string): Token[] {
	const tokens: Token[] = [];
	const braceStack: Array<"normal" | "template"> = [];
	let i = 0;
	let iter = 0;
	const len = src.length;

	const assertTokenBudget = (): void => {
		if (tokens.length >= MAX_INTERPRETER_TOKENS) {
			throw sanitizeSandboxError(
				new RangeError(`Script exceeds maximum sandbox limit (${MAX_INTERPRETER_TOKENS} tokens)`),
			);
		}
	};

	const canStartRegex = (): boolean => {
		const prev = tokens[tokens.length - 1];
		if (!prev) return true;
		if (prev.kind === "id") return REGEX_PRECEDING_KEYWORDS.has(prev.value);
		if (prev.kind === "punc") return REGEX_PRECEDING_PUNCS.has(prev.value);
		return false;
	};

	const readTemplatePart = (isHead: boolean) => {
		const start = i;
		let out = "";
		let scanSteps = 0;
		while (i < len) {
			if ((++scanSteps & 255) === 0) {
				tickActiveExecution();
			}
			const ch = src[i];
			if (ch === "\\") {
				const esc = readEscape(src, i + 1);
				out += esc.char;
				i = esc.nextIdx;
				continue;
			}
			if (ch === "`") {
				i++;
				tokens.push({ kind: isHead ? "tpl_nosub" : "tpl_tail", value: out, pos: start });
				return;
			}
			if (ch === "$" && src[i + 1] === "{") {
				i += 2;
				tokens.push({ kind: isHead ? "tpl_head" : "tpl_mid", value: out, pos: start });
				braceStack.push("template");
				return;
			}
			out += ch;
			i++;
		}
		throw new SyntaxError(`Unterminated template literal at position ${start}`);
	};

	while (i < len) {
		if ((++iter & 63) === 0) {
			tickActiveExecution();
		}
		assertTokenBudget();
		const ch = src[i];

		// Whitespace
		if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n" || ch === "\uFEFF") {
			i++;
			continue;
		}

		// Line comment
		if (ch === "/" && src[i + 1] === "/") {
			i += 2;
			let scanSteps = 0;
			while (i < len && src[i] !== "\n") {
				if ((++scanSteps & 255) === 0) tickActiveExecution();
				i++;
			}
			continue;
		}

		// Block comment
		if (ch === "/" && src[i + 1] === "*") {
			i += 2;
			let scanSteps = 0;
			while (i < len && !(src[i] === "*" && src[i + 1] === "/")) {
				if ((++scanSteps & 255) === 0) tickActiveExecution();
				i++;
			}
			i += 2;
			continue;
		}

		// Closing brace for template interpolation
		if (ch === "}" && braceStack.length > 0) {
			const top = braceStack.pop();
			if (top === "template") {
				i++;
				readTemplatePart(false);
				continue;
			}
			tokens.push({ kind: "punc", value: "}", pos: i });
			i++;
			continue;
		}

		if (ch === "{") {
			braceStack.push("normal");
			tokens.push({ kind: "punc", value: "{", pos: i });
			i++;
			continue;
		}

		// Template literal
		if (ch === "`") {
			i++;
			readTemplatePart(true);
			continue;
		}

		// String literal
		if (ch === "'" || ch === '"') {
			const quote = ch;
			const start = i++;
			let out = "";
			let scanSteps = 0;
			while (i < len && src[i] !== quote) {
				if ((++scanSteps & 255) === 0) tickActiveExecution();
				if (src[i] === "\\") {
					const esc = readEscape(src, i + 1);
					out += esc.char;
					i = esc.nextIdx;
				} else {
					out += src[i++];
				}
			}
			if (src[i] !== quote) {
				throw new SyntaxError(`Unterminated string literal at position ${start}`);
			}
			i++;
			tokens.push({ kind: "str", value: out, pos: start });
			continue;
		}

		// Regex literal
		if (ch === "/" && canStartRegex()) {
			const start = i++;
			let pattern = "";
			let inClass = false;
			let scanSteps = 0;
			while (i < len) {
				if ((++scanSteps & 255) === 0) tickActiveExecution();
				const rc = src[i];
				if (rc === "\\") {
					pattern += rc + (src[i + 1] ?? "");
					i += 2;
					continue;
				}
				if (rc === "[") inClass = true;
				else if (rc === "]") inClass = false;
				else if (rc === "/" && !inClass) {
					i++;
					break;
				}
				pattern += rc;
				i++;
			}
			let flags = "";
			while (i < len && isIdentStart(src[i])) {
				flags += src[i++];
			}
			tokens.push({ kind: "regex", value: pattern, flags, pos: start });
			continue;
		}

		// Number literal
		if (isDigit(ch) || (ch === "." && isDigit(src[i + 1] ?? ""))) {
			const start = i;
			if (ch === "0" && (src[i + 1] === "x" || src[i + 1] === "X")) {
				i += 2;
				while (i < len && /[0-9a-fA-F_]/.test(src[i])) i++;
			} else if (ch === "0" && (src[i + 1] === "b" || src[i + 1] === "B")) {
				i += 2;
				while (i < len && /[01_]/.test(src[i])) i++;
			} else if (ch === "0" && (src[i + 1] === "o" || src[i + 1] === "O")) {
				i += 2;
				while (i < len && /[0-7_]/.test(src[i])) i++;
			} else {
				while (i < len && (isDigit(src[i]) || src[i] === "_")) i++;
				if (src[i] === "." && isDigit(src[i + 1] ?? "")) {
					i++;
					while (i < len && (isDigit(src[i]) || src[i] === "_")) i++;
				}
				if (src[i] === "e" || src[i] === "E") {
					i++;
					if (src[i] === "+" || src[i] === "-") i++;
					while (i < len && (isDigit(src[i]) || src[i] === "_")) i++;
				}
			}
			tokens.push({ kind: "num", value: src.slice(start, i).replace(/_/g, ""), pos: start });
			continue;
		}

		// Identifier / keyword
		if (isIdentStart(ch)) {
			const start = i++;
			while (i < len && isIdentPart(src[i])) i++;
			tokens.push({ kind: "id", value: src.slice(start, i), pos: start });
			continue;
		}

		// Multi-character punctuation/operators
		let matchedOp: string | undefined;
		for (const op of MULTI_CHAR_OPS) {
			if (src.startsWith(op, i)) {
				matchedOp = op;
				break;
			}
		}
		if (matchedOp) {
			tokens.push({ kind: "punc", value: matchedOp, pos: i });
			i += matchedOp.length;
			continue;
		}

		// Single-character punctuation
		tokens.push({ kind: "punc", value: ch, pos: i });
		i++;
	}

	tokens.push({ kind: "eof", value: "", pos: len });
	return tokens;
}

// ==================== AST NODES ====================

type Pattern =
	| { type: "Identifier"; name: string }
	| { type: "ArrayPattern"; elements: Array<Pattern | { type: "RestElement"; argument: Pattern } | null> }
	| {
			type: "ObjectPattern";
			properties: Array<
				| { type: "Property"; key: string; value: Pattern; defaultValue?: Expr }
				| { type: "RestElement"; argument: Pattern }
			>;
	  }
	| { type: "AssignmentPattern"; left: Pattern; right: Expr };

type Stmt =
	| { type: "BlockStatement"; body: Stmt[] }
	| { type: "EmptyStatement" }
	| { type: "ExpressionStatement"; expression: Expr }
	| { type: "VariableDeclaration"; kind: "const" | "let" | "var"; declarations: Array<{ id: Pattern; init?: Expr }> }
	| { type: "IfStatement"; test: Expr; consequent: Stmt; alternate?: Stmt }
	| { type: "WhileStatement"; test: Expr; body: Stmt }
	| { type: "DoWhileStatement"; body: Stmt; test: Expr }
	| { type: "ForStatement"; init?: Stmt | Expr; test?: Expr; update?: Expr; body: Stmt }
	| { type: "ForOfStatement"; kind: "const" | "let" | "var" | null; left: Pattern; right: Expr; body: Stmt }
	| { type: "ForInStatement"; kind: "const" | "let" | "var" | null; left: Pattern; right: Expr; body: Stmt }
	| { type: "SwitchStatement"; discriminant: Expr; cases: Array<{ test?: Expr; consequent: Stmt[] }> }
	| { type: "ReturnStatement"; argument?: Expr }
	| { type: "BreakStatement" }
	| { type: "ContinueStatement" }
	| { type: "ThrowStatement"; argument: Expr }
	| { type: "TryStatement"; block: Stmt; handler?: { param?: Pattern; body: Stmt }; finalizer?: Stmt }
	| { type: "FunctionDeclaration"; name: string; params: Pattern[]; body: Stmt[]; async: boolean };

type Expr =
	| { type: "Literal"; value: unknown }
	| { type: "RegexLiteral"; pattern: string; flags: string }
	| { type: "Identifier"; name: string }
	| { type: "ThisExpression" }
	| { type: "TemplateLiteral"; quasis: string[]; expressions: Expr[] }
	| { type: "ArrayExpression"; elements: Array<Expr | { type: "SpreadElement"; argument: Expr } | null> }
	| {
			type: "ObjectExpression";
			properties: Array<
				{ type: "Property"; key: Expr; computed: boolean; value: Expr } | { type: "SpreadElement"; argument: Expr }
			>;
	  }
	| { type: "FunctionExpression"; name?: string; params: Pattern[]; body: Stmt[]; async: boolean }
	| { type: "ArrowFunctionExpression"; params: Pattern[]; body: Stmt[] | Expr; async: boolean }
	| { type: "UnaryExpression"; operator: string; argument: Expr }
	| { type: "AwaitExpression"; argument: Expr }
	| { type: "UpdateExpression"; operator: "++" | "--"; argument: Expr; prefix: boolean }
	| { type: "BinaryExpression"; operator: string; left: Expr; right: Expr }
	| { type: "LogicalExpression"; operator: "&&" | "||" | "??"; left: Expr; right: Expr }
	| { type: "ConditionalExpression"; test: Expr; consequent: Expr; alternate: Expr }
	| { type: "AssignmentExpression"; operator: string; left: Expr | Pattern; right: Expr }
	| { type: "MemberExpression"; object: Expr; property: Expr; computed: boolean; optional: boolean }
	| {
			type: "CallExpression";
			callee: Expr;
			arguments: Array<Expr | { type: "SpreadElement"; argument: Expr }>;
			optional: boolean;
	  }
	| { type: "NewExpression"; callee: Expr; arguments: Array<Expr | { type: "SpreadElement"; argument: Expr }> }
	| { type: "SequenceExpression"; expressions: Expr[] };

// ==================== PARSER ====================

const ASSIGN_OPS = new Set(["=", "+=", "-=", "*=", "/=", "%=", "**=", "&&=", "||=", "??="]);

class Parser {
	private readonly tokens: Token[];
	private idx = 0;
	private depth = 0;
	private parseSteps = 0;
	private matchingParens: Map<number, number> | null = null;
	private readonly failedArrowStarts = new Set<number>();

	constructor(tokens: Token[]) {
		this.tokens = tokens;
	}

	private peek(offset = 0): Token {
		return this.tokens[Math.min(this.idx + offset, this.tokens.length - 1)];
	}

	private next(): Token {
		if ((++this.parseSteps & 63) === 0) {
			tickActiveExecution();
		}
		return this.tokens[this.idx++];
	}

	private enterDepth(): void {
		if (++this.depth > MAX_PARSER_DEPTH) {
			this.depth--;
			throw sanitizeSandboxError(
				new RangeError(`Script nesting depth exceeds maximum sandbox limit (${MAX_PARSER_DEPTH})`),
			);
		}
	}

	private withDepth<T>(fn: () => T): T {
		this.enterDepth();
		try {
			return fn();
		} finally {
			this.depth--;
		}
	}

	private buildMatchingParens(): Map<number, number> {
		const map = new Map<number, number>();
		const stack: Array<{ open: "(" | "[" | "{"; idx: number }> = [];
		for (let i = 0; i < this.tokens.length; i++) {
			if ((i & 255) === 0) {
				tickActiveExecution();
			}
			const tok = this.tokens[i];
			if (tok.kind !== "punc") continue;
			if (tok.value === "(" || tok.value === "[" || tok.value === "{") {
				stack.push({ open: tok.value, idx: i });
			} else if (tok.value === ")" || tok.value === "]" || tok.value === "}") {
				const expected = tok.value === ")" ? "(" : tok.value === "]" ? "[" : "{";
				const top = stack[stack.length - 1];
				if (top && top.open === expected) {
					stack.pop();
					if (expected === "(") {
						map.set(top.idx, i);
					}
				}
			}
		}
		return map;
	}

	private hasArrowAfterParamList(openParenIdx: number): boolean {
		if (this.matchingParens === null) {
			this.matchingParens = this.buildMatchingParens();
		}
		const closeIdx = this.matchingParens.get(openParenIdx);
		if (closeIdx === undefined) return false;
		const after = this.tokens[closeIdx + 1];
		return after !== undefined && after.kind === "punc" && after.value === "=>";
	}

	private isPunc(val: string, offset = 0): boolean {
		const t = this.peek(offset);
		return t.kind === "punc" && t.value === val;
	}

	private isKw(val: string, offset = 0): boolean {
		const t = this.peek(offset);
		return t.kind === "id" && t.value === val;
	}

	private expectPunc(val: string): Token {
		const t = this.peek();
		if (t.kind !== "punc" || t.value !== val) {
			throw new SyntaxError(`Expected "${val}" at position ${t.pos}, got "${t.value || t.kind}"`);
		}
		return this.next();
	}

	private expectId(): Token {
		const t = this.peek();
		if (t.kind !== "id") {
			throw new SyntaxError(`Expected identifier at position ${t.pos}, got "${t.value || t.kind}"`);
		}
		return this.next();
	}

	private consumeOptionalSemicolon(): void {
		if (this.isPunc(";")) this.next();
	}

	parseProgram(): Stmt[] {
		const body: Stmt[] = [];
		while (this.peek().kind !== "eof") {
			body.push(this.parseStatement());
		}
		return body;
	}

	parseSingleExpression(): Expr {
		const expr = this.parseExpression();
		this.consumeOptionalSemicolon();
		if (this.peek().kind !== "eof") {
			throw new SyntaxError(`Unexpected token "${this.peek().value}" at position ${this.peek().pos}`);
		}
		return expr;
	}

	private parseStatement(): Stmt {
		return this.withDepth(() => this.parseStatementInner());
	}

	private parseStatementInner(): Stmt {
		const t = this.peek();
		if (t.kind === "punc" && t.value === ";") {
			this.next();
			return { type: "EmptyStatement" };
		}
		if (t.kind === "punc" && t.value === "{") {
			return this.parseBlockStatement();
		}
		if (t.kind === "id") {
			if (t.value === "const" || t.value === "let" || t.value === "var") {
				return this.parseVariableDeclaration(true);
			}
			if (t.value === "if") return this.parseIfStatement();
			if (t.value === "while") return this.parseWhileStatement();
			if (t.value === "do") return this.parseDoWhileStatement();
			if (t.value === "for") return this.parseForStatement();
			if (t.value === "switch") return this.parseSwitchStatement();
			if (t.value === "return") return this.parseReturnStatement();
			if (t.value === "break") {
				this.next();
				this.consumeOptionalSemicolon();
				return { type: "BreakStatement" };
			}
			if (t.value === "continue") {
				this.next();
				this.consumeOptionalSemicolon();
				return { type: "ContinueStatement" };
			}
			if (t.value === "throw") {
				this.next();
				const argument = this.parseExpression();
				this.consumeOptionalSemicolon();
				return { type: "ThrowStatement", argument };
			}
			if (t.value === "try") return this.parseTryStatement();
			if (t.value === "function") return this.parseFunctionDeclaration(false);
			if (t.value === "async" && this.isKw("function", 1)) {
				this.next();
				return this.parseFunctionDeclaration(true);
			}
		}

		const expression = this.parseExpression();
		this.consumeOptionalSemicolon();
		return { type: "ExpressionStatement", expression };
	}

	private parseBlockStatement(): { type: "BlockStatement"; body: Stmt[] } {
		this.expectPunc("{");
		const body: Stmt[] = [];
		while (!this.isPunc("}") && this.peek().kind !== "eof") {
			body.push(this.parseStatement());
		}
		this.expectPunc("}");
		return { type: "BlockStatement", body };
	}

	private parsePattern(): Pattern {
		return this.withDepth(() => this.parsePatternInner());
	}

	private parsePatternInner(): Pattern {
		if (this.isPunc("[")) {
			this.next();
			const elements: Array<Pattern | { type: "RestElement"; argument: Pattern } | null> = [];
			while (!this.isPunc("]") && this.peek().kind !== "eof") {
				if (this.isPunc(",")) {
					elements.push(null);
					this.next();
					continue;
				}
				if (this.isPunc("...")) {
					this.next();
					elements.push({ type: "RestElement", argument: this.parsePattern() });
					if (this.isPunc(",")) this.next();
					break;
				}
				let pat = this.parsePattern();
				if (this.isPunc("=")) {
					this.next();
					pat = { type: "AssignmentPattern", left: pat, right: this.parseAssignmentExpression() };
				}
				elements.push(pat);
				if (this.isPunc(",")) this.next();
			}
			this.expectPunc("]");
			return { type: "ArrayPattern", elements };
		}

		if (this.isPunc("{")) {
			this.next();
			const properties: Array<
				| { type: "Property"; key: string; value: Pattern; defaultValue?: Expr }
				| { type: "RestElement"; argument: Pattern }
			> = [];
			while (!this.isPunc("}") && this.peek().kind !== "eof") {
				if (this.isPunc("...")) {
					this.next();
					properties.push({ type: "RestElement", argument: this.parsePattern() });
					if (this.isPunc(",")) this.next();
					break;
				}
				const keyTok = this.next();
				const key = keyTok.value;
				let value: Pattern = { type: "Identifier", name: key };
				let defaultValue: Expr | undefined;
				if (this.isPunc(":")) {
					this.next();
					value = this.parsePattern();
				}
				if (this.isPunc("=")) {
					this.next();
					defaultValue = this.parseAssignmentExpression();
				}
				properties.push({ type: "Property", key, value, defaultValue });
				if (this.isPunc(",")) this.next();
			}
			this.expectPunc("}");
			return { type: "ObjectPattern", properties };
		}

		const id = this.expectId();
		return { type: "Identifier", name: id.value };
	}

	private parseVariableDeclaration(consumeSemi: boolean): Stmt {
		const kind = this.next().value as "const" | "let" | "var";
		const declarations: Array<{ id: Pattern; init?: Expr }> = [];
		do {
			const id = this.parsePattern();
			let init: Expr | undefined;
			if (this.isPunc("=")) {
				this.next();
				init = this.parseAssignmentExpression();
			}
			declarations.push({ id, init });
		} while (this.isPunc(",") && this.next());
		if (consumeSemi) this.consumeOptionalSemicolon();
		return { type: "VariableDeclaration", kind, declarations };
	}

	private parseIfStatement(): Stmt {
		this.next(); // if
		this.expectPunc("(");
		const test = this.parseExpression();
		this.expectPunc(")");
		const consequent = this.parseStatement();
		let alternate: Stmt | undefined;
		if (this.isKw("else")) {
			this.next();
			alternate = this.parseStatement();
		}
		return { type: "IfStatement", test, consequent, alternate };
	}

	private parseWhileStatement(): Stmt {
		this.next();
		this.expectPunc("(");
		const test = this.parseExpression();
		this.expectPunc(")");
		const body = this.parseStatement();
		return { type: "WhileStatement", test, body };
	}

	private parseDoWhileStatement(): Stmt {
		this.next();
		const body = this.parseStatement();
		if (!this.isKw("while")) {
			throw new SyntaxError(`Expected "while" after do-block at position ${this.peek().pos}`);
		}
		this.next();
		this.expectPunc("(");
		const test = this.parseExpression();
		this.expectPunc(")");
		this.consumeOptionalSemicolon();
		return { type: "DoWhileStatement", body, test };
	}

	private parseForStatement(): Stmt {
		this.next(); // for
		this.expectPunc("(");

		// Check for `for (const/let/var x of/in ...)` or `for (x of/in ...)`
		const saveIdx = this.idx;
		if (this.isKw("const") || this.isKw("let") || this.isKw("var")) {
			const kind = this.next().value as "const" | "let" | "var";
			const left = this.parsePattern();
			if (this.isKw("of") || this.isKw("in")) {
				const loopKind = this.next().value as "of" | "in";
				const right = this.parseExpression();
				this.expectPunc(")");
				const body = this.parseStatement();
				return loopKind === "of"
					? { type: "ForOfStatement", kind, left, right, body }
					: { type: "ForInStatement", kind, left, right, body };
			}
			// Not for-of / for-in; rewind and parse as C-style for
			this.idx = saveIdx;
		} else if (this.peek().kind === "id" || this.isPunc("[") || this.isPunc("{")) {
			try {
				const left = this.parsePattern();
				if (this.isKw("of") || this.isKw("in")) {
					const loopKind = this.next().value as "of" | "in";
					const right = this.parseExpression();
					this.expectPunc(")");
					const body = this.parseStatement();
					return loopKind === "of"
						? { type: "ForOfStatement", kind: null, left, right, body }
						: { type: "ForInStatement", kind: null, left, right, body };
				}
			} catch (err) {
				if (!(err instanceof SyntaxError)) {
					throw err;
				}
				// Fall through and parse as C-style for
			}
			this.idx = saveIdx;
		}

		let init: Stmt | Expr | undefined;
		if (!this.isPunc(";")) {
			if (this.isKw("const") || this.isKw("let") || this.isKw("var")) {
				init = this.parseVariableDeclaration(false);
			} else {
				init = this.parseExpression();
			}
		}
		this.expectPunc(";");
		const test = this.isPunc(";") ? undefined : this.parseExpression();
		this.expectPunc(";");
		const update = this.isPunc(")") ? undefined : this.parseExpression();
		this.expectPunc(")");
		const body = this.parseStatement();
		return { type: "ForStatement", init, test, update, body };
	}

	private parseSwitchStatement(): Stmt {
		this.next();
		this.expectPunc("(");
		const discriminant = this.parseExpression();
		this.expectPunc(")");
		this.expectPunc("{");
		const cases: Array<{ test?: Expr; consequent: Stmt[] }> = [];
		while (!this.isPunc("}") && this.peek().kind !== "eof") {
			let test: Expr | undefined;
			if (this.isKw("case")) {
				this.next();
				test = this.parseExpression();
				this.expectPunc(":");
			} else if (this.isKw("default")) {
				this.next();
				this.expectPunc(":");
			} else {
				throw new SyntaxError(`Expected "case" or "default" at position ${this.peek().pos}`);
			}
			const consequent: Stmt[] = [];
			while (!this.isKw("case") && !this.isKw("default") && !this.isPunc("}") && this.peek().kind !== "eof") {
				consequent.push(this.parseStatement());
			}
			cases.push({ test, consequent });
		}
		this.expectPunc("}");
		return { type: "SwitchStatement", discriminant, cases };
	}

	private parseReturnStatement(): Stmt {
		this.next();
		if (this.isPunc(";") || this.isPunc("}") || this.peek().kind === "eof") {
			this.consumeOptionalSemicolon();
			return { type: "ReturnStatement" };
		}
		const argument = this.parseExpression();
		this.consumeOptionalSemicolon();
		return { type: "ReturnStatement", argument };
	}

	private parseTryStatement(): Stmt {
		this.next();
		const block = this.parseBlockStatement();
		let handler: { param?: Pattern; body: Stmt } | undefined;
		let finalizer: Stmt | undefined;
		if (this.isKw("catch")) {
			this.next();
			let param: Pattern | undefined;
			if (this.isPunc("(")) {
				this.next();
				param = this.parsePattern();
				this.expectPunc(")");
			}
			handler = { param, body: this.parseBlockStatement() };
		}
		if (this.isKw("finally")) {
			this.next();
			finalizer = this.parseBlockStatement();
		}
		return { type: "TryStatement", block, handler, finalizer };
	}

	private parseParamList(): Pattern[] {
		this.expectPunc("(");
		const params: Pattern[] = [];
		while (!this.isPunc(")") && this.peek().kind !== "eof") {
			if (this.isPunc("...")) {
				this.next();
				params.push({ type: "ArrayPattern", elements: [{ type: "RestElement", argument: this.parsePattern() }] });
				if (this.isPunc(",")) this.next();
				break;
			}
			let pat = this.parsePattern();
			if (this.isPunc("=")) {
				this.next();
				pat = { type: "AssignmentPattern", left: pat, right: this.parseAssignmentExpression() };
			}
			params.push(pat);
			if (this.isPunc(",")) this.next();
		}
		this.expectPunc(")");
		return params;
	}

	private parseFunctionDeclaration(isAsync: boolean): Stmt {
		this.next(); // function
		const name = this.expectId().value;
		const params = this.parseParamList();
		const body = this.parseBlockStatement().body;
		return { type: "FunctionDeclaration", name, params, body, async: isAsync };
	}

	// ---- Expressions ----

	private parseExpression(): Expr {
		const first = this.parseAssignmentExpression();
		if (!this.isPunc(",")) return first;
		const expressions = [first];
		while (this.isPunc(",")) {
			this.next();
			expressions.push(this.parseAssignmentExpression());
		}
		return { type: "SequenceExpression", expressions };
	}

	private tryParseArrowFunction(): Expr | null {
		const save = this.idx;
		if (this.failedArrowStarts.has(save)) {
			return null;
		}
		try {
			let isAsync = false;
			if (this.isKw("async")) {
				isAsync = true;
				this.next();
			}
			let params: Pattern[];
			if (this.peek().kind === "id" && this.isPunc("=>", 1)) {
				params = [{ type: "Identifier", name: this.next().value }];
			} else if (this.isPunc("(")) {
				if (!this.hasArrowAfterParamList(this.idx)) {
					this.failedArrowStarts.add(save);
					this.idx = save;
					return null;
				}
				params = this.parseParamList();
				if (!this.isPunc("=>")) {
					this.failedArrowStarts.add(save);
					this.idx = save;
					return null;
				}
			} else {
				this.idx = save;
				return null;
			}
			this.expectPunc("=>");
			const body = this.isPunc("{") ? this.parseBlockStatement().body : this.parseAssignmentExpression();
			return { type: "ArrowFunctionExpression", params, body, async: isAsync };
		} catch (err) {
			if (!(err instanceof SyntaxError)) {
				throw err;
			}
			this.failedArrowStarts.add(save);
			this.idx = save;
			return null;
		}
	}

	private parseAssignmentExpression(): Expr {
		return this.withDepth(() => {
			const arrow = this.tryParseArrowFunction();
			if (arrow) return arrow;

			const left = this.parseConditionalExpression();
			const t = this.peek();
			if (t.kind === "punc" && ASSIGN_OPS.has(t.value)) {
				this.next();
				const right = this.parseAssignmentExpression();
				return { type: "AssignmentExpression", operator: t.value, left, right };
			}
			return left;
		});
	}

	private parseConditionalExpression(): Expr {
		const test = this.parseNullishOr();
		if (this.isPunc("?")) {
			this.next();
			const consequent = this.parseAssignmentExpression();
			this.expectPunc(":");
			const alternate = this.parseAssignmentExpression();
			return { type: "ConditionalExpression", test, consequent, alternate };
		}
		return test;
	}

	private parseNullishOr(): Expr {
		const baseDepth = this.depth;
		try {
			let left = this.parseLogicalAnd();
			while (this.isPunc("||") || this.isPunc("??")) {
				this.enterDepth();
				const operator = this.next().value as "||" | "??";
				const right = this.parseLogicalAnd();
				left = { type: "LogicalExpression", operator, left, right };
			}
			return left;
		} finally {
			this.depth = baseDepth;
		}
	}

	private parseLogicalAnd(): Expr {
		const baseDepth = this.depth;
		try {
			let left = this.parseBitwiseOr();
			while (this.isPunc("&&")) {
				this.enterDepth();
				this.next();
				const right = this.parseBitwiseOr();
				left = { type: "LogicalExpression", operator: "&&", left, right };
			}
			return left;
		} finally {
			this.depth = baseDepth;
		}
	}

	private parseBitwiseOr(): Expr {
		const baseDepth = this.depth;
		try {
			let left = this.parseBitwiseXor();
			while (this.isPunc("|")) {
				this.enterDepth();
				const operator = this.next().value;
				left = { type: "BinaryExpression", operator, left, right: this.parseBitwiseXor() };
			}
			return left;
		} finally {
			this.depth = baseDepth;
		}
	}

	private parseBitwiseXor(): Expr {
		const baseDepth = this.depth;
		try {
			let left = this.parseBitwiseAnd();
			while (this.isPunc("^")) {
				this.enterDepth();
				const operator = this.next().value;
				left = { type: "BinaryExpression", operator, left, right: this.parseBitwiseAnd() };
			}
			return left;
		} finally {
			this.depth = baseDepth;
		}
	}

	private parseBitwiseAnd(): Expr {
		const baseDepth = this.depth;
		try {
			let left = this.parseEquality();
			while (this.isPunc("&")) {
				this.enterDepth();
				const operator = this.next().value;
				left = { type: "BinaryExpression", operator, left, right: this.parseEquality() };
			}
			return left;
		} finally {
			this.depth = baseDepth;
		}
	}

	private parseEquality(): Expr {
		const baseDepth = this.depth;
		try {
			let left = this.parseRelational();
			while (this.isPunc("===") || this.isPunc("!==") || this.isPunc("==") || this.isPunc("!=")) {
				this.enterDepth();
				const operator = this.next().value;
				left = { type: "BinaryExpression", operator, left, right: this.parseRelational() };
			}
			return left;
		} finally {
			this.depth = baseDepth;
		}
	}

	private parseRelational(): Expr {
		const baseDepth = this.depth;
		try {
			let left = this.parseShift();
			while (
				this.isPunc("<") ||
				this.isPunc("<=") ||
				this.isPunc(">") ||
				this.isPunc(">=") ||
				this.isKw("in") ||
				this.isKw("instanceof")
			) {
				this.enterDepth();
				const operator = this.next().value;
				left = { type: "BinaryExpression", operator, left, right: this.parseShift() };
			}
			return left;
		} finally {
			this.depth = baseDepth;
		}
	}

	private parseShift(): Expr {
		const baseDepth = this.depth;
		try {
			let left = this.parseAdditive();
			while (this.isPunc("<<") || this.isPunc(">>") || this.isPunc(">>>")) {
				this.enterDepth();
				const operator = this.next().value;
				left = { type: "BinaryExpression", operator, left, right: this.parseAdditive() };
			}
			return left;
		} finally {
			this.depth = baseDepth;
		}
	}

	private parseAdditive(): Expr {
		const baseDepth = this.depth;
		try {
			let left = this.parseMultiplicative();
			while (this.isPunc("+") || this.isPunc("-")) {
				this.enterDepth();
				const operator = this.next().value;
				left = { type: "BinaryExpression", operator, left, right: this.parseMultiplicative() };
			}
			return left;
		} finally {
			this.depth = baseDepth;
		}
	}

	private parseMultiplicative(): Expr {
		const baseDepth = this.depth;
		try {
			let left = this.parseExponentiation();
			while (this.isPunc("*") || this.isPunc("/") || this.isPunc("%")) {
				this.enterDepth();
				const operator = this.next().value;
				left = { type: "BinaryExpression", operator, left, right: this.parseExponentiation() };
			}
			return left;
		} finally {
			this.depth = baseDepth;
		}
	}

	private parseExponentiation(): Expr {
		const left = this.parseUnary();
		if (this.isPunc("**")) {
			this.next();
			return {
				type: "BinaryExpression",
				operator: "**",
				left,
				right: this.withDepth(() => this.parseExponentiation()),
			};
		}
		return left;
	}

	private parseUnary(): Expr {
		if (this.isKw("await")) {
			this.next();
			return { type: "AwaitExpression", argument: this.withDepth(() => this.parseUnary()) };
		}
		if (
			this.isPunc("!") ||
			this.isPunc("-") ||
			this.isPunc("+") ||
			this.isPunc("~") ||
			this.isKw("typeof") ||
			this.isKw("void") ||
			this.isKw("delete")
		) {
			const operator = this.next().value;
			return { type: "UnaryExpression", operator, argument: this.withDepth(() => this.parseUnary()) };
		}
		if (this.isPunc("++") || this.isPunc("--")) {
			const operator = this.next().value as "++" | "--";
			return {
				type: "UpdateExpression",
				operator,
				argument: this.withDepth(() => this.parseUnary()),
				prefix: true,
			};
		}
		return this.parsePostfix();
	}

	private parsePostfix(): Expr {
		const expr = this.parseCallAndMember();
		if (this.isPunc("++") || this.isPunc("--")) {
			const operator = this.next().value as "++" | "--";
			return { type: "UpdateExpression", operator, argument: expr, prefix: false };
		}
		return expr;
	}

	private parseCallArguments(): Array<Expr | { type: "SpreadElement"; argument: Expr }> {
		this.expectPunc("(");
		const args: Array<Expr | { type: "SpreadElement"; argument: Expr }> = [];
		while (!this.isPunc(")") && this.peek().kind !== "eof") {
			if (this.isPunc("...")) {
				this.next();
				args.push({ type: "SpreadElement", argument: this.parseAssignmentExpression() });
			} else {
				args.push(this.parseAssignmentExpression());
			}
			if (this.isPunc(",")) this.next();
		}
		this.expectPunc(")");
		return args;
	}

	private parseCallAndMember(): Expr {
		const baseDepth = this.depth;
		try {
			let expr: Expr;
			if (this.isKw("new")) {
				this.next();
				let callee = this.parsePrimary();
				while (this.isPunc(".") || this.isPunc("[")) {
					this.enterDepth();
					if (this.isPunc(".")) {
						this.next();
						const prop = this.next();
						callee = {
							type: "MemberExpression",
							object: callee,
							property: { type: "Literal", value: prop.value },
							computed: false,
							optional: false,
						};
					} else {
						this.next();
						const prop = this.parseExpression();
						this.expectPunc("]");
						callee = { type: "MemberExpression", object: callee, property: prop, computed: true, optional: false };
					}
				}
				const args = this.isPunc("(") ? this.parseCallArguments() : [];
				expr = { type: "NewExpression", callee, arguments: args };
			} else {
				expr = this.parsePrimary();
			}

			while (true) {
				if (this.isPunc(".")) {
					this.enterDepth();
					this.next();
					const prop = this.next();
					expr = {
						type: "MemberExpression",
						object: expr,
						property: { type: "Literal", value: prop.value },
						computed: false,
						optional: false,
					};
				} else if (this.isPunc("?.")) {
					this.enterDepth();
					this.next();
					if (this.isPunc("[")) {
						this.next();
						const prop = this.parseExpression();
						this.expectPunc("]");
						expr = { type: "MemberExpression", object: expr, property: prop, computed: true, optional: true };
					} else if (this.isPunc("(")) {
						expr = { type: "CallExpression", callee: expr, arguments: this.parseCallArguments(), optional: true };
					} else {
						const prop = this.next();
						expr = {
							type: "MemberExpression",
							object: expr,
							property: { type: "Literal", value: prop.value },
							computed: false,
							optional: true,
						};
					}
				} else if (this.isPunc("[")) {
					this.enterDepth();
					this.next();
					const prop = this.parseExpression();
					this.expectPunc("]");
					expr = { type: "MemberExpression", object: expr, property: prop, computed: true, optional: false };
				} else if (this.isPunc("(")) {
					this.enterDepth();
					expr = { type: "CallExpression", callee: expr, arguments: this.parseCallArguments(), optional: false };
				} else {
					break;
				}
			}

			return expr;
		} finally {
			this.depth = baseDepth;
		}
	}

	private parsePrimary(): Expr {
		return this.withDepth(() => this.parsePrimaryInner());
	}

	private parsePrimaryInner(): Expr {
		const t = this.peek();

		if (t.kind === "num") {
			this.next();
			return { type: "Literal", value: Number(t.value) };
		}
		if (t.kind === "str") {
			this.next();
			return { type: "Literal", value: t.value };
		}
		if (t.kind === "regex") {
			this.next();
			return { type: "RegexLiteral", pattern: t.value, flags: t.flags ?? "" };
		}
		if (t.kind === "tpl_nosub") {
			this.next();
			return { type: "TemplateLiteral", quasis: [t.value], expressions: [] };
		}
		if (t.kind === "tpl_head") {
			const quasis: string[] = [this.next().value];
			const expressions: Expr[] = [];
			while (true) {
				expressions.push(this.parseExpression());
				const nextTok = this.next();
				quasis.push(nextTok.value);
				if (nextTok.kind === "tpl_tail") break;
				if (nextTok.kind !== "tpl_mid") {
					throw new SyntaxError(`Malformed template literal at position ${nextTok.pos}`);
				}
			}
			return { type: "TemplateLiteral", quasis, expressions };
		}

		if (t.kind === "id") {
			if (t.value === "true") {
				this.next();
				return { type: "Literal", value: true };
			}
			if (t.value === "false") {
				this.next();
				return { type: "Literal", value: false };
			}
			if (t.value === "null") {
				this.next();
				return { type: "Literal", value: null };
			}
			if (t.value === "undefined") {
				this.next();
				return { type: "Literal", value: undefined };
			}
			if (t.value === "this") {
				this.next();
				return { type: "ThisExpression" };
			}
			if (t.value === "function" || (t.value === "async" && this.isKw("function", 1))) {
				const isAsync = t.value === "async";
				if (isAsync) this.next();
				this.next(); // function
				const name = this.peek().kind === "id" ? this.next().value : undefined;
				const params = this.parseParamList();
				const body = this.parseBlockStatement().body;
				return { type: "FunctionExpression", name, params, body, async: isAsync };
			}
			this.next();
			return { type: "Identifier", name: t.value };
		}

		if (t.kind === "punc" && t.value === "(") {
			this.next();
			const inner = this.parseExpression();
			this.expectPunc(")");
			return inner;
		}

		if (t.kind === "punc" && t.value === "[") {
			this.next();
			const elements: Array<Expr | { type: "SpreadElement"; argument: Expr } | null> = [];
			while (!this.isPunc("]") && this.peek().kind !== "eof") {
				if (this.isPunc(",")) {
					elements.push(null);
					this.next();
					continue;
				}
				if (this.isPunc("...")) {
					this.next();
					elements.push({ type: "SpreadElement", argument: this.parseAssignmentExpression() });
				} else {
					elements.push(this.parseAssignmentExpression());
				}
				if (this.isPunc(",")) this.next();
			}
			this.expectPunc("]");
			return { type: "ArrayExpression", elements };
		}

		if (t.kind === "punc" && t.value === "{") {
			this.next();
			const properties: Array<
				{ type: "Property"; key: Expr; computed: boolean; value: Expr } | { type: "SpreadElement"; argument: Expr }
			> = [];
			while (!this.isPunc("}") && this.peek().kind !== "eof") {
				if (this.isPunc("...")) {
					this.next();
					properties.push({ type: "SpreadElement", argument: this.parseAssignmentExpression() });
				} else {
					let key: Expr;
					let computed = false;
					if (this.isPunc("[")) {
						computed = true;
						this.next();
						key = this.parseAssignmentExpression();
						this.expectPunc("]");
					} else {
						const kTok = this.next();
						key = { type: "Literal", value: kTok.kind === "num" ? Number(kTok.value) : kTok.value };
					}

					if (this.isPunc(":")) {
						this.next();
						const value = this.parseAssignmentExpression();
						properties.push({ type: "Property", key, computed, value });
					} else if (this.isPunc("(")) {
						// Method shorthand `{ foo(a) { ... } }`
						const params = this.parseParamList();
						const body = this.parseBlockStatement().body;
						properties.push({
							type: "Property",
							key,
							computed,
							value: { type: "FunctionExpression", params, body, async: false },
						});
					} else if (!computed && key.type === "Literal" && typeof key.value === "string") {
						// Shorthand `{ a }`
						properties.push({
							type: "Property",
							key,
							computed: false,
							value: { type: "Identifier", name: key.value },
						});
					} else {
						throw new SyntaxError(`Expected ":" in object literal at position ${this.peek().pos}`);
					}
				}
				if (this.isPunc(",")) this.next();
			}
			this.expectPunc("}");
			return { type: "ObjectExpression", properties };
		}

		throw new SyntaxError(`Unexpected token "${t.value || t.kind}" at position ${t.pos}`);
	}
}

// ==================== EVALUATOR ====================

class Scope {
	readonly parent: Scope | null;
	readonly isReadOnly: boolean;
	private readonly bindings = new Map<string, { value: unknown; isConst: boolean }>();
	private readonly backingObject?: Record<string, unknown>;

	constructor(parent: Scope | null, backingObject?: Record<string, unknown>, isReadOnly = false) {
		this.parent = parent;
		this.backingObject = backingObject;
		this.isReadOnly = isReadOnly;
	}

	define(name: string, value: unknown, isConst = false): void {
		if (FORBIDDEN_IDENTIFIERS.has(name) || FORBIDDEN_PROPERTY_NAMES.has(name)) {
			throw new Error(`Forbidden identifier in template: "${name}"`);
		}
		this.bindings.set(name, { value, isConst });
	}

	has(name: string): boolean {
		if (FORBIDDEN_IDENTIFIERS.has(name)) return false;
		if (this.bindings.has(name)) return true;
		if (this.backingObject && Object.hasOwn(this.backingObject, name)) return true;
		return this.parent ? this.parent.has(name) : false;
	}

	get(name: string): unknown {
		if (FORBIDDEN_IDENTIFIERS.has(name)) return undefined;
		const local = this.bindings.get(name);
		if (local !== undefined) return local.value;
		if (this.backingObject && Object.hasOwn(this.backingObject, name)) {
			return this.backingObject[name];
		}
		if (this.parent) return this.parent.get(name);
		throw new ReferenceError(`${name} is not defined`);
	}

	set(name: string, value: unknown): unknown {
		if (FORBIDDEN_IDENTIFIERS.has(name) || FORBIDDEN_PROPERTY_NAMES.has(name)) {
			throw new Error(`Cannot assign to forbidden identifier "${name}"`);
		}
		const local = this.bindings.get(name);
		if (local !== undefined) {
			if (local.isConst) {
				throw new TypeError(`Assignment to constant variable "${name}"`);
			}
			local.value = value;
			return value;
		}
		if (!this.isReadOnly && this.backingObject && Object.hasOwn(this.backingObject, name)) {
			this.backingObject[name] = value;
			return value;
		}
		if (this.parent && !this.parent.isReadOnly) return this.parent.set(name, value);
		this.bindings.set(name, { value, isConst: false });
		return value;
	}
}

type Signal = { kind: "return"; value: unknown } | { kind: "break" } | { kind: "continue" };

function deepFreezeBuiltin<T>(value: T, seen = new WeakSet<object>()): T {
	if (value === null || (typeof value !== "object" && typeof value !== "function")) {
		return value;
	}
	const obj = value as object;
	if (seen.has(obj)) return value;
	seen.add(obj);
	for (const key of Object.keys(obj)) {
		deepFreezeBuiltin((obj as Record<string, unknown>)[key], seen);
	}
	Object.freeze(obj);
	return value;
}

const SAFE_OBJECT_BUILTIN = deepFreezeBuiltin({
	keys: (obj: unknown) =>
		obj && typeof obj === "object"
			? boundedObjectKeys(obj, "Object.keys").filter((k) => !FORBIDDEN_PROPERTY_NAMES.has(k))
			: [],
	values: (obj: unknown) =>
		obj && typeof obj === "object"
			? boundedObjectEntries(obj, "Object.values")
					.filter(([k]) => !FORBIDDEN_PROPERTY_NAMES.has(k))
					.map(([, v]) => v)
			: [],
	entries: (obj: unknown) =>
		obj && typeof obj === "object"
			? boundedObjectEntries(obj, "Object.entries").filter(([k]) => !FORBIDDEN_PROPERTY_NAMES.has(k))
			: [],
	fromEntries: (entries: Iterable<[PropertyKey, unknown]>) => {
		if (entries === null || entries === undefined) {
			throw sanitizeSandboxError(new TypeError("Object.fromEntries requires an iterable"));
		}
		return withCoercionBudget(() => {
			const out: Record<string, unknown> = {};
			let count = 0;
			for (const entry of entries) {
				tickActiveExecution();
				count++;
				assertSafeArrayLength(count, "Object.fromEntries");
				if (entry === null || (typeof entry !== "object" && typeof entry !== "function")) {
					throw sanitizeSandboxError(new TypeError(`Iterator value ${String(entry)} is not an entry object`));
				}
				const [k, v] = entry;
				const key = safeToString(k, "Object.fromEntries key");
				if (!FORBIDDEN_PROPERTY_NAMES.has(key)) out[key] = v;
			}
			return out;
		});
	},
	assign: (target: Record<string, unknown>, ...sources: unknown[]) => {
		if (!target || typeof target !== "object") throw new TypeError("Cannot convert undefined or null to object");
		if (Object.isFrozen(target)) throw new TypeError("Cannot assign to read-only object");
		const targetIsArray = Array.isArray(target);
		for (const src of sources) {
			tickActiveExecution();
			if (!src || typeof src !== "object") continue;
			for (const [k, v] of boundedObjectEntries(src, "Object.assign")) {
				tickActiveExecution();
				if (FORBIDDEN_PROPERTY_NAMES.has(k)) continue;
				if (targetIsArray) {
					if (k === "length") {
						const nextLen = safeToNumber(v, "Array length");
						if (!Number.isInteger(nextLen) || nextLen < 0 || nextLen > MAX_SANDBOX_ARRAY_LENGTH) {
							throw sanitizeSandboxError(
								new RangeError(`Array length exceeds maximum sandbox limit (${MAX_SANDBOX_ARRAY_LENGTH})`),
							);
						}
						target[k] = nextLen;
						continue;
					} else if (/^\d+$/.test(k)) {
						const idx = Number(k);
						if (idx < 0 || idx >= MAX_SANDBOX_ARRAY_LENGTH) {
							throw sanitizeSandboxError(
								new RangeError(`Array index exceeds maximum sandbox limit (${MAX_SANDBOX_ARRAY_LENGTH})`),
							);
						}
					}
				}
				target[k] = v;
			}
		}
		return target;
	},
	hasOwn: (obj: unknown, prop: PropertyKey) => {
		const key = typeof prop === "symbol" ? prop : safeToString(prop, "Object.hasOwn key");
		if (typeof key === "string" && FORBIDDEN_PROPERTY_NAMES.has(key)) return false;
		return obj !== null && obj !== undefined && Object.hasOwn(obj as object, key);
	},
	is: (a: unknown, b: unknown) => Object.is(a, b),
	freeze: <T>(obj: T) => Object.freeze(obj),
});

function createSafeArray(...args: unknown[]): unknown[] {
	if (args.length === 1 && typeof args[0] === "number") {
		const len = args[0];
		if (!Number.isInteger(len) || len < 0 || len > MAX_SANDBOX_ARRAY_LENGTH) {
			throw new RangeError(`Array length ${len} exceeds sandbox limit (${MAX_SANDBOX_ARRAY_LENGTH})`);
		}
		return new Array(len);
	}
	if (args.length > MAX_SANDBOX_ARRAY_LENGTH) {
		throw new RangeError(`Array length ${args.length} exceeds sandbox limit (${MAX_SANDBOX_ARRAY_LENGTH})`);
	}
	return [...args];
}

const SAFE_ARRAY_BUILTIN = deepFreezeBuiltin(
	Object.assign((...args: unknown[]) => createSafeArray(...args), {
		isArray: (val: unknown): val is unknown[] => Array.isArray(val),
		from: (
			items: Iterable<unknown> | ArrayLike<unknown>,
			mapFn?: (v: unknown, k: number) => unknown,
			thisArg?: unknown,
		) => {
			if (items == null) {
				throw new TypeError("Cannot convert undefined or null to object");
			}
			if (mapFn !== undefined && typeof mapFn !== "function") {
				throw new TypeError("Array.from mapFn must be a function");
			}
			const obj = Object(items) as Record<PropertyKey, unknown>;
			const iteratorMethod = obj[Symbol.iterator];
			if (iteratorMethod != null) {
				if (typeof iteratorMethod !== "function") {
					throw new TypeError("items is not iterable");
				}
				const out: unknown[] = [];
				let k = 0;
				const iterable: Iterable<unknown> = {
					[Symbol.iterator]: () => (iteratorMethod as () => Iterator<unknown>).call(items),
				};
				for (const item of iterable) {
					tickActiveExecution();
					if (out.length >= MAX_SANDBOX_ARRAY_LENGTH) {
						throw new RangeError(`Array.from length exceeds sandbox limit (${MAX_SANDBOX_ARRAY_LENGTH})`);
					}
					out.push(mapFn ? mapFn.call(thisArg, item, k) : item);
					k++;
				}
				return out;
			}
			const rawLen = safeToNumber(obj.length, "Array.from");
			const safeLen = Number.isNaN(rawLen) || rawLen <= 0 ? 0 : Math.floor(rawLen);
			if (!Number.isFinite(safeLen) || safeLen > MAX_SANDBOX_ARRAY_LENGTH) {
				throw new RangeError(`Array.from length ${rawLen} exceeds sandbox limit (${MAX_SANDBOX_ARRAY_LENGTH})`);
			}
			const out: unknown[] = new Array(safeLen);
			for (let i = 0; i < safeLen; i++) {
				tickActiveExecution();
				const value = obj[i];
				out[i] = mapFn ? mapFn.call(thisArg, value, i) : value;
			}
			return out;
		},
		of: (...items: unknown[]) => {
			if (items.length > MAX_SANDBOX_ARRAY_LENGTH) {
				throw new RangeError(`Array.of length ${items.length} exceeds sandbox limit (${MAX_SANDBOX_ARRAY_LENGTH})`);
			}
			return Array.of(...items);
		},
	}),
);

function materializePromiseIterable<T>(
	items: Iterable<T | PromiseLike<T>>,
	context: string,
): Array<T | PromiseLike<T>> {
	const out: unknown[] = [];
	appendSpreadIntoArray(out, items, context);
	return out as Array<T | PromiseLike<T>>;
}

function disarmSandboxPromise<T>(promise: Promise<T>): Promise<T> {
	promise.catch(() => {});
	return promise;
}

const SAFE_PROMISE_BUILTIN = deepFreezeBuiltin({
	resolve: <T>(v?: T) => disarmSandboxPromise(Promise.resolve(v)),
	reject: (e?: unknown) => disarmSandboxPromise(Promise.reject(e)),
	all: <T>(items: Iterable<T | PromiseLike<T>>) =>
		disarmSandboxPromise(Promise.all(materializePromiseIterable(items, "Promise.all"))),
	allSettled: <T>(items: Iterable<T | PromiseLike<T>>) =>
		disarmSandboxPromise(Promise.allSettled(materializePromiseIterable(items, "Promise.allSettled"))),
	race: <T>(items: Iterable<T | PromiseLike<T>>) =>
		disarmSandboxPromise(Promise.race(materializePromiseIterable(items, "Promise.race"))),
	any: <T>(items: Iterable<T | PromiseLike<T>>) =>
		disarmSandboxPromise(Promise.any(materializePromiseIterable(items, "Promise.any"))),
});

const SAFE_JSON_BUILTIN = deepFreezeBuiltin({
	parse: (text: unknown, reviver?: unknown) => safeJsonParse(text, reviver, "JSON.parse"),
	stringify: (val: unknown, replacer?: unknown, space?: string | number) => safeJsonStringify(val, replacer, space),
});

const SAFE_MATH_BUILTIN = deepFreezeBuiltin({
	abs: (x: unknown) => Math.abs(safeToNumber(x, "Math.abs")),
	acos: (x: unknown) => Math.acos(safeToNumber(x, "Math.acos")),
	asin: (x: unknown) => Math.asin(safeToNumber(x, "Math.asin")),
	atan: (x: unknown) => Math.atan(safeToNumber(x, "Math.atan")),
	atan2: (y: unknown, x: unknown) => Math.atan2(safeToNumber(y, "Math.atan2"), safeToNumber(x, "Math.atan2")),
	ceil: (x: unknown) => Math.ceil(safeToNumber(x, "Math.ceil")),
	clz32: (x: unknown) => Math.clz32(safeToNumber(x, "Math.clz32")),
	cos: (x: unknown) => Math.cos(safeToNumber(x, "Math.cos")),
	exp: (x: unknown) => Math.exp(safeToNumber(x, "Math.exp")),
	floor: (x: unknown) => Math.floor(safeToNumber(x, "Math.floor")),
	fround: (x: unknown) => Math.fround(safeToNumber(x, "Math.fround")),
	hypot: (...values: unknown[]) => Math.hypot(...mapWithCoercionBudget(values, (v) => safeToNumber(v, "Math.hypot"))),
	imul: (a: unknown, b: unknown) => Math.imul(safeToNumber(a, "Math.imul"), safeToNumber(b, "Math.imul")),
	log: (x: unknown) => Math.log(safeToNumber(x, "Math.log")),
	log10: (x: unknown) => Math.log10(safeToNumber(x, "Math.log10")),
	log2: (x: unknown) => Math.log2(safeToNumber(x, "Math.log2")),
	max: (...values: unknown[]) => Math.max(...mapWithCoercionBudget(values, (v) => safeToNumber(v, "Math.max"))),
	min: (...values: unknown[]) => Math.min(...mapWithCoercionBudget(values, (v) => safeToNumber(v, "Math.min"))),
	pow: (x: unknown, y: unknown) => safeToNumber(x, "Math.pow") ** safeToNumber(y, "Math.pow"),
	random: () => Math.random(),
	round: (x: unknown) => Math.round(safeToNumber(x, "Math.round")),
	sign: (x: unknown) => Math.sign(safeToNumber(x, "Math.sign")),
	sin: (x: unknown) => Math.sin(safeToNumber(x, "Math.sin")),
	sqrt: (x: unknown) => Math.sqrt(safeToNumber(x, "Math.sqrt")),
	tan: (x: unknown) => Math.tan(safeToNumber(x, "Math.tan")),
	trunc: (x: unknown) => Math.trunc(safeToNumber(x, "Math.trunc")),
	E: Math.E,
	LN2: Math.LN2,
	LN10: Math.LN10,
	PI: Math.PI,
	SQRT2: Math.SQRT2,
});

const SAFE_NUMBER_BUILTIN = deepFreezeBuiltin(
	Object.assign((v: unknown) => safeToNumber(v, "Number"), {
		isFinite: (v: unknown) => Number.isFinite(v),
		isInteger: (v: unknown) => Number.isInteger(v),
		isNaN: (v: unknown) => Number.isNaN(v),
		isSafeInteger: (v: unknown) => Number.isSafeInteger(v),
		parseFloat: (s: unknown) => Number.parseFloat(safeToString(s, "Number.parseFloat")),
		parseInt: (s: unknown, radix?: unknown) =>
			Number.parseInt(
				safeToString(s, "Number.parseInt"),
				radix === undefined ? undefined : safeToNumber(radix, "Number.parseInt radix"),
			),
		MAX_SAFE_INTEGER: Number.MAX_SAFE_INTEGER,
		MIN_SAFE_INTEGER: Number.MIN_SAFE_INTEGER,
		EPSILON: Number.EPSILON,
		NaN: Number.NaN,
		POSITIVE_INFINITY: Number.POSITIVE_INFINITY,
		NEGATIVE_INFINITY: Number.NEGATIVE_INFINITY,
	}),
);

const SAFE_CONSTRUCTORS: Record<string, (...args: unknown[]) => unknown> = deepFreezeBuiltin({
	Date: (...args) => {
		if (args.length === 0) return new Date();
		if (args.length === 1) {
			const first = args[0];
			if (first instanceof Date) return new Date(first);
			return new Date(safeCoerceArrayOperand(first, "Date") as string | number);
		}
		const nums = args.slice(0, 7).map((a) => safeToNumber(a, "Date"));
		return new Date(nums[0], nums[1], ...(nums.slice(2) as [number?, number?, number?, number?, number?]));
	},
	RegExp: (...args) => createSandboxRegExp(args[0], args[1]),
	Map: (...args) => {
		const iterable = args[0];
		if (iterable === undefined || iterable === null) return new Map();
		const entries: unknown[] = [];
		appendSpreadIntoArray(entries, iterable, "Map");
		return new Map(entries as Iterable<readonly [unknown, unknown]>);
	},
	Set: (...args) => {
		const iterable = args[0];
		if (iterable === undefined || iterable === null) return new Set();
		const items: unknown[] = [];
		appendSpreadIntoArray(items, iterable, "Set");
		return new Set(items);
	},
	Array: (...args) => createSafeArray(...args),
	Object: (...args) => (args.length === 0 ? {} : Object(args[0])),
	Error: (...args) =>
		sanitizeSandboxError(new Error(args[0] !== undefined ? safeToString(args[0], "Error") : undefined)),
	TypeError: (...args) =>
		sanitizeSandboxError(new TypeError(args[0] !== undefined ? safeToString(args[0], "TypeError") : undefined)),
	RangeError: (...args) =>
		sanitizeSandboxError(new RangeError(args[0] !== undefined ? safeToString(args[0], "RangeError") : undefined)),
	URLSearchParams: (...args) => createSafeURLSearchParams(args[0]),
	Promise: (...args) => {
		const executor = args[0];
		if (typeof executor !== "function") {
			throw new TypeError("Promise resolver is not a function");
		}
		return disarmSandboxPromise(
			new Promise((resolve, reject) => {
				void (executor as (res: (v: unknown) => void, rej: (e: unknown) => void) => unknown)(resolve, reject);
			}),
		);
	},
});

const SAFE_INSTANCEOF_CHECKERS = new WeakMap<object, (val: unknown) => boolean>();

function createSafeBuiltins(): Record<string, unknown> {
	const builtins: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
	builtins.Object = SAFE_OBJECT_BUILTIN;
	builtins.Array = SAFE_ARRAY_BUILTIN;
	builtins.Math = SAFE_MATH_BUILTIN;
	builtins.JSON = SAFE_JSON_BUILTIN;
	builtins.Promise = SAFE_PROMISE_BUILTIN;
	builtins.Number = SAFE_NUMBER_BUILTIN;
	builtins.String = (...args: unknown[]) => (args.length === 0 ? "" : safeToString(args[0], "String"));
	builtins.Boolean = (v: unknown) => Boolean(v);
	builtins.Date = Object.assign(
		(...args: unknown[]) => (args.length === 0 ? Date() : (SAFE_CONSTRUCTORS.Date(...args) as Date).toString()),
		{
			now: () => Date.now(),
			parse: (s: unknown) => Date.parse(safeToString(s, "Date.parse")),
			UTC: (...args: unknown[]) => {
				if (args.length === 0) return Number.NaN;
				const nums = args.slice(0, 7).map((a) => safeToNumber(a, "Date.UTC"));
				return Date.UTC(nums[0], ...(nums.slice(1) as [number?, number?, number?, number?, number?, number?]));
			},
		},
	);
	builtins.RegExp = (pattern: unknown, flags?: unknown) => createSandboxRegExp(pattern, flags);
	builtins.Map = (...args: unknown[]) => SAFE_CONSTRUCTORS.Map(...args);
	builtins.Set = (...args: unknown[]) => SAFE_CONSTRUCTORS.Set(...args);
	builtins.Error = (...args: unknown[]) => SAFE_CONSTRUCTORS.Error(...args);
	builtins.TypeError = (...args: unknown[]) => SAFE_CONSTRUCTORS.TypeError(...args);
	builtins.RangeError = (...args: unknown[]) => SAFE_CONSTRUCTORS.RangeError(...args);
	builtins.URLSearchParams = (...args: unknown[]) => SAFE_CONSTRUCTORS.URLSearchParams(...args);
	SAFE_INSTANCEOF_CHECKERS.set(
		SAFE_OBJECT_BUILTIN,
		(v) => v !== null && (typeof v === "object" || typeof v === "function"),
	);
	SAFE_INSTANCEOF_CHECKERS.set(SAFE_ARRAY_BUILTIN, (v) => Array.isArray(v));
	SAFE_INSTANCEOF_CHECKERS.set(SAFE_PROMISE_BUILTIN, (v) => v instanceof Promise);
	SAFE_INSTANCEOF_CHECKERS.set(builtins.Date as object, (v) => v instanceof Date);
	SAFE_INSTANCEOF_CHECKERS.set(builtins.RegExp as object, (v) => v instanceof RegExp);
	SAFE_INSTANCEOF_CHECKERS.set(builtins.Map as object, (v) => v instanceof Map);
	SAFE_INSTANCEOF_CHECKERS.set(builtins.Set as object, (v) => v instanceof Set);
	SAFE_INSTANCEOF_CHECKERS.set(builtins.Error as object, (v) => v instanceof Error);
	SAFE_INSTANCEOF_CHECKERS.set(builtins.TypeError as object, (v) => v instanceof TypeError);
	SAFE_INSTANCEOF_CHECKERS.set(builtins.RangeError as object, (v) => v instanceof RangeError);
	SAFE_INSTANCEOF_CHECKERS.set(builtins.URLSearchParams as object, (v) => v instanceof URLSearchParams);
	builtins.parseInt = (s: unknown, radix?: unknown) =>
		Number.parseInt(
			safeToString(s, "parseInt"),
			radix === undefined ? undefined : safeToNumber(radix, "parseInt radix"),
		);
	builtins.parseFloat = (s: unknown) => Number.parseFloat(safeToString(s, "parseFloat"));
	builtins.isNaN = (v: unknown) => Number.isNaN(v);
	builtins.isFinite = (v: unknown) => Number.isFinite(v);
	builtins.NaN = Number.NaN;
	builtins.Infinity = Number.POSITIVE_INFINITY;
	builtins.undefined = undefined;
	builtins.encodeURIComponent = (s: unknown) => {
		const encoded = encodeURIComponent(safeToString(s, "encodeURIComponent"));
		assertSafeStringLength(encoded.length, "encodeURIComponent");
		return encoded;
	};
	builtins.decodeURIComponent = (s: unknown) => decodeURIComponent(safeToString(s, "decodeURIComponent"));
	builtins.encodeURI = (s: unknown) => {
		const encoded = encodeURI(safeToString(s, "encodeURI"));
		assertSafeStringLength(encoded.length, "encodeURI");
		return encoded;
	};
	builtins.decodeURI = (s: unknown) => decodeURI(safeToString(s, "decodeURI"));
	builtins.console = {
		log: () => {},
		info: () => {},
		warn: () => {},
		error: () => {},
		debug: () => {},
	};
	return deepFreezeBuiltin(builtins);
}

type GuardedFn = (...args: unknown[]) => unknown;

const GUARDED_NATIVE_FUNCTIONS: ReadonlySet<GuardedFn> = new Set([
	...STRING_PROTOTYPE_FUNCTIONS,
	...ARRAY_PROTOTYPE_FUNCTIONS,
	...BUILTIN_GUARDED_PROTOTYPE_FUNCTIONS,
	Function.prototype.call,
	Function.prototype.apply,
	Function.prototype.bind,
	Promise.prototype.then,
	Promise.prototype.catch,
	Promise.prototype.finally,
	SAFE_OBJECT_BUILTIN.assign,
	SAFE_ARRAY_BUILTIN.from,
] as GuardedFn[]);

class Evaluator {
	private readonly budget: ExecutionBudget;
	private readonly readOnlyObjects: WeakSet<object>;
	private readonly guardedFunctionWrappers = new WeakMap<GuardedFn, GuardedFn>();
	private readonly nativeTick = (): void => {
		tickExecutionBudget(this.budget, true);
	};
	private readonly getRemainingMs = (): number => this.budget.deadlineMs - Date.now();

	constructor(options: SafeInterpreterOptions) {
		this.budget = options.budget ?? createExecutionBudget(options);
		this.readOnlyObjects = options.readOnlyObjects ?? new WeakSet();
	}

	private wrapGuardedFunction(value: unknown): unknown {
		if (typeof value !== "function" || !GUARDED_NATIVE_FUNCTIONS.has(value as GuardedFn)) {
			return value;
		}
		const rawFn = value as GuardedFn;
		let wrapped = this.guardedFunctionWrappers.get(rawFn);
		if (!wrapped) {
			const evaluator = this;
			wrapped = function (this: unknown, ...args: unknown[]): unknown {
				return evaluator.invokeGuardedCall(rawFn, this, args);
			};
			registerGuardedFunctionWrapper(wrapped, rawFn);
			this.guardedFunctionWrappers.set(rawFn, wrapped);
		}
		return wrapped;
	}

	private tick(): void {
		tickExecutionBudget(this.budget, false);
	}

	private enterEvalDepth(): void {
		if (++this.budget.evalDepth > this.budget.maxEvalDepth) {
			this.budget.evalDepth--;
			throw sanitizeSandboxError(new RangeError(`Maximum evaluation depth exceeded (${this.budget.maxEvalDepth})`));
		}
	}

	private exitEvalDepth(): void {
		this.budget.evalDepth--;
	}

	private toSafePropertyKey(prop: unknown): string | number | symbol {
		return typeof prop === "number" || typeof prop === "symbol" ? prop : safeToString(prop, "Property key");
	}

	private safeGetProperty(obj: unknown, prop: unknown): unknown {
		const key = this.toSafePropertyKey(prop);
		if (typeof key === "string" && FORBIDDEN_PROPERTY_NAMES.has(key)) {
			return undefined;
		}
		if (obj === null || obj === undefined) {
			throw new TypeError(`Cannot read properties of ${String(obj)} (reading '${String(key)}')`);
		}
		if (typeof obj === "function") {
			// Only allow safe static properties on safe built-in functions (e.g. Date.now, Number.isFinite)
			if (Object.hasOwn(obj, key)) {
				return this.wrapGuardedFunction((obj as unknown as Record<PropertyKey, unknown>)[key]);
			}
			return undefined;
		}
		return this.wrapGuardedFunction((obj as Record<PropertyKey, unknown>)[key]);
	}

	private safeSetProperty(obj: unknown, prop: unknown, value: unknown): unknown {
		const key = this.toSafePropertyKey(prop);
		if (typeof key === "string" && FORBIDDEN_PROPERTY_NAMES.has(key)) {
			throw new Error(`Forbidden property access: "${key}"`);
		}
		if (obj === null || obj === undefined || (typeof obj !== "object" && typeof obj !== "function")) {
			throw new TypeError(`Cannot set properties of ${String(obj)} (setting '${String(key)}')`);
		}
		if (typeof obj === "function") {
			throw new TypeError(`Cannot set property '${String(key)}' on function in template sandbox`);
		}
		if (this.readOnlyObjects.has(obj) || Object.isFrozen(obj)) {
			// Ignore mutations on read-only/frozen objects silently (matching non-strict JS / SillyTavern proxy)
			return value;
		}
		if (Array.isArray(obj)) {
			if (key === "length") {
				const nextLen = safeToNumber(value, "Array length");
				if (!Number.isInteger(nextLen) || nextLen < 0 || nextLen > MAX_SANDBOX_ARRAY_LENGTH) {
					throw sanitizeSandboxError(
						new RangeError(`Array length exceeds maximum sandbox limit (${MAX_SANDBOX_ARRAY_LENGTH})`),
					);
				}
				obj.length = nextLen;
				return value;
			} else if (typeof key === "number" || (typeof key === "string" && /^(?:0|[1-9]\d*)$/.test(key))) {
				const idx = Number(key);
				if (idx < 0 || idx >= MAX_SANDBOX_ARRAY_LENGTH) {
					throw sanitizeSandboxError(
						new RangeError(`Array index exceeds maximum sandbox limit (${MAX_SANDBOX_ARRAY_LENGTH})`),
					);
				}
			}
		}
		(obj as Record<PropertyKey, unknown>)[key] = value;
		return value;
	}

	private async bindPattern(pattern: Pattern, value: unknown, scope: Scope, isConst: boolean): Promise<void> {
		this.enterEvalDepth();
		try {
			await this.bindPatternInner(pattern, value, scope, isConst);
		} finally {
			this.exitEvalDepth();
		}
	}

	private async bindPatternInner(pattern: Pattern, value: unknown, scope: Scope, isConst: boolean): Promise<void> {
		switch (pattern.type) {
			case "Identifier":
				scope.define(pattern.name, value, isConst);
				return;
			case "AssignmentPattern": {
				const resolved = value === undefined ? await this.evalExpr(pattern.right, scope, undefined) : value;
				await this.bindPattern(pattern.left, resolved, scope, isConst);
				return;
			}
			case "ArrayPattern": {
				const arr = Array.isArray(value)
					? value
					: value && typeof (value as Iterable<unknown>)[Symbol.iterator] === "function"
						? boundedIterableToArray(value, "Array destructuring")
						: [];
				for (let i = 0; i < pattern.elements.length; i++) {
					const el = pattern.elements[i];
					if (!el) continue;
					if (el.type === "RestElement") {
						await this.bindPattern(el.argument, arr.slice(i), scope, isConst);
						break;
					}
					await this.bindPattern(el, arr[i], scope, isConst);
				}
				return;
			}
			case "ObjectPattern": {
				if (value === null || value === undefined) {
					throw new TypeError(`Cannot destructure properties of ${String(value)}`);
				}
				const usedKeys = new Set<string>();
				for (const prop of pattern.properties) {
					if (prop.type === "RestElement") {
						const rest: Record<string, unknown> = {};
						if (typeof value === "object") {
							for (const [k, v] of boundedObjectEntries(value, "Object rest destructuring")) {
								if (!usedKeys.has(k) && !FORBIDDEN_PROPERTY_NAMES.has(k)) {
									rest[k] = v;
								}
							}
						}
						await this.bindPattern(prop.argument, rest, scope, isConst);
						break;
					}
					usedKeys.add(prop.key);
					let propVal = this.safeGetProperty(value, prop.key);
					if (propVal === undefined && prop.defaultValue) {
						propVal = await this.evalExpr(prop.defaultValue, scope, undefined);
					}
					await this.bindPattern(prop.value, propVal, scope, isConst);
				}
				return;
			}
		}
	}

	private async assignPattern(pattern: Pattern, value: unknown, scope: Scope): Promise<void> {
		this.enterEvalDepth();
		try {
			await this.assignPatternInner(pattern, value, scope);
		} finally {
			this.exitEvalDepth();
		}
	}

	private async assignPatternInner(pattern: Pattern, value: unknown, scope: Scope): Promise<void> {
		switch (pattern.type) {
			case "Identifier":
				scope.set(pattern.name, value);
				return;
			case "AssignmentPattern": {
				const resolved = value === undefined ? await this.evalExpr(pattern.right, scope, undefined) : value;
				await this.assignPattern(pattern.left, resolved, scope);
				return;
			}
			case "ArrayPattern": {
				const arr = Array.isArray(value)
					? value
					: value && typeof (value as Iterable<unknown>)[Symbol.iterator] === "function"
						? boundedIterableToArray(value, "Array destructuring")
						: [];
				for (let i = 0; i < pattern.elements.length; i++) {
					const el = pattern.elements[i];
					if (!el) continue;
					if (el.type === "RestElement") {
						await this.assignPattern(el.argument, arr.slice(i), scope);
						break;
					}
					await this.assignPattern(el, arr[i], scope);
				}
				return;
			}
			case "ObjectPattern": {
				if (value === null || value === undefined) {
					throw new TypeError(`Cannot destructure properties of ${String(value)}`);
				}
				const usedKeys = new Set<string>();
				for (const prop of pattern.properties) {
					if (prop.type === "RestElement") {
						const rest: Record<string, unknown> = {};
						if (typeof value === "object") {
							for (const [k, v] of boundedObjectEntries(value, "Object rest destructuring")) {
								if (!usedKeys.has(k) && !FORBIDDEN_PROPERTY_NAMES.has(k)) {
									rest[k] = v;
								}
							}
						}
						await this.assignPattern(prop.argument, rest, scope);
						break;
					}
					usedKeys.add(prop.key);
					let propVal = this.safeGetProperty(value, prop.key);
					if (propVal === undefined && prop.defaultValue) {
						propVal = await this.evalExpr(prop.defaultValue, scope, undefined);
					}
					await this.assignPattern(prop.value, propVal, scope);
				}
				return;
			}
		}
	}

	private createClosure(
		params: Pattern[],
		body: Stmt[] | Expr,
		closureScope: Scope,
		isAsync: boolean,
		name?: string,
	): (...args: unknown[]) => unknown {
		let selfRef: ((...args: unknown[]) => unknown) | undefined;
		const invoke = async (...args: unknown[]): Promise<unknown> => {
			this.budget.callDepth++;
			if (this.budget.callDepth > this.budget.maxCallDepth) {
				this.budget.callDepth--;
				throw new RangeError(`Maximum call stack size exceeded (${this.budget.maxCallDepth})`);
			}
			try {
				const fnScope = new Scope(closureScope);
				if (name && selfRef) {
					fnScope.define(name, selfRef, true);
				}
				for (let i = 0; i < params.length; i++) {
					const p = params[i];
					if (p.type === "ArrayPattern" && p.elements.length === 1 && p.elements[0]?.type === "RestElement") {
						await this.bindPattern(p.elements[0].argument, args.slice(i), fnScope, false);
						break;
					}
					await this.bindPattern(p, args[i], fnScope, false);
				}
				if (Array.isArray(body)) {
					const sig = await this.evalBlock(body, fnScope, undefined);
					return sig?.kind === "return" ? sig.value : undefined;
				}
				return await this.evalExpr(body, fnScope, undefined);
			} finally {
				this.budget.callDepth--;
			}
		};

		if (isAsync) {
			selfRef = (...args: unknown[]) => disarmSandboxPromise(invoke(...args));
			return selfRef;
		}
		// Sync-looking closures used inside callbacks like Array.prototype.map / filter / sort
		// Provide a synchronous fast-path for non-async closures.
		selfRef = (...args: unknown[]) => {
			this.budget.callDepth++;
			if (this.budget.callDepth > this.budget.maxCallDepth) {
				this.budget.callDepth--;
				throw new RangeError(`Maximum call stack size exceeded (${this.budget.maxCallDepth})`);
			}
			try {
				const fnScope = new Scope(closureScope);
				if (name && selfRef) {
					fnScope.define(name, selfRef, true);
				}
				for (let i = 0; i < params.length; i++) {
					const p = params[i];
					if (p.type === "ArrayPattern" && p.elements.length === 1 && p.elements[0]?.type === "RestElement") {
						this.bindPatternSync(p.elements[0].argument, args.slice(i), fnScope, false);
						break;
					}
					this.bindPatternSync(p, args[i], fnScope, false);
				}
				if (Array.isArray(body)) {
					const sig = this.evalBlockSync(body, fnScope, undefined);
					return sig?.kind === "return" ? sig.value : undefined;
				}
				return this.evalExprSync(body, fnScope, undefined);
			} finally {
				this.budget.callDepth--;
			}
		};
		return selfRef;
	}

	async evalBlock(stmts: Stmt[], scope: Scope, thisVal: unknown): Promise<Signal | undefined> {
		// Hoist function declarations
		for (const stmt of stmts) {
			if (stmt.type === "FunctionDeclaration") {
				scope.define(stmt.name, this.createClosure(stmt.params, stmt.body, scope, stmt.async), false);
			}
		}
		for (const stmt of stmts) {
			const sig = await this.evalStmt(stmt, scope, thisVal);
			if (sig) return sig;
		}
		return undefined;
	}

	async evalStmt(stmt: Stmt, scope: Scope, thisVal: unknown): Promise<Signal | undefined> {
		this.enterEvalDepth();
		try {
			return await this.evalStmtInner(stmt, scope, thisVal);
		} finally {
			this.exitEvalDepth();
		}
	}

	private async evalStmtInner(stmt: Stmt, scope: Scope, thisVal: unknown): Promise<Signal | undefined> {
		this.tick();
		switch (stmt.type) {
			case "EmptyStatement":
			case "FunctionDeclaration":
				return undefined;
			case "BlockStatement":
				return this.evalBlock(stmt.body, new Scope(scope), thisVal);
			case "ExpressionStatement":
				await this.evalExpr(stmt.expression, scope, thisVal);
				return undefined;
			case "VariableDeclaration": {
				for (const decl of stmt.declarations) {
					const val = decl.init ? await this.evalExpr(decl.init, scope, thisVal) : undefined;
					await this.bindPattern(decl.id, val, scope, stmt.kind === "const");
				}
				return undefined;
			}
			case "IfStatement": {
				const cond = await this.evalExpr(stmt.test, scope, thisVal);
				if (cond) {
					return this.evalStmt(stmt.consequent, scope, thisVal);
				}
				if (stmt.alternate) {
					return this.evalStmt(stmt.alternate, scope, thisVal);
				}
				return undefined;
			}
			case "WhileStatement": {
				while (await this.evalExpr(stmt.test, scope, thisVal)) {
					this.tick();
					const sig = await this.evalStmt(stmt.body, scope, thisVal);
					if (sig?.kind === "break") break;
					if (sig?.kind === "return") return sig;
				}
				return undefined;
			}
			case "DoWhileStatement": {
				do {
					this.tick();
					const sig = await this.evalStmt(stmt.body, scope, thisVal);
					if (sig?.kind === "break") break;
					if (sig?.kind === "return") return sig;
				} while (await this.evalExpr(stmt.test, scope, thisVal));
				return undefined;
			}
			case "ForStatement": {
				const loopScope = new Scope(scope);
				if (stmt.init) {
					if ("type" in stmt.init && stmt.init.type === "VariableDeclaration") {
						await this.evalStmt(stmt.init, loopScope, thisVal);
					} else {
						await this.evalExpr(stmt.init as Expr, loopScope, thisVal);
					}
				}
				while (!stmt.test || (await this.evalExpr(stmt.test, loopScope, thisVal))) {
					this.tick();
					const sig = await this.evalStmt(stmt.body, new Scope(loopScope), thisVal);
					if (sig?.kind === "break") break;
					if (sig?.kind === "return") return sig;
					if (stmt.update) {
						await this.evalExpr(stmt.update, loopScope, thisVal);
					}
				}
				return undefined;
			}
			case "ForOfStatement": {
				const iterable = (await this.evalExpr(stmt.right, scope, thisVal)) as Iterable<unknown>;
				if (iterable && typeof iterable[Symbol.iterator] === "function") {
					for (const item of iterable) {
						this.tick();
						const iterScope = new Scope(scope);
						if (stmt.kind === null) {
							await this.assignPattern(stmt.left, item, scope);
						} else {
							await this.bindPattern(stmt.left, item, iterScope, stmt.kind === "const");
						}
						const sig = await this.evalStmt(stmt.body, iterScope, thisVal);
						if (sig?.kind === "break") break;
						if (sig?.kind === "return") return sig;
					}
				}
				return undefined;
			}
			case "ForInStatement": {
				const obj = await this.evalExpr(stmt.right, scope, thisVal);
				if (obj && typeof obj === "object") {
					for (const key of boundedObjectKeys(obj, "for..in")) {
						if (FORBIDDEN_PROPERTY_NAMES.has(key)) continue;
						this.tick();
						const iterScope = new Scope(scope);
						if (stmt.kind === null) {
							await this.assignPattern(stmt.left, key, scope);
						} else {
							await this.bindPattern(stmt.left, key, iterScope, stmt.kind === "const");
						}
						const sig = await this.evalStmt(stmt.body, iterScope, thisVal);
						if (sig?.kind === "break") break;
						if (sig?.kind === "return") return sig;
					}
				}
				return undefined;
			}
			case "SwitchStatement": {
				const disc = await this.evalExpr(stmt.discriminant, scope, thisVal);
				const swScope = new Scope(scope);
				let matched = false;
				let defaultIdx = -1;
				for (let i = 0; i < stmt.cases.length; i++) {
					const c = stmt.cases[i];
					if (!c.test) {
						defaultIdx = i;
						if (!matched) continue;
					}
					if (!matched && c.test) {
						const testVal = await this.evalExpr(c.test, swScope, thisVal);
						if (testVal === disc) matched = true;
					}
					if (matched) {
						for (const s of c.consequent) {
							const sig = await this.evalStmt(s, swScope, thisVal);
							if (sig?.kind === "break") return undefined;
							if (sig) return sig;
						}
					}
				}
				if (!matched && defaultIdx >= 0) {
					for (let i = defaultIdx; i < stmt.cases.length; i++) {
						for (const s of stmt.cases[i].consequent) {
							const sig = await this.evalStmt(s, swScope, thisVal);
							if (sig?.kind === "break") return undefined;
							if (sig) return sig;
						}
					}
				}
				return undefined;
			}
			case "ReturnStatement": {
				const value = stmt.argument ? await this.evalExpr(stmt.argument, scope, thisVal) : undefined;
				return { kind: "return", value };
			}
			case "BreakStatement":
				return { kind: "break" };
			case "ContinueStatement":
				return { kind: "continue" };
			case "ThrowStatement": {
				throw await this.evalExpr(stmt.argument, scope, thisVal);
			}
			case "TryStatement": {
				let result: Signal | undefined;
				let caughtError: unknown;
				let hasThrown = false;
				try {
					result = await this.evalStmt(stmt.block, scope, thisVal);
				} catch (err) {
					if (stmt.handler) {
						const catchScope = new Scope(scope);
						try {
							if (stmt.handler.param) {
								const safeErr = err instanceof Error ? sanitizeSandboxError(err) : err;
								await this.bindPattern(stmt.handler.param, safeErr, catchScope, false);
							}
							result = await this.evalStmt(stmt.handler.body, catchScope, thisVal);
						} catch (handlerErr) {
							caughtError = handlerErr;
							hasThrown = true;
						}
					} else {
						caughtError = err;
						hasThrown = true;
					}
				}
				if (stmt.finalizer) {
					const finResult = await this.evalStmt(stmt.finalizer, scope, thisVal);
					if (finResult) {
						return finResult;
					}
				}
				if (hasThrown) {
					throw caughtError;
				}
				return result;
			}
		}
	}

	async evalExpr(expr: Expr, scope: Scope, thisVal: unknown): Promise<unknown> {
		this.enterEvalDepth();
		try {
			return await this.evalExprInner(expr, scope, thisVal);
		} finally {
			this.exitEvalDepth();
		}
	}

	private async evalExprInner(expr: Expr, scope: Scope, thisVal: unknown): Promise<unknown> {
		this.tick();
		switch (expr.type) {
			case "Literal":
				return expr.value;
			case "RegexLiteral":
				return createSandboxRegExp(expr.pattern, expr.flags);
			case "Identifier":
				return scope.get(expr.name);
			case "ThisExpression":
				return thisVal;
			case "TemplateLiteral": {
				let out = expr.quasis[0] ?? "";
				assertSafeStringLength(out.length, "Template literal");
				for (let i = 0; i < expr.expressions.length; i++) {
					const val = await this.evalExpr(expr.expressions[i], scope, thisVal);
					out = appendTemplatePart(out, val, expr.quasis[i + 1] ?? "");
				}
				return out;
			}
			case "ArrayExpression": {
				const out: unknown[] = [];
				for (const el of expr.elements) {
					if (el === null) {
						assertSafeArrayLength(out.length + 1, "Array literal");
						out.push(undefined);
					} else if (el.type === "SpreadElement") {
						const iter = await this.evalExpr(el.argument, scope, thisVal);
						appendSpreadIntoArray(out, iter, "Array spread");
					} else {
						assertSafeArrayLength(out.length + 1, "Array literal");
						out.push(await this.evalExpr(el, scope, thisVal));
					}
				}
				return out;
			}
			case "ObjectExpression": {
				const out: Record<string, unknown> = {};
				for (const prop of expr.properties) {
					if (prop.type === "SpreadElement") {
						const src = await this.evalExpr(prop.argument, scope, thisVal);
						if (src && typeof src === "object") {
							for (const [k, v] of boundedObjectEntries(src, "Object spread")) {
								if (!FORBIDDEN_PROPERTY_NAMES.has(k)) out[k] = v;
							}
						}
					} else {
						const keyVal = prop.computed
							? await this.evalExpr(prop.key, scope, thisVal)
							: (prop.key as { type: "Literal"; value: unknown }).value;
						const keyStr = safeToString(keyVal, "Object property key");
						if (FORBIDDEN_PROPERTY_NAMES.has(keyStr)) {
							throw new Error(`Forbidden object property: "${keyStr}"`);
						}
						out[keyStr] = await this.evalExpr(prop.value, scope, thisVal);
					}
				}
				return out;
			}
			case "FunctionExpression":
				return this.createClosure(expr.params, expr.body, scope, expr.async, expr.name);
			case "ArrowFunctionExpression":
				return this.createClosure(expr.params, expr.body, scope, expr.async);
			case "AwaitExpression":
				return await this.evalExpr(expr.argument, scope, thisVal);
			case "UnaryExpression": {
				if (expr.operator === "typeof") {
					if (expr.argument.type === "Identifier") {
						if (!scope.has(expr.argument.name)) return "undefined";
						return typeof scope.get(expr.argument.name);
					}
					return typeof (await this.evalExpr(expr.argument, scope, thisVal));
				}
				if (expr.operator === "delete") {
					if (expr.argument.type === "MemberExpression") {
						const obj = await this.evalExpr(expr.argument.object, scope, thisVal);
						const prop = expr.argument.computed
							? await this.evalExpr(expr.argument.property, scope, thisVal)
							: (expr.argument.property as { type: "Literal"; value: unknown }).value;
						const key = this.toSafePropertyKey(prop);
						if (typeof key === "string" && FORBIDDEN_PROPERTY_NAMES.has(key)) return false;
						if (obj && typeof obj === "object" && !this.readOnlyObjects.has(obj) && !Object.isFrozen(obj)) {
							return delete (obj as Record<PropertyKey, unknown>)[key];
						}
						return false;
					}
					return true;
				}
				const arg = await this.evalExpr(expr.argument, scope, thisVal);
				switch (expr.operator) {
					case "!":
						return !arg;
					case "-":
						return -safeToNumber(arg, "Unary minus");
					case "+":
						return safeToNumber(arg, "Unary plus");
					case "~":
						return ~safeToNumber(arg, "Bitwise NOT");
					case "void":
						return undefined;
					default:
						throw new SyntaxError(`Unsupported unary operator: ${expr.operator}`);
				}
			}
			case "UpdateExpression": {
				const delta = expr.operator === "++" ? 1 : -1;
				if (expr.argument.type === "Identifier") {
					const cur = safeToNumber(scope.get(expr.argument.name), "Update expression");
					const next = cur + delta;
					scope.set(expr.argument.name, next);
					return expr.prefix ? next : cur;
				}
				if (expr.argument.type === "MemberExpression") {
					const obj = await this.evalExpr(expr.argument.object, scope, thisVal);
					const prop = expr.argument.computed
						? await this.evalExpr(expr.argument.property, scope, thisVal)
						: (expr.argument.property as { type: "Literal"; value: unknown }).value;
					const cur = safeToNumber(this.safeGetProperty(obj, prop), "Update expression");
					const next = cur + delta;
					this.safeSetProperty(obj, prop, next);
					return expr.prefix ? next : cur;
				}
				throw new SyntaxError("Invalid update expression target");
			}
			case "LogicalExpression": {
				const left = await this.evalExpr(expr.left, scope, thisVal);
				if (expr.operator === "&&") return left ? await this.evalExpr(expr.right, scope, thisVal) : left;
				if (expr.operator === "||") return left ? left : await this.evalExpr(expr.right, scope, thisVal);
				return left !== null && left !== undefined ? left : await this.evalExpr(expr.right, scope, thisVal);
			}
			case "BinaryExpression": {
				const l = await this.evalExpr(expr.left, scope, thisVal);
				const r = await this.evalExpr(expr.right, scope, thisVal);
				return applyBinaryOp(expr.operator, l, r);
			}
			case "ConditionalExpression": {
				const test = await this.evalExpr(expr.test, scope, thisVal);
				return test
					? await this.evalExpr(expr.consequent, scope, thisVal)
					: await this.evalExpr(expr.alternate, scope, thisVal);
			}
			case "AssignmentExpression": {
				const applyOp = (cur: unknown, next: unknown): unknown => {
					switch (expr.operator) {
						case "=":
							return next;
						case "+=":
							return safeAddOperator(cur, next);
						case "-=":
							return safeToNumber(cur, "Assignment") - safeToNumber(next, "Assignment");
						case "*=":
							return safeToNumber(cur, "Assignment") * safeToNumber(next, "Assignment");
						case "/=":
							return safeToNumber(cur, "Assignment") / safeToNumber(next, "Assignment");
						case "%=":
							return safeToNumber(cur, "Assignment") % safeToNumber(next, "Assignment");
						case "**=":
							return safeToNumber(cur, "Assignment") ** safeToNumber(next, "Assignment");
						default:
							throw new SyntaxError(`Unsupported assignment operator: ${expr.operator}`);
					}
				};
				const isLogicalAssign = expr.operator === "&&=" || expr.operator === "||=" || expr.operator === "??=";
				const shouldShortCircuit = (cur: unknown): boolean => {
					if (expr.operator === "&&=") return !cur;
					if (expr.operator === "||=") return Boolean(cur);
					return cur !== null && cur !== undefined;
				};

				if (expr.left.type === "Identifier") {
					if (isLogicalAssign) {
						const cur = scope.get(expr.left.name);
						if (shouldShortCircuit(cur)) return cur;
						const next = await this.evalExpr(expr.right, scope, thisVal);
						return scope.set(expr.left.name, next);
					}
					const val =
						expr.operator === "="
							? await this.evalExpr(expr.right, scope, thisVal)
							: applyOp(scope.get(expr.left.name), await this.evalExpr(expr.right, scope, thisVal));
					return scope.set(expr.left.name, val);
				}
				if (expr.left.type === "MemberExpression") {
					const obj = await this.evalExpr(expr.left.object, scope, thisVal);
					const prop = expr.left.computed
						? await this.evalExpr(expr.left.property, scope, thisVal)
						: (expr.left.property as { type: "Literal"; value: unknown }).value;
					if (isLogicalAssign) {
						const cur = this.safeGetProperty(obj, prop);
						if (shouldShortCircuit(cur)) return cur;
						const next = await this.evalExpr(expr.right, scope, thisVal);
						return this.safeSetProperty(obj, prop, next);
					}
					const val =
						expr.operator === "="
							? await this.evalExpr(expr.right, scope, thisVal)
							: applyOp(this.safeGetProperty(obj, prop), await this.evalExpr(expr.right, scope, thisVal));
					return this.safeSetProperty(obj, prop, val);
				}
				throw new SyntaxError("Invalid assignment target");
			}
			case "MemberExpression": {
				const obj = await this.evalExpr(expr.object, scope, thisVal);
				if (expr.optional && (obj === null || obj === undefined)) {
					return undefined;
				}
				const prop = expr.computed
					? await this.evalExpr(expr.property, scope, thisVal)
					: (expr.property as { type: "Literal"; value: unknown }).value;
				return this.safeGetProperty(obj, prop);
			}
			case "CallExpression": {
				let calleeFn: unknown;
				let callThis: unknown;
				if (expr.callee.type === "MemberExpression") {
					const obj = await this.evalExpr(expr.callee.object, scope, thisVal);
					if ((expr.callee.optional || expr.optional) && (obj === null || obj === undefined)) {
						return undefined;
					}
					const prop = expr.callee.computed
						? await this.evalExpr(expr.callee.property, scope, thisVal)
						: (expr.callee.property as { type: "Literal"; value: unknown }).value;
					calleeFn = this.safeGetProperty(obj, prop);
					callThis = obj;
				} else {
					calleeFn = await this.evalExpr(expr.callee, scope, thisVal);
				}
				if (expr.optional && (calleeFn === null || calleeFn === undefined)) {
					return undefined;
				}
				if (typeof calleeFn !== "function") {
					throw new TypeError(`${expr.callee.type === "Identifier" ? expr.callee.name : "Value"} is not a function`);
				}
				const evalArgs: unknown[] = [];
				for (const a of expr.arguments) {
					if (a.type === "SpreadElement") {
						const iter = await this.evalExpr(a.argument, scope, thisVal);
						appendSpreadIntoArray(evalArgs, iter, "Call argument spread");
					} else {
						assertSafeArrayLength(evalArgs.length + 1, "Call arguments");
						evalArgs.push(await this.evalExpr(a, scope, thisVal));
					}
				}
				return this.invokeGuardedCall(calleeFn, callThis, evalArgs);
			}
			case "NewExpression": {
				const evalArgs: unknown[] = [];
				for (const a of expr.arguments) {
					if (a.type === "SpreadElement") {
						const iter = await this.evalExpr(a.argument, scope, thisVal);
						appendSpreadIntoArray(evalArgs, iter, "Constructor argument spread");
					} else {
						assertSafeArrayLength(evalArgs.length + 1, "Constructor arguments");
						evalArgs.push(await this.evalExpr(a, scope, thisVal));
					}
				}
				if (expr.callee.type === "Identifier") {
					const ctor = SAFE_CONSTRUCTORS[expr.callee.name];
					if (ctor) {
						return withExecutionTick(this.nativeTick, () => ctor(...evalArgs), this.getRemainingMs);
					}
				}
				throw new Error(
					`Constructor "${expr.callee.type === "Identifier" ? expr.callee.name : "unknown"}" is not allowed in template sandbox`,
				);
			}
			case "SequenceExpression": {
				let last: unknown;
				for (const sub of expr.expressions) {
					last = await this.evalExpr(sub, scope, thisVal);
				}
				return last;
			}
		}
	}

	// ---- Synchronous fast-path for non-async callbacks (e.g. arr.map(x => x * 2)) ----

	private bindPatternSync(pattern: Pattern, value: unknown, scope: Scope, isConst: boolean): void {
		this.enterEvalDepth();
		try {
			this.bindPatternSyncInner(pattern, value, scope, isConst);
		} finally {
			this.exitEvalDepth();
		}
	}

	private bindPatternSyncInner(pattern: Pattern, value: unknown, scope: Scope, isConst: boolean): void {
		switch (pattern.type) {
			case "Identifier":
				scope.define(pattern.name, value, isConst);
				return;
			case "AssignmentPattern": {
				const resolved = value === undefined ? this.evalExprSync(pattern.right, scope, undefined) : value;
				this.bindPatternSync(pattern.left, resolved, scope, isConst);
				return;
			}
			case "ArrayPattern": {
				const arr = Array.isArray(value) ? value : [];
				for (let i = 0; i < pattern.elements.length; i++) {
					const el = pattern.elements[i];
					if (!el) continue;
					if (el.type === "RestElement") {
						this.bindPatternSync(el.argument, arr.slice(i), scope, isConst);
						break;
					}
					this.bindPatternSync(el, arr[i], scope, isConst);
				}
				return;
			}
			case "ObjectPattern": {
				if (value === null || value === undefined) {
					throw new TypeError(`Cannot destructure properties of ${String(value)}`);
				}
				const usedKeys = new Set<string>();
				for (const prop of pattern.properties) {
					if (prop.type === "RestElement") {
						const rest: Record<string, unknown> = {};
						if (typeof value === "object") {
							for (const [k, v] of boundedObjectEntries(value, "Object rest destructuring")) {
								if (!usedKeys.has(k) && !FORBIDDEN_PROPERTY_NAMES.has(k)) rest[k] = v;
							}
						}
						this.bindPatternSync(prop.argument, rest, scope, isConst);
						break;
					}
					usedKeys.add(prop.key);
					let propVal = this.safeGetProperty(value, prop.key);
					if (propVal === undefined && prop.defaultValue) {
						propVal = this.evalExprSync(prop.defaultValue, scope, undefined);
					}
					this.bindPatternSync(prop.value, propVal, scope, isConst);
				}
				return;
			}
		}
	}

	private assignPatternSync(pattern: Pattern, value: unknown, scope: Scope): void {
		this.enterEvalDepth();
		try {
			this.assignPatternSyncInner(pattern, value, scope);
		} finally {
			this.exitEvalDepth();
		}
	}

	private assignPatternSyncInner(pattern: Pattern, value: unknown, scope: Scope): void {
		switch (pattern.type) {
			case "Identifier":
				scope.set(pattern.name, value);
				return;
			case "AssignmentPattern": {
				const resolved = value === undefined ? this.evalExprSync(pattern.right, scope, undefined) : value;
				this.assignPatternSync(pattern.left, resolved, scope);
				return;
			}
			case "ArrayPattern": {
				const arr = Array.isArray(value)
					? value
					: value && typeof (value as Iterable<unknown>)[Symbol.iterator] === "function"
						? boundedIterableToArray(value, "Array destructuring")
						: [];
				for (let i = 0; i < pattern.elements.length; i++) {
					const el = pattern.elements[i];
					if (!el) continue;
					if (el.type === "RestElement") {
						this.assignPatternSync(el.argument, arr.slice(i), scope);
						break;
					}
					this.assignPatternSync(el, arr[i], scope);
				}
				return;
			}
			case "ObjectPattern": {
				if (value === null || value === undefined) {
					throw new TypeError(`Cannot destructure properties of ${String(value)}`);
				}
				const usedKeys = new Set<string>();
				for (const prop of pattern.properties) {
					if (prop.type === "RestElement") {
						const rest: Record<string, unknown> = {};
						if (typeof value === "object") {
							for (const [k, v] of boundedObjectEntries(value, "Object rest destructuring")) {
								if (!usedKeys.has(k) && !FORBIDDEN_PROPERTY_NAMES.has(k)) rest[k] = v;
							}
						}
						this.assignPatternSync(prop.argument, rest, scope);
						break;
					}
					usedKeys.add(prop.key);
					let propVal = this.safeGetProperty(value, prop.key);
					if (propVal === undefined && prop.defaultValue) {
						propVal = this.evalExprSync(prop.defaultValue, scope, undefined);
					}
					this.assignPatternSync(prop.value, propVal, scope);
				}
				return;
			}
		}
	}

	private invokeGuardedCall(calleeFn: unknown, callThis: unknown, evalArgs: unknown[]): unknown {
		this.enterEvalDepth();
		try {
			return this.invokeGuardedCallInner(calleeFn, callThis, evalArgs);
		} finally {
			this.exitEvalDepth();
		}
	}

	private invokeGuardedCallInner(calleeFn: unknown, callThis: unknown, evalArgs: unknown[]): unknown {
		return withExecutionTick(
			this.nativeTick,
			() => {
				const rawCallee = unwrapGuardedFunction(calleeFn);
				// Intercept Function.prototype.call / apply / bind so detached/generic references
				// to guarded String.prototype or Object.assign methods cannot bypass validation.
				if (rawCallee === Function.prototype.call && typeof callThis === "function") {
					const targetThis = evalArgs[0];
					const targetArgs = evalArgs.slice(1);
					return this.invokeGuardedCall(callThis, targetThis, targetArgs);
				}
				if (rawCallee === Function.prototype.apply && typeof callThis === "function") {
					const targetThis = evalArgs[0];
					const rawArgArray = evalArgs[1];
					const targetArgs =
						rawArgArray === null || rawArgArray === undefined
							? []
							: boundedIterableToArray(rawArgArray, "Function.apply arguments");
					return this.invokeGuardedCall(callThis, targetThis, targetArgs);
				}
				if (rawCallee === Function.prototype.bind && typeof callThis === "function") {
					const targetFn = callThis as (...a: unknown[]) => unknown;
					const boundThis = evalArgs[0];
					const boundArgs = evalArgs.slice(1);
					return (...laterArgs: unknown[]) => this.invokeGuardedCall(targetFn, boundThis, [...boundArgs, ...laterArgs]);
				}

				const effectiveArgs = [...evalArgs];

				const strGuard = guardStringPrototypeCall(rawCallee, callThis, effectiveArgs, assertSafeRegex, this.nativeTick);
				if (strGuard.handled) {
					return strGuard.result;
				}

				const arrGuard = guardArrayPrototypeCall(rawCallee, callThis, effectiveArgs, this.nativeTick);
				if (arrGuard.handled) {
					return arrGuard.result;
				}

				const builtinGuard = guardBuiltinPrototypeCall(rawCallee, callThis, effectiveArgs, this.nativeTick);
				if (builtinGuard.handled) {
					return builtinGuard.result;
				}

				if (rawCallee === SAFE_ARRAY_BUILTIN.from && typeof effectiveArgs[1] === "function") {
					const origMapFn = effectiveArgs[1] as (...a: unknown[]) => unknown;
					const tick = this.nativeTick;
					effectiveArgs[1] = function (this: unknown, ...cbArgs: unknown[]): unknown {
						tick();
						return origMapFn.apply(this, cbArgs);
					};
				}

				if (rawCallee === SAFE_OBJECT_BUILTIN.assign && effectiveArgs.length > 0) {
					const target = effectiveArgs[0];
					if (target && typeof target === "object" && this.readOnlyObjects.has(target)) {
						throw sanitizeSandboxError(new TypeError("Cannot assign to read-only object"));
					}
				}

				const callResult = (rawCallee as (...a: unknown[]) => unknown).apply(callThis, effectiveArgs);
				return callResult instanceof Promise ? disarmSandboxPromise(callResult) : callResult;
			},
			this.getRemainingMs,
		);
	}

	private evalBlockSync(stmts: Stmt[], scope: Scope, thisVal: unknown): Signal | undefined {
		for (const stmt of stmts) {
			if (stmt.type === "FunctionDeclaration") {
				scope.define(stmt.name, this.createClosure(stmt.params, stmt.body, scope, stmt.async), false);
			}
		}
		for (const stmt of stmts) {
			const sig = this.evalStmtSync(stmt, scope, thisVal);
			if (sig) return sig;
		}
		return undefined;
	}

	private evalStmtSync(stmt: Stmt, scope: Scope, thisVal: unknown): Signal | undefined {
		this.enterEvalDepth();
		try {
			return this.evalStmtSyncInner(stmt, scope, thisVal);
		} finally {
			this.exitEvalDepth();
		}
	}

	private evalStmtSyncInner(stmt: Stmt, scope: Scope, thisVal: unknown): Signal | undefined {
		this.tick();
		switch (stmt.type) {
			case "EmptyStatement":
			case "FunctionDeclaration":
				return undefined;
			case "BlockStatement":
				return this.evalBlockSync(stmt.body, new Scope(scope), thisVal);
			case "ExpressionStatement":
				this.evalExprSync(stmt.expression, scope, thisVal);
				return undefined;
			case "VariableDeclaration": {
				for (const decl of stmt.declarations) {
					const val = decl.init ? this.evalExprSync(decl.init, scope, thisVal) : undefined;
					this.bindPatternSync(decl.id, val, scope, stmt.kind === "const");
				}
				return undefined;
			}
			case "IfStatement":
				return this.evalExprSync(stmt.test, scope, thisVal)
					? this.evalStmtSync(stmt.consequent, scope, thisVal)
					: stmt.alternate
						? this.evalStmtSync(stmt.alternate, scope, thisVal)
						: undefined;
			case "WhileStatement": {
				while (this.evalExprSync(stmt.test, scope, thisVal)) {
					this.tick();
					const sig = this.evalStmtSync(stmt.body, scope, thisVal);
					if (sig?.kind === "break") break;
					if (sig?.kind === "return") return sig;
				}
				return undefined;
			}
			case "DoWhileStatement": {
				do {
					this.tick();
					const sig = this.evalStmtSync(stmt.body, scope, thisVal);
					if (sig?.kind === "break") break;
					if (sig?.kind === "return") return sig;
				} while (this.evalExprSync(stmt.test, scope, thisVal));
				return undefined;
			}
			case "ForStatement": {
				const loopScope = new Scope(scope);
				if (stmt.init) {
					if ("type" in stmt.init && stmt.init.type === "VariableDeclaration") {
						this.evalStmtSync(stmt.init, loopScope, thisVal);
					} else {
						this.evalExprSync(stmt.init as Expr, loopScope, thisVal);
					}
				}
				while (!stmt.test || this.evalExprSync(stmt.test, loopScope, thisVal)) {
					this.tick();
					const sig = this.evalStmtSync(stmt.body, new Scope(loopScope), thisVal);
					if (sig?.kind === "break") break;
					if (sig?.kind === "return") return sig;
					if (stmt.update) this.evalExprSync(stmt.update, loopScope, thisVal);
				}
				return undefined;
			}
			case "ForOfStatement": {
				const iterable = this.evalExprSync(stmt.right, scope, thisVal) as Iterable<unknown>;
				if (iterable && typeof iterable[Symbol.iterator] === "function") {
					for (const item of iterable) {
						this.tick();
						const iterScope = new Scope(scope);
						if (stmt.kind === null) {
							this.assignPatternSync(stmt.left, item, scope);
						} else {
							this.bindPatternSync(stmt.left, item, iterScope, stmt.kind === "const");
						}
						const sig = this.evalStmtSync(stmt.body, iterScope, thisVal);
						if (sig?.kind === "break") break;
						if (sig?.kind === "return") return sig;
					}
				}
				return undefined;
			}
			case "ForInStatement": {
				const obj = this.evalExprSync(stmt.right, scope, thisVal);
				if (obj && typeof obj === "object") {
					for (const key of boundedObjectKeys(obj, "for..in")) {
						if (FORBIDDEN_PROPERTY_NAMES.has(key)) continue;
						this.tick();
						const iterScope = new Scope(scope);
						if (stmt.kind === null) {
							this.assignPatternSync(stmt.left, key, scope);
						} else {
							this.bindPatternSync(stmt.left, key, iterScope, stmt.kind === "const");
						}
						const sig = this.evalStmtSync(stmt.body, iterScope, thisVal);
						if (sig?.kind === "break") break;
						if (sig?.kind === "return") return sig;
					}
				}
				return undefined;
			}
			case "ReturnStatement":
				return { kind: "return", value: stmt.argument ? this.evalExprSync(stmt.argument, scope, thisVal) : undefined };
			case "BreakStatement":
				return { kind: "break" };
			case "ContinueStatement":
				return { kind: "continue" };
			case "ThrowStatement":
				throw this.evalExprSync(stmt.argument, scope, thisVal);
			case "TryStatement": {
				let result: Signal | undefined;
				let caughtError: unknown;
				let hasThrown = false;
				try {
					result = this.evalStmtSync(stmt.block, scope, thisVal);
				} catch (err) {
					if (stmt.handler) {
						const catchScope = new Scope(scope);
						try {
							if (stmt.handler.param) {
								const safeErr = err instanceof Error ? sanitizeSandboxError(err) : err;
								this.bindPatternSync(stmt.handler.param, safeErr, catchScope, false);
							}
							result = this.evalStmtSync(stmt.handler.body, catchScope, thisVal);
						} catch (handlerErr) {
							caughtError = handlerErr;
							hasThrown = true;
						}
					} else {
						caughtError = err;
						hasThrown = true;
					}
				}
				if (stmt.finalizer) {
					const finResult = this.evalStmtSync(stmt.finalizer, scope, thisVal);
					if (finResult) return finResult;
				}
				if (hasThrown) throw caughtError;
				return result;
			}
			case "SwitchStatement": {
				const disc = this.evalExprSync(stmt.discriminant, scope, thisVal);
				const swScope = new Scope(scope);
				let matched = false;
				let defaultIdx = -1;
				for (let i = 0; i < stmt.cases.length; i++) {
					const c = stmt.cases[i];
					if (!c.test) {
						defaultIdx = i;
						if (!matched) continue;
					}
					if (!matched && c.test && this.evalExprSync(c.test, swScope, thisVal) === disc) matched = true;
					if (matched) {
						for (const s of c.consequent) {
							const sig = this.evalStmtSync(s, swScope, thisVal);
							if (sig?.kind === "break") return undefined;
							if (sig) return sig;
						}
					}
				}
				if (!matched && defaultIdx >= 0) {
					for (let i = defaultIdx; i < stmt.cases.length; i++) {
						for (const s of stmt.cases[i].consequent) {
							const sig = this.evalStmtSync(s, swScope, thisVal);
							if (sig?.kind === "break") return undefined;
							if (sig) return sig;
						}
					}
				}
				return undefined;
			}
		}
	}

	private evalExprSync(expr: Expr, scope: Scope, thisVal: unknown): unknown {
		this.enterEvalDepth();
		try {
			return this.evalExprSyncInner(expr, scope, thisVal);
		} finally {
			this.exitEvalDepth();
		}
	}

	private evalExprSyncInner(expr: Expr, scope: Scope, thisVal: unknown): unknown {
		this.tick();
		switch (expr.type) {
			case "Literal":
				return expr.value;
			case "RegexLiteral":
				return createSandboxRegExp(expr.pattern, expr.flags);
			case "Identifier":
				return scope.get(expr.name);
			case "ThisExpression":
				return thisVal;
			case "TemplateLiteral": {
				let out = expr.quasis[0] ?? "";
				assertSafeStringLength(out.length, "Template literal");
				for (let i = 0; i < expr.expressions.length; i++) {
					out = appendTemplatePart(
						out,
						this.evalExprSync(expr.expressions[i], scope, thisVal),
						expr.quasis[i + 1] ?? "",
					);
				}
				return out;
			}
			case "ArrayExpression": {
				const out: unknown[] = [];
				for (const el of expr.elements) {
					if (el === null) {
						assertSafeArrayLength(out.length + 1, "Array literal");
						out.push(undefined);
					} else if (el.type === "SpreadElement") {
						appendSpreadIntoArray(out, this.evalExprSync(el.argument, scope, thisVal), "Array spread");
					} else {
						assertSafeArrayLength(out.length + 1, "Array literal");
						out.push(this.evalExprSync(el, scope, thisVal));
					}
				}
				return out;
			}
			case "ObjectExpression": {
				const out: Record<string, unknown> = {};
				for (const prop of expr.properties) {
					if (prop.type === "SpreadElement") {
						const src = this.evalExprSync(prop.argument, scope, thisVal);
						if (src && typeof src === "object") {
							for (const [k, v] of boundedObjectEntries(src, "Object spread")) {
								if (!FORBIDDEN_PROPERTY_NAMES.has(k)) out[k] = v;
							}
						}
					} else {
						const keyVal = prop.computed
							? this.evalExprSync(prop.key, scope, thisVal)
							: (prop.key as { type: "Literal"; value: unknown }).value;
						const keyStr = safeToString(keyVal, "Object property key");
						if (FORBIDDEN_PROPERTY_NAMES.has(keyStr)) throw new Error(`Forbidden object property: "${keyStr}"`);
						out[keyStr] = this.evalExprSync(prop.value, scope, thisVal);
					}
				}
				return out;
			}
			case "FunctionExpression":
				return this.createClosure(expr.params, expr.body, scope, expr.async, expr.name);
			case "ArrowFunctionExpression":
				return this.createClosure(expr.params, expr.body, scope, expr.async);
			case "AwaitExpression":
				throw new SyntaxError("await is only valid in async functions");
			case "UnaryExpression": {
				if (expr.operator === "typeof") {
					if (expr.argument.type === "Identifier") {
						return scope.has(expr.argument.name) ? typeof scope.get(expr.argument.name) : "undefined";
					}
					return typeof this.evalExprSync(expr.argument, scope, thisVal);
				}
				if (expr.operator === "delete") {
					if (expr.argument.type === "MemberExpression") {
						const obj = this.evalExprSync(expr.argument.object, scope, thisVal);
						const prop = expr.argument.computed
							? this.evalExprSync(expr.argument.property, scope, thisVal)
							: (expr.argument.property as { type: "Literal"; value: unknown }).value;
						const key = this.toSafePropertyKey(prop);
						if (typeof key === "string" && FORBIDDEN_PROPERTY_NAMES.has(key)) return false;
						if (obj && typeof obj === "object" && !this.readOnlyObjects.has(obj) && !Object.isFrozen(obj)) {
							return delete (obj as Record<PropertyKey, unknown>)[key];
						}
						return false;
					}
					return true;
				}
				const arg = this.evalExprSync(expr.argument, scope, thisVal);
				if (expr.operator === "!") return !arg;
				if (expr.operator === "-") return -safeToNumber(arg, "Unary minus");
				if (expr.operator === "+") return safeToNumber(arg, "Unary plus");
				if (expr.operator === "~") return ~safeToNumber(arg, "Bitwise NOT");
				if (expr.operator === "void") return undefined;
				throw new SyntaxError(`Unsupported unary operator: ${expr.operator}`);
			}
			case "UpdateExpression": {
				const delta = expr.operator === "++" ? 1 : -1;
				if (expr.argument.type === "Identifier") {
					const cur = safeToNumber(scope.get(expr.argument.name), "Update expression");
					const next = cur + delta;
					scope.set(expr.argument.name, next);
					return expr.prefix ? next : cur;
				}
				if (expr.argument.type === "MemberExpression") {
					const obj = this.evalExprSync(expr.argument.object, scope, thisVal);
					const prop = expr.argument.computed
						? this.evalExprSync(expr.argument.property, scope, thisVal)
						: (expr.argument.property as { type: "Literal"; value: unknown }).value;
					const cur = safeToNumber(this.safeGetProperty(obj, prop), "Update expression");
					const next = cur + delta;
					this.safeSetProperty(obj, prop, next);
					return expr.prefix ? next : cur;
				}
				throw new SyntaxError("Invalid update expression target");
			}
			case "LogicalExpression": {
				const left = this.evalExprSync(expr.left, scope, thisVal);
				if (expr.operator === "&&") return left ? this.evalExprSync(expr.right, scope, thisVal) : left;
				if (expr.operator === "||") return left ? left : this.evalExprSync(expr.right, scope, thisVal);
				return left !== null && left !== undefined ? left : this.evalExprSync(expr.right, scope, thisVal);
			}
			case "BinaryExpression":
				return applyBinaryOp(
					expr.operator,
					this.evalExprSync(expr.left, scope, thisVal),
					this.evalExprSync(expr.right, scope, thisVal),
				);
			case "ConditionalExpression":
				return this.evalExprSync(expr.test, scope, thisVal)
					? this.evalExprSync(expr.consequent, scope, thisVal)
					: this.evalExprSync(expr.alternate, scope, thisVal);
			case "AssignmentExpression": {
				const combine = (cur: unknown, rVal: unknown) => {
					if (expr.operator === "=") return rVal;
					if (expr.operator === "+=") return safeAddOperator(cur, rVal);
					if (expr.operator === "-=") return safeToNumber(cur, "Assignment") - safeToNumber(rVal, "Assignment");
					if (expr.operator === "*=") return safeToNumber(cur, "Assignment") * safeToNumber(rVal, "Assignment");
					if (expr.operator === "/=") return safeToNumber(cur, "Assignment") / safeToNumber(rVal, "Assignment");
					if (expr.operator === "%=") return safeToNumber(cur, "Assignment") % safeToNumber(rVal, "Assignment");
					if (expr.operator === "**=") return safeToNumber(cur, "Assignment") ** safeToNumber(rVal, "Assignment");
					throw new SyntaxError(`Unsupported assignment operator: ${expr.operator}`);
				};
				const isLogicalAssign = expr.operator === "&&=" || expr.operator === "||=" || expr.operator === "??=";
				const shouldShortCircuit = (cur: unknown): boolean => {
					if (expr.operator === "&&=") return !cur;
					if (expr.operator === "||=") return Boolean(cur);
					return cur !== null && cur !== undefined;
				};
				if (expr.left.type === "Identifier") {
					if (isLogicalAssign) {
						const cur = scope.get(expr.left.name);
						if (shouldShortCircuit(cur)) return cur;
						const next = this.evalExprSync(expr.right, scope, thisVal);
						return scope.set(expr.left.name, next);
					}
					const val =
						expr.operator === "="
							? this.evalExprSync(expr.right, scope, thisVal)
							: combine(scope.get(expr.left.name), this.evalExprSync(expr.right, scope, thisVal));
					return scope.set(expr.left.name, val);
				}
				if (expr.left.type === "MemberExpression") {
					const obj = this.evalExprSync(expr.left.object, scope, thisVal);
					const prop = expr.left.computed
						? this.evalExprSync(expr.left.property, scope, thisVal)
						: (expr.left.property as { type: "Literal"; value: unknown }).value;
					if (isLogicalAssign) {
						const cur = this.safeGetProperty(obj, prop);
						if (shouldShortCircuit(cur)) return cur;
						const next = this.evalExprSync(expr.right, scope, thisVal);
						return this.safeSetProperty(obj, prop, next);
					}
					const val =
						expr.operator === "="
							? this.evalExprSync(expr.right, scope, thisVal)
							: combine(this.safeGetProperty(obj, prop), this.evalExprSync(expr.right, scope, thisVal));
					return this.safeSetProperty(obj, prop, val);
				}
				throw new SyntaxError("Invalid assignment target");
			}
			case "MemberExpression": {
				const obj = this.evalExprSync(expr.object, scope, thisVal);
				if (expr.optional && (obj === null || obj === undefined)) return undefined;
				const prop = expr.computed
					? this.evalExprSync(expr.property, scope, thisVal)
					: (expr.property as { type: "Literal"; value: unknown }).value;
				return this.safeGetProperty(obj, prop);
			}
			case "CallExpression": {
				let calleeFn: unknown;
				let callThis: unknown;
				if (expr.callee.type === "MemberExpression") {
					const obj = this.evalExprSync(expr.callee.object, scope, thisVal);
					if ((expr.callee.optional || expr.optional) && (obj === null || obj === undefined)) return undefined;
					const prop = expr.callee.computed
						? this.evalExprSync(expr.callee.property, scope, thisVal)
						: (expr.callee.property as { type: "Literal"; value: unknown }).value;
					calleeFn = this.safeGetProperty(obj, prop);
					callThis = obj;
				} else {
					calleeFn = this.evalExprSync(expr.callee, scope, thisVal);
				}
				if (expr.optional && (calleeFn === null || calleeFn === undefined)) return undefined;
				if (typeof calleeFn !== "function") throw new TypeError("Value is not a function");
				const evalArgs: unknown[] = [];
				for (const a of expr.arguments) {
					if (a.type === "SpreadElement") {
						appendSpreadIntoArray(evalArgs, this.evalExprSync(a.argument, scope, thisVal), "Call argument spread");
					} else {
						assertSafeArrayLength(evalArgs.length + 1, "Call arguments");
						evalArgs.push(this.evalExprSync(a, scope, thisVal));
					}
				}
				return this.invokeGuardedCall(calleeFn, callThis, evalArgs);
			}
			case "NewExpression": {
				const evalArgs: unknown[] = [];
				for (const a of expr.arguments) {
					if (a.type === "SpreadElement") {
						appendSpreadIntoArray(
							evalArgs,
							this.evalExprSync(a.argument, scope, thisVal),
							"Constructor argument spread",
						);
					} else {
						assertSafeArrayLength(evalArgs.length + 1, "Constructor arguments");
						evalArgs.push(this.evalExprSync(a, scope, thisVal));
					}
				}
				if (expr.callee.type === "Identifier" && SAFE_CONSTRUCTORS[expr.callee.name]) {
					const ctor = SAFE_CONSTRUCTORS[expr.callee.name];
					return withExecutionTick(this.nativeTick, () => ctor(...evalArgs), this.getRemainingMs);
				}
				throw new Error("Constructor is not allowed in template sandbox");
			}
			case "SequenceExpression": {
				let last: unknown;
				for (const sub of expr.expressions) last = this.evalExprSync(sub, scope, thisVal);
				return last;
			}
		}
	}
}

function applyBinaryOp(operator: string, l: unknown, r: unknown): unknown {
	switch (operator) {
		case "+":
			return safeAddOperator(l, r);
		case "-":
			return safeToNumber(l, "Subtraction") - safeToNumber(r, "Subtraction");
		case "*":
			return safeToNumber(l, "Multiplication") * safeToNumber(r, "Multiplication");
		case "/":
			return safeToNumber(l, "Division") / safeToNumber(r, "Division");
		case "%":
			return safeToNumber(l, "Modulo") % safeToNumber(r, "Modulo");
		case "**":
			return safeToNumber(l, "Exponentiation") ** safeToNumber(r, "Exponentiation");
		case "==":
			return safeLooseEquals(l, r);
		case "!=":
			return !safeLooseEquals(l, r);
		case "===":
			return l === r;
		case "!==":
			return l !== r;
		case "<":
			return (
				(safeCoerceArrayOperand(l, "Relational comparison") as any) <
				(safeCoerceArrayOperand(r, "Relational comparison") as any)
			);
		case "<=":
			return (
				(safeCoerceArrayOperand(l, "Relational comparison") as any) <=
				(safeCoerceArrayOperand(r, "Relational comparison") as any)
			);
		case ">":
			return (
				(safeCoerceArrayOperand(l, "Relational comparison") as any) >
				(safeCoerceArrayOperand(r, "Relational comparison") as any)
			);
		case ">=":
			return (
				(safeCoerceArrayOperand(l, "Relational comparison") as any) >=
				(safeCoerceArrayOperand(r, "Relational comparison") as any)
			);
		case "&":
			return safeToNumber(l, "Bitwise AND") & safeToNumber(r, "Bitwise AND");
		case "|":
			return safeToNumber(l, "Bitwise OR") | safeToNumber(r, "Bitwise OR");
		case "^":
			return safeToNumber(l, "Bitwise XOR") ^ safeToNumber(r, "Bitwise XOR");
		case "<<":
			return safeToNumber(l, "Left shift") << safeToNumber(r, "Left shift");
		case ">>":
			return safeToNumber(l, "Right shift") >> safeToNumber(r, "Right shift");
		case ">>>":
			return safeToNumber(l, "Unsigned right shift") >>> safeToNumber(r, "Unsigned right shift");
		case "in": {
			const key = typeof l === "symbol" ? l : safeToString(l, "in operator key");
			if (typeof key === "string" && FORBIDDEN_PROPERTY_NAMES.has(key)) return false;
			return r !== null && typeof r === "object" && key in (r as object);
		}
		case "instanceof": {
			if (r !== null && (typeof r === "function" || typeof r === "object")) {
				const checker = SAFE_INSTANCEOF_CHECKERS.get(r as object);
				if (checker) return checker(l);
			}
			return false;
		}
		default:
			throw new SyntaxError(`Unsupported binary operator: ${operator}`);
	}
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
	disarmSandboxPromise(promise);
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		return await Promise.race([
			promise,
			new Promise<never>((_resolve, reject) => {
				timer = setTimeout(() => {
					reject(new Error(`EJS template execution timed out after ${timeoutMs}ms`));
				}, timeoutMs);
			}),
		]);
	} finally {
		if (timer !== undefined) clearTimeout(timer);
	}
}

const SHARED_BUILTIN_SCOPE = new Scope(null, Object.freeze(createSafeBuiltins()), true);

const MAX_AST_CACHE_SIZE = 512;
const PROGRAM_AST_CACHE = new Map<string, Stmt[]>();
const EXPRESSION_AST_CACHE = new Map<string, Expr>();

function parseProgramCached(code: string): Stmt[] {
	const cached = PROGRAM_AST_CACHE.get(code);
	if (cached !== undefined) {
		PROGRAM_AST_CACHE.delete(code);
		PROGRAM_AST_CACHE.set(code, cached);
		return cached;
	}
	const tokens = tokenize(code);
	const ast = new Parser(tokens).parseProgram();
	if (PROGRAM_AST_CACHE.size >= MAX_AST_CACHE_SIZE) {
		const oldestKey = PROGRAM_AST_CACHE.keys().next().value;
		if (oldestKey !== undefined) {
			PROGRAM_AST_CACHE.delete(oldestKey);
		}
	}
	PROGRAM_AST_CACHE.set(code, ast);
	return ast;
}

function parseExpressionCached(expression: string): Expr {
	const cached = EXPRESSION_AST_CACHE.get(expression);
	if (cached !== undefined) {
		EXPRESSION_AST_CACHE.delete(expression);
		EXPRESSION_AST_CACHE.set(expression, cached);
		return cached;
	}
	const tokens = tokenize(expression);
	const ast = new Parser(tokens).parseSingleExpression();
	if (EXPRESSION_AST_CACHE.size >= MAX_AST_CACHE_SIZE) {
		const oldestKey = EXPRESSION_AST_CACHE.keys().next().value;
		if (oldestKey !== undefined) {
			EXPRESSION_AST_CACHE.delete(oldestKey);
		}
	}
	EXPRESSION_AST_CACHE.set(expression, ast);
	return ast;
}

/**
 * Reusable read-only base scope wrapping shared safe builtins + caller-provided environment bindings.
 * Each evaluation creates a lightweight child scope so per-template `let`/`const`/`__out` and overlay
 * bindings remain isolated without rebuilding builtins or base environment objects.
 */
export interface PreparedSafeScope {
	readonly scope: Scope;
}

export function createPreparedSafeScope(env: Record<string, unknown>): PreparedSafeScope {
	return { scope: new Scope(SHARED_BUILTIN_SCOPE, env, true) };
}

/**
 * Evaluates a JavaScript program body (array of statements) inside the pure-TS isolated interpreter
 * and returns the value of its top-level `return` statement (or `undefined`).
 */
export async function evaluateSafeProgram<T = unknown>(
	code: string,
	env: Record<string, unknown> | PreparedSafeScope,
	options: SafeInterpreterOptions & { callOverlay?: Record<string, unknown> } = {},
): Promise<T> {
	const budget = options.budget ?? createExecutionBudget(options);
	const remainingMs = Math.max(1, budget.deadlineMs - Date.now());
	const ast = withExecutionTick(
		() => tickExecutionBudget(budget, true),
		() => parseProgramCached(code),
		() => budget.deadlineMs - Date.now(),
	);
	const rootScope =
		"scope" in env && env.scope instanceof Scope
			? new Scope(env.scope, options.callOverlay)
			: new Scope(SHARED_BUILTIN_SCOPE, env as Record<string, unknown>);
	const evaluator = new Evaluator({ ...options, budget });

	const run = async (): Promise<T> => {
		const sig = await evaluator.evalBlock(ast, rootScope, undefined);
		return (sig?.kind === "return" ? sig.value : undefined) as T;
	};

	return withTimeout(run(), remainingMs);
}

/**
 * Evaluates a single JavaScript expression inside the pure-TS isolated interpreter.
 */
export async function evaluateSafeExpression<T = unknown>(
	expression: string,
	env: Record<string, unknown> | PreparedSafeScope,
	options: SafeInterpreterOptions & { callOverlay?: Record<string, unknown> } = {},
): Promise<T> {
	const budget = options.budget ?? createExecutionBudget(options);
	const remainingMs = Math.max(1, budget.deadlineMs - Date.now());
	const ast = withExecutionTick(
		() => tickExecutionBudget(budget, true),
		() => parseExpressionCached(expression),
		() => budget.deadlineMs - Date.now(),
	);
	const rootScope =
		"scope" in env && env.scope instanceof Scope
			? new Scope(env.scope, options.callOverlay)
			: new Scope(SHARED_BUILTIN_SCOPE, env as Record<string, unknown>);
	const evaluator = new Evaluator({ ...options, budget });

	return withTimeout(evaluator.evalExpr(ast, rootScope, undefined) as Promise<T>, remainingMs);
}
