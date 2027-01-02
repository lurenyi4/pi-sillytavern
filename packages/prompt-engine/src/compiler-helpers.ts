import type {
	CharacterCard,
	ChatMessage,
	Lorebook,
	LorebookEntry,
	MessageRole,
	PromptBlock,
	ScopedVariables,
} from "@pi-sillytavern/core";
import { flattenScopedVariables } from "@pi-sillytavern/core";
import { normalizeText } from "./hash.ts";
import type { PromptMessage } from "./types.ts";

export function collectActiveLorebooks(
	character: CharacterCard,
	externalLorebooks: readonly Lorebook[] | undefined,
	skipEmbeddedCharacterBook: boolean,
): Lorebook[] {
	const allLorebooks: Lorebook[] = [];
	const seenLorebookIds = new Set<string>();
	if (!skipEmbeddedCharacterBook && character.characterBook && character.characterBook.enabled !== false) {
		allLorebooks.push(character.characterBook);
		if (character.characterBook.id) {
			seenLorebookIds.add(character.characterBook.id);
		}
	}
	if (externalLorebooks) {
		for (const book of externalLorebooks) {
			if (book.enabled === false) continue;
			if (!skipEmbeddedCharacterBook && book === character.characterBook) continue;
			if (book.id && seenLorebookIds.has(book.id)) continue;
			if (book.id) seenLorebookIds.add(book.id);
			allLorebooks.push(book);
		}
	}
	return allLorebooks;
}

export interface PartitionedLorebookEntries {
	constantBeforeChar: LorebookEntry[];
	constantAfterChar: LorebookEntry[];
	beforeAnEntries: Array<{ entry: LorebookEntry; isConstant: boolean }>;
	afterAnEntries: Array<{ entry: LorebookEntry; isConstant: boolean }>;
	dynamicBeforeChar: LorebookEntry[];
	dynamicAfterChar: LorebookEntry[];
	atDepthEntries: Array<{ entry: LorebookEntry; isConstant: boolean }>;
}

export function partitionLorebookEntries(
	constantEntries: readonly LorebookEntry[],
	dynamicEntries: readonly LorebookEntry[],
): PartitionedLorebookEntries {
	const result: PartitionedLorebookEntries = {
		constantBeforeChar: [],
		constantAfterChar: [],
		beforeAnEntries: [],
		afterAnEntries: [],
		dynamicBeforeChar: [],
		dynamicAfterChar: [],
		atDepthEntries: [],
	};
	for (const entry of constantEntries) {
		switch (entry.position) {
			case "before_char":
				result.constantBeforeChar.push(entry);
				break;
			case "before_an":
				result.beforeAnEntries.push({ entry, isConstant: true });
				break;
			case "after_an":
				result.afterAnEntries.push({ entry, isConstant: true });
				break;
			case "at_depth":
				result.atDepthEntries.push({ entry, isConstant: true });
				break;
			default:
				result.constantAfterChar.push(entry);
				break;
		}
	}
	for (const entry of dynamicEntries) {
		switch (entry.position) {
			case "before_char":
				result.dynamicBeforeChar.push(entry);
				break;
			case "before_an":
				result.beforeAnEntries.push({ entry, isConstant: false });
				break;
			case "after_an":
				result.afterAnEntries.push({ entry, isConstant: false });
				break;
			case "at_depth":
				result.atDepthEntries.push({ entry, isConstant: false });
				break;
			default:
				result.dynamicAfterChar.push(entry);
				break;
		}
	}
	return result;
}

const REASONING_TAG_RE = /<think>[\s\S]*?<\/think>\s*/gi;
const VOLATILE_LEAK_PATTERNS: ReadonlyArray<{ pattern: RegExp; label: string }> = [
	{ pattern: /\{\{\s*(?:time|date|weekday|isotime|isodate|random|roll)\b[^}]*\}\}/i, label: "time/random macro" },
	{ pattern: /\{\{\s*(?:getvar|setvar|getglobalvar|setglobalvar)\b[^}]*\}\}/i, label: "mutable variable macro" },
];

export function stripReasoningTags(text: string): string {
	return text.replace(REASONING_TAG_RE, "").trim();
}

export function getActiveMessageContent(message: ChatMessage, stripReasoning: boolean): string {
	const activeSwipe =
		message.swipes.length > 0 && message.swipeId >= 0 && message.swipeId < message.swipes.length
			? message.swipes[message.swipeId]
			: undefined;
	const raw = activeSwipe ? activeSwipe.content : message.content;
	const cleaned = stripReasoning && message.role === "assistant" ? stripReasoningTags(raw) : raw;
	return normalizeText(cleaned);
}

