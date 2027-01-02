import {
	GeminiProvider,
	type LLMProvider,
	type PiLocalConfigSnapshot,
	resolveBridgeCacheContext,
	type UsageMetrics,
} from "@pi-sillytavern/ai-bridge";
import type {
	CacheMissDiagnosis,
	CompiledPrompt,
	SessionCacheDiagnosticsSummary,
	SessionCacheDiagnosticsTracker,
} from "@pi-sillytavern/prompt-engine";
import { resolveProviderCredential, type ServerSettings } from "./store.ts";

export interface RecordServerTurnCacheDiagnosisInput {
	tracker: SessionCacheDiagnosticsTracker;
	provider: LLMProvider;
	providerName: string;
	model: string;
	settings: ServerSettings;
	piConfig: PiLocalConfigSnapshot;
	compiled: CompiledPrompt;
	sessionId: string;
	requestSentAtMs: number;
	explicitCacheUsed?: boolean;
	cacheRetention?: "short" | "long";
	providerUsageReported: boolean;
	finalUsage: UsageMetrics;
	temperature?: number;
	topP?: number;
	topK?: number;
	maxTokens?: number;
}

/**
 * Classifies a completed live chat turn using the 19-cause prefix cache miss classifier,
 * strictly measuring TTL from `requestSentAtMs` and honoring Gemini explicit/implicit
 * and generic OpenAI-compatible `UNKNOWN_MINIMUM` guardrails.
 */
export function recordServerTurnCacheDiagnosis(input: RecordServerTurnCacheDiagnosisInput): CacheMissDiagnosis {
	const baseUrlForProvider = input.providerName === input.settings.provider ? input.settings.baseURL : undefined;
	const cred =
		input.providerName === "faux"
			? undefined
			: resolveProviderCredential(
					input.settings,
					input.providerName,
					baseUrlForProvider,
					undefined,
					input.piConfig,
					input.model,
				);
	const isGemini = input.provider instanceof GeminiProvider;
	// Turning off `geminiExplicitCache` only disables explicit `cachedContents`; Gemini implicit
	// caching remains active, so keep `cacheEnabled: true` and mark `explicitCacheUsed: false`.
	const explicitCacheUsed = isGemini && !input.settings.geminiExplicitCache ? false : input.explicitCacheUsed;

	const bridgeCtx = resolveBridgeCacheContext({
		provider: input.provider,
		providerName: input.providerName,
		model: input.model,
		api: cred?.api,
		baseURL: cred?.effectiveBaseURL,
		compiledPrompt: input.compiled,
		cacheOptions: {
			enabled: true,
			sessionId: input.sessionId,
			...(input.cacheRetention ? { cacheRetention: input.cacheRetention } : {}),
		},
		explicitCacheUsed,
		temperature: input.temperature,
		topP: input.topP,
		topK: input.topK,
		maxTokens: input.maxTokens,
	});

	const telemetrySimulated = Boolean(input.finalUsage.simulated) || input.providerName === "faux";
	const { diagnosis } = input.tracker.recordTurn({
		requestSentAtMs: input.requestSentAtMs,
		provider: bridgeCtx.provider,
		api: bridgeCtx.api,
		model: bridgeCtx.model,
		endpoint: bridgeCtx.endpoint,
		compiledPrompt: input.compiled,
		cacheEnabled: bridgeCtx.cacheEnabled,
		explicitCacheUsed: bridgeCtx.explicitCacheUsed,
		explicitCacheMinTokens: bridgeCtx.explicitCacheMinTokens,
		ttlSeconds: bridgeCtx.ttlSeconds,
		breakpointValid: bridgeCtx.breakpointValid,
		breakpointIssue: bridgeCtx.breakpointIssue,
		cacheParams: bridgeCtx.cacheParams,
		providerUsageReported: input.providerUsageReported,
		telemetrySimulated,
		cacheReadTokens: input.providerUsageReported ? input.finalUsage.cacheReadTokens : undefined,
		cacheWriteTokens: input.finalUsage.cacheWriteTokens,
		totalInputTokens: input.finalUsage.inputTokens || input.compiled.totalEstimatedTokens,
		cacheHitRate: input.providerUsageReported ? input.finalUsage.cacheHitRate : undefined,
		profileOverride: bridgeCtx.profile,
	});

	return diagnosis;
}

export function buildTurnDiagnosticRecord(params: {
	turn: number;
	timestamp: number;
	providerName: string;
	model: string;
	compiled: CompiledPrompt;
	finalUsage: UsageMetrics;
	maxContextTokens: number;
	providerUsageReported: boolean;
	tier0Preserved: boolean;
	tier1PrefixPreserved: boolean;
	expectedPrefixHitRatio: number;
	warnings: string[];
	diagnosis: CacheMissDiagnosis;
}) {
	const telemetrySimulated = Boolean(params.finalUsage.simulated) || params.providerName === "faux";
	return {
		turn: params.turn,
		timestamp: params.timestamp,
		provider: params.providerName,
		model: params.model,
		prefixHash: params.compiled.tier0.prefixHash,
		stablePrefixHash: params.compiled.stablePrefixHash,
		tier0Tokens: params.compiled.tier0.estimatedTokens,
		tier1Tokens: params.compiled.tier1.estimatedTokens,
		tier2Tokens: params.compiled.tier2.estimatedTokens,
		totalTokens: params.finalUsage.inputTokens || params.compiled.totalEstimatedTokens,
		maxContextTokens: params.maxContextTokens,
		...(params.providerUsageReported && typeof params.finalUsage.cacheReadTokens === "number"
			? {
					cacheReadTokens: params.finalUsage.cacheReadTokens,
					cacheHitRate: params.finalUsage.cacheHitRate ?? 0,
				}
			: {}),
		providerUsageReported: params.providerUsageReported,
		...(telemetrySimulated ? { telemetrySimulated: true } : {}),
		tier0Preserved: params.tier0Preserved,
		tier1PrefixPreserved: params.tier1PrefixPreserved,
		expectedPrefixHitRatio: params.expectedPrefixHitRatio,
		warnings: params.warnings,
		diagnosis: params.diagnosis,
	};
}

export function recordAndBuildTurnDiagnostic(
	input: RecordServerTurnCacheDiagnosisInput & {
		turn: number;
		timestamp: number;
		maxContextTokens: number;
		tier0Preserved: boolean;
		tier1PrefixPreserved: boolean;
		expectedPrefixHitRatio: number;
		warnings: string[];
	},
) {
	const diagnosis = recordServerTurnCacheDiagnosis(input);
	return {
		diagnosis,
		record: buildTurnDiagnosticRecord({
			turn: input.turn,
			timestamp: input.timestamp,
			providerName: input.providerName,
			model: input.model,
			compiled: input.compiled,
			finalUsage: input.finalUsage,
			maxContextTokens: input.maxContextTokens,
			providerUsageReported: input.providerUsageReported,
			tier0Preserved: input.tier0Preserved,
			tier1PrefixPreserved: input.tier1PrefixPreserved,
			expectedPrefixHitRatio: input.expectedPrefixHitRatio,
			warnings: input.warnings,
			diagnosis,
		}),
	};
}

export function createEmptySessionCacheSummary(): SessionCacheDiagnosticsSummary {
	return {
		totalTurns: 0,
		hitTurns: 0,
		missTurns: 0,
		sessionHitRate: null,
		totalWastedTokens: 0,
		causeBreakdown: {},
		topMissCauses: [],
	};
}
