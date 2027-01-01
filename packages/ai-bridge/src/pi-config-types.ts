export type PiApiType =
	| "openai-completions"
	| "openai-responses"
	| "openai-codex-responses"
	| "anthropic-messages"
	| "google-generative-ai"
	| "google-gemini-cli";

export type PiAuthType = "api_key" | "oauth";
export type PiOAuthStatus = "active" | "refreshable" | "expired";
export type PiCredentialSource = "pi-local" | "env" | "none";

export interface PiModelMetadata {
	id: string;
	name: string;
	api: PiApiType;
	reasoning?: boolean;
	contextWindow?: number;
	maxTokens?: number;
	headers?: Record<string, string>;
	compat?: Record<string, unknown>;
	/** Estimated provider prompt cache TTL in seconds (e.g. 3600 for Gemini, 300 for DeepSeek/Anthropic/OpenAI). */
	promptCacheTtlSeconds?: number;
}

export interface PiProviderConfig {
	id: string;
	label: string;
	api: PiApiType;
	baseUrl?: string;
	headers?: Record<string, string>;
	compat?: Record<string, unknown>;
	models: PiModelMetadata[];
	/** Internal resolved secret (API key or OAuth access token). NEVER serialize to HTTP/UI/logs. */
	apiKey?: string;
	authType?: PiAuthType;
	/** Redact-safe OAuth lifecycle status. */
	oauthStatus?: PiOAuthStatus;
	/** Redact-safe OAuth expiry timestamp (epoch ms). */
	oauthExpiresAt?: number;
	/** Internal OAuth refresh token. NEVER serialize to HTTP/UI/logs. */
	oauthRefreshToken?: string;
	/** Internal Google Cloud / Code Assist project ID (e.g. google-gemini-cli / google-antigravity). */
	oauthProjectId?: string;
	/** Internal OpenAI Codex / ChatGPT account ID extracted from JWT or auth.json. */
	oauthAccountId?: string;
	/** Internal GitHub Enterprise domain for Copilot OAuth refresh. */
	oauthEnterpriseUrl?: string;
	/** Internal raw auth.json OAuth fields preserved on atomic write-back. NEVER serialize. */
	oauthRawEntry?: Record<string, unknown>;
	source: PiCredentialSource;
	configured: boolean;
	/** True when provider came from local `models.json` or `auth.json` (not just env fallback). */
	fromPiLocal: boolean;
}

export type RedactedPiModelMetadata = Omit<PiModelMetadata, "headers">;

export interface RedactedPiProviderInfo {
	id: string;
	label: string;
	api: PiApiType;
	baseUrl?: string;
	models: RedactedPiModelMetadata[];
	authType?: PiAuthType;
	oauthStatus?: PiOAuthStatus;
	oauthExpiresAt?: number;
	source: PiCredentialSource;
	configured: boolean;
	fromPiLocal: boolean;
	maskedKey?: string;
}

export interface PiLocalConfigSnapshot {
	agentDir: string;
	detected: boolean;
	hasAuthFile: boolean;
	hasModelsFile: boolean;
	hasSettingsFile: boolean;
	defaultProvider?: string;
	defaultModel?: string;
	defaultThinkingLevel?: string;
	providers: Record<string, PiProviderConfig>;
	warnings: string[];
	loadedAt: number;
}

export interface RedactedPiLocalConfigSnapshot {
	agentDir: string;
	detected: boolean;
	hasAuthFile: boolean;
	hasModelsFile: boolean;
	hasSettingsFile: boolean;
	defaultProvider?: string;
	defaultModel?: string;
	defaultThinkingLevel?: string;
	providers: RedactedPiProviderInfo[];
	warnings: string[];
	loadedAt: number;
}

export interface LoadPiLocalConfigOptions {
	agentDir?: string;
	env?: NodeJS.ProcessEnv;
}

export interface BuiltinPiModelSpec {
	id: string;
	name?: string;
	api?: PiApiType;
	reasoning?: boolean;
	contextWindow?: number;
	maxTokens?: number;
	headers?: Record<string, string>;
	compat?: Record<string, unknown>;
}

export interface BuiltinPiProviderSpec {
	label: string;
	api: PiApiType;
	baseUrl?: string;
	headers?: Record<string, string>;
	envVars: string[];
	defaultModels: string[];
	modelSpecs?: BuiltinPiModelSpec[];
}

export const CLOUD_CODE_ASSIST_DEFAULT_HEADERS: Record<string, string> = {
	"User-Agent": "google-cloud-sdk vscode_cloudshelleditor/0.1",
	"X-Goog-Api-Client": "gl-node/22.17.0",
	"Client-Metadata": '{"ideType":"IDE_UNSPECIFIED","platform":"PLATFORM_UNSPECIFIED","pluginType":"GEMINI"}',
};

