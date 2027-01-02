import type { ChatMessage, Preset, RegexScript, ScopedVariables, TriggerScript } from "@pi-sillytavern/core";
import {
	type CompiledPrompt,
	canonicalizeMessages,
	estimateMessagesTokens,
	type PromptMessage,
	sha256Hex,
} from "@pi-sillytavern/prompt-engine";
import { applyRegexScripts, type TriggerEngine, type TriggerRuntimeHost } from "@pi-sillytavern/risu-compat";
import { toCbsVariables } from "./risu-helpers.ts";

export const DEFAULT_MAX_CONTEXT_TOKENS = 8192;

/**
 * Resolves the single effective context token budget shared by both `PromptCompiler`
 * and the Cache HUD so compiler compaction and HUD display never disagree.
 */
export function resolveEffectiveMaxContextTokens(optionMaxContext?: number, preset?: Preset): number {
	if (typeof optionMaxContext === "number" && Number.isFinite(optionMaxContext) && optionMaxContext > 0) {
		return Math.floor(optionMaxContext);
	}
	const ps = preset?.providerSettings;
	if (ps && typeof ps === "object") {
		const raw = ps.maxContext ?? ps.max_context ?? ps.maxContextTokens;
		if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) {
			return Math.floor(raw);
		}
	}
	return DEFAULT_MAX_CONTEXT_TOKENS;
}

/**
 * Recomputes `fullCanonical`, `tier2.estimatedTokens`, `totalEstimatedTokens`, and (if Tier 2
 * growth pushed total tokens over `maxContextTokens`) Tier 1 checkpoint compaction AFTER
 * Tier 2 post-processing (`editprocess` regex / Lua `editRequest`), while leaving Tier 0
 * and (when within budget) Tier 1 byte-identical.
 */
export function reconcileCompiledAfterTier2PostProcessing(compiled: CompiledPrompt, maxContextTokens?: number): void {
	const tier2Tokens = estimateMessagesTokens(compiled.tier2.blocks);
	compiled.tier2.estimatedTokens = tier2Tokens;
	compiled.fullCanonical = canonicalizeMessages(compiled.allMessages);
	compiled.totalEstimatedTokens = compiled.tier0.estimatedTokens + compiled.tier1.estimatedTokens + tier2Tokens;

	if (
		maxContextTokens !== undefined &&
		maxContextTokens > 0 &&
		compiled.totalEstimatedTokens > maxContextTokens &&
		compiled.tier1.messages.length > 0
	) {
		const targetTotal = Math.floor(maxContextTokens * 0.75);
		const minPreservedTurns = 4;
		const availableForHistory = Math.max(0, targetTotal - compiled.tier0.estimatedTokens - tier2Tokens);

		let keptTokens = 0;
		let keepFrom = compiled.tier1.messages.length;
		for (let i = compiled.tier1.messages.length - 1; i >= 0; i--) {
			const msgTokens = estimateMessagesTokens([compiled.tier1.messages[i]]);
			const preservedCount = compiled.tier1.messages.length - i;
			if (keptTokens + msgTokens > availableForHistory && preservedCount > minPreservedTurns) {
				break;
			}
			keptTokens += msgTokens;
			keepFrom = i;
		}

		if (keepFrom > 0) {
			const droppedSet = new Set(compiled.tier1.messages.slice(0, keepFrom));
			const nextTier1 = compiled.tier1.messages.slice(keepFrom);
			const nextAll = compiled.allMessages.filter((m) => !droppedSet.has(m));
			const tier1Canonical = canonicalizeMessages(nextTier1);
			const tier1Hash = sha256Hex(tier1Canonical);
			const tier1Tokens = estimateMessagesTokens(nextTier1);
			const firstTier2Index = nextAll.findIndex((m) => m.tier === 2);
			const stablePrefixEndIndex = firstTier2Index === -1 ? nextAll.length : firstTier2Index;
			const stablePrefixMessages = nextAll.slice(0, stablePrefixEndIndex);
			const stablePrefixCanonical = canonicalizeMessages(stablePrefixMessages);
			const stablePrefixHash = sha256Hex(stablePrefixCanonical);
			const cacheablePrefixTokens = estimateMessagesTokens(stablePrefixMessages);
			const nextCheckpointIndex = compiled.tier1.checkpointIndex + keepFrom;
			const nextCheckpointMessageId = nextTier1[0]?.messageId;

			compiled.tier1 = {
				messages: nextTier1,
				canonicalText: tier1Canonical,
				historyHash: tier1Hash,
				combinedPrefixHash: stablePrefixHash,
				checkpointIndex: nextCheckpointIndex,
				...(nextCheckpointMessageId ? { checkpointMessageId: nextCheckpointMessageId } : {}),
				compacted: true,
				estimatedTokens: tier1Tokens,
			};
			compiled.allMessages = nextAll;
			compiled.stablePrefixEndIndex = stablePrefixEndIndex;
			compiled.stablePrefixCanonical = stablePrefixCanonical;
			compiled.stablePrefixHash = stablePrefixHash;
			compiled.cacheablePrefixTokens = cacheablePrefixTokens;
			compiled.fullCanonical = canonicalizeMessages(nextAll);
			compiled.totalEstimatedTokens = compiled.tier0.estimatedTokens + tier1Tokens + tier2Tokens;
			compiled.warnings.push(
				`Tier 1 history compacted at checkpoint index ${nextCheckpointIndex} to stay within maxContextTokens (${maxContextTokens}).`,
			);
		}
	}
}

