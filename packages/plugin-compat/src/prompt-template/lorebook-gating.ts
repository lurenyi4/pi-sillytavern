import type { ChatMessage, Lorebook, LorebookEntry } from "@pi-sillytavern/core";
import {
	type DynamicInjection,
	matchLorebooks,
	normalizeText,
	stripReasoningTags,
	type TokenEstimator,
} from "@pi-sillytavern/prompt-engine";
import { type ParsedDecorators, parseDecorators } from "./decorators.ts";

export interface LorebookActivationPlan {
	/** Original LorebookEntry references that passed constant / @@activate / keyword matching. */
	activatedEntries: WeakSet<LorebookEntry>;
	/** Original constant entries in deterministic matcher order. */
	constantEntries: LorebookEntry[];
	/** Original dynamic entries in deterministic matcher order (probability already rolled once). */
	dynamicEntries: LorebookEntry[];
	/** Pre-parsed decorators keyed by original LorebookEntry reference. */
	parsedDecorators: WeakMap<LorebookEntry, ParsedDecorators>;
}

/**
 * Evaluates lorebook activation/keyword matching BEFORE EJS body evaluation using the
 * exact same scan texts and matcher as `PromptCompiler`. Unmatched keyword-gated entries
 * are excluded from `activatedEntries` so they never execute state-mutating EJS or emit `@INJECT`.
 */
export function buildLorebookActivationPlan(input: {
	lorebooks: readonly Lorebook[];
	history: readonly ChatMessage[];
	userInput?: string;
	dynamicInjections?: readonly DynamicInjection[];
	stripReasoningTagsFromHistory?: boolean;
	tokenEstimator?: TokenEstimator;
	classifyTitle: (title: string) => { kind: string };
}): LorebookActivationPlan {
	const stripReasoning = input.stripReasoningTagsFromHistory ?? true;
	const scanTexts: string[] = [];

	for (const msg of input.history) {
		if (msg.isHidden) continue;
		const activeSwipe =
			msg.swipes.length > 0 && msg.swipeId >= 0 && msg.swipeId < msg.swipes.length
				? msg.swipes[msg.swipeId]
				: undefined;
		const raw = activeSwipe ? activeSwipe.content : msg.content;
		const cleaned = stripReasoning && msg.role === "assistant" ? stripReasoningTags(raw) : raw;
		const normalized = normalizeText(cleaned);
		if (normalized.length > 0) {
			scanTexts.push(normalized);
		}
	}
	if (input.userInput?.trim()) {
		scanTexts.push(normalizeText(input.userInput));
	}
	if (input.dynamicInjections) {
		for (const inj of input.dynamicInjections) {
			if (inj.shouldScan && inj.content.trim()) {
				scanTexts.push(normalizeText(inj.content));
			}
		}
	}

	const parsedDecorators = new WeakMap<LorebookEntry, ParsedDecorators>();
	const cloneToOriginal = new WeakMap<LorebookEntry, LorebookEntry>();
	const candidateBooks: Lorebook[] = [];

	for (const book of input.lorebooks) {
		if (book.enabled === false) continue;
		const candidateEntries: LorebookEntry[] = [];
		for (const entry of book.entries) {
			const special = input.classifyTitle(entry.comment);
			if (special.kind !== "normal") continue;
			const decorators = parseDecorators(entry.content);
			parsedDecorators.set(entry, decorators);
			if (
				decorators.generateBefore ||
				decorators.generateAfter ||
				decorators.renderBefore ||
				decorators.renderAfter ||
				decorators.dontActivate
			) {
				continue;
			}
			if (!entry.enabled && !decorators.alwaysEnabled && !decorators.activate) continue;

			const candidate: LorebookEntry = {
				...entry,
				enabled: true,
				constant: entry.constant || decorators.activate,
			};
			cloneToOriginal.set(candidate, entry);
			candidateEntries.push(candidate);
		}
		candidateBooks.push({ ...book, entries: candidateEntries });
	}

	const { constantEntries: matchedConstant, dynamicEntries: matchedDynamic } = matchLorebooks(
		candidateBooks,
		scanTexts,
		input.tokenEstimator,
	);
	const activatedEntries = new WeakSet<LorebookEntry>();
	const constantEntries: LorebookEntry[] = [];
	const dynamicEntries: LorebookEntry[] = [];
	for (const matched of matchedConstant) {
		const original = cloneToOriginal.get(matched);
		if (original) {
			activatedEntries.add(original);
			constantEntries.push(original);
		}
	}
	for (const matched of matchedDynamic) {
		const original = cloneToOriginal.get(matched);
		if (original) {
			activatedEntries.add(original);
			dynamicEntries.push(original);
		}
	}

	return { activatedEntries, constantEntries, dynamicEntries, parsedDecorators };
}
