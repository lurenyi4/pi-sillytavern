import {
	findPiModelMetadata,
	isSameOriginUrl,
	type PiApiType,
	type PiAuthType,
	type PiLocalConfigSnapshot,
	type PiProviderConfig,
	type RedactedPiLocalConfigSnapshot,
	type RedactedPiProviderInfo,
	resolvePiModelApi,
} from "./pi-config-catalog.ts";
import { createPiOAuthRetryFetch } from "./pi-oauth.ts";
import {
	AnthropicProvider,
	DEFAULT_ANTHROPIC_BASE_URL,
	DEFAULT_ANTHROPIC_PROMPT_CACHE_TTL_SECONDS,
} from "./providers/anthropic.ts";
import {
	DEFAULT_DEEPSEEK_BASE_URL,
	DEFAULT_DEEPSEEK_PROMPT_CACHE_TTL_SECONDS,
	DeepSeekProvider,
	isDeepSeekEndpoint,
} from "./providers/deepseek.ts";
import { DEFAULT_GEMINI_PROMPT_CACHE_TTL_SECONDS, GeminiProvider } from "./providers/gemini.ts";
import { DEFAULT_GEMINI_BASE_URL } from "./providers/gemini-fetch-client.ts";
import {
	DEFAULT_CLOUD_CODE_ASSIST_BASE_URL,
	GoogleCloudCodeAssistProvider,
} from "./providers/google-cloud-code-assist.ts";
import {
	DEFAULT_CODEX_BASE_URL,
	DEFAULT_OPENAI_RESPONSES_BASE_URL,
	OpenAIResponsesProvider,
} from "./providers/openai-responses.ts";
import type { LLMProvider } from "./types.ts";

export function maskSecret(secret: string | undefined): string | undefined {
	if (!secret) return undefined;
	const trimmed = secret.trim();
	if (!trimmed) return undefined;
	if (trimmed.length <= 8) return "****";
	return `${trimmed.slice(0, 4)}...${trimmed.slice(-4)}`;
}

/**
 * Redacts all raw secrets (API keys / OAuth access & refresh tokens / auth headers)
 * from a `PiLocalConfigSnapshot` so it is safe to return over HTTP APIs, render in
 * the Web UI, or write to logs.
 */
export function redactPiLocalConfig(snapshot: PiLocalConfigSnapshot): RedactedPiLocalConfigSnapshot {
	const providers: RedactedPiProviderInfo[] = Object.values(snapshot.providers)
		.filter((p) => p.fromPiLocal || p.configured)
		.map((p) => ({
			id: p.id,
			label: p.label,
			api: p.api,
			...(p.baseUrl ? { baseUrl: p.baseUrl } : {}),
			models: p.models.map(({ headers: _strippedHeaders, ...modelRest }) => modelRest),
			...(p.authType ? { authType: p.authType } : {}),
			...(p.oauthStatus ? { oauthStatus: p.oauthStatus } : {}),
			...(p.oauthExpiresAt !== undefined ? { oauthExpiresAt: p.oauthExpiresAt } : {}),
			source: p.source,
			configured: p.configured,
			fromPiLocal: p.fromPiLocal,
			...(p.apiKey ? { maskedKey: maskSecret(p.apiKey) } : {}),
		}));

	return {
		agentDir: snapshot.agentDir,
		detected: snapshot.detected,
		hasAuthFile: snapshot.hasAuthFile,
		hasModelsFile: snapshot.hasModelsFile,
		hasSettingsFile: snapshot.hasSettingsFile,
		...(snapshot.defaultProvider ? { defaultProvider: snapshot.defaultProvider } : {}),
		...(snapshot.defaultModel ? { defaultModel: snapshot.defaultModel } : {}),
		...(snapshot.defaultThinkingLevel ? { defaultThinkingLevel: snapshot.defaultThinkingLevel } : {}),
		providers,
		warnings: [...snapshot.warnings],
		loadedAt: snapshot.loadedAt,
	};
}

/**
 * Returns estimated prompt cache TTL metadata in seconds for Gemini, DeepSeek,
 * Anthropic, and OpenAI models.
 */
export function getModelPromptCacheTtlSeconds(
	providerId: string,
	modelId: string,
	api?: PiApiType,
	baseUrl?: string,
): number | undefined {
	const p = providerId.trim().toLowerCase();
	const m = modelId.trim().toLowerCase();
	if (
		api === "google-generative-ai" ||
		api === "google-gemini-cli" ||
		p === "gemini" ||
		p === "google" ||
		p.startsWith("google-") ||
		m.startsWith("gemini")
	) {
		return DEFAULT_GEMINI_PROMPT_CACHE_TTL_SECONDS;
	}
	if (isDeepSeekEndpoint(p, baseUrl) || m.startsWith("deepseek")) {
		return DEFAULT_DEEPSEEK_PROMPT_CACHE_TTL_SECONDS;
	}
	if (api === "anthropic-messages" || p === "anthropic" || m.startsWith("claude")) {
		return DEFAULT_ANTHROPIC_PROMPT_CACHE_TTL_SECONDS;
	}
	if (
		p === "openai" ||
		p === "openai-codex" ||
		m.startsWith("gpt-") ||
		m.startsWith("o1") ||
		m.startsWith("o3") ||
		m.startsWith("o4")
	) {
		return 300;
	}
	return undefined;
}

