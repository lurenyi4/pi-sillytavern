import { resolveProviderCacheProfile } from "./cache-miss-profiles.ts";
import type { CacheMissCause, CacheTurnSnapshot, CacheTurnSnapshotInput, PrefixSegment } from "./cache-miss-types.ts";
import { defaultTokenEstimator, estimateMessagesTokens, sha256Hex } from "./hash.ts";

const VOLATILE_PATTERNS: ReadonlyArray<{ label: string; regex: RegExp }> = [
	{ label: "iso-timestamp", regex: /\b\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?\b/ },
	{ label: "unix-timestamp", regex: /\b1[6789]\d{8}(?:\d{3})?\b/ },
	{ label: "turn-counter", regex: /\b(?:turn|step|round|message_count|msg_count)\s*[:=#]\s*\d+\b/i },
	{ label: "uuid", regex: /\b[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\b/i },
	{ label: "dynamic-template", regex: /\{\{(?:time|date|isotime|isodate|random|roll|idle_duration)\b[^}]*\}\}/i },
];

export const REMEDIATION_BY_CAUSE: Record<CacheMissCause, string> = {
	CACHE_HIT: "Prefix cache hit. Keep Tier 0 static and Tier 1 append-only to sustain >= 80% hit rate.",
	FIRST_TURN: "Initial turn warms the provider KV cache; subsequent turns should hit if the prefix stays stable.",
	VOLATILE_SYSTEM:
		"Move timestamps, turn counters, random values, and dynamic variables out of Tier 0 system prompt into Tier 2 volatile tail.",
	SYSTEM_EDIT:
		"Avoid editing system prompt, character card, or preset mid-session; start a new session or place per-turn instructions in Tier 2.",
	TOOL_RESERIALIZE: "Canonicalize tool definition JSON with deterministic key ordering before sending requests.",
	TOOL_CHANGE:
		"Keep tool schemas stable across turns; avoid dynamically adding, removing, or mutating tool definitions mid-session.",
	WHITESPACE_ONLY:
		"Normalize line endings (LF) and trim trailing whitespace before serializing system prompts, tools, and history.",
	HISTORY_MUTATION:
		"Avoid editing, deleting, swiping, or rewriting earlier turns in Tier 1 history; append corrections at the tail instead.",
	COMPACTION_SHIFT:
		"Context compaction shifted the Tier 1 checkpoint; increase maxContextTokens or widen compaction intervals to amortize re-caching.",
	PREFIX_REORDER:
		"Lock prompt block, lorebook, and depth-injection ordering so earlier prefix sections do not shift between turns.",
	BREAKPOINT_MISPLACED:
		"Place explicit cache_control breakpoints on stable Tier 0/Tier 1 boundaries before any volatile content, respecting provider prefix order.",
	TTL_EXPIRED:
		"Elapsed time between requests exceeded provider cache TTL; send turns within the TTL window or configure longer cache retention.",
	BELOW_MIN_PREFIX:
		"Stable prefix is below the provider's minimum cacheable token threshold (including block-rounding slack); expand static context or wait for history growth.",
	MODEL_OR_PROVIDER_SWITCH:
		"Keep the same provider, model, and endpoint throughout a session to preserve KV cache reuse.",
	PARAM_CHANGE:
		"Keep cache-affecting parameters (thinking/reasoning config, cache retention, cache_control) constant within a session.",
	UNSUPPORTED_PROVIDER:
		"This provider/endpoint does not report or support prompt caching telemetry; switch to a cache-capable provider if needed.",
	CACHING_DISABLED:
		"Prompt caching is disabled in request/settings configuration; enable prompt caching to reuse prefixes.",
	UNKNOWN_MINIMUM:
		"Custom OpenAI-compatible endpoint returned 0 cached tokens with an intact prefix; verify the endpoint's undocumented minimum prefix size, TTL, or caching support.",
	PROVIDER_EVICTION:
		"Prefix, breakpoints, TTL, and minimum threshold all passed, yet the provider returned 0 cached tokens (likely upstream cache eviction or routing miss).",
	UNCLASSIFIED: "Cache outcome could not be classified due to incomplete telemetry; verify provider usage reporting.",
};

export function normalizeWhitespace(text: string): string {
	return text
		.replace(/\r\n?/g, "\n")
		.split("\n")
		.map((line) => line.replace(/[ \t]+/g, " ").trim())
		.filter((line) => line.length > 0)
		.join("\n");
}

export function canonicalJsonStringify(value: unknown): string {
	if (value === null || typeof value !== "object") {
		return JSON.stringify(value);
	}
	if (Array.isArray(value)) {
		return `[${value.map((item) => canonicalJsonStringify(item)).join(",")}]`;
	}
	const rec = value as Record<string, unknown>;
	const keys = Object.keys(rec).sort();
	const entries: string[] = [];
	for (const key of keys) {
		if (rec[key] === undefined) continue;
		entries.push(`${JSON.stringify(key)}:${canonicalJsonStringify(rec[key])}`);
	}
	return `{${entries.join(",")}}`;
}

export function detectVolatilePatterns(text: string): string[] {
	const found: string[] = [];
	for (const { label, regex } of VOLATILE_PATTERNS) {
		if (regex.test(text)) {
			found.push(label);
		}
	}
	return found;
}

export function hasSameMultiset(a: readonly string[], b: readonly string[]): boolean {
	if (a.length !== b.length || a.length < 2) return false;
	const sortedA = [...a].sort();
	const sortedB = [...b].sort();
	for (let i = 0; i < sortedA.length; i++) {
		if (sortedA[i] !== sortedB[i]) return false;
	}
	for (let i = 0; i < a.length; i++) {
		if (a[i] !== b[i]) return true;
	}
	return false;
}

export function segmentForCause(cause: CacheMissCause): PrefixSegment {
	switch (cause) {
		case "TOOL_RESERIALIZE":
		case "TOOL_CHANGE":
			return "tools";
		case "VOLATILE_SYSTEM":
		case "SYSTEM_EDIT":
			return "system";
		case "HISTORY_MUTATION":
		case "COMPACTION_SHIFT":
			return "messages";
		case "BREAKPOINT_MISPLACED":
			return "breakpoint";
		case "MODEL_OR_PROVIDER_SWITCH":
		case "PARAM_CHANGE":
		case "TTL_EXPIRED":
		case "CACHING_DISABLED":
		case "UNSUPPORTED_PROVIDER":
		case "BELOW_MIN_PREFIX":
		case "UNKNOWN_MINIMUM":
		case "PROVIDER_EVICTION":
			return "config";
		default:
			return "none";
	}
}

/**
 * Builds a deterministic `CacheTurnSnapshot` from a turn's compiled prompt, provider metadata,
 * request send timestamp (`requestSentAtMs`), and provider-reported usage.
 */
export function buildCacheTurnSnapshot(input: CacheTurnSnapshotInput): CacheTurnSnapshot {
	const compiled = input.compiledPrompt;
	const profile =
		input.profileOverride ??
		resolveProviderCacheProfile({
			provider: input.provider,
			model: input.model,
			api: input.api,
			endpoint: input.endpoint,
			explicitCacheUsed: input.explicitCacheUsed,
			explicitCacheMinTokens: input.explicitCacheMinTokens,
			ttlSeconds: input.ttlSeconds,
		});

	let toolsRawHash: string | undefined;
	let toolsCanonicalHash: string | undefined;
	let toolsWhitespaceNormalizedHash: string | undefined;
	if (input.tools && input.tools.length > 0) {
		const rawToolsJson = JSON.stringify(input.tools);
		toolsRawHash = sha256Hex(rawToolsJson);
		toolsCanonicalHash = sha256Hex(canonicalJsonStringify(input.tools));
		toolsWhitespaceNormalizedHash = sha256Hex(normalizeWhitespace(rawToolsJson));
	}

	const useCompiledTier0 = !input.systemSections && input.rawSystemText === undefined && Boolean(compiled);
	const systemSections: string[] = input.systemSections
		? [...input.systemSections]
		: input.rawSystemText !== undefined
			? [input.rawSystemText]
			: compiled
				? compiled.tier0.blocks.map((b) => b.content)
				: [];
	const systemBlockSources: string[] = compiled ? compiled.tier0.blocks.map((b) => b.source ?? "system") : [];
	const systemCombined = input.rawSystemText ?? systemSections.join("\n\n");
	// Include role + name in Tier 0 hashes when derived from compiled blocks so role flips cannot silently collide.
	const systemCombinedForHash =
		useCompiledTier0 && compiled
			? compiled.tier0.blocks.map((b) => `${b.role}:${b.name ?? ""}:${b.content}`).join("\n\n")
			: systemCombined;
	const systemRawHash = sha256Hex(systemCombinedForHash);
	const systemWhitespaceNormalizedHash = sha256Hex(normalizeWhitespace(systemCombinedForHash));
	const systemSectionHashes =
		useCompiledTier0 && compiled
			? compiled.tier0.blocks.map((b) =>
					sha256Hex(JSON.stringify({ role: b.role, name: b.name ?? "", content: b.content })),
				)
			: systemSections.map((sec) => sha256Hex(sec));
	const systemVolatilePatterns = detectVolatilePatterns(systemCombined);

	const prefixEnd = compiled ? compiled.stablePrefixEndIndex : 0;
	const tier1PrefixMessages = input.historyMessages
		? input.historyMessages
		: compiled
			? compiled.allMessages.slice(0, prefixEnd).filter((m) => m.tier === 1)
			: [];
	const historyMessageHashes = tier1PrefixMessages.map((m) =>
		sha256Hex(JSON.stringify({ role: m.role, name: m.name ?? "", content: m.content })),
	);
	const historyMessageIds = tier1PrefixMessages.map((m) => m.messageId);
	const historyRawText = tier1PrefixMessages.map((m) => `${m.role}:${m.name ?? ""}:${m.content}`).join("\n");
	const historyPrefixHash = sha256Hex(historyRawText);
	const historyWhitespaceNormalizedHash = sha256Hex(normalizeWhitespace(historyRawText));

	// Scope stablePrefixTokens strictly to provider-cached segments:
	// AnthropicProvider only attaches cache_control to Tier 0 system blocks unless message breakpoints are emitted.
	const isSystemOnlyAnthropic = profile.family === "anthropic" && input.hasMessageBreakpoints !== true;
	const stablePrefixTokens = isSystemOnlyAnthropic
		? compiled
			? estimateMessagesTokens(compiled.tier0.blocks.filter((b) => b.role === "system"))
			: defaultTokenEstimator(systemCombined)
		: compiled
			? compiled.cacheablePrefixTokens
			: defaultTokenEstimator(systemCombined) + defaultTokenEstimator(historyRawText);
	const telemetrySimulated = input.telemetrySimulated ?? profile.family === "faux";
	const totalInputTokens = input.totalInputTokens ?? compiled?.totalEstimatedTokens ?? stablePrefixTokens;
	const cacheParamsHash =
		input.cacheParams && Object.keys(input.cacheParams).length > 0
			? sha256Hex(canonicalJsonStringify(input.cacheParams))
			: undefined;

	return {
		turnIndex: input.turnIndex,
		requestSentAtMs: input.requestSentAtMs,
		provider: input.provider,
		api: input.api,
		model: input.model,
		endpoint: input.endpoint,
		cacheEnabled: input.cacheEnabled ?? true,
		explicitCacheUsed: input.explicitCacheUsed,
		explicitCacheMinTokens: input.explicitCacheMinTokens,
		ttlSeconds: input.ttlSeconds,
		toolsRawHash,
		toolsCanonicalHash,
		toolsWhitespaceNormalizedHash,
		systemRawHash,
		systemWhitespaceNormalizedHash,
		systemSectionHashes,
		systemBlockSources,
		systemVolatilePatterns,
		historyPrefixHash,
		historyWhitespaceNormalizedHash,
		historyMessageHashes,
		historyMessageIds,
		checkpointIndex: compiled?.tier1.checkpointIndex ?? 0,
		checkpointMessageId: compiled?.tier1.checkpointMessageId,
		compacted: compiled?.tier1.compacted ?? false,
		stablePrefixEndIndex: prefixEnd,
		stablePrefixHash: compiled?.stablePrefixHash ?? sha256Hex(`${systemRawHash}:${historyPrefixHash}`),
		stablePrefixTokens,
		totalInputTokens,
		breakpointValid: input.breakpointValid,
		breakpointIssue: input.breakpointIssue,
		cacheParamsHash,
		providerUsageReported: input.providerUsageReported,
		...(telemetrySimulated ? { telemetrySimulated: true } : {}),
		cacheReadTokens: input.cacheReadTokens,
		cacheWriteTokens: input.cacheWriteTokens,
		cacheHitRate: input.cacheHitRate,
		profile,
	};
}

/**
 * Strips per-message hash/ID arrays from a historical snapshot so diagnostic memory/storage
 * grows O(N) rather than O(N^2) over long chats while preserving scalar hashes for summary inspection.
 */
export function compactHistoricalSnapshot(snapshot: CacheTurnSnapshot): CacheTurnSnapshot {
	if (snapshot.historyMessageHashes.length === 0 && snapshot.historyMessageIds.length === 0) {
		return snapshot;
	}
	return {
		...snapshot,
		historyMessageHashes: [],
		historyMessageIds: [],
	};
}
