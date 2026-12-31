import type { RegexPlacement, RegexScript } from "@pi-sillytavern/core";
import { type CbsContext, evaluateCbs } from "./cbs.ts";
import { MAX_REGEX_INPUT_LENGTH, replaceSafeRegExpWithTimeout, validateSafeRegex } from "./safe-regex.ts";

/**
 * RisuAI customscript entry (from character `extensions.risuai.customScripts` or `.risum` module `regex`).
 */
export interface RisuCustomScript {
	comment?: string;
	in: string;
	out: string;
	type: "editinput" | "editoutput" | "editprocess" | "editdisplay" | "edittrans" | string;
	flag?: string;
	ableFlag?: boolean;
}

/**
 * SillyTavern Regex extension script shape (raw JSON).
 */
export interface RawSillyTavernRegexScript {
	id?: string;
	scriptName?: string;
	findRegex?: string;
	replaceString?: string;
	trimStrings?: string[];
	placement?: Array<number | RegexPlacement>;
	disabled?: boolean;
	markdownOnly?: boolean;
	promptOnly?: boolean;
	runOnEdit?: boolean;
	substituteRegex?: number;
	minDepth?: number | null;
	maxDepth?: number | null;
}

export type RegexStage = "editinput" | "editoutput" | "editprocess" | "editdisplay" | "edittrans";

export interface RegexSideEffects {
	emotions: string[];
	injections: string[];
}

export interface RegexExecutionDiagnostic {
	scriptId: string;
	scriptName: string;
	reason: string;
}

export interface ApplyRegexWithMetadataResult {
	text: string;
	emotions: string[];
	injections: string[];
	diagnostics: RegexExecutionDiagnostic[];
}

export interface ApplyRegexOptions {
	/** RisuAI-style stage OR SillyTavern placement. */
	stage?: RegexStage;
	placement?: RegexPlacement;
	/** Optional character name override (`name2Override` in upstream SillyTavern `getRegexedString`). */
	characterOverride?: string;
	/** Whether this execution is for markdown/display rendering (default: inferred from stage). */
	isMarkdown?: boolean;
	/** Whether this execution is for prompt construction (default: inferred from stage). */
	isPrompt?: boolean;
	/** Whether this execution is triggered during a message edit. */
	isEdit?: boolean;
	/** Message depth from the latest message (0 = newest). Used for minDepth/maxDepth filtering. */
	depth?: number;
	/** Optional CBS context for macro substitution in replacement strings (and findRegex when substituteRegex > 0). */
	cbsContext?: CbsContext;
	/** Optional collector for RisuAI `@@emo <name>` and `@@inject <text>` side-effect directives. */
	sideEffects?: RegexSideEffects;
	/** Optional collector for skipped/invalid/timed-out regex script diagnostics. */
	diagnostics?: RegexExecutionDiagnostic[];
}

/**
 * Upstream SillyTavern `regex_placement` enum (`public/scripts/extensions/regex/engine.js`).
 */
export const REGEX_PLACEMENT = {
	/** @deprecated MD Display is deprecated in upstream SillyTavern; migrated on normalize. */
	MD_DISPLAY: 0,
	USER_INPUT: 1,
	AI_OUTPUT: 2,
	SLASH_COMMAND: 3,
	// 4 - sendAs (legacy; migrated to SLASH_COMMAND)
	WORLD_INFO: 5,
	REASONING: 6,
} as const;

/**
 * Upstream SillyTavern `substitute_find_regex` enum (`public/scripts/extensions/regex/engine.js`).
 */
export const SUBSTITUTE_FIND_REGEX = {
	NONE: 0,
	RAW: 1,
	ESCAPED: 2,
} as const;

const ALL_ACTIVE_ST_PLACEMENTS: readonly RegexPlacement[] = [
	"user_input",
	"ai_output",
	"slash_command",
	"world_info",
	"reasoning",
];

/**
 * Upstream SillyTavern `sanitizeRegexMacro` (`public/scripts/extensions/regex/engine.js`).
 * Escapes regex metacharacters and control whitespace inside substituted macro values
 * when `substituteRegex === SUBSTITUTE_FIND_REGEX.ESCAPED` (2).
 */
