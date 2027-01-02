import type { CompiledPrompt } from "./types.ts";

/**
 * 19-cause prefix/prompt cache miss taxonomy (plus `CACHE_HIT`), modeled after
 * `prefixwise` and adapted for pi-sillytavern's 3-tier prompt engine and multi-provider bridge.
 */
export type CacheMissCause =
	| "CACHE_HIT"
	| "FIRST_TURN"
	| "VOLATILE_SYSTEM"
	| "SYSTEM_EDIT"
	| "TOOL_RESERIALIZE"
	| "TOOL_CHANGE"
	| "WHITESPACE_ONLY"
	| "HISTORY_MUTATION"
	| "COMPACTION_SHIFT"
	| "PREFIX_REORDER"
	| "BREAKPOINT_MISPLACED"
	| "TTL_EXPIRED"
	| "BELOW_MIN_PREFIX"
	| "MODEL_OR_PROVIDER_SWITCH"
	| "PARAM_CHANGE"
	| "UNSUPPORTED_PROVIDER"
	| "CACHING_DISABLED"
	| "UNKNOWN_MINIMUM"
	| "PROVIDER_EVICTION"
	| "UNCLASSIFIED";

export const ALL_CACHE_MISS_CAUSES: readonly CacheMissCause[] = [
	"CACHE_HIT",
	"FIRST_TURN",
	"VOLATILE_SYSTEM",
	"SYSTEM_EDIT",
	"TOOL_RESERIALIZE",
	"TOOL_CHANGE",
	"WHITESPACE_ONLY",
	"HISTORY_MUTATION",
	"COMPACTION_SHIFT",
	"PREFIX_REORDER",
	"BREAKPOINT_MISPLACED",
	"TTL_EXPIRED",
	"BELOW_MIN_PREFIX",
	"MODEL_OR_PROVIDER_SWITCH",
	"PARAM_CHANGE",
	"UNSUPPORTED_PROVIDER",
	"CACHING_DISABLED",
	"UNKNOWN_MINIMUM",
	"PROVIDER_EVICTION",
	"UNCLASSIFIED",
] as const;

export type PrefixOrderElement = "tools" | "system" | "messages";
export type ProviderPrefixOrder = readonly PrefixOrderElement[];
export type PrefixSegment = PrefixOrderElement | "breakpoint" | "config" | "none";

export type ProviderCacheFamily =
	"anthropic" | "openai" | "deepseek" | "gemini" | "faux" | "openai-compatible" | "unsupported";

export interface ProviderCacheProfile {
	family: ProviderCacheFamily;
	/** Provider-specific prefix evaluation order (e.g. Anthropic `tools -> system -> messages`). */
	prefixOrder: ProviderPrefixOrder;
	/** Whether provider supports prompt/prefix caching at all. */
	supportsCaching: boolean;
	/** Whether provider requires explicit breakpoints (e.g. Anthropic `cache_control`). */
	requiresExplicitBreakpoints: boolean;
	/**
	 * Minimum cacheable prefix token threshold, or `null` when unknown (e.g. generic custom
	 * OpenAI-compatible endpoints -> classify as `UNKNOWN_MINIMUM` instead of guessing).
	 */
	minPrefixTokens: number | null;
	/**
	 * Provider cache block granularity / rounding slack in tokens (e.g. 128 for OpenAI, 64 for DeepSeek/Anthropic/Gemini).
	 * A 0-hit prefix within `[minPrefixTokens, minPrefixTokens + blockRoundingSlack)` is attributed to
	 * `BELOW_MIN_PREFIX` rather than `PROVIDER_EVICTION`.
	 */
	blockRoundingSlack: number;
	/** Default cache TTL in seconds, or `null` when unknown / non-expiring (e.g. Faux or unknown custom endpoint). */
	defaultTtlSeconds: number | null;
	/** True when minimum threshold and TTL semantics are known for this provider/endpoint. */
	knownThresholds: boolean;
	/** For Gemini: true when implicit caching is active as fallback even if explicit `cachedContent` is not used. */
	supportsImplicitFallback?: boolean;
	/** For Gemini: explicit context cache minimum token threshold (`formatForGemini`, default 4096). */
	explicitCacheMinTokens?: number;
}

