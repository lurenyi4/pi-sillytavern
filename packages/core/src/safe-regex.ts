/**
 * Static ReDoS (CWE-1333) validator for untrusted ECMAScript regular expressions.
 *
 * Parses the pattern into a lightweight AST and rejects constructs known to cause
 * catastrophic or polynomial backtracking:
 * - Excessive pattern length, group nesting depth, or quantifier bounds
 * - Nested variable/unbounded quantifiers (star-height > 1, e.g. `(a+)+`, `([a-z]+)*`)
 * - Unbounded quantifiers over empty-matching expressions (e.g. `(a?)+`, `(|a)+`)
 * - Overlapping alternations inside repeating quantifiers (e.g. `(a|ab)+`, `(\w|\d)+`)
 * - Adjacent overlapping unbounded quantifiers (e.g. `a+a+`, `\s+\s+`, `.*.*`)
 * - Quantified backreferences (e.g. `(\w+)\1+`)
 */

export const MAX_REGEX_PATTERN_LENGTH = 2_048;
export const MAX_REGEX_INPUT_LENGTH = 200_000;
export const MAX_REGEX_GROUP_DEPTH = 32;
export const MAX_REGEX_QUANTIFIER_BOUND = 10_000;
export const MAX_REGEX_AMBIGUOUS_CHOICES = 16;

export type SafeRegexValidationResult = { safe: true } | { safe: false; reason: string };

interface CharSet {
	w0: number; // ASCII 0..31
	w1: number; // ASCII 32..63
	w2: number; // ASCII 64..95
	w3: number; // ASCII 96..127
	nonAscii: boolean;
}

const ALL_BITS = 0xffffffff;

function emptyCharSet(): CharSet {
	return { w0: 0, w1: 0, w2: 0, w3: 0, nonAscii: false };
}

function fullCharSet(): CharSet {
	return { w0: ALL_BITS, w1: ALL_BITS, w2: ALL_BITS, w3: ALL_BITS, nonAscii: true };
}

function addCodePoint(set: CharSet, code: number, ignoreCase: boolean): void {
	if (code < 0) return;
	if (code < 128) {
		setAsciiBit(set, code);
		if (ignoreCase) {
			if (code >= 65 && code <= 90) setAsciiBit(set, code + 32);
			else if (code >= 97 && code <= 122) setAsciiBit(set, code - 32);
		}
	} else {
		set.nonAscii = true;
	}
}

function setAsciiBit(set: CharSet, code: number): void {
	if (code < 32) set.w0 |= 1 << code;
	else if (code < 64) set.w1 |= 1 << (code - 32);
	else if (code < 96) set.w2 |= 1 << (code - 64);
	else if (code < 128) set.w3 |= 1 << (code - 96);
}

function addRange(set: CharSet, start: number, end: number, ignoreCase: boolean): void {
	if (start > end) return;
	const asciiEnd = Math.min(end, 127);
	for (let c = Math.max(0, start); c <= asciiEnd; c++) {
		addCodePoint(set, c, ignoreCase);
	}
	if (end >= 128) {
		set.nonAscii = true;
	}
}

