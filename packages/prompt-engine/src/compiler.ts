import {
	type CharacterCard,
	type ChatMessage,
	flattenScopedVariables,
	type Lorebook,
	type ScopedVariables,
} from "@pi-sillytavern/core";
import {
	canonicalizeMessages,
	defaultTokenEstimator,
	estimateMessagesTokens,
	normalizeText,
	sha256Hex,
} from "./hash.ts";
import { matchLorebooks } from "./lorebook-matcher.ts";
import type {
	CompiledPrompt,
	PromptCompileInput,
	PromptMessage,
	Tier0StaticPrefix,
	Tier1StableHistory,
	Tier2VolatileTail,
	TokenEstimator,
} from "./types.ts";

const REASONING_TAG_RE = /<think>[\s\S]*?<\/think>\s*/gi;
const VOLATILE_LEAK_PATTERNS: ReadonlyArray<{ pattern: RegExp; label: string }> = [
	{ pattern: /\{\{\s*(?:time|date|weekday|isotime|isodate|random|roll)\b[^}]*\}\}/i, label: "time/random macro" },
	{ pattern: /\{\{\s*(?:getvar|setvar|getglobalvar|setglobalvar)\b[^}]*\}\}/i, label: "mutable variable macro" },
];

export function stripReasoningTags(text: string): string {
	return text.replace(REASONING_TAG_RE, "").trim();
}

function getActiveMessageContent(message: ChatMessage, stripReasoning: boolean): string {
	const activeSwipe =
		message.swipes.length > 0 && message.swipeId >= 0 && message.swipeId < message.swipes.length
			? message.swipes[message.swipeId]
			: undefined;
	const raw = activeSwipe ? activeSwipe.content : message.content;
	const cleaned = stripReasoning && message.role === "assistant" ? stripReasoningTags(raw) : raw;
	return normalizeText(cleaned);
}