export function sanitizeRegexMacro(x: string): string {
	return x.replaceAll(/[\n\r\t\v\f\0.^$*+?{}[\]\\/|()]/gs, (s) => {
		switch (s) {
			case "\n":
				return "\\n";
			case "\r":
				return "\\r";
			case "\t":
				return "\\t";
			case "\v":
				return "\\v";
			case "\f":
				return "\\f";
			case "\0":
				return "\\0";
			default:
				return `\\${s}`;
		}
	});
}

function mapSillyTavernPlacementCode(value: number | string): RegexPlacement | null {
	if (typeof value === "string") {
		const trimmed = value.trim();
		switch (trimmed) {
			case "md_display":
			case "user_input":
			case "ai_output":
			case "slash_command":
			case "world_info":
			case "reasoning":
			case "prompt":
			case "translation":
				return trimmed;
			case "0":
				return "md_display";
			case "1":
				return "user_input";
			case "2":
				return "ai_output";
			case "3":
			case "4":
				return "slash_command";
			case "5":
				return "world_info";
			case "6":
				return "reasoning";
			default:
				return null;
		}
	}
	switch (value) {
		case 0:
			return "md_display";
		case 1:
			return "user_input";
		case 2:
			return "ai_output";
		case 3:
		case 4:
			return "slash_command";
		case 5:
			return "world_info";
		case 6:
			return "reasoning";
		default:
			return null;
	}
}

function formatFindRegex(pattern: string, flag?: string, ableFlag?: boolean): string {
	if (!pattern) return "";
	if (ableFlag && flag !== undefined) {
		const cleanedFlags = flag.replace(/[^gimsuyd]/g, "");
		return `/${pattern}/${cleanedFlags}`;
	}
	// If pattern already looks like /.../flags, keep as-is
	if (pattern.startsWith("/") && pattern.lastIndexOf("/") > 0) {
		const tail = pattern.slice(pattern.lastIndexOf("/") + 1);
		if (/^[gimsuyd]*$/.test(tail)) {
			return pattern;
		}
	}
	return `/${pattern}/g`;
}

/**
 * Normalizes a RisuAI `customscript` entry into `@pi-sillytavern/core`'s `RegexScript`.
 */
export function normalizeRisuScript(script: RisuCustomScript, index = 0): RegexScript {
	const type = script.type ?? "editoutput";
	let placement: RegexPlacement[] = ["ai_output"];
	let markdownOnly = false;
	let promptOnly = false;

	switch (type) {
		case "editinput":
			placement = ["user_input"];
			break;
		case "editoutput":
			placement = ["ai_output"];
			break;
		case "editprocess":
			placement = ["prompt"];
			promptOnly = true;
			break;
		case "editdisplay":
			placement = ["ai_output"];
			markdownOnly = true;
			break;
		case "edittrans":
			placement = ["translation"];
			break;
		default:
			placement = ["ai_output"];
			break;
	}

	return {
		id: `risu-script-${index}`,
		scriptName: script.comment ?? `Risu Script ${index + 1}`,
		findRegex: formatFindRegex(script.in ?? "", script.flag, script.ableFlag),
		replaceString: script.out ?? "",
		trimStrings: [],
		placement,
		disabled: false,
		markdownOnly,
		promptOnly,
		runOnEdit: true,
		substituteRegex: 0,
	};
}

function parseOptionalDepth(value: unknown): number | undefined {
	if (typeof value === "number" && Number.isFinite(value)) return value;
	if (typeof value === "string") {
		const trimmed = value.trim();
		if (!trimmed) return undefined;
		const parsed = Number(trimmed);
		if (Number.isFinite(parsed)) return parsed;
	}
	return undefined;
}

/**
 * Normalizes a SillyTavern Regex extension script into `@pi-sillytavern/core`'s `RegexScript`.
 */
