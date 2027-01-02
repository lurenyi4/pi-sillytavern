import type { LorebookEntry } from "@pi-sillytavern/core";
import {
	buildCharacterDefinitionText,
	collectActiveLorebooks,
	type DepthInjectionItem,
	detectStaticLeaks,
	formatVariablesSnapshot,
	getActiveMessageContent,
	insertAtDepthMessages,
	parseCharacterDepthPrompt,
	partitionLorebookEntries,
	resolvePresetBlockDepth,
	resolvePreviousCheckpointIndex,
	stripReasoningTags,
} from "./compiler-helpers.ts";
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

export { stripReasoningTags };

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
 *   author's note, dynamic injections, current user input, depth-injected preset/lorebook/character
 *   blocks, post-history instructions, jailbreak blocks, and assistant prefill blocks are placed
 *   strictly *after* Tier 0 + Tier 1 (or at configured depth) so the prefix stays byte-identical.
 */
export class PromptCompiler {
	compile(input: PromptCompileInput): CompiledPrompt {
		const options = input.options ?? {};
		const tokenEstimator: TokenEstimator = options.tokenEstimator ?? defaultTokenEstimator;
		const includeExampleDialogue = options.includeExampleDialogue ?? true;
		const variableSnapshotMode = options.variableSnapshotMode ?? "kv";
		const stripReasoning = options.stripReasoningTagsFromHistory ?? true;
		const transformLorebookContent = options.transformLorebookContent;

		// Collect all lorebooks (character-embedded + external), skipping disabled books before deduplicating by id/ref
		const allLorebooks = collectActiveLorebooks(
			input.character,
			input.lorebooks,
			Boolean(options.skipEmbeddedCharacterBook),
		);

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

		const formatEntryContent = (entry: LorebookEntry): string => {
			const raw = transformLorebookContent ? transformLorebookContent(entry.content, entry) : entry.content;
			return normalizeText(raw);
		};

		// Partition constant & dynamic entries by position while preserving deterministic insertionOrder
		const {
			constantBeforeChar,
			constantAfterChar,
			beforeAnEntries,
			afterAnEntries,
			dynamicBeforeChar,
			dynamicAfterChar,
			atDepthEntries,
		} = partitionLorebookEntries(constantEntries, dynamicEntries);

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

		// Partition preset blocks: Tier 0 static vs Tier 2 (depth-injected, post-history, assistant prefill)
		const presetDepthBlocks: Array<{ message: PromptMessage; depth: number }> = [];
		const postHistoryPresetBlocks: PromptMessage[] = [];
		const assistantPrefillBlocks: PromptMessage[] = [];
		if (input.preset?.promptBlocks) {
			for (const block of input.preset.promptBlocks) {
				if (!block.enabled || !block.content.trim()) continue;
				if (block.tier === 2) {
					const promptMsg: PromptMessage = {
						role: block.role,
						content: normalizeText(block.content),
						tier: 2,
						source: `preset.block.${block.identifier}`,
					};
					const resolvedDepth = resolvePresetBlockDepth(block);
					if (resolvedDepth !== undefined) {
						presetDepthBlocks.push({ message: promptMsg, depth: resolvedDepth });
					} else if (block.role === "assistant") {
						assistantPrefillBlocks.push(promptMsg);
					} else {
						postHistoryPresetBlocks.push(promptMsg);
					}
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

		// Constant lorebook entries positioned before character definition
		for (const entry of constantBeforeChar) {
			const content = formatEntryContent(entry);
			if (!content) continue;
			tier0Blocks.push({
				role: entry.role ?? "system",
				content,
				tier: 0,
				source: `lorebook.constant.${entry.uid}`,
			});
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

		// Constant / always-on lorebook entries (default: after_char)
		for (const entry of constantAfterChar) {
			const content = formatEntryContent(entry);
			if (!content) continue;
			tier0Blocks.push({
				role: entry.role ?? "system",
				content,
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
		const tier2PreUserBlocks: PromptMessage[] = [];
		const tier2PostUserBlocks: PromptMessage[] = [];
		const depthInjections: DepthInjectionItem[] = [];
		let depthOrderCounter = 0;

		for (const entry of [...dynamicBeforeChar, ...dynamicAfterChar]) {
			const content = formatEntryContent(entry);
			if (!content) continue;
			tier2PreUserBlocks.push({
				role: entry.role ?? "system",
				content,
				tier: 2,
				source: `lorebook.dynamic.${entry.uid}`,
			});
		}

		if (input.variables) {
			const snapshot = formatVariablesSnapshot(input.variables, variableSnapshotMode);
			if (snapshot) {
				tier2PreUserBlocks.push({
					role: "system",
					content: snapshot,
					tier: 2,
					source: "variables.snapshot",
				});
			}
		}

		for (const { entry, isConstant } of beforeAnEntries) {
			const content = formatEntryContent(entry);
			if (!content) continue;
			tier2PreUserBlocks.push({
				role: entry.role ?? "system",
				content,
				tier: 2,
				source: `lorebook.${isConstant ? "constant" : "dynamic"}.${entry.uid}`,
			});
		}

		if (input.authorsNote?.trim()) {
			tier2PreUserBlocks.push({
				role: "system",
				content: normalizeText(input.authorsNote),
				tier: 2,
				source: "authorsNote",
			});
		}

		for (const { entry, isConstant } of afterAnEntries) {
			const content = formatEntryContent(entry);
			if (!content) continue;
			tier2PreUserBlocks.push({
				role: entry.role ?? "system",
				content,
				tier: 2,
				source: `lorebook.${isConstant ? "constant" : "dynamic"}.${entry.uid}`,
			});
		}

		if (input.sessionGuide?.trim()) {
			tier2PreUserBlocks.push({
				role: "system",
				content: `[Session Guide]\n${normalizeText(input.sessionGuide)}`,
				tier: 2,
				source: "session.guide",
			});
		}

		if (input.dynamicInjections) {
			for (let i = 0; i < input.dynamicInjections.length; i++) {
				const inj = input.dynamicInjections[i];
				if (!inj.content.trim()) continue;
				tier2PreUserBlocks.push({
					role: inj.role ?? "system",
					content: normalizeText(inj.content),
					tier: 2,
					source: inj.source ?? `dynamicInjection.${i}`,
				});
			}
		}

		const userInputMessage: PromptMessage | undefined = input.userInput?.trim()
			? {
					role: "user",
					content: normalizeText(input.userInput),
					tier: 2,
					source: "userInput",
				}
			: undefined;

		// Post-history instructions, jailbreak / post-history preset blocks, retry steering, and assistant prefill
		// belong AFTER the current user turn (not dumped before userInput).
		const postHistory =
			input.postHistoryInstructions?.trim() ||
			input.preset?.postHistoryInstructions?.trim() ||
			input.character.postHistoryInstructions.trim();
		if (postHistory) {
			tier2PostUserBlocks.push({
				role: "system",
				content: normalizeText(postHistory),
				tier: 2,
				source: "postHistoryInstructions",
			});
		}

		tier2PostUserBlocks.push(...postHistoryPresetBlocks);

		if (input.steeringInstruction?.trim()) {
			tier2PostUserBlocks.push({
				role: "system",
				content: `[User Steering Instruction]\n${normalizeText(input.steeringInstruction)}`,
				tier: 2,
				source: "retry.steering",
			});
		}

		tier2PostUserBlocks.push(...assistantPrefillBlocks);

		// Collect at_depth lorebook entries (always Tier 2 so Tier 0/1 KV-cache prefix stays immutable)
		for (const { entry, isConstant } of atDepthEntries) {
			const content = formatEntryContent(entry);
			if (!content) continue;
			const depth =
				typeof entry.depth === "number" && Number.isFinite(entry.depth) && entry.depth >= 0
					? Math.floor(entry.depth)
					: 4;
			depthInjections.push({
				depth,
				order: depthOrderCounter++,
				message: {
					role: entry.role ?? "system",
					content,
					tier: 2,
					source: `lorebook.${isConstant ? "constant" : "dynamic"}.${entry.uid}`,
				},
			});
		}

		// Collect character.extensions.depth_prompt (always Tier 2)
		const charDepthPrompt = parseCharacterDepthPrompt(input.character);
		if (charDepthPrompt) {
			depthInjections.push({
				depth: charDepthPrompt.depth,
				order: depthOrderCounter++,
				message: {
					role: charDepthPrompt.role,
					content: charDepthPrompt.prompt,
					tier: 2,
					source: "character.depth_prompt",
				},
			});
		}

		// Collect depth-injected Tier 2 preset blocks (honoring injectionDepth)
		for (const presetDepth of presetDepthBlocks) {
			depthInjections.push({
				depth: presetDepth.depth,
				order: depthOrderCounter++,
				message: presetDepth.message,
			});
		}

		const tier2TailBlocks: PromptMessage[] = [
			...tier2PreUserBlocks,
			...(userInputMessage ? [userInputMessage] : []),
			...tier2PostUserBlocks,
		];
		const tier2Blocks: PromptMessage[] = [...tier2TailBlocks, ...depthInjections.map((d) => d.message)];
		const tier2Tokens = estimateMessagesTokens(tier2Blocks, tokenEstimator);
		const tier2: Tier2VolatileTail = {
			blocks: tier2Blocks,
			triggeredLorebookIds: dynamicEntries.map((e) => e.uid),
			estimatedTokens: tier2Tokens,
		};

		// ==================== TIER 1: APPEND-ONLY STABLE HISTORY ====================
		const clampedPreviousCheckpoint = resolvePreviousCheckpointIndex(
			input.history,
			historyPromptMessages,
			options.previousCheckpointIndex,
			options.previousCheckpointMessageId,
		);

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

		const baseAllMessages = [...tier0Blocks, ...tier1Messages, ...tier2TailBlocks];
		const chatMessageIndices: number[] = [];
		for (let i = 0; i < tier1Messages.length; i++) {
			chatMessageIndices.push(tier0Blocks.length + i);
		}
		const userInputIndex = userInputMessage
			? tier0Blocks.length + tier1Messages.length + tier2PreUserBlocks.length
			: -1;
		if (userInputIndex !== -1) {
			chatMessageIndices.push(userInputIndex);
		}
		const depthZeroInsertIndex =
			userInputIndex !== -1
				? userInputIndex + 1
				: tier0Blocks.length + tier1Messages.length + tier2PreUserBlocks.length;
		const allMessages = insertAtDepthMessages(
			baseAllMessages,
			tier0Blocks.length,
			chatMessageIndices,
			depthZeroInsertIndex,
			depthInjections,
		);

		const firstTier2Index = allMessages.findIndex((m) => m.tier === 2);
		const stablePrefixEndIndex = firstTier2Index === -1 ? allMessages.length : firstTier2Index;
		const stablePrefixMessages = allMessages.slice(0, stablePrefixEndIndex);
		const stablePrefixCanonical = canonicalizeMessages(stablePrefixMessages);
		const stablePrefixHash = sha256Hex(stablePrefixCanonical);
		const cacheablePrefixTokens = estimateMessagesTokens(stablePrefixMessages, tokenEstimator);

		const checkpointMessageId = checkpointIndex > 0 ? tier1Messages[0]?.messageId : undefined;
		const tier1: Tier1StableHistory = {
			messages: tier1Messages,
			canonicalText: tier1Canonical,
			historyHash: tier1Hash,
			combinedPrefixHash: stablePrefixHash,
			checkpointIndex,
			...(checkpointMessageId ? { checkpointMessageId } : {}),
			compacted,
			estimatedTokens: tier1Tokens,
		};

		const fullCanonical = canonicalizeMessages(allMessages);

		return {
			tier0,
			tier1,
			tier2,
			allMessages,
			stablePrefixEndIndex,
			stablePrefixCanonical,
			stablePrefixHash,
			fullCanonical,
			cacheablePrefixTokens,
			totalEstimatedTokens: tier0Tokens + tier1Tokens + tier2Tokens,
			warnings,
		};
	}
}