function buildCharacterDefinitionText(character: CharacterCard, includeExampleDialogue: boolean): string {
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

function formatVariablesSnapshot(variables: ScopedVariables, mode: "kv" | "json" | "none"): string | null {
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

function detectStaticLeaks(blocks: readonly PromptMessage[]): string[] {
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

/**
 * Cache-First 3-Tier Prompt Compiler.
 *
 * Guarantees that:
 * - **Tier 0 (Immutable Static Prefix)**: System prompt, static preset blocks, character definition,
 *   and constant lorebooks are canonicalized and SHA-256 hashed (`prefixHash`).
 * - **Tier 1 (Append-Only Stable History)**: Conversation turns in strict append-only order, never
 *   mutated by dynamic lorebooks or variables. Optional checkpoint compaction only triggers when
 *   exceeding `maxContextTokens`.
 * - **Tier 2 (Volatile Tail Suffix)**: Dynamic keyword-triggered lorebooks, live variable snapshots,
 *   author's note, post-history instructions, dynamic injections, and current user input are placed
 *   strictly *after* Tier 0 + Tier 1 so the entire prefix stays byte-identical across turns.
 */
export class PromptCompiler {
	compile(input: PromptCompileInput): CompiledPrompt {
		const options = input.options ?? {};
		const tokenEstimator: TokenEstimator = options.tokenEstimator ?? defaultTokenEstimator;
		const includeExampleDialogue = options.includeExampleDialogue ?? true;
		const variableSnapshotMode = options.variableSnapshotMode ?? "kv";
		const stripReasoning = options.stripReasoningTagsFromHistory ?? true;

		// Collect all lorebooks (character-embedded + external), deduplicating by id/ref
		const allLorebooks: Lorebook[] = [];
		const seenLorebookIds = new Set<string>();
		if (input.character.characterBook) {
			allLorebooks.push(input.character.characterBook);
			if (input.character.characterBook.id) {
				seenLorebookIds.add(input.character.characterBook.id);
			}
		}
		if (input.lorebooks) {
			for (const book of input.lorebooks) {
				if (book === input.character.characterBook) continue;
				if (book.id && seenLorebookIds.has(book.id)) continue;
				if (book.id) seenLorebookIds.add(book.id);
				allLorebooks.push(book);
			}
		}

		// Filter visible history messages
		const visibleHistory = input.history.filter((msg) => !msg.isHidden);
		const historyPromptMessages: PromptMessage[] = visibleHistory
			.map((msg) => ({
				role: msg.role,
				content: getActiveMessageContent(msg, stripReasoning),
				...(msg.name ? { name: msg.name } : {}),
				tier: 1 as const,
				source: "history",
				messageId: msg.id,
			}))
			.filter((msg) => msg.content.length > 0);

		// Build recent scan texts for dynamic lorebooks (history + current userInput)
		const scanTexts = historyPromptMessages.map((m) => m.content);
		if (input.userInput?.trim()) {
			scanTexts.push(normalizeText(input.userInput));
		}

		const { constantEntries, dynamicEntries } = matchLorebooks(allLorebooks, scanTexts, tokenEstimator);

		// ==================== TIER 0: IMMUTABLE STATIC PREFIX ====================
		const tier0Blocks: PromptMessage[] = [];

		if (input.preset?.systemPrompt?.trim()) {
			tier0Blocks.push({
				role: "system",
				content: normalizeText(input.preset.systemPrompt),
				tier: 0,
				source: "preset.systemPrompt",
			});
		}

		if (input.character.systemPrompt.trim()) {
			tier0Blocks.push({
				role: "system",
				content: normalizeText(input.character.systemPrompt),
				tier: 0,
				source: "character.systemPrompt",
			});
		}

		// Static preset blocks (tier !== 2)
		const tier2PresetBlocks: PromptMessage[] = [];
		if (input.preset?.promptBlocks) {
			for (const block of input.preset.promptBlocks) {
				if (!block.enabled || !block.content.trim()) continue;
				if (block.tier === 2) {
					tier2PresetBlocks.push({
						role: block.role,
						content: normalizeText(block.content),
						tier: 2,
						source: `preset.block.${block.identifier}`,
					});
				} else {
					tier0Blocks.push({
						role: block.role,
						content: normalizeText(block.content),
						tier: 0,
						source: `preset.block.${block.identifier}`,
					});
				}
			}
		}

		// Character definition
		const charDef = buildCharacterDefinitionText(input.character, includeExampleDialogue);
		if (charDef) {
			tier0Blocks.push({
				role: "system",
				content: charDef,
				tier: 0,
				source: "character.definition",
			});
		}

		// Constant / always-on lorebook entries
		for (const entry of constantEntries) {
			tier0Blocks.push({
				role: entry.role ?? "system",
				content: normalizeText(entry.content),
				tier: 0,
				source: `lorebook.constant.${entry.uid}`,
			});
		}

		const tier0Canonical = canonicalizeMessages(tier0Blocks);
		const tier0Hash = sha256Hex(tier0Canonical);
		const tier0Tokens = estimateMessagesTokens(tier0Blocks, tokenEstimator);

		const tier0: Tier0StaticPrefix = {
			blocks: tier0Blocks,
			canonicalText: tier0Canonical,
			prefixHash: tier0Hash,
			estimatedTokens: tier0Tokens,
		};

		// ==================== TIER 2: VOLATILE TAIL SUFFIX ====================
		// Built before Tier 1 compaction so we know Tier 2's exact token budget.
		const tier2Blocks: PromptMessage[] = [];

		for (const entry of dynamicEntries) {
			tier2Blocks.push({
				role: entry.role ?? "system",
				content: normalizeText(entry.content),
				tier: 2,
				source: `lorebook.dynamic.${entry.uid}`,
			});
		}

		if (input.variables) {
			const snapshot = formatVariablesSnapshot(input.variables, variableSnapshotMode);
			if (snapshot) {
				tier2Blocks.push({
					role: "system",
					content: snapshot,
					tier: 2,
					source: "variables.snapshot",
				});
			}
		}

		if (input.authorsNote?.trim()) {
			tier2Blocks.push({
				role: "system",
				content: normalizeText(input.authorsNote),
				tier: 2,
				source: "authorsNote",
			});
		}

		if (input.sessionGuide?.trim()) {
			tier2Blocks.push({
				role: "system",
				content: `[Session Guide]\n${normalizeText(input.sessionGuide)}`,
				tier: 2,
				source: "session.guide",
			});
		}

		tier2Blocks.push(...tier2PresetBlocks);

		const postHistory =
			input.postHistoryInstructions?.trim() ||
			input.preset?.postHistoryInstructions?.trim() ||
			input.character.postHistoryInstructions.trim();
		if (postHistory) {
			tier2Blocks.push({
				role: "system",
				content: normalizeText(postHistory),
				tier: 2,
				source: "postHistoryInstructions",
			});
		}

		if (input.dynamicInjections) {
			for (let i = 0; i < input.dynamicInjections.length; i++) {
				const inj = input.dynamicInjections[i];
				if (!inj.content.trim()) continue;
				tier2Blocks.push({
					role: inj.role ?? "system",
					content: normalizeText(inj.content),
					tier: 2,
					source: inj.source ?? `dynamicInjection.${i}`,
				});
			}
		}

		if (input.userInput?.trim()) {
			tier2Blocks.push({
				role: "user",
				content: normalizeText(input.userInput),
				tier: 2,
				source: "userInput",
			});
		}

		if (input.steeringInstruction?.trim()) {
			tier2Blocks.push({
				role: "system",
				content: `[User Steering Instruction]\n${normalizeText(input.steeringInstruction)}`,
				tier: 2,
				source: "retry.steering",
			});
		}

		const tier2Tokens = estimateMessagesTokens(tier2Blocks, tokenEstimator);
		const tier2: Tier2VolatileTail = {
			blocks: tier2Blocks,
			triggeredLorebookIds: dynamicEntries.map((e) => e.uid),
			estimatedTokens: tier2Tokens,
		};

		// ==================== TIER 1: APPEND-ONLY STABLE HISTORY ====================
		const rawPreviousCheckpoint = options.previousCheckpointIndex ?? 0;
		const clampedPreviousCheckpoint = Number.isFinite(rawPreviousCheckpoint)
			? Math.max(0, Math.min(historyPromptMessages.length, Math.floor(rawPreviousCheckpoint)))
			: 0;

		let checkpointIndex = clampedPreviousCheckpoint;
		let tier1Messages = checkpointIndex > 0 ? historyPromptMessages.slice(checkpointIndex) : historyPromptMessages;
		let compacted = false;
		const warnings: string[] = detectStaticLeaks(tier0Blocks);

		let tier1Tokens = estimateMessagesTokens(tier1Messages, tokenEstimator);
		const maxContextTokens = options.maxContextTokens;

		if (maxContextTokens !== undefined && maxContextTokens > 0) {
			const totalWithoutCompaction = tier0Tokens + tier1Tokens + tier2Tokens;
			if (totalWithoutCompaction > maxContextTokens && tier1Messages.length > 0) {
				// Prefix-preserving checkpoint compaction: drop a chunk from the front to target ratio
				// instead of sliding-window dropping 1 turn per request (which breaks KV cache every turn).
				const compactToRatio = options.compactToRatio ?? 0.75;
				const minPreservedTurns = options.minPreservedTurns ?? 4;
				const targetTotal = Math.floor(maxContextTokens * compactToRatio);
				const availableForHistory = Math.max(0, targetTotal - tier0Tokens - tier2Tokens);

				let keptTokens = 0;
				let keepFrom = tier1Messages.length;
				for (let i = tier1Messages.length - 1; i >= 0; i--) {
					const msgTokens = estimateMessagesTokens([tier1Messages[i]], tokenEstimator);
					const preservedCount = tier1Messages.length - i;
					if (keptTokens + msgTokens > availableForHistory && preservedCount > minPreservedTurns) {
						break;
					}
					keptTokens += msgTokens;
					keepFrom = i;
				}

				if (keepFrom > 0) {
					checkpointIndex = clampedPreviousCheckpoint + keepFrom;
					tier1Messages = tier1Messages.slice(keepFrom);
					tier1Tokens = estimateMessagesTokens(tier1Messages, tokenEstimator);
					compacted = true;
					warnings.push(
						`Tier 1 history compacted at checkpoint index ${checkpointIndex} to stay within maxContextTokens (${maxContextTokens}).`,
					);
				}
			}
		}

		const tier1Canonical = canonicalizeMessages(tier1Messages);
		const tier1Hash = sha256Hex(tier1Canonical);

		const stablePrefixMessages = [...tier0Blocks, ...tier1Messages];
		const stablePrefixCanonical = canonicalizeMessages(stablePrefixMessages);
		const stablePrefixHash = sha256Hex(stablePrefixCanonical);

		const tier1: Tier1StableHistory = {
			messages: tier1Messages,
			canonicalText: tier1Canonical,
			historyHash: tier1Hash,
			combinedPrefixHash: stablePrefixHash,
			checkpointIndex,
			compacted,
			estimatedTokens: tier1Tokens,
		};

		const allMessages = [...tier0Blocks, ...tier1Messages, ...tier2Blocks];
		const fullCanonical = canonicalizeMessages(allMessages);

		return {
			tier0,
			tier1,
			tier2,
			allMessages,
			stablePrefixCanonical,
			stablePrefixHash,
			fullCanonical,
			cacheablePrefixTokens: tier0Tokens + tier1Tokens,
			totalEstimatedTokens: tier0Tokens + tier1Tokens + tier2Tokens,
			warnings,
		};
	}
}