export function buildCharacterDefinitionText(character: CharacterCard, includeExampleDialogue: boolean): string {
	const sections: string[] = [];
	const displayName = character.nickname || character.name;
	sections.push(`# Character: ${displayName}`);

	if (character.description.trim()) {
		sections.push(`## Description\n${normalizeText(character.description)}`);
	}
	if (character.personality.trim()) {
		sections.push(`## Personality\n${normalizeText(character.personality)}`);
	}
	if (character.scenario.trim()) {
		sections.push(`## Scenario\n${normalizeText(character.scenario)}`);
	}
	if (includeExampleDialogue && character.mesExample.trim()) {
		sections.push(`## Example Dialogue\n${normalizeText(character.mesExample)}`);
	}
	return sections.join("\n\n");
}

export function formatVariablesSnapshot(variables: ScopedVariables, mode: "kv" | "json" | "none"): string | null {
	if (mode === "none") return null;
	const flat = flattenScopedVariables(variables);
	const keys = Object.keys(flat);
	if (keys.length === 0) return null;

	if (mode === "json") {
		return `[State Variables]\n${JSON.stringify(flat, null, 2)}`;
	}

	const lines = keys.map((key) => `${key}: ${typeof flat[key] === "string" ? flat[key] : JSON.stringify(flat[key])}`);
	return `[State Variables]\n${lines.join("\n")}`;
}

export function detectStaticLeaks(blocks: readonly PromptMessage[]): string[] {
	const warnings: string[] = [];
	for (const block of blocks) {
		for (const { pattern, label } of VOLATILE_LEAK_PATTERNS) {
			if (pattern.test(block.content)) {
				warnings.push(
					`Potential cache-breaking ${label} detected in Tier 0 block "${block.source ?? block.role}". Move dynamic values to Tier 2.`,
				);
			}
		}
	}
	return warnings;
}

export interface DepthInjectionItem {
	message: PromptMessage;
	depth: number;
	order: number;
}

/**
 * Resolves the in-chat injection depth for a Tier 2 preset block, or returns `undefined`
 * if the block should be placed in the post-history tail after `userInput`.
 *
 * SillyTavern presets set `injectionPosition === 0` for relative prompt_order blocks (often
 * carrying a default `injectionDepth: 4` metadata value) and `injectionPosition === 1` for
 * in-chat depth injections. Native/manual presets may also omit `injectionPosition` and
 * supply `injectionDepth` directly.
 */
export function resolvePresetBlockDepth(block: PromptBlock): number | undefined {
	if (block.injectionPosition === 0) {
		return undefined;
	}
	const hasValidDepth =
		typeof block.injectionDepth === "number" && Number.isFinite(block.injectionDepth) && block.injectionDepth >= 0;
	if (block.injectionPosition === 1) {
		return hasValidDepth ? Math.floor(block.injectionDepth as number) : 4;
	}
	if (block.injectionPosition === undefined && hasValidDepth) {
		return Math.floor(block.injectionDepth as number);
	}
	return undefined;
}

export interface PartitionedPresetBlocks {
	tier0PresetBlocks: PromptMessage[];
	presetDepthBlocks: Array<{ message: PromptMessage; depth: number }>;
	postHistoryPresetBlocks: PromptMessage[];
	assistantPrefillBlocks: PromptMessage[];
}

/**
 * Partitions enabled preset prompt blocks into:
 * - `presetDepthBlocks` (any block with an explicit depth injection, resolved BEFORE default tier)
 * - `postHistoryPresetBlocks` (depthless Tier 2 blocks up to and including the last non-assistant block)
 * - `assistantPrefillBlocks` (ONLY trailing contiguous depthless Tier 2 `assistant` blocks)
 * - `tier0PresetBlocks` (all remaining static blocks)
 */
export function partitionPresetPromptBlocks(promptBlocks?: readonly PromptBlock[]): PartitionedPresetBlocks {
	const tier0PresetBlocks: PromptMessage[] = [];
	const presetDepthBlocks: Array<{ message: PromptMessage; depth: number }> = [];
	const depthlessTier2Blocks: PromptMessage[] = [];

	if (promptBlocks) {
		for (const block of promptBlocks) {
			if (!block.enabled || !block.content.trim()) continue;
			const resolvedDepth = resolvePresetBlockDepth(block);
			if (resolvedDepth !== undefined) {
				presetDepthBlocks.push({
					message: {
						role: block.role,
						content: normalizeText(block.content),
						tier: 2,
						source: `preset.block.${block.identifier}`,
					},
					depth: resolvedDepth,
				});
			} else if (block.tier === 2) {
				depthlessTier2Blocks.push({
					role: block.role,
					content: normalizeText(block.content),
					tier: 2,
					source: `preset.block.${block.identifier}`,
				});
			} else {
				tier0PresetBlocks.push({
					role: block.role,
					content: normalizeText(block.content),
					tier: 0,
					source: `preset.block.${block.identifier}`,
				});
			}
		}
	}

	let lastNonAssistantIdx = -1;
	for (let i = depthlessTier2Blocks.length - 1; i >= 0; i--) {
		if (depthlessTier2Blocks[i].role !== "assistant") {
			lastNonAssistantIdx = i;
			break;
		}
	}

	return {
		tier0PresetBlocks,
		presetDepthBlocks,
		postHistoryPresetBlocks: depthlessTier2Blocks.slice(0, lastNonAssistantIdx + 1),
		assistantPrefillBlocks: depthlessTier2Blocks.slice(lastNonAssistantIdx + 1),
	};
}

