import {
	createSafeRegExp,
	MAX_REGEX_INPUT_LENGTH,
	type MessageRole,
	replaceSafeRegExpWithTimeout,
	testSafeRegExpWithTimeout,
} from "@pi-sillytavern/core";
import type { PromptMessage, PromptTier } from "@pi-sillytavern/prompt-engine";

export interface ParsedDecorators {
	activate: boolean;
	dontActivate: boolean;
	conditions: string[];
	iframe: boolean;
	iframeOptions?: string;
	preload: boolean;
	onlyPreload: boolean;
	dontPreload: boolean;
	isPrivate: boolean;
	messageFormatting: boolean;
	alwaysEnabled: boolean;
	generateBefore: boolean;
	generateAfter: boolean;
	renderBefore: boolean;
	renderAfter: boolean;
	/** Explicit pi-sillytavern cache-tier override (`@@cache_tier 0|1|2`). */
	cacheTier?: PromptTier;
	/** Any unknown `@@...` decorators preserved for diagnostics. */
	unknownDecorators: string[];
	/** Content with all recognized `@@` decorator lines stripped. */
	cleanContent: string;
}

export type InjectPosition = "before" | "after" | "replace" | "in_chat" | "before_prompt" | "after_prompt";

export interface InjectDirective {
	pos: InjectPosition;
	target?: string;
	regex?: string;
	depth?: number;
	role: MessageRole;
	order: number;
	tier: PromptTier;
	content: string;
}

export interface ParsedInjectDirectivesResult {
	directives: InjectDirective[];
	contentWithoutDirectives: string;
}

const DECORATOR_LINE_RE = /^[ \t]*@@([a-zA-Z_][a-zA-Z0-9_]*)(?:[ \t]+(.*))?$/;
const INJECT_HEADER_RE = /^[ \t]*@INJECT\b(.*)$/i;
const END_INJECT_RE = /^[ \t]*@END_INJECT\b/i;

/**
 * Parses ST-Prompt-Template `@@` decorators from a lorebook entry or prompt block.
 */
export function parseDecorators(content: string): ParsedDecorators {
	const result: ParsedDecorators = {
		activate: false,
		dontActivate: false,
		conditions: [],
		iframe: false,
		preload: false,
		onlyPreload: false,
		dontPreload: false,
		isPrivate: false,
		messageFormatting: false,
		alwaysEnabled: false,
		generateBefore: false,
		generateAfter: false,
		renderBefore: false,
		renderAfter: false,
		unknownDecorators: [],
		cleanContent: "",
	};

	const lines = content.split(/\r?\n/);
	const keptLines: string[] = [];

	for (const line of lines) {
		const match = DECORATOR_LINE_RE.exec(line);
		if (!match) {
			keptLines.push(line);
			continue;
		}

		const name = match[1].toLowerCase();
		const arg = (match[2] ?? "").trim();

		switch (name) {
			case "activate":
				result.activate = true;
				break;
			case "dont_activate":
				result.dontActivate = true;
				break;
			case "if":
				if (arg) result.conditions.push(arg);
				break;
			case "iframe":
				result.iframe = true;
				if (arg) result.iframeOptions = arg;
				break;
			case "preload":
				result.preload = true;
				break;
			case "only_preload":
				result.onlyPreload = true;
				break;
			case "dont_preload":
				result.dontPreload = true;
				break;
			case "private":
				result.isPrivate = true;
				break;
			case "message_formatting":
				result.messageFormatting = true;
				break;
			case "always_enabled":
				result.alwaysEnabled = true;
				break;
			case "generate_before":
				result.generateBefore = true;
				break;
			case "generate_after":
				result.generateAfter = true;
				break;
			case "render_before":
				result.renderBefore = true;
				break;
			case "render_after":
				result.renderAfter = true;
				break;
			case "cache_tier": {
				const parsed = Number.parseInt(arg, 10);
				if (parsed === 0 || parsed === 1 || parsed === 2) {
					result.cacheTier = parsed;
				}
				break;
			}
			default:
				result.unknownDecorators.push(`@@${name}${arg ? ` ${arg}` : ""}`);
				keptLines.push(line);
				break;
		}
	}

	result.cleanContent = keptLines.join("\n").replace(/^\n+/, "");
	return result;
}