export interface Tier2PostProcessOptions {
	blocks: PromptMessage[];
	characterName: string;
	activeUserName: string;
	variables: ScopedVariables;
	regexScripts: RegexScript[];
	triggerScripts: TriggerScript[];
	triggerEngine?: TriggerEngine;
	createReadOnlyTriggerHost?: () => TriggerRuntimeHost;
	skipEditRequestHooks?: boolean;
	onEnterEditRequest?: () => void;
	onExitEditRequest?: () => void;
}

/**
 * Applies `editprocess` regex scripts and Lua `editRequest` hooks to Tier 2 blocks only,
 * preserving Tier 0 and Tier 1 prefix immutability for KV prompt caching.
 */
export async function applyTier2PostProcessing(options: Tier2PostProcessOptions): Promise<string[]> {
	const triggerWarnings: string[] = [];

	if (options.regexScripts.length > 0) {
		for (const block of options.blocks) {
			block.content = applyRegexScripts(block.content, options.regexScripts, {
				stage: "editprocess",
				isPrompt: true,
				cbsContext: {
					char: options.characterName,
					user: options.activeUserName,
					variables: toCbsVariables(options.variables.chat),
				},
			});
		}
	}

	if (
		!options.skipEditRequestHooks &&
		options.triggerScripts.length > 0 &&
		options.triggerEngine &&
		options.createReadOnlyTriggerHost
	) {
		const reqHost = options.createReadOnlyTriggerHost();
		options.onEnterEditRequest?.();
		try {
			for (const block of options.blocks) {
				const editReqRes = await options.triggerEngine.runEditHooks(
					"editRequest",
					block.content,
					options.triggerScripts,
					reqHost,
				);
				block.content = editReqRes.text;
				triggerWarnings.push(...editReqRes.warnings);
			}
		} finally {
			options.onExitEditRequest?.();
		}
	}

	return triggerWarnings;
}

/**
 * Returns the active text of a `ChatMessage` (matching `PromptCompiler`'s active-swipe precedence).
 */
export function getActiveChatMessageText(msg: ChatMessage): string {
	const activeSwipe =
		msg.swipes.length > 0 && msg.swipeId >= 0 && msg.swipeId < msg.swipes.length ? msg.swipes[msg.swipeId] : undefined;
	return activeSwipe ? activeSwipe.content : msg.content;
}

/**
 * Returns a shallow clone of `msg` with both `content` and the active swipe's `content` updated
 * so `PromptCompiler` reads the transformed text even when `swipes` is populated.
 */
export function withUpdatedActiveMessageText(msg: ChatMessage, nextContent: string): ChatMessage {
	const hasActiveSwipe = msg.swipes.length > 0 && msg.swipeId >= 0 && msg.swipeId < msg.swipes.length;
	const updatedSwipes = hasActiveSwipe
		? msg.swipes.map((sw, idx) => (idx === msg.swipeId ? { ...sw, content: nextContent } : sw))
		: msg.swipes;
	return {
		...msg,
		content: nextContent,
		swipes: updatedSwipes,
	};
}

export interface ApplyPromptOnlyRegexInput {
	history: readonly ChatMessage[];
	userInput?: string;
	regexScripts: readonly RegexScript[];
	characterName: string;
	activeUserName: string;
	variables: ScopedVariables;
}

/**
 * Applies `promptOnly` `user_input` and `ai_output` regex scripts to visible history messages
 * AND the current `userInput` (at depth `0`), shifting history depths by `+1` when `userInput`
 * is present and updating both `msg.content` and the active swipe so `PromptCompiler` never
 * bypasses the transformed text.
 */
export function applyPromptOnlyHistoryRegex(input: ApplyPromptOnlyRegexInput): {
	promptHistory: ChatMessage[];
	promptUserInput: string | undefined;
} {
	const promptHistoryRegexScripts = input.regexScripts.filter(
		(script) =>
			!script.disabled &&
			script.promptOnly &&
			(script.placement.includes("user_input") || script.placement.includes("ai_output")),
	);
	if (promptHistoryRegexScripts.length === 0) {
		return {
			promptHistory: [...input.history],
			promptUserInput: input.userInput,
		};
	}

	const cbsContext = {
		char: input.characterName,
		user: input.activeUserName,
		variables: toCbsVariables(input.variables.chat),
		globalVariables: toCbsVariables(input.variables.global),
	};

	const hasUserInput = Boolean(input.userInput?.trim());
	const depthOffset = hasUserInput ? 1 : 0;
	const visibleHistory = input.history.filter((m) => !m.isHidden && m.role !== "system");

	const promptHistory = input.history.map((msg) => {
		if (msg.isHidden || msg.role === "system") return msg;
		const visibleIdx = visibleHistory.indexOf(msg);
		const depth = visibleIdx >= 0 ? Math.max(0, visibleHistory.length - 1 - visibleIdx + depthOffset) : undefined;
		const placement = msg.role === "user" ? "user_input" : "ai_output";
		const activeText = getActiveChatMessageText(msg);
		const regexedContent = applyRegexScripts(activeText, promptHistoryRegexScripts, {
			placement,
			characterOverride: msg.name ?? (msg.role === "user" ? input.activeUserName : input.characterName),
			isPrompt: true,
			isMarkdown: false,
			depth,
			cbsContext,
		});
		if (regexedContent === activeText && regexedContent === msg.content) {
			return msg;
		}
		return withUpdatedActiveMessageText(msg, regexedContent);
	});

	let promptUserInput = input.userInput;
	if (hasUserInput && input.userInput !== undefined) {
		promptUserInput = applyRegexScripts(input.userInput, promptHistoryRegexScripts, {
			placement: "user_input",
			characterOverride: input.activeUserName,
			isPrompt: true,
			isMarkdown: false,
			depth: 0,
			cbsContext,
		});
	}

	return { promptHistory, promptUserInput };
}