export function normalizeSillyTavernRegexScript(script: RawSillyTavernRegexScript, index = 0): RegexScript {
	let placements = (script.placement ?? [])
		.map(mapSillyTavernPlacementCode)
		.filter((p): p is RegexPlacement => p !== null);

	let markdownOnly = Boolean(script.markdownOnly);
	let promptOnly = Boolean(script.promptOnly);

	// Upstream SillyTavern legacy MD_DISPLAY (0) migration (public/scripts/extensions/regex/index.js)
	if (placements.includes("md_display")) {
		placements = placements.length === 1 ? [...ALL_ACTIVE_ST_PLACEMENTS] : placements.filter((p) => p !== "md_display");
		markdownOnly = true;
		promptOnly = true;
	}

	// Deduplicate placements while preserving order
	const dedupedPlacements = Array.from(new Set(placements));

	const minDepth = parseOptionalDepth(script.minDepth);
	const maxDepth = parseOptionalDepth(script.maxDepth);

	return {
		id: script.id || `st-regex-${index}`,
		scriptName: script.scriptName || `Regex Script ${index + 1}`,
		findRegex: script.findRegex ?? "",
		replaceString: script.replaceString ?? "",
		trimStrings: Array.isArray(script.trimStrings)
			? script.trimStrings.filter((s): s is string => typeof s === "string")
			: [],
		placement: dedupedPlacements.length > 0 ? dedupedPlacements : ["ai_output"],
		disabled: Boolean(script.disabled),
		markdownOnly,
		promptOnly,
		runOnEdit: script.runOnEdit ?? true,
		substituteRegex: typeof script.substituteRegex === "number" ? script.substituteRegex : 0,
		...(minDepth !== undefined ? { minDepth } : {}),
		...(maxDepth !== undefined ? { maxDepth } : {}),
	};
}

/**
 * Auto-detects and normalizes an array of RisuAI `customscript` or SillyTavern regex scripts.
 */
export function normalizeRegexScripts(scripts: readonly unknown[]): RegexScript[] {
	const out: RegexScript[] = [];
	for (let i = 0; i < scripts.length; i++) {
		const item = scripts[i];
		if (typeof item !== "object" || item === null) continue;
		const rec = item as Record<string, unknown>;
		if (typeof rec.in === "string" && typeof rec.out === "string") {
			out.push(normalizeRisuScript(rec as unknown as RisuCustomScript, i));
		} else if (typeof rec.findRegex === "string" || typeof rec.replaceString === "string") {
			out.push(normalizeSillyTavernRegexScript(rec as RawSillyTavernRegexScript, i));
		}
	}
	return out;
}

const VALID_JS_REGEX_FLAGS_RE = /^(?!.*?(.).*?\1)[dgimsuvy]+$/;

/**
 * Parses a regex string matching upstream SillyTavern's `regexFromString` (`public/scripts/utils.js`),
 * with multiline support for `/pattern/flags` literals:
 * - `/pattern/flags` with valid unique JS flags -> `{ body: pattern, flags }`
 * - `/pattern/invalid` -> falls back to `{ body: input, flags: "" }`
 * - Plain `pattern` without `/.../` delimiters -> `{ body: input, flags: "" }`
 */
export function parseRegexFromString(input: string): { body: string; flags: string } | null {
	if (!input) return null;
	if (input.startsWith("/")) {
		const lastSlash = input.lastIndexOf("/");
		if (lastSlash > 0) {
			const candidateBody = input.slice(1, lastSlash);
			const candidateFlags = input.slice(lastSlash + 1);
			if (!candidateFlags || VALID_JS_REGEX_FLAGS_RE.test(candidateFlags)) {
				return { body: candidateBody, flags: candidateFlags };
			}
			// Invalid flags: match upstream SillyTavern fallback `RegExp(input)`
			return { body: input, flags: "" };
		}
	}
	return { body: input, flags: "" };
}

const MAX_COMPILED_REGEX_CACHE = 1000;
const MAX_ST_REGEX_PATTERN_LENGTH = 8_192;
const MAX_REGEX_PIPELINE_TEXT_LENGTH = Math.max(MAX_REGEX_INPUT_LENGTH, 512_000);
const COMPILED_REGEX_CACHE = new Map<string, { regex: RegExp | null; forceVm: boolean; reason?: string }>();

/**
 * Detects adjacent or optional-only-separated overlapping quantifier chains like
 * `(a+)(a+)`, `(?:a+)(?:a+)`, `(a+)b?(a+)`, `(.*)(.*)` while allowing real-world
 * SillyTavern tag/delimiter-separated patterns like `\s*<KURO>([\s\S]*?)</KURO>\s*`.
 */