function parseInjectAttributes(attrString: string): { attrs: Record<string, string>; trailingText: string } {
	const attrs: Record<string, string> = {};
	let i = 0;
	const str = attrString.trim();

	while (i < str.length) {
		while (i < str.length && /\s/.test(str[i])) i++;
		if (i >= str.length) break;

		const keyStart = i;
		while (i < str.length && /[a-zA-Z0-9_-]/.test(str[i])) i++;
		if (i >= str.length || str[i] !== "=") {
			// Remaining string is inline content
			return { attrs, trailingText: str.slice(keyStart).trim() };
		}
		const key = str.slice(keyStart, i).toLowerCase();
		i++; // skip '='

		let val = "";
		if (str[i] === '"' || str[i] === "'") {
			const quote = str[i++];
			while (i < str.length && str[i] !== quote) {
				if (str[i] === "\\" && i + 1 < str.length) {
					i++;
				}
				val += str[i++];
			}
			if (str[i] === quote) i++;
		} else {
			while (i < str.length && !/\s/.test(str[i])) {
				val += str[i++];
			}
		}
		attrs[key] = val;
	}

	return { attrs, trailingText: "" };
}

function normalizeRole(raw?: string): MessageRole {
	if (raw === "user" || raw === "assistant" || raw === "system") return raw;
	return "system";
}

function normalizePosition(raw?: string): InjectPosition {
	switch (raw?.toLowerCase()) {
		case "before":
		case "after":
		case "replace":
		case "in_chat":
		case "before_prompt":
		case "after_prompt":
			return raw.toLowerCase() as InjectPosition;
		default:
			return "in_chat";
	}
}

/**
 * Parses `@INJECT pos=<...> target=<...> regex=<...> depth=<...> role=<...>` directives.
 * Supports both inline body text on the same line and multi-line bodies terminated by
 * `@END_INJECT`, the next `@INJECT`, or end-of-content.
 */
export function parseInjectDirectives(content: string): ParsedInjectDirectivesResult {
	const lines = content.split(/\r?\n/);
	const directives: InjectDirective[] = [];
	const keptLines: string[] = [];

	let activeHeader: { attrs: Record<string, string>; bodyLines: string[] } | null = null;

	const flushActive = () => {
		if (!activeHeader) return;
		const { attrs, bodyLines } = activeHeader;
		const body = bodyLines.join("\n").trim();
		const parsedDepth = attrs.depth !== undefined ? Number.parseInt(attrs.depth, 10) : undefined;
		const parsedOrder = attrs.order !== undefined ? Number.parseInt(attrs.order, 10) : 100;
		const parsedTier = attrs.tier !== undefined ? Number.parseInt(attrs.tier, 10) : 2;
		const tier: PromptTier = parsedTier === 0 || parsedTier === 1 || parsedTier === 2 ? parsedTier : 2;

		directives.push({
			pos: normalizePosition(attrs.pos),
			...(attrs.target ? { target: attrs.target } : {}),
			...(attrs.regex ? { regex: attrs.regex } : {}),
			...(parsedDepth !== undefined && Number.isFinite(parsedDepth) ? { depth: parsedDepth } : {}),
			role: normalizeRole(attrs.role),
			order: Number.isFinite(parsedOrder) ? parsedOrder : 100,
			tier,
			content: body,
		});
		activeHeader = null;
	};

	for (const line of lines) {
		if (END_INJECT_RE.test(line)) {
			flushActive();
			continue;
		}
		const match = INJECT_HEADER_RE.exec(line);
		if (match) {
			flushActive();
			const { attrs, trailingText } = parseInjectAttributes(match[1] ?? "");
			activeHeader = {
				attrs,
				bodyLines: trailingText ? [trailingText] : [],
			};
			continue;
		}
		if (activeHeader) {
			activeHeader.bodyLines.push(line);
		} else {
			keptLines.push(line);
		}
	}

	flushActive();

	return {
		directives,
		contentWithoutDirectives: keptLines.join("\n").trim(),
	};
}

function parseRegexLiteral(raw: string): RegExp | null {
	const trimmed = raw.trim();
	if (!trimmed) return null;
	if (trimmed.startsWith("/") && trimmed.lastIndexOf("/") > 0) {
		const last = trimmed.lastIndexOf("/");
		const pattern = trimmed.slice(1, last);
		const flags = Array.from(
			new Set(
				trimmed
					.slice(last + 1)
					.replace(/<[^>]*>/g, "")
					.replace(/[^gimsuyd]/g, ""),
			),
		).join("");
		try {
			return createSafeRegExp(pattern, flags);
		} catch {
			return null;
		}
	}
	try {
		return createSafeRegExp(trimmed, "g");
	} catch {
		return null;
	}
}

/**
 * Applies parsed `@INJECT` directives to a list of compiled prompt blocks,
 * or appends them as Tier 2 volatile injections when no target matches.
 */