function unionCharSets(a: CharSet, b: CharSet): CharSet {
	return {
		w0: a.w0 | b.w0,
		w1: a.w1 | b.w1,
		w2: a.w2 | b.w2,
		w3: a.w3 | b.w3,
		nonAscii: a.nonAscii || b.nonAscii,
	};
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

function charSetsOverlap(a: CharSet, b: CharSet): boolean {
	return (
		(a.nonAscii && b.nonAscii) ||
		(a.w0 & b.w0) !== 0 ||
		(a.w1 & b.w1) !== 0 ||
		(a.w2 & b.w2) !== 0 ||
		(a.w3 & b.w3) !== 0
	);
}

function buildDigitSet(): CharSet {
	const s = emptyCharSet();
	addRange(s, 48, 57, false);
	return s;
}

function buildWordSet(): CharSet {
	const s = emptyCharSet();
	addRange(s, 48, 57, false);
	addRange(s, 65, 90, false);
	addRange(s, 97, 122, false);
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

type RegexNode =
	| { kind: "atom"; charSet: CharSet; isBackref?: boolean }
	| { kind: "anchor" }
	| { kind: "seq"; items: RegexNode[] }
	| { kind: "alt"; branches: RegexNode[] }
	| { kind: "group"; body: RegexNode; lookaround: boolean }
	| { kind: "quant"; body: RegexNode; min: number; max: number };

class RegexSafetyParser {
	private readonly src: string;
	private ignoreCase: boolean;
	private dotAll: boolean;
	private pos = 0;
	private depth = 0;
	unsafeReason: string | null = null;

	constructor(pattern: string, flags: string) {
		this.src = pattern;
		this.ignoreCase = flags.includes("i");
		this.dotAll = flags.includes("s");
	}

	parse(): RegexNode {
		return this.parseAlternation();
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
			const prevIgnoreCase = this.ignoreCase;
			const prevDotAll = this.dotAll;
			if (this.src[this.pos] === "?") {
				const next = this.src[this.pos + 1];
				if (next === ":" || next === "=" || next === "!") {
					lookaround = next === "=" || next === "!";
					this.pos += 2;
				} else if (next === "<") {
					const third = this.src[this.pos + 2];
					if (third === "=" || third === "!") {
						lookaround = true;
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
			}
			this.depth--;
			return { kind: "group", body, lookaround };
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
		addCodePoint(s, ch.charCodeAt(0), this.ignoreCase);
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
				return { kind: "atom", charSet: WORD_SET };
			case "W":
				return { kind: "atom", charSet: NON_WORD_SET };
			case "s":
				return { kind: "atom", charSet: SPACE_SET };
			case "S":
				return { kind: "atom", charSet: NON_SPACE_SET };
			case "p":
			case "P": {
				if (this.src[this.pos] === "{") {
					const end = this.src.indexOf("}", this.pos + 1);
					if (end !== -1) this.pos = end + 1;
				}
				return { kind: "atom", charSet: fullCharSet() };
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
			case "0":
				return this.singleCharAtom(0);
			case "x": {
				const hex = this.src.slice(this.pos, this.pos + 2);
				if (/^[0-9a-fA-F]{2}$/.test(hex)) {
					this.pos += 2;
					return this.singleCharAtom(Number.parseInt(hex, 16));
				}
				return this.singleCharAtom("x".charCodeAt(0));
			}
			case "u": {
				if (this.src[this.pos] === "{") {
					const end = this.src.indexOf("}", this.pos + 1);
					if (end !== -1) {
						const hex = this.src.slice(this.pos + 1, end);
						this.pos = end + 1;
						if (/^[0-9a-fA-F]+$/.test(hex)) {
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
					const ctrl = this.src.charCodeAt(this.pos++) % 32;
					return this.singleCharAtom(ctrl);
				}
				return this.singleCharAtom("c".charCodeAt(0));
			}
			default:
				return this.singleCharAtom(esc.charCodeAt(0));
		}
	}

	private singleCharAtom(code: number): RegexNode {
		const s = emptyCharSet();
		addCodePoint(s, code, this.ignoreCase);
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
					addRange(set, prevCode, endItem.code, this.ignoreCase);
				} else if (endItem.set) {
					set = unionCharSets(set, endItem.set);
				}
				prevCode = null;
				continue;
			}
			const item = this.readCharClassItem();
			if (item.code !== null) {
				addCodePoint(set, item.code, this.ignoreCase);
				prevCode = item.code;
			} else if (item.set) {
				set = unionCharSets(set, item.set);
				prevCode = null;
			}
		}

		if (this.src[this.pos] === "]") {
			this.pos++;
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
				return { code: null, set: WORD_SET };
			case "W":
				return { code: null, set: NON_WORD_SET };
			case "s":
				return { code: null, set: SPACE_SET };
			case "S":
				return { code: null, set: NON_SPACE_SET };
			case "p":
			case "P": {
				if (this.src[this.pos] === "{") {
					const end = this.src.indexOf("}", this.pos + 1);
					if (end !== -1) this.pos = end + 1;
				}
				return { code: null, set: fullCharSet() };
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
			case "0":
				return { code: 0, set: null };
			case "x": {
				const hex = this.src.slice(this.pos, this.pos + 2);
				if (/^[0-9a-fA-F]{2}$/.test(hex)) {
					this.pos += 2;
					return { code: Number.parseInt(hex, 16), set: null };
				}
				return { code: "x".charCodeAt(0), set: null };
			}
			case "u": {
				if (this.src[this.pos] === "{") {
					const end = this.src.indexOf("}", this.pos + 1);
					if (end !== -1) {
						const hex = this.src.slice(this.pos + 1, end);
						this.pos = end + 1;
						if (/^[0-9a-fA-F]+$/.test(hex)) {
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

function canMatchEmpty(node: RegexNode): boolean {
	switch (node.kind) {
		case "anchor":
			return true;
		case "atom":
			return false;
		case "seq":
			return node.items.every(canMatchEmpty);
		case "alt":
			return node.branches.some(canMatchEmpty);
		case "group":
			return node.lookaround ? true : canMatchEmpty(node.body);
		case "quant":
			return node.min === 0 || canMatchEmpty(node.body);
	}
}

function firstCharSet(node: RegexNode): CharSet {
	switch (node.kind) {
		case "anchor":
			return emptyCharSet();
		case "atom":
			return node.charSet;
		case "seq": {
			let acc = emptyCharSet();
			for (const item of node.items) {
				acc = unionCharSets(acc, firstCharSet(item));
				if (!canMatchEmpty(item)) break;
			}
			return acc;
		}
		case "alt": {
			let acc = emptyCharSet();
			for (const branch of node.branches) {
				acc = unionCharSets(acc, firstCharSet(branch));
			}
			return acc;
		}
		case "group":
			return node.lookaround ? emptyCharSet() : firstCharSet(node.body);
		case "quant":
			return firstCharSet(node.body);
	}
}

function containsVariableQuantifier(node: RegexNode): boolean {
	switch (node.kind) {
		case "atom":
		case "anchor":
			return false;
		case "seq":
			return node.items.some(containsVariableQuantifier);
		case "alt":
			return node.branches.some(containsVariableQuantifier);
		case "group":
			return containsVariableQuantifier(node.body);
		case "quant":
			if (node.max > 1 && node.max !== node.min) return true;
			return containsVariableQuantifier(node.body);
	}
}

function hasOverlappingOptional(node: RegexNode, followSet: CharSet): boolean {
	switch (node.kind) {
		case "atom":
		case "anchor":
			return false;
		case "group":
			return node.lookaround ? false : hasOverlappingOptional(node.body, followSet);
		case "alt":
			return node.branches.some((branch) => hasOverlappingOptional(branch, followSet));
		case "seq": {
			let currentFollow = followSet;
			for (let i = node.items.length - 1; i >= 0; i--) {
				const item = node.items[i];
				if (hasOverlappingOptional(item, currentFollow)) return true;
				const itemFirst = firstCharSet(item);
				currentFollow = canMatchEmpty(item) ? unionCharSets(itemFirst, currentFollow) : itemFirst;
			}
			return false;
		}
		case "quant": {
			if (node.min === 0 && node.max === 1) {
				if (charSetsOverlap(firstCharSet(node.body), followSet)) {
					return true;
				}
			}
			const bodyFollow = node.max > 1 ? unionCharSets(firstCharSet(node.body), followSet) : followSet;
			return hasOverlappingOptional(node.body, bodyFollow);
		}
	}
}

function containsBackref(node: RegexNode): boolean {
	switch (node.kind) {
		case "anchor":
			return false;
		case "atom":
			return Boolean(node.isBackref);
		case "seq":
			return node.items.some(containsBackref);
		case "alt":
			return node.branches.some(containsBackref);
		case "group":
			return containsBackref(node.body);
		case "quant":
			return containsBackref(node.body);
	}
}

function getTrailingUnboundedCharSet(node: RegexNode): CharSet | null {
	switch (node.kind) {
		case "atom":
		case "anchor":
			return null;
		case "group":
			return node.lookaround ? null : getTrailingUnboundedCharSet(node.body);
		case "quant":
			if (node.max > node.min && node.max > 1) {
				return firstCharSet(node.body);
			}
			return getTrailingUnboundedCharSet(node.body);
		case "seq": {
			let acc: CharSet | null = null;
			for (let i = node.items.length - 1; i >= 0; i--) {
				const item = node.items[i];
				const trailing = getTrailingUnboundedCharSet(item);
				if (trailing) {
					acc = acc ? unionCharSets(acc, trailing) : trailing;
				}
				if (!canMatchEmpty(item)) break;
			}
			return acc;
		}
		case "alt": {
			let acc: CharSet | null = null;
			for (const branch of node.branches) {
				const trailing = getTrailingUnboundedCharSet(branch);
				if (trailing) {
					acc = acc ? unionCharSets(acc, trailing) : trailing;
				}
			}
			return acc;
		}
	}
}

function getLeadingUnboundedCharSet(node: RegexNode): CharSet | null {
	switch (node.kind) {
		case "atom":
		case "anchor":
			return null;
		case "group":
			return node.lookaround ? null : getLeadingUnboundedCharSet(node.body);
		case "quant":
			if (node.max > node.min && node.max > 1) {
				return firstCharSet(node.body);
			}
			return getLeadingUnboundedCharSet(node.body);
		case "seq": {
			let acc: CharSet | null = null;
			for (const item of node.items) {
				const leading = getLeadingUnboundedCharSet(item);
				if (leading) {
					acc = acc ? unionCharSets(acc, leading) : leading;
				}
				if (!canMatchEmpty(item)) break;
			}
			return acc;
		}
		case "alt": {
			let acc: CharSet | null = null;
			for (const branch of node.branches) {
				const leading = getLeadingUnboundedCharSet(branch);
				if (leading) {
					acc = acc ? unionCharSets(acc, leading) : leading;
				}
			}
			return acc;
		}
	}
}

interface AnalysisState {
	ambiguousChoices: number;
}

function analyzeNode(
	node: RegexNode,
	insideRepeatingQuantifier: boolean,
	followSet: CharSet,
	state: AnalysisState,
): string | null {
	switch (node.kind) {
		case "atom":
		case "anchor":
			return null;

		case "group":
			return analyzeNode(node.body, insideRepeatingQuantifier, node.lookaround ? emptyCharSet() : followSet, state);

		case "alt": {
			const branchFirsts: CharSet[] = [];
			let overlappingOrNullableCount = 0;
			for (const branch of node.branches) {
				const nullable = canMatchEmpty(branch);
				if (nullable) {
					if (insideRepeatingQuantifier) {
						return "Nullable alternation inside repeating quantifier can cause catastrophic backtracking";
					}
					overlappingOrNullableCount++;
				}
				const fs = firstCharSet(branch);
				let overlapsPrev = false;
				for (const prev of branchFirsts) {
					if (charSetsOverlap(prev, fs)) {
						if (insideRepeatingQuantifier) {
							return "Overlapping alternation inside repeating quantifier can cause catastrophic backtracking";
						}
						overlapsPrev = true;
						break;
					}
				}
				if (!nullable && overlapsPrev) {
					overlappingOrNullableCount++;
				}
				branchFirsts.push(fs);
			}
			if (overlappingOrNullableCount > 0) {
				state.ambiguousChoices += Math.max(1, Math.ceil(Math.log2(overlappingOrNullableCount + 1)));
				if (state.ambiguousChoices > MAX_REGEX_AMBIGUOUS_CHOICES) {
					return `Regex exceeds maximum ambiguous branching complexity (${MAX_REGEX_AMBIGUOUS_CHOICES})`;
				}
			}
			for (const branch of node.branches) {
				const err = analyzeNode(branch, insideRepeatingQuantifier, followSet, state);
				if (err) return err;
			}
			return null;
		}

		case "seq": {
			const itemFollows: CharSet[] = new Array(node.items.length);
			let currentFollow = followSet;
			for (let i = node.items.length - 1; i >= 0; i--) {
				itemFollows[i] = currentFollow;
				const item = node.items[i];
				const itemFirst = firstCharSet(item);
				currentFollow = canMatchEmpty(item) ? unionCharSets(itemFirst, currentFollow) : itemFirst;
			}

			let trailingUnbounded: CharSet | null = null;
			for (let i = 0; i < node.items.length; i++) {
				const item = node.items[i];
				const err = analyzeNode(item, insideRepeatingQuantifier, itemFollows[i], state);
				if (err) return err;

				if (trailingUnbounded) {
					const leadingUnbounded = getLeadingUnboundedCharSet(item);
					if (leadingUnbounded && charSetsOverlap(trailingUnbounded, leadingUnbounded)) {
						return "Adjacent overlapping unbounded quantifiers can cause polynomial backtracking";
					}
				}

				const itemTrailing = getTrailingUnboundedCharSet(item);
				if (canMatchEmpty(item)) {
					if (itemTrailing) {
						trailingUnbounded = trailingUnbounded ? unionCharSets(trailingUnbounded, itemTrailing) : itemTrailing;
					}
				} else {
					trailingUnbounded = itemTrailing;
				}
			}
			return null;
		}

		case "quant": {
			if (
				node.min > MAX_REGEX_QUANTIFIER_BOUND ||
				(Number.isFinite(node.max) && node.max > MAX_REGEX_QUANTIFIER_BOUND)
			) {
				return `Regex quantifier bound exceeds maximum (${MAX_REGEX_QUANTIFIER_BOUND})`;
			}

			const isRepeating = node.max > 1;

			if (isRepeating) {
				if (node.body.kind === "anchor" || (node.body.kind === "group" && node.body.lookaround)) {
					return "Quantified assertion or lookaround is not permitted";
				}
				if (containsBackref(node.body)) {
					return "Quantified backreference can cause catastrophic backtracking";
				}
				if (canMatchEmpty(node.body)) {
					return "Repeating quantifier over empty-matching expression can cause catastrophic backtracking";
				}
				if (containsVariableQuantifier(node.body)) {
					return "Nested quantifiers can cause catastrophic backtracking";
				}
				if (hasOverlappingOptional(node.body, firstCharSet(node.body))) {
					return "Optional quantifier overlapping with adjacent expression inside repeating quantifier can cause catastrophic backtracking";
				}
			}

			if (node.max > node.min && charSetsOverlap(firstCharSet(node.body), followSet)) {
				const choiceBits = Number.isFinite(node.max) ? Math.max(1, Math.ceil(Math.log2(node.max - node.min + 1))) : 1;
				state.ambiguousChoices += choiceBits;
				if (state.ambiguousChoices > MAX_REGEX_AMBIGUOUS_CHOICES) {
					return `Regex exceeds maximum ambiguous branching complexity (${MAX_REGEX_AMBIGUOUS_CHOICES})`;
				}
			}

			const bodyFollow = node.max > 1 ? unionCharSets(firstCharSet(node.body), followSet) : followSet;
			return analyzeNode(node.body, insideRepeatingQuantifier || isRepeating, bodyFollow, state);
		}
	}
}

/**
 * Validates that an untrusted ECMAScript regex pattern is bounded and free of
 * catastrophic/polynomial backtracking hazards (CWE-1333).
 */
export function validateSafeRegex(pattern: string, flags = ""): SafeRegexValidationResult {
	if (pattern.length > MAX_REGEX_PATTERN_LENGTH) {
		return {
			safe: false,
			reason: `Regex pattern length (${pattern.length}) exceeds maximum allowed (${MAX_REGEX_PATTERN_LENGTH})`,
		};
	}

	const parser = new RegexSafetyParser(pattern, flags);
	const ast = parser.parse();
	if (parser.unsafeReason) {
		return { safe: false, reason: parser.unsafeReason };
	}

	const issue = analyzeNode(ast, false, emptyCharSet(), { ambiguousChoices: 0 });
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
