/**
 * CBS `{{#when}}` condition parser and evaluator.
 *
 * Handles:
 * - Quoted literal operands (`"..."` / `'...'`) that preserve internal whitespace
 *   and prevent keyword/operator misinterpretation (`"and"`, `"or"`, `"not"`, `"keep"`)
 * - Chained `and` / `or` boolean combiners (`and` binds tighter than `or`) with short-circuiting
 * - Unary `not` (including chained `not::not::...`) and `keep` whitespace preservation
 * - 2-part and 4-part `var` / `tvar` / `tempvar` clauses and `vis`/`visnot`/`tis`/`tisnot`
 * - Fail-safe `false` evaluation on unknown/invalid operators and malformed clauses
 */

export interface WhenToken {
	value: string;
	quoted: boolean;
}

export interface WhenEvalHooks {
	evalSegment: (segment: string) => string;
	splitTopLevelArgs: (body: string) => string[];
	isTruthy: (value: string) => boolean;
	toNumber: (value: string) => number;
	getVariable: (name: string) => string;
	getTempVariable: (name: string) => string;
}

export interface WhenEvalResult {
	passed: boolean;
	keepWhitespace: boolean;
}

export const WHEN_COMPARISON_OPS: ReadonlySet<string> = new Set([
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

function isKeyword(tok: WhenToken | undefined, kw: string): boolean {
	return tok !== undefined && !tok.quoted && tok.value.toLowerCase() === kw;
}

function isComparisonOp(tok: WhenToken | undefined): boolean {
	return tok !== undefined && !tok.quoted && WHEN_COMPARISON_OPS.has(tok.value.toLowerCase());
}

function isBooleanCombiner(tok: WhenToken | undefined): boolean {
	if (!tok || tok.quoted) return false;
	const lower = tok.value.toLowerCase();
	return lower === "and" || lower === "or";
}

function isVarHead(tok: WhenToken | undefined): boolean {
	if (!tok || tok.quoted) return false;
	const lower = tok.value.toLowerCase();
	return lower === "var" || lower === "tvar" || lower === "tempvar";
}

function tokenizeWhenPart(rawPart: string, evalSegment: (s: string) => string): WhenToken {
	const rawTrimmed = rawPart.trim();
	if (
		rawTrimmed.length >= 2 &&
		((rawTrimmed.startsWith('"') && rawTrimmed.endsWith('"')) ||
			(rawTrimmed.startsWith("'") && rawTrimmed.endsWith("'")))
	) {
		const inner = rawTrimmed.slice(1, -1);
		return { value: evalSegment(inner), quoted: true };
	}
	return { value: evalSegment(rawPart).trim(), quoted: false };
}

/**
 * Extracts leading `keep` modifiers (including `not::keep::...` and `not::not::keep::...`)
 * only when `keep` is genuinely used as a whitespace-preservation modifier rather than as
 * a literal operand or LHS of a binary comparison.
 */
function extractKeepModifier(tokens: WhenToken[]): { tokens: WhenToken[]; keepWhitespace: boolean } {
	let keepWhitespace = false;
	let start = 0;

	// Strip leading `keep` tokens when followed by a real expression (not comparison op, not combiner, not end)
	while (
		tokens.length - start >= 2 &&
		isKeyword(tokens[start], "keep") &&
		!(tokens.length - start >= 3 && isComparisonOp(tokens[start + 1])) &&
		!isBooleanCombiner(tokens[start + 1])
	) {
		keepWhitespace = true;
		start++;
	}

	let remaining = start > 0 ? tokens.slice(start) : tokens;

	// Support `not::keep::...` and `not::not::keep::...`
	let notCount = 0;
	while (
		notCount < remaining.length &&
		isKeyword(remaining[notCount], "not") &&
		notCount + 1 < remaining.length &&
		!(notCount + 2 < remaining.length && isComparisonOp(remaining[notCount + 1])) &&
		!isBooleanCombiner(remaining[notCount + 1])
	) {
		notCount++;
	}

	if (notCount > 0 && notCount < remaining.length && isKeyword(remaining[notCount], "keep")) {
		const afterKeep = notCount + 1;
		if (
			afterKeep < remaining.length &&
			!(afterKeep + 1 < remaining.length && isComparisonOp(remaining[afterKeep])) &&
			!isBooleanCombiner(remaining[afterKeep])
		) {
			keepWhitespace = true;
			remaining = [...remaining.slice(0, notCount), ...remaining.slice(afterKeep)];
		}
	}

	return { tokens: remaining, keepWhitespace };
}

interface ParsedClause {
	tokens: WhenToken[];
	invalid: boolean;
}

interface ParsedWhenExpression {
	clauses: ParsedClause[];
	operators: Array<"and" | "or">;
	keepWhitespace: boolean;
	invalid: boolean;
}

function parseWhenExpression(tokens: WhenToken[]): ParsedWhenExpression {
	const clauses: ParsedClause[] = [];
	const operators: Array<"and" | "or"> = [];
	let keepWhitespace = false;
	let i = 0;

	while (i < tokens.length) {
		const clauseTokens: WhenToken[] = [];

		// Reject leading or consecutive boolean combiners (`and`/`or`)
		if (isBooleanCombiner(tokens[i])) {
			return { clauses: [], operators: [], keepWhitespace, invalid: true };
		}

		// Consume leading unary modifiers (`not`, `keep`) unless LHS of a comparison or standalone before combiner/end
		while (i < tokens.length) {
			const isNot = isKeyword(tokens[i], "not");
			const isKeep = isKeyword(tokens[i], "keep");
			if (
				(isNot || isKeep) &&
				i + 1 < tokens.length &&
				!(i + 2 < tokens.length && isComparisonOp(tokens[i + 1])) &&
				!isBooleanCombiner(tokens[i + 1])
			) {
				if (isKeep) {
					keepWhitespace = true;
				} else {
					clauseTokens.push(tokens[i]);
				}
				i++;
			} else {
				break;
			}
		}

		if (i >= tokens.length) {
			clauses.push({ tokens: clauseTokens, invalid: true });
			break;
		}

		if (isBooleanCombiner(tokens[i])) {
			return { clauses: [], operators: [], keepWhitespace, invalid: true };
		}

		// Consume one atomic clause body
		let clauseInvalid = false;
		if (isVarHead(tokens[i]) && i + 1 < tokens.length) {
			if (i + 3 < tokens.length && isComparisonOp(tokens[i + 2])) {
				clauseTokens.push(tokens[i], tokens[i + 1], tokens[i + 2], tokens[i + 3]);
				i += 4;
			} else if (i + 2 < tokens.length && !isBooleanCombiner(tokens[i + 2])) {
				// Invalid operator or missing RHS after `var::name`
				clauseInvalid = true;
				while (i < tokens.length && !isBooleanCombiner(tokens[i])) {
					clauseTokens.push(tokens[i++]);
				}
			} else {
				clauseTokens.push(tokens[i], tokens[i + 1]);
				i += 2;
			}
		} else if (i + 2 < tokens.length && isComparisonOp(tokens[i + 1])) {
			clauseTokens.push(tokens[i], tokens[i + 1], tokens[i + 2]);
			i += 3;
		} else if (i + 1 < tokens.length && !isBooleanCombiner(tokens[i + 1])) {
			// Unexpected extra tokens / invalid operator in clause (e.g. `a::bogus::b` or `a::is`)
			clauseInvalid = true;
			while (i < tokens.length && !isBooleanCombiner(tokens[i])) {
				clauseTokens.push(tokens[i++]);
			}
		} else {
			clauseTokens.push(tokens[i]);
			i += 1;
		}

		clauses.push({ tokens: clauseTokens, invalid: clauseInvalid });

		if (i < tokens.length) {
			if (isBooleanCombiner(tokens[i])) {
				const op = tokens[i].value.toLowerCase() as "and" | "or";
				i++;
				if (i >= tokens.length) {
					// Trailing `and` / `or` with no RHS fails safely
					return { clauses: [], operators: [], keepWhitespace, invalid: true };
				}
				operators.push(op);
			} else {
				// Trailing unparsed tokens after a valid clause
				clauses[clauses.length - 1].invalid = true;
				while (i < tokens.length && !isBooleanCombiner(tokens[i])) {
					i++;
				}
				if (i < tokens.length && isBooleanCombiner(tokens[i])) {
					const op = tokens[i].value.toLowerCase() as "and" | "or";
					i++;
					if (i >= tokens.length) {
						return { clauses: [], operators: [], keepWhitespace, invalid: true };
					}
					operators.push(op);
				}
			}
		}
	}

	return { clauses, operators, keepWhitespace, invalid: false };
}

function evalWhenComparison(left: string, opRaw: string, right: string, hooks: WhenEvalHooks): boolean {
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
			return hooks.toNumber(left) > hooks.toNumber(right);
		case "<":
			return hooks.toNumber(left) < hooks.toNumber(right);
		case ">=":
			return hooks.toNumber(left) >= hooks.toNumber(right);
		case "<=":
			return hooks.toNumber(left) <= hooks.toNumber(right);
		case "vis":
			return hooks.getVariable(left) === right;
		case "visnot":
			return hooks.getVariable(left) !== right;
		case "tis":
			return hooks.getTempVariable(left) === right;
		case "tisnot":
			return hooks.getTempVariable(left) !== right;
		default:
			// Fail safely on invalid/unknown comparison operators
			return false;
	}
}

function evalWhenClause(clause: ParsedClause, hooks: WhenEvalHooks): boolean {
	if (clause.invalid || clause.tokens.length === 0) return false;
	let offset = 0;
	let negated = false;
	while (
		clause.tokens.length - offset >= 2 &&
		isKeyword(clause.tokens[offset], "not") &&
		!(clause.tokens.length - offset === 3 && isComparisonOp(clause.tokens[offset + 1]))
	) {
		negated = !negated;
		offset++;
	}

	const len = clause.tokens.length - offset;
	const t0 = clause.tokens[offset];
	const t1 = clause.tokens[offset + 1];
	const t2 = clause.tokens[offset + 2];
	const t3 = clause.tokens[offset + 3];

	let result = false;
	if (len === 3 && isComparisonOp(t1)) {
		result = evalWhenComparison(t0.value, t1.value, t2.value, hooks);
	} else if (isKeyword(t0, "var") && (len === 2 || len === 4)) {
		const varValue = hooks.getVariable(t1.value);
		if (len === 2) {
			result = hooks.isTruthy(varValue);
		} else if (isComparisonOp(t2)) {
			result = evalWhenComparison(varValue, t2.value, t3.value, hooks);
		}
	} else if ((isKeyword(t0, "tvar") || isKeyword(t0, "tempvar")) && (len === 2 || len === 4)) {
		const tempValue = hooks.getTempVariable(t1.value);
		if (len === 2) {
			result = hooks.isTruthy(tempValue);
		} else if (isComparisonOp(t2)) {
			result = evalWhenComparison(tempValue, t2.value, t3.value, hooks);
		}
	} else if (len === 1) {
		result = hooks.isTruthy(t0.value);
	}

	return negated ? !result : result;
}

export function evaluateWhenCondition(rawCond: string, hooks: WhenEvalHooks): WhenEvalResult {
	const trimmed = rawCond.trim();
	if (!trimmed) return { passed: false, keepWhitespace: false };

	if (trimmed.startsWith("::")) {
		const rawParts = hooks.splitTopLevelArgs(trimmed.slice(2));
		const tokens = rawParts.map((part) => tokenizeWhenPart(part, hooks.evalSegment));
		const extracted = extractKeepModifier(tokens);
		const parsed = parseWhenExpression(extracted.tokens);
		const keepWhitespace = extracted.keepWhitespace || parsed.keepWhitespace;
		if (parsed.invalid || parsed.clauses.length === 0) {
			return { passed: false, keepWhitespace };
		}

		// Group clauses into OR-separated AND-groups (`and` binds tighter than `or`) with short-circuit evaluation
		const orGroups: ParsedClause[][] = [[parsed.clauses[0]]];
		for (let i = 0; i < parsed.operators.length; i++) {
			if (parsed.operators[i] === "or") {
				orGroups.push([parsed.clauses[i + 1]]);
			} else {
				orGroups[orGroups.length - 1].push(parsed.clauses[i + 1]);
			}
		}

		const passed = orGroups.some((andGroup) => andGroup.every((clause) => evalWhenClause(clause, hooks)));
		return { passed, keepWhitespace };
	}

	const evaluated = hooks.evalSegment(trimmed);
	return { passed: hooks.isTruthy(evaluated), keepWhitespace: false };
}
