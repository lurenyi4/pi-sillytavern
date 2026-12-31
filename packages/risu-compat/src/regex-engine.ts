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

function mapSillyTavernPlacementCode(value: number | string): RegexPlacement | null {
	if (typeof value === "string") {
		const trimmed = value.trim();
		switch (trimmed) {
			case "user_input":
			case "ai_output":
			case "slash_command":
			case "world_info":
			case "prompt":
			case "translation":
				return trimmed;
			case "1":
				return "user_input";
			case "2":
				return "ai_output";
			case "3":
				return "slash_command";
			case "5":
				return "world_info";
			case "6":
				return "prompt";
			default:
				return null;
		}
	}
	switch (value) {
		case 1:
			return "user_input";
		case 2:
			return "ai_output";
		case 3:
			return "slash_command";
		case 5:
			return "world_info";
		case 6:
			return "prompt";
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
	const placements = (script.placement ?? [])
		.map(mapSillyTavernPlacementCode)
		.filter((p): p is RegexPlacement => p !== null);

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
		placement: placements.length > 0 ? placements : ["ai_output"],
		disabled: Boolean(script.disabled),
		markdownOnly: Boolean(script.markdownOnly),
		promptOnly: Boolean(script.promptOnly),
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

function escapeRegExp(literal: string): string {
	return literal.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

const MAX_COMPILED_REGEX_CACHE = 2048;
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
		if (cached.regex) cached.regex.lastIndex = 0;
		return cached;
	}
	let compiled: RegExp | null = null;
	let forceVm = false;
	let reason: string | undefined;
	try {
		let body = rawPattern;
		let flags = "g";
		if (rawPattern.startsWith("/")) {
			const lastSlash = rawPattern.lastIndexOf("/");
			if (lastSlash > 0) {
				const candidateFlags = rawPattern.slice(lastSlash + 1);
				if (/^[gimsuyd]*$/.test(candidateFlags)) {
					body = rawPattern.slice(1, lastSlash);
					flags = candidateFlags;
				}
			}
		}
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
	if (!script.placement.includes(filter.placement)) return false;

	if (options.isEdit && !script.runOnEdit) return false;

	// Scope gating: markdownOnly scripts only run in display/markdown pass;
	// promptOnly scripts only run in prompt/process pass.
	if (script.markdownOnly && !filter.isMarkdown) return false;
	if (script.promptOnly && !filter.isPrompt) return false;

	// If neither markdownOnly nor promptOnly is set on the script, do not run it in markdown-only display pass
	// unless caller explicitly passed placement without markdown-only restriction? Actually in SillyTavern:
	// - markdownOnly=true scripts run ONLY on display
	// - promptOnly=true scripts run ONLY on prompt
	// - neither set: runs on permanent message mutation (editinput / editoutput), not display-only.
	if (filter.isMarkdown && !script.markdownOnly) return false;

	if (options.depth !== undefined) {
		if (script.minDepth !== undefined && options.depth < script.minDepth) return false;
		if (script.maxDepth !== undefined && options.depth > script.maxDepth) return false;
	}

	return true;
}

function applyTrimStrings(value: string, trimStrings: readonly string[]): string {
	let result = value;
	for (const trim of trimStrings) {
		if (!trim) continue;
		result = result.split(trim).join("");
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

	for (const script of scripts) {
		if (current.length > MAX_REGEX_PIPELINE_TEXT_LENGTH) break;
		if (!shouldRunScript(script, filter, options)) continue;

		let patternSource = script.findRegex;
		if (script.substituteRegex === 1 && options.cbsContext) {
			patternSource = evaluateCbs(patternSource, options.cbsContext).text;
		} else if (script.substituteRegex === 2 && options.cbsContext) {
			// Evaluate CBS and escape regex metacharacters in the substituted result
			if (patternSource.startsWith("/") && patternSource.lastIndexOf("/") > 0) {
				const lastSlash = patternSource.lastIndexOf("/");
				const body = patternSource.slice(1, lastSlash);
				const flags = patternSource.slice(lastSlash + 1);
				const evaluated = evaluateCbs(body, options.cbsContext).text;
				patternSource = `/${escapeRegExp(evaluated)}/${flags}`;
			} else {
				patternSource = escapeRegExp(evaluateCbs(patternSource, options.cbsContext).text);
			}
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
					// Last two args of String.prototype.replace callback are offset & input (and optional groups object)
					const trimmedMatch = applyTrimStrings(fullMatch, script.trimStrings);
					let replacement = directives.template.replace(/\{\{match\}\}/gi, trimmedMatch);

					// Support standard $&, $1..$9 capture group references before CBS evaluation
					const stringCaptures: string[] = [];
					for (const arg of captureArgs) {
						if (typeof arg === "number") break;
						stringCaptures.push(typeof arg === "string" ? applyTrimStrings(arg, script.trimStrings) : "");
					}
					replacement = replacement.replace(/\$(&|\d+)/g, (token, ref: string) => {
						if (ref === "&") return trimmedMatch;
						const idx = Number.parseInt(ref, 10) - 1;
						if (idx >= 0 && idx < stringCaptures.length) {
							return stringCaptures[idx];
						}
						return token;
					});

					if ((directives.forceCbs || options.cbsContext) && replacement.includes("{{")) {
						replacement = evaluateCbs(replacement, options.cbsContext ?? {}).text;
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
