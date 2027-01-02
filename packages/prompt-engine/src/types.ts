import type {
	CharacterCard,
	ChatMessage,
	Lorebook,
	LorebookEntry,
	MessageRole,
	Preset,
	ScopedVariables,
} from "@pi-sillytavern/core";

export type PromptTier = 0 | 1 | 2;

export interface PromptMessage {
	role: MessageRole;
	content: string;
	name?: string;
	tier: PromptTier;
	source?: string;
	messageId?: string;
}

export interface DynamicInjection {
	role?: MessageRole;
	content: string;
	source?: string;
	/** Placement mode: `"in_chat"` (depth-spliced into chat history), `"none"` (omitted from output, scan-only if `shouldScan`), `"before_prompt"`, or `"after_prompt"`. */
	position?: "in_chat" | "none" | "before_prompt" | "after_prompt";
	/** Depth from end of chat when `position === "in_chat"` (0 = tail, 1 = before last message, etc.). */
	depth?: number;
	/** When true, include this injection's content in lorebook keyword `scanTexts`. */
	shouldScan?: boolean;
}

export type TokenEstimator = (text: string) => number;

export interface PromptCompileOptions {
	/** Maximum context window token budget before prefix-preserving compaction triggers. */
	maxContextTokens?: number;
	/** Target ratio of maxContextTokens to keep after checkpoint compaction (default: 0.75). */
	compactToRatio?: number;
	/** Minimum number of recent history turns to preserve during compaction (default: 4). */
	minPreservedTurns?: number;
	/** Previous sticky compaction checkpoint index to preserve across turns until the active window exceeds maxContextTokens again. */
	previousCheckpointIndex?: number;
	/** First kept message ID anchored at the previous compaction checkpoint (authoritative over `previousCheckpointIndex` when present). */
	previousCheckpointMessageId?: string;
	/** Custom deterministic token estimator. Defaults to a fast char/CJK heuristic. */
	tokenEstimator?: TokenEstimator;
	/** Include character example dialogue (`mesExample`) in Tier 0 (default: true). */
	includeExampleDialogue?: boolean;
	/** How to serialize live variable snapshots in Tier 2 (default: 'kv'). */
	variableSnapshotMode?: "kv" | "json" | "none";
	/** Strip `<think>...</think>` blocks from assistant history in Tier 1 (default: true). */
	stripReasoningTagsFromHistory?: boolean;
	/** Optional transform applied to activated lorebook entry content before prompt assembly (e.g. `world_info` regex). */
	transformLorebookContent?: (content: string, entry: LorebookEntry) => string;
	/** When true, do not auto-append `character.characterBook` (caller already resolved active lorebooks). */
	skipEmbeddedCharacterBook?: boolean;
	/** Pre-activated lorebook entries (already matched & probability-rolled) to skip redundant re-matching/double-rolling. */
	preActivatedLorebooks?: {
		constantEntries: LorebookEntry[];
		dynamicEntries: LorebookEntry[];
	};
}

export interface PromptCompileInput {
	character: CharacterCard;
	preset?: Preset;
	lorebooks?: Lorebook[];
	history: ChatMessage[];
	userInput?: string;
	variables?: ScopedVariables;
	authorsNote?: string;
	/** Persistent per-session steering guide injected into Tier 2 volatile tail. */
	sessionGuide?: string;
	/** One-shot per-step retry steering instruction ("带意见重写") injected into Tier 2 volatile tail. */
	steeringInstruction?: string;
	postHistoryInstructions?: string;
	dynamicInjections?: DynamicInjection[];
	options?: PromptCompileOptions;
}

export interface Tier0StaticPrefix {
	blocks: PromptMessage[];
	canonicalText: string;
	prefixHash: string;
	estimatedTokens: number;
}

export interface Tier1StableHistory {
	messages: PromptMessage[];
	canonicalText: string;
	historyHash: string;
	/** SHA-256 over Tier 0 + Tier 1 canonical prefix. */
	combinedPrefixHash: string;
	/** Number of leading history messages dropped by checkpoint compaction (0 if uncompacted). */
	checkpointIndex: number;
	/** Message ID of the first kept Tier 1 message when `checkpointIndex > 0` (undefined when uncompacted). */
	checkpointMessageId?: string;
	compacted: boolean;
	estimatedTokens: number;
}

export interface Tier2VolatileTail {
	blocks: PromptMessage[];
	triggeredLorebookIds: string[];
	estimatedTokens: number;
}

export interface CompiledPrompt {
	tier0: Tier0StaticPrefix;
	tier1: Tier1StableHistory;
	tier2: Tier2VolatileTail;
	/** Ordered wire messages (including any depth-spliced Tier 2 injections). */
	allMessages: PromptMessage[];
	/** Index in `allMessages` of the first Tier 2 block, or `allMessages.length` when none exist. */
	stablePrefixEndIndex: number;
	/** Canonical deterministic string of the contiguous stable prefix `allMessages.slice(0, stablePrefixEndIndex)`. */
	stablePrefixCanonical: string;
	/** SHA-256 of `stablePrefixCanonical`. */
	stablePrefixHash: string;
	/** Canonical deterministic string of the entire compiled prompt. */
	fullCanonical: string;
	cacheablePrefixTokens: number;
	totalEstimatedTokens: number;
	warnings: string[];
}
