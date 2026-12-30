/**
 * Structural AST analysis for linear-time regular expression safety (CWE-1333).
 *
 * Enforces a strict regular-language subset and eliminates exponential and
 * polynomial backtracking hazards:
 * - Rejects all backreferences (`\1`..`\9`, `\k<name>`) and lookarounds (`(?=`, `(?!`, `(?<=`, `(?<!`)
 * - Rejects repeating quantifiers over empty-matching bodies, nested variable quantifiers,
 *   overlapping/nullable alternations, and overlapping optionals
 * - Rejects both adjacent and separated overlapping variable/unbounded quantifier chains
 *   (e.g. `a+a+`, `.*.*`, `.*a.*b`, `.*a.*a.*b`, `a+b*a+`) via active-quantifier survival analysis
 * - Bounds cumulative ambiguous branching complexity (`a?a?...`, `(a|a)(a|a)...`)
 */

export const MAX_REGEX_QUANTIFIER_BOUND = 10_000;
export const MAX_REGEX_AMBIGUOUS_CHOICES = 16;

export interface CharSet {
	w0: number; // ASCII 0..31
	w1: number; // ASCII 32..63
	w2: number; // ASCII 64..95
	w3: number; // ASCII 96..127
	nonAscii: boolean;
}

export type RegexNode =
	| { kind: "atom"; charSet: CharSet; isBackref?: boolean }
	| { kind: "anchor" }
	| { kind: "seq"; items: RegexNode[] }
	| { kind: "alt"; branches: RegexNode[] }
	| { kind: "group"; body: RegexNode; lookaround: boolean }
	| { kind: "quant"; body: RegexNode; min: number; max: number };

export function emptyCharSet(): CharSet {
	return { w0: 0, w1: 0, w2: 0, w3: 0, nonAscii: false };
}

export function unionCharSets(a: CharSet, b: CharSet): CharSet {
	return {
		w0: a.w0 | b.w0,
		w1: a.w1 | b.w1,
		w2: a.w2 | b.w2,
		w3: a.w3 | b.w3,
		nonAscii: a.nonAscii || b.nonAscii,
	};
}

export function charSetsOverlap(a: CharSet, b: CharSet): boolean {
	return (
		(a.nonAscii && b.nonAscii) ||
		(a.w0 & b.w0) !== 0 ||
		(a.w1 & b.w1) !== 0 ||
		(a.w2 & b.w2) !== 0 ||
		(a.w3 & b.w3) !== 0
	);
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

function allBodyCharSet(node: RegexNode): CharSet {
	switch (node.kind) {
		case "anchor":
			return emptyCharSet();
		case "atom":
			return node.charSet;
		case "seq": {
			let acc = emptyCharSet();
			for (const item of node.items) {
				acc = unionCharSets(acc, allBodyCharSet(item));
			}
			return acc;
		}
		case "alt": {
			let acc = emptyCharSet();
			for (const branch of node.branches) {
				acc = unionCharSets(acc, allBodyCharSet(branch));
			}
			return acc;
		}
		case "group":
			return node.lookaround ? emptyCharSet() : allBodyCharSet(node.body);
		case "quant":
			return allBodyCharSet(node.body);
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

function getTrailingVariableCharSet(node: RegexNode): CharSet | null {
	switch (node.kind) {
		case "atom":
		case "anchor":
			return null;
		case "group":
			return node.lookaround ? null : getTrailingVariableCharSet(node.body);
		case "quant":
			if (node.max > node.min && node.max > 1) {
				return allBodyCharSet(node.body);
			}
			return getTrailingVariableCharSet(node.body);
		case "seq": {
			let acc: CharSet | null = null;
			for (let i = node.items.length - 1; i >= 0; i--) {
				const item = node.items[i];
				const trailing = getTrailingVariableCharSet(item);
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
				const trailing = getTrailingVariableCharSet(branch);
				if (trailing) {
					acc = acc ? unionCharSets(acc, trailing) : trailing;
				}
			}
			return acc;
		}
	}
}

function getLeadingVariableCharSet(node: RegexNode): CharSet | null {
	switch (node.kind) {
		case "atom":
		case "anchor":
			return null;
		case "group":
			return node.lookaround ? null : getLeadingVariableCharSet(node.body);
		case "quant":
			if (node.max > node.min && node.max > 1) {
				return firstCharSet(node.body);
			}
			return getLeadingVariableCharSet(node.body);
		case "seq": {
			let acc: CharSet | null = null;
			for (const item of node.items) {
				const leading = getLeadingVariableCharSet(item);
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
				const leading = getLeadingVariableCharSet(branch);
				if (leading) {
					acc = acc ? unionCharSets(acc, leading) : leading;
				}
			}
			return acc;
		}
	}
}

/**
 * Returns true if a preceding variable quantifier over `quantSet` can consume
 * characters matching `node` (allowing polynomial backtracking across `node`).
 */
function canConsumeThrough(quantSet: CharSet, node: RegexNode): boolean {
	switch (node.kind) {
		case "anchor":
			return true;
		case "atom":
			return charSetsOverlap(quantSet, node.charSet);
		case "group":
			return node.lookaround ? true : canConsumeThrough(quantSet, node.body);
		case "quant":
			if (node.min === 0) return true;
			return canConsumeThrough(quantSet, node.body);
		case "seq":
			return node.items.every((item) => canConsumeThrough(quantSet, item));
		case "alt":
			return node.branches.some((branch) => canConsumeThrough(quantSet, branch));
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
		case "anchor":
			return null;

		case "atom":
			if (node.isBackref) {
				return "Backreferences are not permitted in untrusted regular expressions";
			}
			return null;

		case "group":
			if (node.lookaround) {
				return "Lookaround assertions are not permitted in untrusted regular expressions";
			}
			return analyzeNode(node.body, insideRepeatingQuantifier, followSet, state);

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

			// Track preceding variable/unbounded quantifiers that can consume through intervening items.
			let activeQuantifiers: CharSet[] = [];
			for (let i = 0; i < node.items.length; i++) {
				const item = node.items[i];
				const err = analyzeNode(item, insideRepeatingQuantifier, itemFollows[i], state);
				if (err) return err;

				const leading = getLeadingVariableCharSet(item);
				if (leading) {
					for (const prevSet of activeQuantifiers) {
						if (charSetsOverlap(prevSet, leading)) {
							return "Overlapping variable/unbounded quantifiers can cause polynomial backtracking";
						}
					}
				}

				const surviving: CharSet[] = [];
				for (const prevSet of activeQuantifiers) {
					if (canConsumeThrough(prevSet, item)) {
						surviving.push(prevSet);
					}
				}
				const trailing = getTrailingVariableCharSet(item);
				if (trailing) {
					surviving.push(trailing);
				}
				activeQuantifiers = surviving;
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

export function analyzeRegexAst(ast: RegexNode): string | null {
	return analyzeNode(ast, false, emptyCharSet(), { ambiguousChoices: 0 });
}