export interface CacheTurnSnapshotInput {
	turnIndex: number;
	/** Request send timestamp in epoch ms (MUST be send time, NOT response completion time). */
	requestSentAtMs: number;
	provider: string;
	api?: string;
	model: string;
	endpoint?: string;
	compiledPrompt?: CompiledPrompt;
	/** Optional serialized tool definitions for providers/agents using tool calling. */
	tools?: readonly unknown[];
	/** Optional explicit raw system text override (defaults to Tier 0 blocks from `compiledPrompt`). */
	rawSystemText?: string;
	/** Optional explicit system section texts (defaults to Tier 0 blocks from `compiledPrompt`). */
	systemSections?: readonly string[];
	/** Optional explicit history message contents (defaults to Tier 1 stable prefix from `compiledPrompt`). */
	historyMessages?: ReadonlyArray<{ role: string; content: string; name?: string; messageId?: string }>;
	cacheEnabled?: boolean;
	explicitCacheUsed?: boolean;
	explicitCacheMinTokens?: number;
	ttlSeconds?: number;
	/** Explicit cache breakpoint validation status (e.g. Anthropic `cache_control` placement). */
	breakpointValid?: boolean;
	breakpointIssue?: string;
	/** True when message-level cache breakpoints (beyond Tier 0 system) are emitted for explicit-breakpoint providers like Anthropic. */
	hasMessageBreakpoints?: boolean;
	/** Cache-affecting request parameters (thinking/reasoning config, cache retention, etc.). */
	cacheParams?: Record<string, unknown>;
	providerUsageReported: boolean;
	/** True when telemetry is synthetically simulated (e.g. FauxProvider) rather than reported by a real LLM provider. */
	telemetrySimulated?: boolean;
	cacheReadTokens?: number;
	cacheWriteTokens?: number;
	totalInputTokens?: number;
	cacheHitRate?: number;
	/** Optional explicit profile override for testing or custom providers. */
	profileOverride?: ProviderCacheProfile;
}

export interface CacheTurnSnapshot {
	turnIndex: number;
	requestSentAtMs: number;
	provider: string;
	api?: string;
	model: string;
	endpoint?: string;
	cacheEnabled: boolean;
	explicitCacheUsed?: boolean;
	explicitCacheMinTokens?: number;
	ttlSeconds?: number;
	toolsRawHash?: string;
	toolsCanonicalHash?: string;
	toolsWhitespaceNormalizedHash?: string;
	systemRawHash: string;
	systemWhitespaceNormalizedHash: string;
	systemSectionHashes: string[];
	systemBlockSources: string[];
	systemVolatilePatterns: string[];
	historyPrefixHash: string;
	historyWhitespaceNormalizedHash: string;
	historyMessageHashes: string[];
	historyMessageIds: Array<string | undefined>;
	checkpointIndex: number;
	checkpointMessageId?: string;
	compacted: boolean;
	stablePrefixEndIndex: number;
	stablePrefixHash: string;
	stablePrefixTokens: number;
	totalInputTokens: number;
	breakpointValid?: boolean;
	breakpointIssue?: string;
	cacheParamsHash?: string;
	providerUsageReported: boolean;
	telemetrySimulated?: boolean;
	cacheReadTokens?: number;
	cacheWriteTokens?: number;
	cacheHitRate?: number;
	profile: ProviderCacheProfile;
}

export interface CacheMissDiagnosis {
	primary: CacheMissCause;
	secondary: CacheMissCause[];
	isHit: boolean;
	divergentSegment: PrefixSegment;
	providerPrefixOrder: ProviderPrefixOrder;
	estimatedWastedTokens: number;
	cacheReadTokens?: number;
	cacheHitRate?: number;
	telemetrySimulated?: boolean;
	elapsedSincePrevSendMs?: number;
	summary: string;
	remediation: string;
	details: Record<string, string | number | boolean | undefined>;
}

export interface SessionTopMissCause {
	cause: CacheMissCause;
	count: number;
	wastedTokens: number;
}

export interface SessionCacheDiagnosticsSummary {
	totalTurns: number;
	hitTurns: number;
	missTurns: number;
	/** Weighted session hit rate (`sum(cacheReadTokens) / sum(inputTokens)`), or `null` if unreported. */
	sessionHitRate: number | null;
	totalWastedTokens: number;
	causeBreakdown: Partial<Record<CacheMissCause, number>>;
	topMissCauses: SessionTopMissCause[];
	/** Number of turns whose telemetry was synthetically simulated (e.g. FauxProvider). */
	simulatedTurns?: number;
	/** True when any recorded turn used simulated telemetry. */
	telemetrySimulated?: boolean;
}
