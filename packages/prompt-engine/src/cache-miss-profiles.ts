import type { ProviderCacheProfile } from "./cache-miss-types.ts";

export interface ResolveProviderCacheProfileInput {
	provider: string;
	model?: string;
	api?: string;
	endpoint?: string;
	explicitCacheUsed?: boolean;
	explicitCacheMinTokens?: number;
	ttlSeconds?: number;
}

function extractHostname(endpoint?: string): string | undefined {
	const trimmed = endpoint?.trim();
	if (!trimmed) return undefined;
	try {
		return new URL(trimmed).hostname.toLowerCase();
	} catch {
		return undefined;
	}
}

function isDeepSeekHost(host?: string): boolean {
	if (!host) return false;
	return host === "api.deepseek.com" || host === "deepseek.com" || host.endsWith(".deepseek.com");
}

function isOfficialOpenAIHost(host?: string): boolean {
	if (!host) return false;
	return host === "api.openai.com" || host === "chatgpt.com" || host.endsWith(".openai.com");
}

function isOfficialAnthropicHost(host?: string): boolean {
	if (!host) return false;
	return host === "api.anthropic.com" || host.endsWith(".anthropic.com");
}

function isOfficialGeminiHost(host?: string): boolean {
	if (!host) return false;
	return (
		host === "generativelanguage.googleapis.com" ||
		host === "cloudcode-pa.googleapis.com" ||
		host.endsWith(".googleapis.com")
	);
}

function resolveAnthropicMinPrefixTokens(model?: string): number {
	const lower = (model ?? "").toLowerCase();
	if (lower.includes("haiku")) return 2048;
	if (
		lower.includes("opus-4-5") ||
		lower.includes("opus-4.5") ||
		lower.includes("opus-4-6") ||
		lower.includes("opus-4.6")
	) {
		return 4096;
	}
	return 1024;
}

/**
 * Gemini implicit caching thresholds aligned with Google Gemini 2.5 Flash/Pro documentation
 * and `GeminiProvider` / `GoogleCloudCodeAssistProvider` behavior in this repository:
 * - Explicit `cachedContents` uses `explicitCacheMinTokens` (default 4096) and TTL 3600s.
 * - Implicit caching fallback activates around 1024 tokens (Flash) / 2048 tokens (Pro),
 *   is opportunistic (best-effort), and does NOT use `cache_control` breakpoints.
 */
function resolveGeminiImplicitMinPrefixTokens(model?: string): number {
	const lower = (model ?? "").toLowerCase();
	if (lower.includes("pro")) return 2048;
	return 1024;
}

/**
 * Resolves the provider-specific cache profile (prefix evaluation order, minimum prefix threshold,
 * block-rounding slack, TTL, and endpoint guardrails).
 *
 * Key guardrails:
 * - Anthropic: `tools -> system -> messages`, requires explicit `cache_control` breakpoints.
 * - OpenAI (official) & DeepSeek: `system -> tools -> messages`, automatic prefix caching with
 *   known thresholds and block-rounding slack (128 tokens for OpenAI, 64 for DeepSeek).
 * - Gemini: aligns strictly with `GeminiProvider` (explicit `cachedContents` >= 4096, TTL 3600s)
 *   and `GoogleCloudCodeAssistProvider` / implicit fallback (no `cache_control` breakpoints).
 * - Generic OpenAI-compatible custom endpoints: `knownThresholds: false`, `minPrefixTokens: null`,
 *   `defaultTtlSeconds: null` so misses classify as `UNKNOWN_MINIMUM` instead of guessing.
 */