const ADJACENT_QUANTIFIER_HAZARD_RE =
	/(?:[*+]|\{\d+,\d*\})\??\)?(?:\s*|\(\?:[^)]+\)\?|\\?.?\?)\(?(?:\?:)?(?:\\.|\[[^\]]+\]|[^()|*+?{}])(?:[*+]|\{\d+,\d*\})/;

const RELAXED_ST_REGEX_OPTIONS = {
	maxPatternLength: MAX_ST_REGEX_PATTERN_LENGTH,
	allowLookarounds: true,
	allowBackreferences: true,
	maxCapturingGroups: 64,
	maxAmbiguousChoices: 16,
	allowSeparatedOverlappingQuantifiers: true,
} as const;

function compileRegex(rawPattern: string): { regex: RegExp | null; forceVm: boolean; reason?: string } {
	if (!rawPattern) return { regex: null, forceVm: false, reason: "Empty regex pattern" };
	const cached = COMPILED_REGEX_CACHE.get(rawPattern);
	if (cached !== undefined) {
		// Upstream RegexProvider LRU: move hit to end & reset lastIndex for global/sticky regexes
		COMPILED_REGEX_CACHE.delete(rawPattern);
		COMPILED_REGEX_CACHE.set(rawPattern, cached);
		if (cached.regex && (cached.regex.global || cached.regex.sticky)) {
			cached.regex.lastIndex = 0;
		}
		return cached;
	}
	let compiled: RegExp | null = null;
	let forceVm = false;
	let reason: string | undefined;
	try {
		const parsed = parseRegexFromString(rawPattern);
		if (!parsed) {
			return { regex: null, forceVm: false, reason: "Empty regex pattern" };
		}
		const { body, flags } = parsed;
		const strictSafety = validateSafeRegex(body, flags);
		if (strictSafety.safe) {
			compiled = new RegExp(body, flags);
		} else if (!ADJACENT_QUANTIFIER_HAZARD_RE.test(body)) {
			const relaxedSafety = validateSafeRegex(body, flags, RELAXED_ST_REGEX_OPTIONS);
			if (relaxedSafety.safe) {
				compiled = new RegExp(body, flags);
				forceVm = true;
			} else {
				reason = relaxedSafety.reason;
			}
		} else {
			reason = strictSafety.reason;
		}
	} catch (err) {
		compiled = null;
		reason = err instanceof Error ? err.message : String(err);
	}
	if (COMPILED_REGEX_CACHE.size >= MAX_COMPILED_REGEX_CACHE) {
		const oldestKey = COMPILED_REGEX_CACHE.keys().next().value;
		if (oldestKey !== undefined) {
			COMPILED_REGEX_CACHE.delete(oldestKey);
		}
	}
	const entry = { regex: compiled, forceVm, reason };
	COMPILED_REGEX_CACHE.set(rawPattern, entry);
	return entry;
}

function resolveFilterContext(options: ApplyRegexOptions): {
	placement: RegexPlacement;
	isMarkdown: boolean;
	isPrompt: boolean;
} {
	if (options.stage) {
		switch (options.stage) {
			case "editinput":
				return {
					placement: options.placement ?? "user_input",
					isMarkdown: options.isMarkdown ?? false,
					isPrompt: options.isPrompt ?? false,
				};
			case "editoutput":
				return {
					placement: options.placement ?? "ai_output",
					isMarkdown: options.isMarkdown ?? false,
					isPrompt: options.isPrompt ?? false,
				};
			case "editprocess":
				return {
					placement: options.placement ?? "prompt",
					isMarkdown: options.isMarkdown ?? false,
					isPrompt: options.isPrompt ?? true,
				};
			case "editdisplay":
				return {
					placement: options.placement ?? "ai_output",
					isMarkdown: options.isMarkdown ?? true,
					isPrompt: options.isPrompt ?? false,
				};
			case "edittrans":
				return {
					placement: options.placement ?? "translation",
					isMarkdown: options.isMarkdown ?? false,
					isPrompt: options.isPrompt ?? false,
				};
		}
	}

	return {
		placement: options.placement ?? "ai_output",
		isMarkdown: options.isMarkdown ?? false,
		isPrompt: options.isPrompt ?? false,
	};
}

