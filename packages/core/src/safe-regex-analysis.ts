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

export const MAX_REGEX_QUANTIFIER_BOUND = 1_000;
export const MAX_REGEX_VARIABLE_QUANTIFIER_SPAN = 20;
export const MAX_REGEX_AMBIGUOUS_CHOICES = 3;
export const MAX_REGEX_CAPTURING_GROUPS = 16;
export const MAX_REGEX_VARIABLE_QUANTIFIER_CAPTURE_WORK = 40;

export interface SafeRegexAnalysisOptions {
	allowLookarounds?: boolean;
	allowBackreferences?: boolean;
	maxCapturingGroups?: number;
	maxAmbiguousChoices?: number;
	allowSeparatedOverlappingQuantifiers?: boolean;
}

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
	| { kind: "group"; body: RegexNode; lookaround: boolean; capturing?: boolean }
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

function countCapturingGroups(node: RegexNode): number {
	switch (node.kind) {
		case "atom":
		case "anchor":
			return 0;
		case "group":
			return (node.capturing ? 1 : 0) + (node.lookaround ? 0 : countCapturingGroups(node.body));
		case "seq": {
			let total = 0;
			for (const item of node.items) total += countCapturingGroups(item);
			return total;
		}
		case "alt": {
			let total = 0;
			for (const branch of node.branches) total += countCapturingGroups(branch);
			return total;
		}
		case "quant":
			return countCapturingGroups(node.body);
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
	outgoingImmediate: CharSet[];
}

function analyzeNode(
	node: RegexNode,
	insideRepeatingQuantifier: boolean,
	followSet: CharSet,
	incomingActive: CharSet[],
	incomingImmediate: CharSet[],
	state: AnalysisState,
	options: SafeRegexAnalysisOptions,
): AnalysisResult {
	const maxAmbiguousChoices = options.maxAmbiguousChoices ?? MAX_REGEX_AMBIGUOUS_CHOICES;
	switch (node.kind) {
		case "anchor":
			return { error: null, outgoingActive: incomingActive, outgoingImmediate: incomingImmediate };

		case "atom": {
			if (node.isBackref && !options.allowBackreferences) {
				return {
					error: "Backreferences are not permitted in untrusted regular expressions",
					outgoingActive: [],
					outgoingImmediate: [],
				};
			}
			const surviving: CharSet[] = [];
			for (const prevSet of incomingActive) {
				if (charSetsOverlap(prevSet, node.charSet)) {
					addUniqueCharSet(surviving, prevSet);
				}
			}
			return { error: null, outgoingActive: surviving, outgoingImmediate: [] };
		}

		case "group":
			if (node.lookaround) {
				if (!options.allowLookarounds) {
					return {
						error: "Lookaround assertions are not permitted in untrusted regular expressions",
						outgoingActive: [],
						outgoingImmediate: [],
					};
				}
				// Always analyze the lookaround body so nested quantifiers / catastrophic
				// backtracking inside lookarounds are still caught, while preserving
				// zero-width incomingActive for subsequent sibling nodes.
				const inner = analyzeNode(node.body, insideRepeatingQuantifier, emptyCharSet(), [], [], state, options);
				if (inner.error) return inner;
				return { error: null, outgoingActive: incomingActive, outgoingImmediate: incomingImmediate };
			}
			return analyzeNode(
				node.body,
				insideRepeatingQuantifier,
				followSet,
				incomingActive,
				incomingImmediate,
				state,
				options,
			);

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
							outgoingImmediate: [],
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
								outgoingImmediate: [],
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
				const capturePenalty = countCapturingGroups(node) > 1 ? 1 : 0;
				state.ambiguousChoices += Math.max(1, Math.ceil(Math.log2(overlappingOrNullableCount + 1))) + capturePenalty;
				if (state.ambiguousChoices > maxAmbiguousChoices) {
					return {
						error: `Regex exceeds maximum ambiguous branching complexity (${maxAmbiguousChoices})`,
						outgoingActive: [],
						outgoingImmediate: [],
					};
				}
			}
			const mergedOutgoing: CharSet[] = [];
			const mergedImmediate: CharSet[] = [];
			for (const branch of node.branches) {
				const res = analyzeNode(
					branch,
					insideRepeatingQuantifier,
					followSet,
					incomingActive,
					incomingImmediate,
					state,
					options,
				);
				if (res.error) return res;
				for (const cs of res.outgoingActive) {
					addUniqueCharSet(mergedOutgoing, cs);
				}
				for (const cs of res.outgoingImmediate) {
					addUniqueCharSet(mergedImmediate, cs);
				}
			}
			return { error: null, outgoingActive: mergedOutgoing, outgoingImmediate: mergedImmediate };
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
			let immediate = incomingImmediate;
			for (let i = 0; i < node.items.length; i++) {
				const res = analyzeNode(
					node.items[i],
					insideRepeatingQuantifier,
					itemFollows[i],
					active,
					immediate,
					state,
					options,
				);
				if (res.error) return res;
				active = res.outgoingActive;
				immediate = res.outgoingImmediate;
			}
			return { error: null, outgoingActive: active, outgoingImmediate: immediate };
		}

		case "quant": {
			if (
				node.min > MAX_REGEX_QUANTIFIER_BOUND ||
				(Number.isFinite(node.max) && node.max > MAX_REGEX_QUANTIFIER_BOUND)
			) {
				return {
					error: `Regex quantifier bound exceeds maximum (${MAX_REGEX_QUANTIFIER_BOUND})`,
					outgoingActive: [],
					outgoingImmediate: [],
				};
			}

			if (Number.isFinite(node.max) && node.max > node.min) {
				const span = node.max - node.min;
				if (span > MAX_REGEX_VARIABLE_QUANTIFIER_SPAN) {
					return {
						error: `Regex variable quantifier span exceeds maximum (${MAX_REGEX_VARIABLE_QUANTIFIER_SPAN})`,
						outgoingActive: [],
						outgoingImmediate: [],
					};
				}
				const captureWork = span * (1 + countCapturingGroups(node.body));
				if (captureWork > MAX_REGEX_VARIABLE_QUANTIFIER_CAPTURE_WORK) {
					return {
						error: `Regex variable quantifier capture work (${captureWork}) exceeds maximum (${MAX_REGEX_VARIABLE_QUANTIFIER_CAPTURE_WORK})`,
						outgoingActive: [],
						outgoingImmediate: [],
					};
				}
			}

			const isRepeating = node.max > 1;
			const isVariableRepeating = node.max > node.min && node.max > 1;

			if (isRepeating) {
				if (node.body.kind === "anchor" || (node.body.kind === "group" && node.body.lookaround)) {
					return {
						error: "Quantified assertion or lookaround is not permitted",
						outgoingActive: [],
						outgoingImmediate: [],
					};
				}
				if (canMatchEmpty(node.body)) {
					return {
						error: "Repeating quantifier over empty-matching expression can cause catastrophic backtracking",
						outgoingActive: [],
						outgoingImmediate: [],
					};
				}
				if (containsVariableQuantifier(node.body)) {
					return {
						error: "Nested quantifiers can cause catastrophic backtracking",
						outgoingActive: [],
						outgoingImmediate: [],
					};
				}
				if (hasOverlappingOptional(node.body, firstCharSet(node.body))) {
					return {
						error:
							"Optional quantifier overlapping with adjacent expression inside repeating quantifier can cause catastrophic backtracking",
						outgoingActive: [],
						outgoingImmediate: [],
					};
				}
			}

			if (isVariableRepeating) {
				if (!options.allowSeparatedOverlappingQuantifiers) {
					const leading = firstCharSet(node.body);
					for (const prevSet of incomingActive) {
						if (charSetsOverlap(prevSet, leading)) {
							return {
								error: "Overlapping variable/unbounded quantifiers can cause polynomial backtracking",
								outgoingActive: [],
								outgoingImmediate: [],
							};
						}
					}
				} else {
					const bodySet = allBodyCharSet(node.body);
					for (const prevSet of incomingImmediate) {
						if (charSetsEqual(prevSet, bodySet)) {
							return {
								error: "Adjacent identical variable/unbounded quantifiers can cause polynomial backtracking",
								outgoingActive: [],
								outgoingImmediate: [],
							};
						}
					}
				}
			}

			if (node.max > node.min && charSetsOverlap(firstCharSet(node.body), followSet)) {
				const choiceBits = Number.isFinite(node.max) ? Math.max(1, Math.ceil(Math.log2(node.max - node.min + 1))) : 1;
				const capturePenalty = countCapturingGroups(node.body) > 1 ? 1 : 0;
				state.ambiguousChoices += choiceBits + capturePenalty;
				if (state.ambiguousChoices > maxAmbiguousChoices) {
					return {
						error: `Regex exceeds maximum ambiguous branching complexity (${maxAmbiguousChoices})`,
						outgoingActive: [],
						outgoingImmediate: [],
					};
				}
			}

			const bodyFollow = node.max > 1 ? unionCharSets(firstCharSet(node.body), followSet) : followSet;
			const bodyIncoming = node.max === 0 ? [] : incomingActive;
			const bodyImmediate = node.max === 0 ? [] : incomingImmediate;
			const bodyRes = analyzeNode(
				node.body,
				insideRepeatingQuantifier || isRepeating,
				bodyFollow,
				bodyIncoming,
				bodyImmediate,
				state,
				options,
			);
			if (bodyRes.error) return bodyRes;

			const outgoing: CharSet[] = [];
			const outgoingImmediate: CharSet[] = [];
			if (node.min === 0) {
				for (const cs of incomingActive) {
					addUniqueCharSet(outgoing, cs);
				}
				for (const cs of incomingImmediate) {
					addUniqueCharSet(outgoingImmediate, cs);
				}
			}
			if (node.max > 0) {
				for (const cs of bodyRes.outgoingActive) {
					addUniqueCharSet(outgoing, cs);
				}
				for (const cs of bodyRes.outgoingImmediate) {
					addUniqueCharSet(outgoingImmediate, cs);
				}
			}
			if (isVariableRepeating) {
				const bodyAll = allBodyCharSet(node.body);
				addUniqueCharSet(outgoing, bodyAll);
				addUniqueCharSet(outgoingImmediate, bodyAll);
			}
			return { error: null, outgoingActive: outgoing, outgoingImmediate };
		}
	}
}

export function analyzeRegexAst(ast: RegexNode, options: SafeRegexAnalysisOptions = {}): string | null {
	const maxCapturingGroups = options.maxCapturingGroups ?? MAX_REGEX_CAPTURING_GROUPS;
	const totalCaptures = countCapturingGroups(ast);
	if (totalCaptures > maxCapturingGroups) {
		return `Regex capturing group count (${totalCaptures}) exceeds maximum (${maxCapturingGroups})`;
	}
	return analyzeNode(ast, false, emptyCharSet(), [], [], { ambiguousChoices: 0 }, options).error;
}