function getDefaultBaseUrlForApi(api: PiApiType): string {
	switch (api) {
		case "google-generative-ai":
			return DEFAULT_GEMINI_BASE_URL;
		case "google-gemini-cli":
			return DEFAULT_CLOUD_CODE_ASSIST_BASE_URL;
		case "anthropic-messages":
			return DEFAULT_ANTHROPIC_BASE_URL;
		case "openai-codex-responses":
			return DEFAULT_CODEX_BASE_URL;
		case "openai-responses":
			return DEFAULT_OPENAI_RESPONSES_BASE_URL;
		default:
			return DEFAULT_DEEPSEEK_BASE_URL;
	}
}

/**
 * Instantiates the appropriate `LLMProvider` adapter (`GeminiProvider`,
 * `GoogleCloudCodeAssistProvider`, `AnthropicProvider`, `OpenAIResponsesProvider`,
 * or `DeepSeekProvider` for OpenAI-compatible endpoints) from a `PiProviderConfig`.
 *
 * When `options.model` is provided, resolves the effective API from the selected
 * model's `PiModelMetadata.api` before falling back to `config.api` (required for
 * multi-API providers such as `github-copilot`).
 */
export function createProviderFromPiConfig(
	config: PiProviderConfig,
	options?: {
		model?: string;
		apiKey?: string;
		authType?: PiAuthType;
		baseURL?: string;
		headers?: Record<string, string>;
		fetch?: typeof fetch;
		piConfig?: PiLocalConfigSnapshot;
	},
): LLMProvider {
	const modelMeta = findPiModelMetadata(config, options?.model);
	const effectiveApi = resolvePiModelApi(config, options?.model, config.api) ?? config.api;
	const overrideBaseURL = options?.baseURL?.trim() || undefined;
	const expectedBaseURL = config.baseUrl?.trim() || getDefaultBaseUrlForApi(effectiveApi);
	const sameOrigin = !overrideBaseURL || isSameOriginUrl(overrideBaseURL, expectedBaseURL);
	const apiKey = options?.apiKey ?? (sameOrigin ? (config.apiKey ?? "") : "");
	const authType = options?.authType ?? (sameOrigin ? config.authType : undefined);
	const baseURL = overrideBaseURL ?? config.baseUrl;
	const headers = {
		...(sameOrigin ? (config.headers ?? {}) : {}),
		...(sameOrigin ? (modelMeta?.headers ?? {}) : {}),
		...(options?.headers ?? {}),
	};
	const hasHeaders = Object.keys(headers).length > 0;
	const compat =
		config.compat || modelMeta?.compat ? { ...(config.compat ?? {}), ...(modelMeta?.compat ?? {}) } : undefined;
	const effectiveFetch =
		authType === "oauth" && options?.piConfig && sameOrigin
			? createPiOAuthRetryFetch(options.fetch ?? globalThis.fetch, options.piConfig, config.id)
			: options?.fetch;

	if (effectiveApi === "google-generative-ai") {
		return new GeminiProvider({
			providerName: config.id,
			apiKey,
			...(authType ? { authType } : {}),
			...(baseURL ? { baseURL } : {}),
			...(hasHeaders ? { headers } : {}),
			...(effectiveFetch ? { fetch: effectiveFetch } : {}),
		});
	}
	if (effectiveApi === "google-gemini-cli") {
		return new GoogleCloudCodeAssistProvider({
			providerName: config.id,
			apiKey,
			...(sameOrigin && config.oauthProjectId ? { projectId: config.oauthProjectId } : {}),
			...(baseURL ? { baseURL } : {}),
			...(hasHeaders ? { headers } : {}),
			...(effectiveFetch ? { fetch: effectiveFetch } : {}),
		});
	}
	if (effectiveApi === "anthropic-messages") {
		return new AnthropicProvider({
			providerName: config.id,
			apiKey,
			...(authType ? { authType } : {}),
			...(baseURL ? { baseURL } : {}),
			...(hasHeaders ? { headers } : {}),
			...(effectiveFetch ? { fetch: effectiveFetch } : {}),
		});
	}
	if (effectiveApi === "openai-responses" || effectiveApi === "openai-codex-responses") {
		return new OpenAIResponsesProvider({
			providerName: config.id,
			apiKey,
			codexMode: effectiveApi === "openai-codex-responses",
			...(sameOrigin && config.oauthAccountId ? { accountId: config.oauthAccountId } : {}),
			...(baseURL ? { baseURL } : {}),
			...(hasHeaders ? { headers } : {}),
			...(effectiveFetch ? { fetch: effectiveFetch } : {}),
		});
	}
	return new DeepSeekProvider({
		providerName: config.id,
		apiKey,
		...(baseURL ? { baseURL } : {}),
		...(hasHeaders ? { headers } : {}),
		...(compat ? { compat } : {}),
		...(effectiveFetch ? { fetch: effectiveFetch } : {}),
	});
}