function shouldRunScript(
	script: RegexScript,
	filter: { placement: RegexPlacement; isMarkdown: boolean; isPrompt: boolean },
	options: ApplyRegexOptions,
): boolean {
	if (script.disabled || !script.findRegex) return false;

	// Exact upstream SillyTavern `getRegexedString` mode gating (`public/scripts/extensions/regex/engine.js:348-355`):
	// - markdownOnly scripts run when isMarkdown is true (even if promptOnly is also true)
	// - promptOnly scripts run when isPrompt is true (even if markdownOnly is also true)
	// - scripts with neither flag run ONLY when !isMarkdown && !isPrompt (permanent mutation pass)
	const matchesMode =
		(script.markdownOnly && filter.isMarkdown) ||
		(script.promptOnly && filter.isPrompt) ||
		(!script.markdownOnly && !script.promptOnly && !filter.isMarkdown && !filter.isPrompt);
	if (!matchesMode) return false;

	if (options.isEdit && !script.runOnEdit) return false;

	// Exact upstream SillyTavern depth bounds (`engine.js:362-372`):
	// minDepth is enforced when >= -1; maxDepth is enforced when >= 0 (negative maxDepth = unbounded).
	if (typeof options.depth === "number" && Number.isFinite(options.depth)) {
		if (
			script.minDepth !== undefined &&
			script.minDepth !== null &&
			!Number.isNaN(script.minDepth) &&
			script.minDepth >= -1 &&
			options.depth < script.minDepth
		) {
			return false;
		}
		if (
			script.maxDepth !== undefined &&
			script.maxDepth !== null &&
			!Number.isNaN(script.maxDepth) &&
			script.maxDepth >= 0 &&
			options.depth > script.maxDepth
		) {
			return false;
		}
	}

	if (!script.placement.includes(filter.placement)) return false;

	return true;
}

function filterString(value: string, trimStrings: readonly string[], cbsContext?: CbsContext): string {
	let result = value;
	for (const trim of trimStrings) {
		if (!trim) continue;
		const subTrim = cbsContext && trim.includes("{{") ? evaluateCbs(trim, cbsContext).text : trim;
		if (!subTrim) continue;
		result = result.replaceAll(subTrim, "");
	}
	return result;
}

interface ParsedReplacementDirectives {
	template: string;
	forceCbs: boolean;
	noEndNl: boolean;
	moveTop: boolean;
	moveBottom: boolean;
}

const CBS_DIRECTIVE_RE = /<cbs>/gi;
const NO_END_NL_DIRECTIVE_RE = /<no_end_nl>/gi;
const MOVE_TOP_DIRECTIVE_RE = /(?:^|\r?\n)?@@move_top[ \t]*(?:\r?\n)?/gi;
const MOVE_BOTTOM_DIRECTIVE_RE = /(?:^|\r?\n)?@@move_bottom[ \t]*(?:\r?\n)?/gi;
const EMO_DIRECTIVE_RE = /(?:^|(?<=\n))[ \t]*@@emo[ \t]+([^\r\n]+?)[ \t]*(?:\r?\n|$)|@@emo[ \t]+([^\s]+)/gi;
const INJECT_DIRECTIVE_RE = /(?:^|(?<=\n))[ \t]*@@inject[ \t]+([^\r\n]+?)[ \t]*(?:\r?\n|$)|@@inject[ \t]+([^\r\n]+)/gi;

function parseReplacementDirectives(rawReplace: string): ParsedReplacementDirectives {
	let template = rawReplace;
	const forceCbs = CBS_DIRECTIVE_RE.test(template);
	CBS_DIRECTIVE_RE.lastIndex = 0;
	if (forceCbs) {
		template = template.replace(CBS_DIRECTIVE_RE, "");
	}

	const noEndNl = NO_END_NL_DIRECTIVE_RE.test(template);
	NO_END_NL_DIRECTIVE_RE.lastIndex = 0;
	if (noEndNl) {
		template = template.replace(NO_END_NL_DIRECTIVE_RE, "");
	}

	const moveTop = MOVE_TOP_DIRECTIVE_RE.test(template);
	MOVE_TOP_DIRECTIVE_RE.lastIndex = 0;
	if (moveTop) {
		template = template.replace(MOVE_TOP_DIRECTIVE_RE, "");
	}

	const moveBottom = MOVE_BOTTOM_DIRECTIVE_RE.test(template);
	MOVE_BOTTOM_DIRECTIVE_RE.lastIndex = 0;
	if (moveBottom) {
		template = template.replace(MOVE_BOTTOM_DIRECTIVE_RE, "");
	}

	return { template, forceCbs, noEndNl, moveTop, moveBottom };
}