export function resolveProviderCacheProfile(input: ResolveProviderCacheProfileInput): ProviderCacheProfile {
	const provider = input.provider.trim().toLowerCase();
	const api = (input.api ?? "").trim().toLowerCase();
	const hasEndpoint = Boolean(input.endpoint?.trim());
	const host = extractHostname(input.endpoint);

	if (provider === "faux") {
		return {
			family: "faux",
			prefixOrder: ["system", "tools", "messages"],
			supportsCaching: true,
			requiresExplicitBreakpoints: false,
			minPrefixTokens: 1,
			blockRoundingSlack: 0,
			defaultTtlSeconds: null,
			knownThresholds: true,
		};
	}

	if (
		provider === "gemini" ||
		provider === "google" ||
		provider === "google-gemini-cli" ||
		provider === "google-antigravity" ||
		api === "google-generative-ai" ||
		api === "google-gemini-cli" ||
		isOfficialGeminiHost(host)
	) {
		const isCustomGeminiProxy = Boolean(hasEndpoint && !isOfficialGeminiHost(host));
		const explicitMin = input.explicitCacheMinTokens ?? 4096;
		const implicitMin = resolveGeminiImplicitMinPrefixTokens(input.model);
		const isExplicit = input.explicitCacheUsed === true;
		return {
			family: "gemini",
			prefixOrder: ["system", "tools", "messages"],
			supportsCaching: true,
			requiresExplicitBreakpoints: false,
			minPrefixTokens: isCustomGeminiProxy ? null : isExplicit ? explicitMin : implicitMin,
			blockRoundingSlack: 64,
			defaultTtlSeconds: input.ttlSeconds ?? (isCustomGeminiProxy ? null : isExplicit ? 3600 : null),
			knownThresholds: !isCustomGeminiProxy,
			supportsImplicitFallback: true,
			explicitCacheMinTokens: explicitMin,
		};
	}

	if (provider === "anthropic" || api === "anthropic-messages" || isOfficialAnthropicHost(host)) {
		const isCustomAnthropicProxy = Boolean(hasEndpoint && !isOfficialAnthropicHost(host));
		return {
			family: "anthropic",
			prefixOrder: ["tools", "system", "messages"],
			supportsCaching: true,
			requiresExplicitBreakpoints: true,
			minPrefixTokens: isCustomAnthropicProxy ? null : resolveAnthropicMinPrefixTokens(input.model),
			blockRoundingSlack: 64,
			defaultTtlSeconds: input.ttlSeconds ?? (isCustomAnthropicProxy ? null : 300),
			knownThresholds: !isCustomAnthropicProxy,
		};
	}

	if (isDeepSeekHost(host) || (provider === "deepseek" && !hasEndpoint)) {
		return {
			family: "deepseek",
			prefixOrder: ["system", "tools", "messages"],
			supportsCaching: true,
			requiresExplicitBreakpoints: false,
			minPrefixTokens: 64,
			blockRoundingSlack: 64,
			defaultTtlSeconds: input.ttlSeconds ?? 300,
			knownThresholds: true,
		};
	}

	if (
		(provider === "openai" ||
			provider === "openai-codex" ||
			api === "openai-responses" ||
			api === "openai-codex-responses") &&
		(!hasEndpoint || isOfficialOpenAIHost(host))
	) {
		return {
			family: "openai",
			prefixOrder: ["system", "tools", "messages"],
			supportsCaching: true,
			requiresExplicitBreakpoints: false,
			minPrefixTokens: 1024,
			blockRoundingSlack: 128,
			defaultTtlSeconds: input.ttlSeconds ?? 300,
			knownThresholds: true,
		};
	}

	if (isOfficialOpenAIHost(host)) {
		return {
			family: "openai",
			prefixOrder: ["system", "tools", "messages"],
			supportsCaching: true,
			requiresExplicitBreakpoints: false,
			minPrefixTokens: 1024,
			blockRoundingSlack: 128,
			defaultTtlSeconds: input.ttlSeconds ?? 300,
			knownThresholds: true,
		};
	}

	// Generic OpenAI-compatible or custom third-party endpoint: do NOT guess min prefix or TTL.
	return {
		family: "openai-compatible",
		prefixOrder: ["system", "tools", "messages"],
		supportsCaching: true,
		requiresExplicitBreakpoints: false,
		minPrefixTokens: null,
		blockRoundingSlack: 0,
		defaultTtlSeconds: input.ttlSeconds ?? null,
		knownThresholds: false,
	};
}
