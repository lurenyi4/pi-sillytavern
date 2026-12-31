/**
 * Static ReDoS (CWE-1333) validator for untrusted ECMAScript regular expressions.
 *
 * Parses the pattern into a regular-language AST and delegates structural safety
 * analysis to `safe-regex-analysis.ts` to reject non-regular constructs (all
 * backreferences and lookarounds) and exponential/polynomial backtracking hazards.
 */

import {
	analyzeRegexAst,
	type CharSet,
	emptyCharSet,
	MAX_REGEX_AMBIGUOUS_CHOICES,
	MAX_REGEX_CAPTURING_GROUPS,
	MAX_REGEX_QUANTIFIER_BOUND,
	MAX_REGEX_VARIABLE_QUANTIFIER_CAPTURE_WORK,
	MAX_REGEX_VARIABLE_QUANTIFIER_SPAN,
	type RegexNode,
	type SafeRegexAnalysisOptions,
	unionCharSets,
} from "./safe-regex-analysis.ts";

export {
	MAX_REGEX_AMBIGUOUS_CHOICES,
	MAX_REGEX_CAPTURING_GROUPS,
	MAX_REGEX_QUANTIFIER_BOUND,
	MAX_REGEX_VARIABLE_QUANTIFIER_CAPTURE_WORK,
	MAX_REGEX_VARIABLE_QUANTIFIER_SPAN,
	type SafeRegexAnalysisOptions,
};

export const MAX_REGEX_PATTERN_LENGTH = 2_048;
export const MAX_REGEX_INPUT_LENGTH = 100_000;
export const MAX_REGEX_GROUP_DEPTH = 32;

export interface SafeRegexValidationOptions extends SafeRegexAnalysisOptions {
	maxPatternLength?: number;
}

export type SafeRegexValidationResult = { safe: true } | { safe: false; reason: string };

const ALL_BITS = 0xffffffff;

function fullCharSet(): CharSet {
	return { w0: ALL_BITS, w1: ALL_BITS, w2: ALL_BITS, w3: ALL_BITS, nonAscii: true };
}

function addCodePoint(set: CharSet, code: number, ignoreCase: boolean, unicode: boolean): void {
	if (code < 0) return;
	if (code < 128) {
		setAsciiBit(set, code);
		if (ignoreCase) {
			if (code >= 65 && code <= 90) setAsciiBit(set, code + 32);
			else if (code >= 97 && code <= 122) setAsciiBit(set, code - 32);
			if (unicode && (code === 83 || code === 115 || code === 75 || code === 107)) {
				set.nonAscii = true;
			}
		}
	} else {
		set.nonAscii = true;
		if (ignoreCase && unicode) {
			if (code === 0x017f) {
				setAsciiBit(set, 83); // 'S'
				setAsciiBit(set, 115); // 's'
			} else if (code === 0x212a) {
				setAsciiBit(set, 75); // 'K'
				setAsciiBit(set, 107); // 'k'
			}
		}
	}
}

function setAsciiBit(set: CharSet, code: number): void {
	if (code < 32) set.w0 |= 1 << code;
	else if (code < 64) set.w1 |= 1 << (code - 32);
	else if (code < 96) set.w2 |= 1 << (code - 64);
	else if (code < 128) set.w3 |= 1 << (code - 96);
}

function addRange(set: CharSet, start: number, end: number, ignoreCase: boolean, unicode: boolean): void {
	if (start > end) return;
	const asciiEnd = Math.min(end, 127);
	for (let c = Math.max(0, start); c <= asciiEnd; c++) {
		addCodePoint(set, c, ignoreCase, unicode);
	}
	if (end >= 128) {
		set.nonAscii = true;
		if (ignoreCase && unicode) {
			if (start <= 0x017f && end >= 0x017f) {
				setAsciiBit(set, 83);
				setAsciiBit(set, 115);
			}
			if (start <= 0x212a && end >= 0x212a) {
				setAsciiBit(set, 75);
				setAsciiBit(set, 107);
			}
		}
	}
}

function negateCharSet(set: CharSet): CharSet {
	return {
		w0: ~set.w0,
		w1: ~set.w1,
		w2: ~set.w2,
		w3: ~set.w3,
		nonAscii: true,
	};
}

function buildDigitSet(): CharSet {
	const s = emptyCharSet();
	addRange(s, 48, 57, false, false);
	return s;
}

function buildWordSet(): CharSet {
	const s = emptyCharSet();
	addRange(s, 48, 57, false, false);
	addRange(s, 65, 90, false, false);
	addRange(s, 97, 122, false, false);
	setAsciiBit(s, 95); // '_'
	return s;
}