export function applyInjectDirectives(
	blocks: readonly PromptMessage[],
	directives: readonly InjectDirective[],
): {
	blocks: PromptMessage[];
	fallbackTier2Injections: PromptMessage[];
	warnings: string[];
} {
	const out = blocks.map((b) => ({ ...b }));
	const fallbackTier2Injections: PromptMessage[] = [];
	const warnings: string[] = [];

	const sorted = [...directives].sort((a, b) => a.order - b.order);

	for (const directive of sorted) {
		if (!directive.content) continue;

		if (directive.target) {
			const idx = out.findIndex(
				(b) =>
					b.source === directive.target || b.source?.endsWith(`.${directive.target}`) || b.name === directive.target,
			);
			if (idx >= 0) {
				const targetBlock = out[idx];
				if (targetBlock.tier === 0) {
					warnings.push(
						`@INJECT targeting Tier 0 block "${directive.target}" routed to Tier 2 or mutates static prefix; verify cache stability.`,
					);
				}

				if (directive.regex) {
					const re = parseRegexLiteral(directive.regex);
					if (re) {
						if (targetBlock.content.length <= MAX_REGEX_INPUT_LENGTH) {
							try {
								out[idx] = {
									...targetBlock,
									content: replaceSafeRegExpWithTimeout(targetBlock.content, re, directive.content),
								};
							} catch {
								// Timed-out or oversized untrusted regex leaves target block unchanged
							}
						}
						continue;
					}
				}

				if (directive.pos === "before") {
					out.splice(idx, 0, {
						role: directive.role,
						content: directive.content,
						tier: targetBlock.tier,
						source: `inject.before.${directive.target}`,
					});
				} else if (directive.pos === "after") {
					out.splice(idx + 1, 0, {
						role: directive.role,
						content: directive.content,
						tier: targetBlock.tier,
						source: `inject.after.${directive.target}`,
					});
				} else if (directive.pos === "replace") {
					out[idx] = {
						...targetBlock,
						content: directive.content,
					};
				} else {
					fallbackTier2Injections.push({
						role: directive.role,
						content: directive.content,
						tier: 2,
						source: `inject.${directive.pos}`,
					});
				}
				continue;
			}
		}

		// Regex-only directive across Tier 2 blocks (avoids mutating Tier 0 unless targeted explicitly)
		if (directive.regex && !directive.target) {
			const re = parseRegexLiteral(directive.regex);
			if (re) {
				let matched = false;
				for (let i = 0; i < out.length; i++) {
					if (out[i].tier !== 2 || out[i].content.length > MAX_REGEX_INPUT_LENGTH) continue;
					try {
						re.lastIndex = 0;
						if (testSafeRegExpWithTimeout(re, out[i].content)) {
							re.lastIndex = 0;
							out[i] = {
								...out[i],
								content: replaceSafeRegExpWithTimeout(out[i].content, re, directive.content),
							};
							matched = true;
						}
					} catch {
						// Timed-out or oversized untrusted regex skips this block safely
					}
				}
				if (matched) continue;
			}
		}

		// Honor @INJECT pos=in_chat depth when depth > 0 and history (Tier 1) messages exist
		if (directive.pos === "in_chat" && !directive.target && directive.depth !== undefined && directive.depth > 0) {
			let firstTier1Idx = -1;
			let lastTier1Idx = -1;
			for (let i = 0; i < out.length; i++) {
				if (out[i].tier === 1) {
					if (firstTier1Idx === -1) firstTier1Idx = i;
					lastTier1Idx = i;
				}
			}
			if (firstTier1Idx !== -1 && lastTier1Idx !== -1) {
				const insertIdx = Math.max(firstTier1Idx, lastTier1Idx + 1 - directive.depth);
				out.splice(insertIdx, 0, {
					role: directive.role,
					content: directive.content,
					tier: 1,
					source: `inject.in_chat.depth_${directive.depth}`,
				});
				warnings.push(
					`@INJECT pos=in_chat depth=${directive.depth} inserted into Tier 1 history; this may invalidate KV prefix caching.`,
				);
				continue;
			}
		}

		// Default: safe Tier 2 volatile tail injection (never silently mutate Tier 0 or Tier 1)
		if (directive.tier !== 2) {
			warnings.push(
				`@INJECT fallback (pos=${directive.pos}${directive.target ? `, unmatched target="${directive.target}"` : ""}) requested tier=${directive.tier}; forced to Tier 2 to preserve prefix cache.`,
			);
		}
		fallbackTier2Injections.push({
			role: directive.role,
			content: directive.content,
			tier: 2,
			source: `inject.${directive.pos}`,
		});
	}

	return { blocks: out, fallbackTier2Injections, warnings };
}
