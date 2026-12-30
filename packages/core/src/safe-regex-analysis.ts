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
export const MAX_REGEX_VARIABLE_QUANTIFIER_SPAN = 100;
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

function charSetsEqual(a: CharSet, b: CharSet): boolean {
	return a.w0 === b.w0 && a.w1 === b.w1 && a.w2 === b.w2 && a.w3 === b.w3 && a.nonAscii === b.nonAscii;
}

function addUniqueCharSet(list: CharSet[], set: CharSet): void {
	if (!list.some((existing) => charSetsEqual(existing, set))) {
		list.push(set);
	}
}

interface AnalysisState {
	ambiguousChoices: number;
}

interface AnalysisResult {
	error: string | null;
	outgoingActive: CharSet[];
}

function analyzeNode(
	node: RegexNode,
	insideRepeatingQuantifier: boolean,
	followSet: CharSet,
	incomingActive: CharSet[],
	state: AnalysisState,
): AnalysisResult {
	switch (node.kind) {
		case "anchor":
			return { error: null, outgoingActive: incomingActive };

		case "atom": {
			if (node.isBackref) {
				return {
					error: "Backreferences are not permitted in untrusted regular expressions",
					outgoingActive: [],
				};
			}
			const surviving: CharSet[] = [];
			for (const prevSet of incomingActive) {
				if (charSetsOverlap(prevSet, node.charSet)) {
					addUniqueCharSet(surviving, prevSet);
				}
			}
			return { error: null, outgoingActive: surviving };
		}

		case "group":
			if (node.lookaround) {
				return {
					error: "Lookaround assertions are not permitted in untrusted regular expressions",
					outgoingActive: [],
				};
			}
			return analyzeNode(node.body, insideRepeatingQuantifier, followSet, incomingActive, state);

		case "alt": {
			const branchFirsts: CharSet[] = [];
			let overlappingOrNullableCount = 0;
			for (const branch of node.branches) {
				const nullable = canMatchEmpty(branch);
				if (nullable) {
					if (insideRepeatingQuantifier) {
						return {
							error: "Nullable alternation inside repeating quantifier can cause catastrophic backtracking",
							outgoingActive: [],
						};
					}
					overlappingOrNullableCount++;
				}
				const fs = firstCharSet(branch);
				let overlapsPrev = false;
				for (const prev of branchFirsts) {
					if (charSetsOverlap(prev, fs)) {
						if (insideRepeatingQuantifier) {
							return {
								error: "Overlapping alternation inside repeating quantifier can cause catastrophic backtracking",
								outgoingActive: [],
							};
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
					return {
						error: `Regex exceeds maximum ambiguous branching complexity (${MAX_REGEX_AMBIGUOUS_CHOICES})`,
						outgoingActive: [],
					};
				}
			}
			const mergedOutgoing: CharSet[] = [];
			for (const branch of node.branches) {
				const res = analyzeNode(branch, insideRepeatingQuantifier, followSet, incomingActive, state);
				if (res.error) return res;
				for (const cs of res.outgoingActive) {
					addUniqueCharSet(mergedOutgoing, cs);
				}
			}
			return { error: null, outgoingActive: mergedOutgoing };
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

			let active = incomingActive;
			for (let i = 0; i < node.items.length; i++) {
				const res = analyzeNode(node.items[i], insideRepeatingQuantifier, itemFollows[i], active, state);
				if (res.error) return res;
				active = res.outgoingActive;
			}
			return { error: null, outgoingActive: active };
		}

		case "quant": {
			if (
				node.min > MAX_REGEX_QUANTIFIER_BOUND ||
				(Number.isFinite(node.max) && node.max > MAX_REGEX_QUANTIFIER_BOUND)
			) {
				return {
					error: `Regex quantifier bound exceeds maximum (${MAX_REGEX_QUANTIFIER_BOUND})`,
					outgoingActive: [],
				};
			}

			if (
				Number.isFinite(node.max) &&
				node.max > node.min &&
				node.max - node.min > MAX_REGEX_VARIABLE_QUANTIFIER_SPAN
			) {
				return {
					error: `Regex variable quantifier span exceeds maximum (${MAX_REGEX_VARIABLE_QUANTIFIER_SPAN})`,
					outgoingActive: [],
				};
			}

			const isRepeating = node.max > 1;
			const isVariableRepeating = node.max > node.min && node.max > 1;

			if (isRepeating) {
				if (node.body.kind === "anchor" || (node.body.kind === "group" && node.body.lookaround)) {
					return { error: "Quantified assertion or lookaround is not permitted", outgoingActive: [] };
				}
				if (canMatchEmpty(node.body)) {
					return {
						error: "Repeating quantifier over empty-matching expression can cause catastrophic backtracking",
						outgoingActive: [],
					};
				}
				if (containsVariableQuantifier(node.body)) {
					return { error: "Nested quantifiers can cause catastrophic backtracking", outgoingActive: [] };
				}
				if (hasOverlappingOptional(node.body, firstCharSet(node.body))) {
					return {
						error:
							"Optional quantifier overlapping with adjacent expression inside repeating quantifier can cause catastrophic backtracking",
						outgoingActive: [],
					};
				}
			}

			if (isVariableRepeating) {
				const leading = firstCharSet(node.body);
				for (const prevSet of incomingActive) {
					if (charSetsOverlap(prevSet, leading)) {
						return {
							error: "Overlapping variable/unbounded quantifiers can cause polynomial backtracking",
							outgoingActive: [],
						};
					}
				}
			}

			if (node.max > node.min && charSetsOverlap(firstCharSet(node.body), followSet)) {
				const choiceBits = Number.isFinite(node.max) ? Math.max(1, Math.ceil(Math.log2(node.max - node.min + 1))) : 1;
				state.ambiguousChoices += choiceBits;
				if (state.ambiguousChoices > MAX_REGEX_AMBIGUOUS_CHOICES) {
					return {
						error: `Regex exceeds maximum ambiguous branching complexity (${MAX_REGEX_AMBIGUOUS_CHOICES})`,
						outgoingActive: [],
					};
				}
			}

			const bodyFollow = node.max > 1 ? unionCharSets(firstCharSet(node.body), followSet) : followSet;
			const bodyIncoming = node.max === 0 ? [] : incomingActive;
			const bodyRes = analyzeNode(node.body, insideRepeatingQuantifier || isRepeating, bodyFollow, bodyIncoming, state);
			if (bodyRes.error) return bodyRes;

			const outgoing: CharSet[] = [];
			if (node.min === 0) {
				for (const cs of incomingActive) {
					addUniqueCharSet(outgoing, cs);
				}
			}
			if (node.max > 0) {
				for (const cs of bodyRes.outgoingActive) {
					addUniqueCharSet(outgoing, cs);
				}
			}
			if (isVariableRepeating) {
				addUniqueCharSet(outgoing, allBodyCharSet(node.body));
			}
			return { error: null, outgoingActive: outgoing };
		}
	}
}

export function analyzeRegexAst(ast: RegexNode): string | null {
	return analyzeNode(ast, false, emptyCharSet(), [], { ambiguousChoices: 0 }).error;
}