function buildSpaceSet(): CharSet {
	const s = emptyCharSet();
	for (const c of [9, 10, 11, 12, 13, 32]) {
		setAsciiBit(s, c);
	}
	s.nonAscii = true;
	return s;
}

const DIGIT_SET = buildDigitSet();
const NON_DIGIT_SET = negateCharSet(DIGIT_SET);
const WORD_SET = buildWordSet();
const UNICODE_ICASE_WORD_SET: CharSet = { ...WORD_SET, nonAscii: true };
const NON_WORD_SET = negateCharSet(WORD_SET);
const SPACE_SET = buildSpaceSet();
const NON_SPACE_SET = negateCharSet(SPACE_SET);

function buildDotSet(dotAll: boolean): CharSet {
	if (dotAll) return fullCharSet();
	const s = fullCharSet();
	s.w0 &= ~(1 << 10); // \n
	s.w0 &= ~(1 << 13); // \r
	return s;
}

class RegexSafetyParser {
	private readonly src: string;
	private readonly unicode: boolean;
	private ignoreCase: boolean;
	private dotAll: boolean;
	private pos = 0;
	private depth = 0;
	unsafeReason: string | null = null;

	constructor(pattern: string, flags: string) {
		this.src = pattern;
		this.unicode = flags.includes("u");
		this.ignoreCase = flags.includes("i");
		this.dotAll = flags.includes("s");
	}

	private getWordSet(): CharSet {
		return this.ignoreCase && this.unicode ? UNICODE_ICASE_WORD_SET : WORD_SET;
	}

	parse(): RegexNode {
		const ast = this.parseAlternation();
		if (this.pos < this.src.length) {
			this.unsafeReason ??= `Unexpected token '${this.src[this.pos]}' in regular expression`;
		}
		return ast;
	}

	private parseAlternation(): RegexNode {
		const branches: RegexNode[] = [this.parseSequence()];
		while (this.pos < this.src.length && this.src[this.pos] === "|") {
			this.pos++;
			branches.push(this.parseSequence());
		}
		return branches.length === 1 ? branches[0] : { kind: "alt", branches };
	}

	private parseSequence(): RegexNode {
		const items: RegexNode[] = [];
		while (this.pos < this.src.length) {
			const ch = this.src[this.pos];
			if (ch === "|" || ch === ")") break;
			const atom = this.parseAtom();
			if (!atom) break;
			const quantified = this.parseOptionalQuantifier(atom);
			items.push(quantified);
		}
		return items.length === 1 ? items[0] : { kind: "seq", items };
	}

	private parseAtom(): RegexNode | null {
		if (this.pos >= this.src.length) return null;
		const ch = this.src[this.pos];

		if (ch === "(") {
			this.pos++;
			this.depth++;
			if (this.depth > MAX_REGEX_GROUP_DEPTH) {
				this.unsafeReason ??= `Regex group nesting depth exceeds maximum (${MAX_REGEX_GROUP_DEPTH})`;
			}
			let lookaround = false;
			let capturing = true;
			const prevIgnoreCase = this.ignoreCase;
			const prevDotAll = this.dotAll;
			if (this.src[this.pos] === "?") {
				const next = this.src[this.pos + 1];
				if (next === ":" || next === "=" || next === "!") {
					lookaround = next === "=" || next === "!";
					capturing = false;
					this.pos += 2;
				} else if (next === "<") {
					const third = this.src[this.pos + 2];
					if (third === "=" || third === "!") {
						lookaround = true;
						capturing = false;
						this.pos += 3;
					} else {
						// Named capturing group (?<name>...)
						const closeAngle = this.src.indexOf(">", this.pos + 2);
						if (closeAngle !== -1) {
							this.pos = closeAngle + 1;
						} else {
							this.pos += 2;
						}
					}
				} else {
					// Modifier group (?ims-ims:...)
					capturing = false;
					const colon = this.src.indexOf(":", this.pos + 1);
					if (colon !== -1 && colon < this.pos + 12) {
						const modStr = this.src.slice(this.pos + 1, colon);
						const dashIdx = modStr.indexOf("-");
						const enabled = dashIdx === -1 ? modStr : modStr.slice(0, dashIdx);
						const disabled = dashIdx === -1 ? "" : modStr.slice(dashIdx + 1);
						if (enabled.includes("i")) this.ignoreCase = true;
						if (enabled.includes("s")) this.dotAll = true;
						if (disabled.includes("i")) this.ignoreCase = false;
						if (disabled.includes("s")) this.dotAll = false;
						this.pos = colon + 1;
					} else {
						this.pos++;
					}
				}
			}
			const body = this.parseAlternation();
			this.ignoreCase = prevIgnoreCase;
			this.dotAll = prevDotAll;
			if (this.src[this.pos] === ")") {
				this.pos++;
			} else {
				this.unsafeReason ??= "Unclosed group in regular expression";
			}
			this.depth--;
			return { kind: "group", body, lookaround, capturing };
		}

		if (ch === "[") {
			return { kind: "atom", charSet: this.parseCharClass() };
		}

		if (ch === "\\") {
			return this.parseEscape();
		}

		if (ch === "^" || ch === "$") {
			this.pos++;
			return { kind: "anchor" };
		}

		if (ch === ".") {
			this.pos++;
			return { kind: "atom", charSet: buildDotSet(this.dotAll) };
		}

		this.pos++;
		const s = emptyCharSet();
		addCodePoint(s, ch.charCodeAt(0), this.ignoreCase, this.unicode);
		return { kind: "atom", charSet: s };
	}