export const ANTIGRAVITY_DEFAULT_HEADERS: Record<string, string> = {
	"User-Agent": "antigravity/1.15.8 darwin/arm64",
	"X-Goog-Api-Client": "google-cloud-sdk vscode_cloudshelleditor/0.1",
	"Client-Metadata": '{"ideType":"IDE_UNSPECIFIED","platform":"PLATFORM_UNSPECIFIED","pluginType":"GEMINI"}',
};

export const GITHUB_COPILOT_DEFAULT_HEADERS: Record<string, string> = {
	"User-Agent": "GitHubCopilotChat/0.35.0",
	"Editor-Version": "vscode/1.107.0",
	"Editor-Plugin-Version": "copilot-chat/0.35.0",
	"Copilot-Integration-Id": "vscode-chat",
};

const VALID_PI_API_TYPES = new Set<PiApiType>([
	"openai-completions",
	"openai-responses",
	"openai-codex-responses",
	"anthropic-messages",
	"google-generative-ai",
	"google-gemini-cli",
]);

export function coercePiApiType(raw: unknown, fallback: PiApiType = "openai-completions"): PiApiType {
	if (typeof raw === "string" && VALID_PI_API_TYPES.has(raw as PiApiType)) {
		return raw as PiApiType;
	}
	return fallback;
}

const FORBIDDEN_OBJECT_KEYS = new Set(["__proto__", "constructor", "prototype"]);

export function isSafeObjectKey(key: string): boolean {
	return key.length > 0 && !FORBIDDEN_OBJECT_KEYS.has(key);
}

export function findPiProviderConfig(
	piConfig: PiLocalConfigSnapshot | undefined,
	providerId: string | undefined,
): PiProviderConfig | undefined {
	if (!piConfig || !providerId) return undefined;
	const trimmed = providerId.trim();
	if (!isSafeObjectKey(trimmed)) return undefined;
	const providers = piConfig.providers;
	if (!providers || typeof providers !== "object") return undefined;
	if (Object.hasOwn(providers, trimmed)) return providers[trimmed];
	const lower = trimmed.toLowerCase();
	if (!isSafeObjectKey(lower)) return undefined;
	if (Object.hasOwn(providers, lower)) return providers[lower];
	if (lower === "gemini" && Object.hasOwn(providers, "google")) return providers.google;
	if (lower === "google" && Object.hasOwn(providers, "gemini")) return providers.gemini;
	for (const [key, val] of Object.entries(providers)) {
		if (key.toLowerCase() === lower) return val;
	}
	return undefined;
}

/**
 * Finds the matching `PiModelMetadata` entry on a provider (exact or case-insensitive match).
 */
export function findPiModelMetadata(
	provider: PiProviderConfig | undefined,
	modelId: string | undefined,
): PiModelMetadata | undefined {
	if (!provider || !modelId) return undefined;
	const trimmed = modelId.trim();
	if (!trimmed) return undefined;
	const exact = provider.models.find((m) => m.id === trimmed);
	if (exact) return exact;
	const lower = trimmed.toLowerCase();
	return provider.models.find((m) => m.id.toLowerCase() === lower);
}

/**
 * Resolves the effective `PiApiType` for a `(provider, modelId)` pair, preferring the
 * selected model's `PiModelMetadata.api` (critical for multi-API providers like `github-copilot`
 * which mixes `openai-completions`, `openai-responses`, and `anthropic-messages`) before
 * falling back to `provider.api` and `fallback`.
 */
export function resolvePiModelApi(
	provider: PiProviderConfig | undefined,
	modelId: string | undefined,
	fallback?: PiApiType,
): PiApiType | undefined {
	const matched = findPiModelMetadata(provider, modelId);
	if (matched?.api) return matched.api;
	return provider?.api ?? fallback;
}

export function isSameOriginUrl(urlA: string | undefined, urlB: string | undefined): boolean {
	if (!urlA || !urlB) return true;
	try {
		return new URL(urlA).origin.toLowerCase() === new URL(urlB).origin.toLowerCase();
	} catch {
		return urlA.trim().replace(/\/+$/, "").toLowerCase() === urlB.trim().replace(/\/+$/, "").toLowerCase();
	}
}

export function parseExpiryMs(raw: unknown): number | undefined {
	if (typeof raw === "number" && Number.isFinite(raw)) {
		return raw > 0 && raw < 1e12 ? raw * 1000 : raw;
	}
	if (typeof raw === "string") {
		const trimmed = raw.trim();
		if (!trimmed) return undefined;
		if (/^-?\d+(?:\.\d+)?$/.test(trimmed)) {
			const num = Number(trimmed);
			if (Number.isFinite(num)) return num > 0 && num < 1e12 ? num * 1000 : num;
		}
		const parsed = Date.parse(trimmed);
		return Number.isFinite(parsed) ? parsed : undefined;
	}
	return undefined;
}
