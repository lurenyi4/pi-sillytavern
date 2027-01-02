import {
	type CompiledPrompt,
	type ProviderCacheProfile,
	resolveProviderCacheProfile,
} from "@pi-sillytavern/prompt-engine";
import type { PiApiType } from "./pi-config-types.ts";
import { AnthropicProvider, DEFAULT_ANTHROPIC_PROMPT_CACHE_TTL_SECONDS } from "./providers/anthropic.ts";
import {
	DEFAULT_DEEPSEEK_PROMPT_CACHE_TTL_SECONDS,
	DeepSeekProvider,
	isDeepSeekEndpoint,
	supportsOpenAIPromptCacheRetention,
} from "./providers/deepseek.ts";
import { FauxProvider } from "./providers/faux.ts";
import { DEFAULT_GEMINI_PROMPT_CACHE_TTL_SECONDS, GeminiProvider } from "./providers/gemini.ts";
import { GoogleCloudCodeAssistProvider } from "./providers/google-cloud-code-assist.ts";
import { OpenAIResponsesProvider } from "./providers/openai-responses.ts";
import type { CacheOptions, LLMProvider } from "./types.ts";

export interface ResolveBridgeCacheContextInput {
	provider: LLMProvider;
	providerName: string;
	model: string;
	api?: PiApiType;
	baseURL?: string;
	compiledPrompt?: CompiledPrompt;
	cacheOptions?: CacheOptions;
	explicitCacheUsed?: boolean;
	temperature?: number;
	topP?: number;
	topK?: number;
	maxTokens?: number;
	thinkingLevel?: string;
	promptCacheTtlSeconds?: number;
}

export interface BridgeCacheDiagnosticsContext {
	provider: string;
	api?: string;
	model: string;
	endpoint?: string;
	cacheEnabled: boolean;
	explicitCacheUsed?: boolean;
	explicitCacheMinTokens?: number;
	ttlSeconds?: number;
	breakpointValid?: boolean;
	breakpointIssue?: string;
	cacheParams: Record<string, unknown>;
	profile: ProviderCacheProfile;
}

function resolveProviderTtlSeconds(provider: LLMProvider, input: ResolveBridgeCacheContextInput): number | undefined {
	if (typeof input.cacheOptions?.ttlSeconds === "number" && Number.isFinite(input.cacheOptions.ttlSeconds)) {
		return input.cacheOptions.ttlSeconds;
	}
	if (typeof input.promptCacheTtlSeconds === "number" && Number.isFinite(input.promptCacheTtlSeconds)) {
		return input.promptCacheTtlSeconds;
	}
	if (provider instanceof GeminiProvider) {
		return input.explicitCacheUsed === true ? provider.promptCacheTtlSeconds : undefined;
	}
	if (provider instanceof GoogleCloudCodeAssistProvider) {
		// Cloud Code Assist uses Gemini implicit caching only (no explicit cachedContents API).
		return undefined;
	}
	if (provider instanceof AnthropicProvider) {
		return DEFAULT_ANTHROPIC_PROMPT_CACHE_TTL_SECONDS;
	}
	if (provider instanceof OpenAIResponsesProvider) {
		return input.cacheOptions?.cacheRetention === "long" ? 86400 : provider.promptCacheTtlSeconds;
	}
	if (provider instanceof DeepSeekProvider) {
		if (isDeepSeekEndpoint(input.providerName, input.baseURL)) {
			return DEFAULT_DEEPSEEK_PROMPT_CACHE_TTL_SECONDS;
		}
		if (supportsOpenAIPromptCacheRetention(input.providerName, input.baseURL)) {
			return input.cacheOptions?.cacheRetention === "long" ? 86400 : 300;
		}
		// Generic custom OpenAI-compatible endpoint: TTL is unknown.
		return undefined;
	}
	return undefined;
}