	private parseEscape(): RegexNode {
		this.pos++; // consume '\'
		if (this.pos >= this.src.length) {
			return { kind: "atom", charSet: emptyCharSet() };
		}
		const esc = this.src[this.pos++];
		switch (esc) {
			case "b":
			case "B":
				return { kind: "anchor" };
			case "d":
				return { kind: "atom", charSet: DIGIT_SET };
			case "D":
				return { kind: "atom", charSet: NON_DIGIT_SET };
			case "w":
				return { kind: "atom", charSet: this.getWordSet() };
			case "W":
				return { kind: "atom", charSet: NON_WORD_SET };
			case "s":
				return { kind: "atom", charSet: SPACE_SET };
			case "S":
				return { kind: "atom", charSet: NON_SPACE_SET };
			case "p":
			case "P": {
				if (this.unicode && this.src[this.pos] === "{") {
					const end = this.src.indexOf("}", this.pos + 1);
					if (end !== -1) {
						const propExpr = this.src.slice(this.pos + 1, end);
						if (/^[A-Za-z0-9_=]+$/.test(propExpr)) {
							this.pos = end + 1;
							return { kind: "atom", charSet: fullCharSet() };
						}
					}
				}
				return this.singleCharAtom(esc.charCodeAt(0));
			}
			case "k": {
				// Named backreference \k<name>
				if (this.src[this.pos] === "<") {
					const end = this.src.indexOf(">", this.pos + 1);
					if (end !== -1) this.pos = end + 1;
				}
				return { kind: "atom", charSet: fullCharSet(), isBackref: true };
			}
			case "1":
			case "2":
			case "3":
			case "4":
			case "5":
			case "6":
			case "7":
			case "8":
			case "9": {
				while (this.pos < this.src.length && this.src[this.pos] >= "0" && this.src[this.pos] <= "9") {
					this.pos++;
				}
				return { kind: "atom", charSet: fullCharSet(), isBackref: true };
			}
			case "n":
				return this.singleCharAtom(10);
			case "r":
				return this.singleCharAtom(13);
			case "t":
				return this.singleCharAtom(9);
			case "f":
				return this.singleCharAtom(12);
			case "v":
				return this.singleCharAtom(11);
			case "0": {
				if (this.pos < this.src.length && this.src[this.pos] >= "0" && this.src[this.pos] <= "9") {
					this.unsafeReason ??= "Legacy octal escape sequences are not permitted in untrusted regular expressions";
				}
				return this.singleCharAtom(0);
			}
			case "x": {
				const hex = this.src.slice(this.pos, this.pos + 2);
				if (/^[0-9a-fA-F]{2}$/.test(hex)) {
					this.pos += 2;
					return this.singleCharAtom(Number.parseInt(hex, 16));
				}
				return this.singleCharAtom("x".charCodeAt(0));
			}
			case "u": {
				if (this.unicode && this.src[this.pos] === "{") {
					const end = this.src.indexOf("}", this.pos + 1);
					if (end !== -1) {
						const hex = this.src.slice(this.pos + 1, end);
						if (/^[0-9a-fA-F]+$/.test(hex)) {
							this.pos = end + 1;
							return this.singleCharAtom(Number.parseInt(hex, 16));
						}
					}
				} else {
					const hex = this.src.slice(this.pos, this.pos + 4);
					if (/^[0-9a-fA-F]{4}$/.test(hex)) {
						this.pos += 4;
						return this.singleCharAtom(Number.parseInt(hex, 16));
					}
				}
				return this.singleCharAtom("u".charCodeAt(0));
			}
			case "c": {
				if (this.pos < this.src.length) {
					const code = this.src.charCodeAt(this.pos);
					if ((code >= 65 && code <= 90) || (code >= 97 && code <= 122)) {
						this.pos++;
						return this.singleCharAtom(code % 32);
					}
				}
				this.unsafeReason ??= "Malformed control escape '\\c' in regular expression";
				return this.singleCharAtom("c".charCodeAt(0));
			}
			default:
				return this.singleCharAtom(esc.charCodeAt(0));
		}
	}