function extractSideEffectDirectives(value: string, sideEffects?: RegexSideEffects): string {
	let out = value;
	if (out.includes("@@emo")) {
		out = out.replace(EMO_DIRECTIVE_RE, (_match, lineName?: string, inlineName?: string) => {
			const emo = (lineName ?? inlineName ?? "").trim();
			if (emo && sideEffects) {
				sideEffects.emotions.push(emo);
			}
			return "";
		});
	}
	if (out.includes("@@inject")) {
		out = out.replace(INJECT_DIRECTIVE_RE, (_match, lineText?: string, inlineText?: string) => {
			const inj = (lineText ?? inlineText ?? "").trim();
			if (inj && sideEffects) {
				sideEffects.injections.push(inj);
			}
			return "";
		});
	}
	return out;
}

/**
 * Safely applies a sequence of normalized `RegexScript`s to `text`, with stage/placement filtering,
 * depth bounds, `substituteRegex`, `trimStrings`, `{{match}}`, CBS macro substitution, and RisuAI
 * replacement directives (`<cbs>`, `<no_end_nl>`, `@@move_top`, `@@move_bottom`, `@@emo`, `@@inject`).
 */
export function applyRegexScripts(
	text: string,
	scripts: readonly RegexScript[],
	options: ApplyRegexOptions = {},
): string {
	if (scripts.length === 0 || text.length > MAX_REGEX_PIPELINE_TEXT_LENGTH) return text;
	const filter = resolveFilterContext(options);
	let current = text;

	const effectiveCbsContext: CbsContext | undefined =
		options.characterOverride !== undefined
			? { ...(options.cbsContext ?? {}), char: options.characterOverride }
			: options.cbsContext;

	for (const script of scripts) {
		if (current.length > MAX_REGEX_PIPELINE_TEXT_LENGTH) break;
		if (!shouldRunScript(script, filter, options)) continue;

		let patternSource = script.findRegex;
		const subMode = Number(script.substituteRegex);
		if (subMode === SUBSTITUTE_FIND_REGEX.RAW && effectiveCbsContext) {
			patternSource = evaluateCbs(patternSource, effectiveCbsContext).text;
		} else if (subMode === SUBSTITUTE_FIND_REGEX.ESCAPED && effectiveCbsContext) {
			// Upstream SillyTavern `substituteParamsExtended(findRegex, {}, sanitizeRegexMacro)`:
			// escape regex metacharacters ONLY in substituted macro values, preserving findRegex syntax.
			patternSource = evaluateCbs(patternSource, {
				...effectiveCbsContext,
				macroValueTransform: sanitizeRegexMacro,
			}).text;
		}

		const compiled = compileRegex(patternSource);
		if (!compiled.regex) {
			options.diagnostics?.push({
				scriptId: script.id,
				scriptName: script.scriptName,
				reason: compiled.reason ?? "Failed to compile regex pattern",
			});
			continue;
		}

		const directives = parseReplacementDirectives(script.replaceString);
		const movedTopChunks: string[] = [];
		const movedBottomChunks: string[] = [];

		try {
			current = replaceSafeRegExpWithTimeout(
				current,
				compiled.regex,
				(fullMatch, ...captureArgs: unknown[]) => {
					// Upstream SillyTavern `runRegexScript` (`engine.js:419-445`):
					// 1. Replace `{{match}}` with `$0` first.
					// 2. Resolve `$0`, `$&`, `$1..$N`, and `$<groupName>` in a SINGLE pass
					//    so `$1` inside matched text is never re-expanded, and trim each matched group.
					// 3. Evaluate macros (`substituteParams` / CBS) at the end.
					const stringCaptures: Array<string | undefined> = [];
					let namedGroups: Record<string, string | undefined> | undefined;
					for (let i = 0; i < captureArgs.length; i++) {
						const arg = captureArgs[i];
						if (typeof arg === "number") {
							const maybeGroups = captureArgs[i + 2];
							if (maybeGroups && typeof maybeGroups === "object") {
								namedGroups = maybeGroups as Record<string, string | undefined>;
							}
							break;
						}
						stringCaptures.push(typeof arg === "string" ? arg : undefined);
					}

					const templateWithMatch = directives.template.replace(/\{\{match\}\}/gi, "$0");
					let replacement = templateWithMatch.replace(
						/\$(\d+)|\$<([^>]+)>|\$&/g,
						(_token, num?: string, groupName?: string) => {
							let matchedValue: string | undefined;
							if (num !== undefined) {
								const groupIndex = Number(num);
								matchedValue = groupIndex === 0 ? fullMatch : stringCaptures[groupIndex - 1];
							} else if (groupName !== undefined) {
								matchedValue = namedGroups?.[groupName];
							} else {
								// `$&` alias for full match
								matchedValue = fullMatch;
							}
							if (!matchedValue) {
								return "";
							}
							return filterString(matchedValue, script.trimStrings, effectiveCbsContext);
						},
					);

					if ((directives.forceCbs || effectiveCbsContext) && replacement.includes("{{")) {
						replacement = evaluateCbs(replacement, effectiveCbsContext ?? {}).text;
					}

					replacement = extractSideEffectDirectives(replacement, options.sideEffects);

					if (directives.noEndNl) {
						replacement = replacement.replace(/\r?\n$/, "");
					}

					if (directives.moveTop) {
						if (replacement) movedTopChunks.push(replacement);
						return "";
					}
					if (directives.moveBottom) {
						if (replacement) movedBottomChunks.push(replacement);
						return "";
					}

					return replacement;
				},
				{ maxInputLength: MAX_REGEX_PIPELINE_TEXT_LENGTH, forceVm: compiled.forceVm },
			);

			if (movedTopChunks.length > 0) {
				current = `${movedTopChunks.join("\n")}${current ? `\n${current}` : ""}`;
			}
			if (movedBottomChunks.length > 0) {
				current = `${current}${current ? "\n" : ""}${movedBottomChunks.join("\n")}`;
			}
		} catch (err) {
			// Never fail the pipeline on runtime regex issues, but record diagnostic
			options.diagnostics?.push({
				scriptId: script.id,
				scriptName: script.scriptName,
				reason: err instanceof Error ? err.message : String(err),
			});
		}
	}

	return current;
}