/**
 * Translates an active `ai-bridge` provider, request options, and runtime stream metadata
 * into a strictly guarded `BridgeCacheDiagnosticsContext` for the 19-cause classifier.
 *
 * Guardrails:
 * - `GeminiProvider`: reflects actual explicit `cachedContents` (min 4096, TTL 3600s) vs
 *   implicit caching fallback (`explicitCacheUsed === false`), never flagging Anthropic breakpoints.
 * - `GoogleCloudCodeAssistProvider`: always implicit caching (no `caches.create` endpoint).
 * - `AnthropicProvider`: verifies whether Tier 0 system blocks exist for `cache_control` placement.
 * - `DeepSeekProvider`: distinguishes DeepSeek, official OpenAI, and generic OpenAI-compatible
 *   custom endpoints (which yield `knownThresholds: false` -> `UNKNOWN_MINIMUM`).
 */
export function resolveBridgeCacheContext(input: ResolveBridgeCacheContextInput): BridgeCacheDiagnosticsContext {
	const { provider, providerName, model, api, baseURL, compiledPrompt, cacheOptions } = input;
	const cacheEnabled = cacheOptions?.enabled !== false;
	const explicitCacheMinTokens =
		cacheOptions?.explicitCacheMinTokens ?? (provider instanceof GeminiProvider ? 4096 : undefined);
	const ttlSeconds = resolveProviderTtlSeconds(provider, input);

	let effectiveApi: string | undefined = api;
	if (!effectiveApi) {
		if (provider instanceof GeminiProvider) effectiveApi = "google-generative-ai";
		else if (provider instanceof GoogleCloudCodeAssistProvider) effectiveApi = "google-gemini-cli";
		else if (provider instanceof AnthropicProvider) effectiveApi = "anthropic-messages";
		else if (provider instanceof OpenAIResponsesProvider) effectiveApi = "openai-responses";
		else if (provider instanceof DeepSeekProvider) effectiveApi = "openai-completions";
	}

	const profile = resolveProviderCacheProfile({
		provider: provider instanceof FauxProvider ? "faux" : providerName,
		model,
		api: effectiveApi,
		endpoint: baseURL,
		explicitCacheUsed: input.explicitCacheUsed,
		explicitCacheMinTokens,
		ttlSeconds,
	});

	// Anthropic breakpoint check: AnthropicProvider places `cache_control: { type: "ephemeral" }`
	// on Tier 0 system blocks only when `usePromptCache` is true and Tier 0 system text exists.
	let breakpointValid: boolean | undefined;
	let breakpointIssue: string | undefined;
	if (profile.requiresExplicitBreakpoints) {
		const hasTier0System = compiledPrompt
			? compiledPrompt.tier0.blocks.some((b) => b.role === "system" && b.content.trim().length > 0)
			: true;
		if (!cacheEnabled) {
			breakpointValid = false;
			breakpointIssue = "Anthropic cache_control breakpoints are omitted because prompt caching is disabled.";
		} else if (!hasTier0System) {
			breakpointValid = false;
			breakpointIssue =
				"AnthropicProvider attaches cache_control only to Tier 0 system blocks, but no Tier 0 system block was present.";
		} else {
			breakpointValid = true;
		}
	}

	const cacheParams: Record<string, unknown> = {
		cacheEnabled,
		...(cacheOptions?.cacheRetention ? { cacheRetention: cacheOptions.cacheRetention } : {}),
		...(input.thinkingLevel ? { thinkingLevel: input.thinkingLevel } : {}),
		...(provider instanceof GeminiProvider && explicitCacheMinTokens !== undefined ? { explicitCacheMinTokens } : {}),
		...(provider instanceof GeminiProvider ? { defaultGeminiTtl: DEFAULT_GEMINI_PROMPT_CACHE_TTL_SECONDS } : {}),
	};

	return {
		provider: provider instanceof FauxProvider ? "faux" : providerName,
		api: effectiveApi,
		model,
		endpoint: baseURL?.trim() || undefined,
		cacheEnabled,
		explicitCacheUsed: input.explicitCacheUsed,
		explicitCacheMinTokens,
		ttlSeconds,
		breakpointValid,
		breakpointIssue,
		cacheParams,
		profile,
	};
}