	private singleCharAtom(code: number): RegexNode {
		const s = emptyCharSet();
		addCodePoint(s, code, this.ignoreCase, this.unicode);
		return { kind: "atom", charSet: s };
	}

	private parseCharClass(): CharSet {
		this.pos++; // consume '['
		let negated = false;
		if (this.src[this.pos] === "^") {
			negated = true;
			this.pos++;
		}
		let set = emptyCharSet();
		let prevCode: number | null = null;

		while (this.pos < this.src.length && this.src[this.pos] !== "]") {
			if (
				this.src[this.pos] === "-" &&
				prevCode !== null &&
				this.pos + 1 < this.src.length &&
				this.src[this.pos + 1] !== "]"
			) {
				this.pos++; // consume '-'
				const endItem = this.readCharClassItem();
				if (endItem.code !== null) {
					addRange(set, prevCode, endItem.code, this.ignoreCase, this.unicode);
				} else if (endItem.set) {
					addCodePoint(set, 45, this.ignoreCase, this.unicode);
					set = unionCharSets(set, endItem.set);
				}
				prevCode = null;
				continue;
			}
			const item = this.readCharClassItem();
			if (item.code !== null) {
				addCodePoint(set, item.code, this.ignoreCase, this.unicode);
				prevCode = item.code;
			} else if (item.set) {
				set = unionCharSets(set, item.set);
				prevCode = null;
			}
		}

		if (this.src[this.pos] === "]") {
			this.pos++;
		} else {
			this.unsafeReason ??= "Unclosed character class in regular expression";
		}
		return negated ? negateCharSet(set) : set;
	}

	private readCharClassItem(): { code: number | null; set: CharSet | null } {
		const ch = this.src[this.pos];
		if (ch !== "\\") {
			this.pos++;
			return { code: ch.charCodeAt(0), set: null };
		}
		this.pos++; // consume '\'
		if (this.pos >= this.src.length) {
			return { code: "\\".charCodeAt(0), set: null };
		}
		const esc = this.src[this.pos++];
		switch (esc) {
			case "d":
				return { code: null, set: DIGIT_SET };
			case "D":
				return { code: null, set: NON_DIGIT_SET };
			case "w":
				return { code: null, set: this.getWordSet() };
			case "W":
				return { code: null, set: NON_WORD_SET };
			case "s":
				return { code: null, set: SPACE_SET };
			case "S":
				return { code: null, set: NON_SPACE_SET };
			case "p":
			case "P": {
				if (this.unicode && this.src[this.pos] === "{") {
					const end = this.src.indexOf("}", this.pos + 1);
					if (end !== -1) {
						const propExpr = this.src.slice(this.pos + 1, end);
						if (/^[A-Za-z0-9_=]+$/.test(propExpr)) {
							this.pos = end + 1;
							return { code: null, set: fullCharSet() };
						}
					}
				}
				return { code: esc.charCodeAt(0), set: null };
			}
			case "n":
				return { code: 10, set: null };
			case "r":
				return { code: 13, set: null };
			case "t":
				return { code: 9, set: null };
			case "f":
				return { code: 12, set: null };
			case "v":
				return { code: 11, set: null };
			case "b":
				return { code: 8, set: null };
			case "0": {
				if (this.pos < this.src.length && this.src[this.pos] >= "0" && this.src[this.pos] <= "9") {
					this.unsafeReason ??= "Legacy octal escape sequences are not permitted in untrusted regular expressions";
				}
				return { code: 0, set: null };
			}
			case "1":
			case "2":
			case "3":
			case "4":
			case "5":
			case "6":
			case "7": {
				this.unsafeReason ??= "Legacy octal escape sequences are not permitted in untrusted regular expressions";
				return { code: esc.charCodeAt(0), set: null };
			}
			case "c": {
				if (this.pos < this.src.length) {
					const code = this.src.charCodeAt(this.pos);
					if ((code >= 65 && code <= 90) || (code >= 97 && code <= 122)) {
						this.pos++;
						return { code: code % 32, set: null };
					}
				}
				this.unsafeReason ??= "Malformed control escape '\\c' in regular expression";
				return { code: "c".charCodeAt(0), set: null };
			}
			case "x": {
				const hex = this.src.slice(this.pos, this.pos + 2);
				if (/^[0-9a-fA-F]{2}$/.test(hex)) {
					this.pos += 2;
					return { code: Number.parseInt(hex, 16), set: null };
				}
				return { code: "x".charCodeAt(0), set: null };
			}
			case "u": {
				if (this.unicode && this.src[this.pos] === "{") {
					const end = this.src.indexOf("}", this.pos + 1);
					if (end !== -1) {
						const hex = this.src.slice(this.pos + 1, end);
						if (/^[0-9a-fA-F]+$/.test(hex)) {
							this.pos = end + 1;
							return { code: Number.parseInt(hex, 16), set: null };
						}
					}
				} else {
					const hex = this.src.slice(this.pos, this.pos + 4);
					if (/^[0-9a-fA-F]{4}$/.test(hex)) {
						this.pos += 4;
						return { code: Number.parseInt(hex, 16), set: null };
					}
				}
				return { code: "u".charCodeAt(0), set: null };
			}
			default:
				return { code: esc.charCodeAt(0), set: null };
		}
	}