/**
 * Upstream SillyTavern-compatible `getRegexedString` wrapper over `applyRegexScripts`.
 */
export function getRegexedString(
	rawString: string,
	placement: RegexPlacement | number,
	params: {
		scripts: readonly RegexScript[];
		characterOverride?: string;
		isMarkdown?: boolean;
		isPrompt?: boolean;
		isEdit?: boolean;
		depth?: number;
		cbsContext?: CbsContext;
		diagnostics?: RegexExecutionDiagnostic[];
	},
): string {
	if (typeof rawString !== "string") return "";
	if (!rawString) return rawString;
	const resolvedPlacement = typeof placement === "number" ? mapSillyTavernPlacementCode(placement) : placement;
	if (!resolvedPlacement) return rawString;
	return applyRegexScripts(rawString, params.scripts, {
		placement: resolvedPlacement,
		characterOverride: params.characterOverride,
		isMarkdown: params.isMarkdown,
		isPrompt: params.isPrompt,
		isEdit: params.isEdit,
		depth: params.depth,
		cbsContext: params.cbsContext,
		diagnostics: params.diagnostics,
	});
}

/**
 * Applies `RegexScript`s and returns both the transformed text and collected RisuAI
 * side-effect directives (`@@emo`, `@@inject`) plus any execution diagnostics.
 */
export function applyRegexScriptsWithMetadata(
	text: string,
	scripts: readonly RegexScript[],
	options: Omit<ApplyRegexOptions, "sideEffects" | "diagnostics"> = {},
): ApplyRegexWithMetadataResult {
	const sideEffects: RegexSideEffects = { emotions: [], injections: [] };
	const diagnostics: RegexExecutionDiagnostic[] = [];
	const resultText = applyRegexScripts(text, scripts, { ...options, sideEffects, diagnostics });
	return {
		text: resultText,
		emotions: sideEffects.emotions,
		injections: sideEffects.injections,
		diagnostics,
	};
}