export function parseCharacterDepthPrompt(
	character: CharacterCard,
): { prompt: string; depth: number; role: MessageRole } | null {
	const ext = character.extensions;
	if (!ext || typeof ext !== "object" || Array.isArray(ext)) return null;
	const raw = (ext as Record<string, unknown>).depth_prompt;
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
	const rec = raw as Record<string, unknown>;
	if (typeof rec.prompt !== "string" || !rec.prompt.trim()) return null;
	const rawDepth = rec.depth;
	const depth = typeof rawDepth === "number" && Number.isFinite(rawDepth) && rawDepth >= 0 ? Math.floor(rawDepth) : 4;
	const rawRole = rec.role;
	const role: MessageRole =
		rawRole === "system" || rawRole === "user" || rawRole === "assistant"
			? rawRole
			: rawRole === 1
				? "user"
				: rawRole === 2
					? "assistant"
					: "system";
	return { prompt: normalizeText(rec.prompt), depth, role };
}

export function insertAtDepthMessages(
	baseMessages: readonly PromptMessage[],
	minInsertIndex: number,
	chatMessageIndices: readonly number[],
	depthZeroInsertIndex: number,
	depthItems: readonly DepthInjectionItem[],
): PromptMessage[] {
	if (depthItems.length === 0) {
		return [...baseMessages];
	}
	const result = [...baseMessages];
	const chatCount = chatMessageIndices.length;
	// Sort by depth descending (larger depth inserts earlier), preserving order for equal depths
	const sorted = [...depthItems].sort((a, b) => {
		if (a.depth !== b.depth) return b.depth - a.depth;
		return a.order - b.order;
	});
	let insertedSoFar = 0;
	for (const item of sorted) {
		let targetBaseIdx: number;
		if (item.depth === 0) {
			targetBaseIdx = Math.max(minInsertIndex, depthZeroInsertIndex);
		} else {
			const chatPos = chatCount - item.depth;
			targetBaseIdx = chatPos >= 0 ? chatMessageIndices[chatPos] : minInsertIndex;
			targetBaseIdx = Math.max(minInsertIndex, targetBaseIdx);
		}
		const insertIdx = Math.min(result.length, targetBaseIdx + insertedSoFar);
		result.splice(insertIdx, 0, item.message);
		insertedSoFar++;
	}
	return result;
}

/**
 * Resolves the starting index into `historyPromptMessages` (the compiled non-empty visible
 * history projection) for a sticky compaction checkpoint.
 *
 * When `previousCheckpointMessageId` is provided, anchors directly on that message ID in
 * `historyPromptMessages` (or the first subsequent message in `inputHistory` that survives
 * visibility + non-empty content filtering if the anchor message itself was emptied/hidden).
 * Falls back cleanly to `previousCheckpointIndex` for legacy callers without an anchor ID.
 */
export function resolvePreviousCheckpointIndex(
	inputHistory: readonly { id: string }[],
	historyPromptMessages: readonly PromptMessage[],
	previousCheckpointIndex?: number,
	previousCheckpointMessageId?: string,
): number {
	const rawIndex = previousCheckpointIndex ?? 0;
	const fallbackIndex = Number.isFinite(rawIndex)
		? Math.max(0, Math.min(historyPromptMessages.length, Math.floor(rawIndex)))
		: 0;

	if (!previousCheckpointMessageId) {
		return fallbackIndex;
	}

	const indexById = new Map<string, number>();
	for (let i = 0; i < historyPromptMessages.length; i++) {
		const id = historyPromptMessages[i].messageId;
		if (id) {
			indexById.set(id, i);
		}
	}

	const directIdx = indexById.get(previousCheckpointMessageId);
	if (directIdx !== undefined) {
		return directIdx;
	}

	const rawPos = inputHistory.findIndex((msg) => msg.id === previousCheckpointMessageId);
	if (rawPos >= 0) {
		for (let i = rawPos + 1; i < inputHistory.length; i++) {
			const nextIdx = indexById.get(inputHistory[i].id);
			if (nextIdx !== undefined) {
				return nextIdx;
			}
		}
		return 0;
	}

	// `previousCheckpointMessageId` is not present in `inputHistory` (e.g. mid-history retry/continue
	// where `inputHistory` is truncated before the checkpoint). Preserve all pre-retry history instead
	// of clamping `previousCheckpointIndex` to `historyPromptMessages.length` and dropping everything.
	return 0;
}