	private parseOptionalQuantifier(body: RegexNode): RegexNode {
		if (this.pos >= this.src.length) return body;
		const ch = this.src[this.pos];
		let min = 0;
		let max = 0;

		if (ch === "*") {
			this.pos++;
			min = 0;
			max = Number.POSITIVE_INFINITY;
		} else if (ch === "+") {
			this.pos++;
			min = 1;
			max = Number.POSITIVE_INFINITY;
		} else if (ch === "?") {
			this.pos++;
			min = 0;
			max = 1;
		} else if (ch === "{") {
			const parsed = this.tryParseBraceQuantifier();
			if (!parsed) return body;
			min = parsed.min;
			max = parsed.max;
		} else {
			return body;
		}

		// Optional lazy modifier `?`
		if (this.src[this.pos] === "?") {
			this.pos++;
		}

		return { kind: "quant", body, min, max };
	}

	private tryParseBraceQuantifier(): { min: number; max: number } | null {
		const start = this.pos;
		let i = start + 1;
		let minStr = "";
		while (i < this.src.length && this.src[i] >= "0" && this.src[i] <= "9") {
			minStr += this.src[i++];
		}
		if (!minStr) return null;

		const min = Number.parseInt(minStr, 10);
		if (this.src[i] === "}") {
			this.pos = i + 1;
			return { min, max: min };
		}
		if (this.src[i] !== ",") return null;
		i++;

		let maxStr = "";
		while (i < this.src.length && this.src[i] >= "0" && this.src[i] <= "9") {
			maxStr += this.src[i++];
		}
		if (this.src[i] !== "}") return null;

		this.pos = i + 1;
		const max = maxStr ? Number.parseInt(maxStr, 10) : Number.POSITIVE_INFINITY;
		return { min, max };
	}
}

/**
 * Validates that an untrusted ECMAScript regex pattern is bounded and free of
 * catastrophic/polynomial backtracking hazards (CWE-1333).
 */
export function validateSafeRegex(
	pattern: string,
	flags = "",
	options: SafeRegexValidationOptions = {},
): SafeRegexValidationResult {
	if (flags.includes("v")) {
		return {
			safe: false,
			reason: "ES2024 unicodeSets ('v') flag is not permitted in untrusted regular expressions",
		};
	}

	const maxPatternLength = options.maxPatternLength ?? MAX_REGEX_PATTERN_LENGTH;
	if (pattern.length > maxPatternLength) {
		return {
			safe: false,
			reason: `Regex pattern length (${pattern.length}) exceeds maximum allowed (${maxPatternLength})`,
		};
	}

	const parser = new RegexSafetyParser(pattern, flags);
	const ast = parser.parse();
	if (parser.unsafeReason) {
		return { safe: false, reason: parser.unsafeReason };
	}

	const issue = analyzeRegexAst(ast, options);
	if (issue) {
		return { safe: false, reason: issue };
	}

	return { safe: true };
}

/**
 * Throws an `Error` if the given regex pattern fails ReDoS safety validation.
 */
export function assertSafeRegex(pattern: string, flags = ""): void {
	const result = validateSafeRegex(pattern, flags);
	if (!result.safe) {
		throw new Error(`Unsafe regular expression rejected: ${result.reason}`);
	}
}

/**
 * Validates an untrusted regex pattern and constructs a `RegExp`, throwing if unsafe or syntactically invalid.
 */
export function createSafeRegExp(pattern: string, flags?: string): RegExp {
	assertSafeRegex(pattern, flags ?? "");
	return new RegExp(pattern, flags);
}
