import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import {
	BUILTIN_PI_PROVIDERS,
	findPiProviderConfig,
	getBuiltinPiProviderSpec,
	isSafeObjectKey,
	isSameOriginUrl,
	type LoadPiLocalConfigOptions,
	type PiApiType,
	type PiAuthType,
	type PiLocalConfigSnapshot,
	type PiModelMetadata,
	type PiOAuthStatus,
	type PiProviderConfig,
	parseExpiryMs,
	type RedactedPiLocalConfigSnapshot,
	type RedactedPiProviderInfo,
} from "./pi-config-catalog.ts";
import { createPiOAuthRetryFetch, extractGitHubCopilotBaseUrl, extractOpenAICodexAccountId } from "./pi-oauth.ts";
import { AnthropicProvider, DEFAULT_ANTHROPIC_PROMPT_CACHE_TTL_SECONDS } from "./providers/anthropic.ts";
import {
	DEFAULT_DEEPSEEK_PROMPT_CACHE_TTL_SECONDS,
	DeepSeekProvider,
	isDeepSeekEndpoint,
} from "./providers/deepseek.ts";
import { DEFAULT_GEMINI_PROMPT_CACHE_TTL_SECONDS, GeminiProvider } from "./providers/gemini.ts";
import { GoogleCloudCodeAssistProvider } from "./providers/google-cloud-code-assist.ts";
import { OpenAIResponsesProvider } from "./providers/openai-responses.ts";
import type { LLMProvider } from "./types.ts";

export type {
	LoadPiLocalConfigOptions,
	PiApiType,
	PiAuthType,
	PiCredentialSource,
	PiLocalConfigSnapshot,
	PiModelMetadata,
	PiOAuthStatus,
	PiProviderConfig,
	RedactedPiLocalConfigSnapshot,
	RedactedPiModelMetadata,
	RedactedPiProviderInfo,
} from "./pi-config-catalog.ts";
export { findPiProviderConfig, getBuiltinPiProviderSpec };

const ENV_VAR_NAME_RE = /^[A-Z_][A-Z0-9_]*$/;
const VALID_API_TYPES = new Set<PiApiType>([
	"openai-completions",
	"openai-responses",
	"openai-codex-responses",
	"anthropic-messages",
	"google-generative-ai",
	"google-gemini-cli",
]);

export function resolvePiAgentDir(options?: LoadPiLocalConfigOptions): string {
	const env = options?.env ?? process.env;
	const explicit = options?.agentDir?.trim() || env.PI_CODING_AGENT_DIR?.trim();
	if (explicit) {
		return resolve(explicit);
	}
	return join(homedir(), ".pi", "agent");
}

export function maskSecret(secret: string | undefined): string | undefined {
	if (!secret) return undefined;
	const trimmed = secret.trim();
	if (!trimmed) return undefined;
	if (trimmed.length <= 8) return "****";
	return `${trimmed.slice(0, 4)}...${trimmed.slice(-4)}`;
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

function normalizeApiType(raw: unknown, providerId: string): PiApiType {
	if (typeof raw === "string" && VALID_API_TYPES.has(raw as PiApiType)) {
		return raw as PiApiType;
	}
	const builtin = getBuiltinPiProviderSpec(providerId);
	return builtin ? builtin.api : "openai-completions";
}

function sanitizeHeaders(raw: unknown): Record<string, string> | undefined {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
	const out: Record<string, string> = {};
	for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
		const trimmed = k.trim();
		if (typeof v === "string" && isSafeObjectKey(trimmed)) {
			out[trimmed] = v;
		}
	}
	return Object.keys(out).length > 0 ? out : undefined;
}

function resolveSecretValue(
	raw: string,
	env: NodeJS.ProcessEnv,
	warnings: string[],
	contextLabel: string,
): string | undefined {
	const trimmed = raw.trim();
	if (!trimmed) return undefined;
	// Security: never execute `!command` shell hooks from local config files.
	if (trimmed.startsWith("!")) {
		warnings.push(
			`Ignored shell command credential reference for "${contextLabel}" (command execution is disabled for security).`,
		);
		return undefined;
	}
	// Support `$ENV_VAR` or `${ENV_VAR}` syntax
	const dollarMatch = /^\$\{?([A-Z_][A-Z0-9_]*)\}?$/.exec(trimmed);
	if (dollarMatch) {
		const envVal = env[dollarMatch[1]]?.trim();
		return envVal || undefined;
	}
	// Pi `models.json` / `auth.json` may store a bare env var name like `DEEPSEEK_API_KEY`
	if (ENV_VAR_NAME_RE.test(trimmed)) {
		const envVal = env[trimmed]?.trim();
		return envVal || undefined;
	}
	return trimmed;
}

function parseJsonSafe(
	filePath: string,
	warnings: string[],
): { exists: boolean; data: Record<string, unknown> | null } {
	if (!existsSync(filePath)) {
		return { exists: false, data: null };
	}
	try {
		const raw = readFileSync(filePath, "utf8");
		const parsed: unknown = JSON.parse(raw);
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
			warnings.push(`Expected JSON object in ${filePath}`);
			return { exists: true, data: null };
		}
		return { exists: true, data: parsed as Record<string, unknown> };
	} catch (err) {
		warnings.push(`Failed to parse ${filePath}: ${err instanceof Error ? err.message : String(err)}`);
		return { exists: true, data: null };
	}
}

interface ExtractedAuthEntry {
	apiKey?: string;
	authType: PiAuthType;
	oauthStatus?: PiOAuthStatus;
	oauthExpiresAt?: number;
	oauthRefreshToken?: string;
	oauthProjectId?: string;
	oauthAccountId?: string;
	oauthEnterpriseUrl?: string;
	oauthRawEntry?: Record<string, unknown>;
	configured: boolean;
}

function extractAuthEntry(
	rawEntry: unknown,
	env: NodeJS.ProcessEnv,
	warnings: string[],
	providerId: string,
): ExtractedAuthEntry | null {
	if (typeof rawEntry === "string") {
		const resolved = resolveSecretValue(rawEntry, env, warnings, providerId);
		return resolved ? { apiKey: resolved, authType: "api_key", configured: true } : null;
	}
	if (!rawEntry || typeof rawEntry !== "object" || Array.isArray(rawEntry)) {
		return null;
	}
	const rec = rawEntry as Record<string, unknown>;
	if (
		rec.type === "oauth" ||
		(typeof rec.access === "string" && rec.access.trim().length > 0) ||
		(typeof rec.refresh === "string" && rec.refresh.trim().length > 0)
	) {
		const expiresMs = parseExpiryMs(rec.expires);
		const access =
			typeof rec.access === "string" ? resolveSecretValue(rec.access, env, warnings, providerId) : undefined;
		const refresh =
			typeof rec.refresh === "string" ? resolveSecretValue(rec.refresh, env, warnings, providerId) : undefined;
		const projectId = typeof rec.projectId === "string" && rec.projectId.trim() ? rec.projectId.trim() : undefined;
		const accountId =
			(typeof rec.accountId === "string" && rec.accountId.trim() ? rec.accountId.trim() : undefined) ??
			extractOpenAICodexAccountId(access);
		const enterpriseUrl =
			typeof rec.enterpriseUrl === "string" && rec.enterpriseUrl.trim() ? rec.enterpriseUrl.trim() : undefined;

		if (expiresMs !== undefined && expiresMs <= Date.now()) {
			if (refresh) {
				// Expired access token with a refresh token -> auto-refreshable on demand
				return {
					...(access ? { apiKey: access } : {}),
					authType: "oauth",
					oauthStatus: "refreshable",
					oauthExpiresAt: expiresMs,
					oauthRefreshToken: refresh,
					...(projectId ? { oauthProjectId: projectId } : {}),
					...(accountId ? { oauthAccountId: accountId } : {}),
					...(enterpriseUrl ? { oauthEnterpriseUrl: enterpriseUrl } : {}),
					oauthRawEntry: { ...rec },
					configured: true,
				};
			}
			warnings.push(`OAuth token for "${providerId}" has expired; re-authenticate in Pi.`);
			return null;
		}

		if (!access && !refresh) {
			return null;
		}
		return {
			...(access ? { apiKey: access } : {}),
			authType: "oauth",
			oauthStatus: access ? "active" : "refreshable",
			...(expiresMs !== undefined ? { oauthExpiresAt: expiresMs } : {}),
			...(refresh ? { oauthRefreshToken: refresh } : {}),
			...(projectId ? { oauthProjectId: projectId } : {}),
			...(accountId ? { oauthAccountId: accountId } : {}),
			...(enterpriseUrl ? { oauthEnterpriseUrl: enterpriseUrl } : {}),
			oauthRawEntry: { ...rec },
			configured: true,
		};
	}
	const rawKey = typeof rec.key === "string" ? rec.key : typeof rec.apiKey === "string" ? rec.apiKey : undefined;
	if (rawKey) {
		const resolved = resolveSecretValue(rawKey, env, warnings, providerId);
		return resolved ? { apiKey: resolved, authType: "api_key", configured: true } : null;
	}
	return null;
}

/**
 * Loads local Pi Coding Agent configuration from `PI_CODING_AGENT_DIR` or `~/.pi/agent`
 * (`auth.json`, `models.json`, `settings.json`) plus standard Pi environment variables.
 * Never throws on missing or malformed files; any parse issues are returned in `warnings`.
 */
export function loadPiLocalConfig(options?: LoadPiLocalConfigOptions): PiLocalConfigSnapshot {
	const env = options?.env ?? process.env;
	const agentDir = resolvePiAgentDir(options);
	const warnings: string[] = [];

	const authParsed = parseJsonSafe(join(agentDir, "auth.json"), warnings);
	const modelsParsed = parseJsonSafe(join(agentDir, "models.json"), warnings);
	const settingsParsed = parseJsonSafe(join(agentDir, "settings.json"), warnings);

	const providers: Record<string, PiProviderConfig> = Object.create(null) as Record<string, PiProviderConfig>;
	const explicitModelsJsonBaseUrl = new Set<string>();

	const ensureProvider = (id: string, fromPiLocal: boolean): PiProviderConfig => {
		const existing = Object.hasOwn(providers, id) ? providers[id] : undefined;
		if (existing) {
			if (fromPiLocal) existing.fromPiLocal = true;
			return existing;
		}
		const builtin = getBuiltinPiProviderSpec(id);
		const api = builtin?.api ?? "openai-completions";
		const baseUrl = builtin?.baseUrl;
		const defaultModels: PiModelMetadata[] = builtin?.modelSpecs
			? builtin.modelSpecs.map((spec) => {
					const mApi = spec.api ?? api;
					return {
						id: spec.id,
						name: spec.name ?? spec.id,
						api: mApi,
						...(spec.reasoning !== undefined ? { reasoning: spec.reasoning } : {}),
						...(spec.contextWindow !== undefined ? { contextWindow: spec.contextWindow } : {}),
						...(spec.maxTokens !== undefined ? { maxTokens: spec.maxTokens } : {}),
						...(spec.headers ? { headers: { ...spec.headers } } : {}),
						...(spec.compat ? { compat: { ...spec.compat } } : {}),
						promptCacheTtlSeconds: getModelPromptCacheTtlSeconds(id, spec.id, mApi, baseUrl),
					};
				})
			: (builtin?.defaultModels ?? []).map((modelId) => ({
					id: modelId,
					name: modelId,
					api,
					promptCacheTtlSeconds: getModelPromptCacheTtlSeconds(id, modelId, api, baseUrl),
				}));
		const created: PiProviderConfig = {
			id,
			label: builtin?.label ?? id,
			api,
			...(baseUrl ? { baseUrl } : {}),
			...(builtin?.headers ? { headers: { ...builtin.headers } } : {}),
			models: defaultModels,
			source: "none",
			configured: false,
			fromPiLocal,
		};
		providers[id] = created;
		return created;
	};

	// 1. Parse models.json (`{ providers: { ... } }`)
	const rawProviders =
		modelsParsed.data?.providers &&
		typeof modelsParsed.data.providers === "object" &&
		!Array.isArray(modelsParsed.data.providers)
			? (modelsParsed.data.providers as Record<string, unknown>)
			: null;

	if (rawProviders) {
		for (const [providerId, rawCfg] of Object.entries(rawProviders)) {
			const trimmedId = providerId.trim();
			if (!isSafeObjectKey(trimmedId) || !rawCfg || typeof rawCfg !== "object" || Array.isArray(rawCfg)) continue;
			const cfg = rawCfg as Record<string, unknown>;
			const prov = ensureProvider(trimmedId, true);
			prov.api = normalizeApiType(cfg.api, providerId);
			if (typeof cfg.baseUrl === "string" && cfg.baseUrl.trim()) {
				prov.baseUrl = cfg.baseUrl.trim();
				explicitModelsJsonBaseUrl.add(trimmedId);
			} else if (typeof cfg.baseURL === "string" && cfg.baseURL.trim()) {
				prov.baseUrl = cfg.baseURL.trim();
				explicitModelsJsonBaseUrl.add(trimmedId);
			}
			const headers = sanitizeHeaders(cfg.headers);
			if (headers) prov.headers = headers;
			if (cfg.compat && typeof cfg.compat === "object" && !Array.isArray(cfg.compat)) {
				prov.compat = cfg.compat as Record<string, unknown>;
			}
			if (typeof cfg.apiKey === "string") {
				const resolvedKey = resolveSecretValue(cfg.apiKey, env, warnings, providerId);
				if (resolvedKey) {
					prov.apiKey = resolvedKey;
					prov.authType = "api_key";
					prov.source = "pi-local";
					prov.configured = true;
				}
			}
			if (Array.isArray(cfg.models)) {
				const parsedModels: PiModelMetadata[] = [];
				for (const rawModel of cfg.models) {
					if (typeof rawModel === "string" && rawModel.trim()) {
						const mid = rawModel.trim();
						parsedModels.push({
							id: mid,
							name: mid,
							api: prov.api,
							promptCacheTtlSeconds: getModelPromptCacheTtlSeconds(providerId, mid, prov.api, prov.baseUrl),
						});
					} else if (rawModel && typeof rawModel === "object" && !Array.isArray(rawModel)) {
						const m = rawModel as Record<string, unknown>;
						const mid = typeof m.id === "string" ? m.id.trim() : "";
						if (!mid) continue;
						const mApi = normalizeApiType(m.api ?? prov.api, providerId);
						parsedModels.push({
							id: mid,
							name: typeof m.name === "string" && m.name.trim() ? m.name.trim() : mid,
							api: mApi,
							...(typeof m.reasoning === "boolean" ? { reasoning: m.reasoning } : {}),
							...(typeof m.contextWindow === "number" && Number.isFinite(m.contextWindow)
								? { contextWindow: m.contextWindow }
								: {}),
							...(typeof m.maxTokens === "number" && Number.isFinite(m.maxTokens) ? { maxTokens: m.maxTokens } : {}),
							...(sanitizeHeaders(m.headers) ? { headers: sanitizeHeaders(m.headers) } : {}),
							...(m.compat && typeof m.compat === "object" && !Array.isArray(m.compat)
								? { compat: m.compat as Record<string, unknown> }
								: {}),
							promptCacheTtlSeconds: getModelPromptCacheTtlSeconds(providerId, mid, mApi, prov.baseUrl),
						});
					}
				}
				if (parsedModels.length > 0) {
					prov.models = parsedModels;
				}
			}
		}
	}

	// 2. Parse auth.json (takes precedence over models.json apiKey)
	if (authParsed.data) {
		for (const [providerId, rawAuth] of Object.entries(authParsed.data)) {
			const trimmedId = providerId.trim();
			if (!isSafeObjectKey(trimmedId)) continue;
			const extracted = extractAuthEntry(rawAuth, env, warnings, trimmedId);
			if (!extracted) continue;
			const prov = ensureProvider(trimmedId, true);
			prov.authType = extracted.authType;
			prov.source = "pi-local";
			prov.configured = extracted.configured;
			if (extracted.apiKey) {
				prov.apiKey = extracted.apiKey;
			} else if (!extracted.configured) {
				prov.apiKey = undefined;
			}
			if (extracted.oauthStatus) prov.oauthStatus = extracted.oauthStatus;
			if (extracted.oauthExpiresAt !== undefined) prov.oauthExpiresAt = extracted.oauthExpiresAt;
			if (extracted.oauthRefreshToken) prov.oauthRefreshToken = extracted.oauthRefreshToken;
			if (extracted.oauthProjectId) prov.oauthProjectId = extracted.oauthProjectId;
			if (extracted.oauthAccountId) prov.oauthAccountId = extracted.oauthAccountId;
			if (extracted.oauthEnterpriseUrl) prov.oauthEnterpriseUrl = extracted.oauthEnterpriseUrl;
			if (extracted.oauthRawEntry) prov.oauthRawEntry = extracted.oauthRawEntry;

			if (
				trimmedId.toLowerCase() === "github-copilot" &&
				!explicitModelsJsonBaseUrl.has(trimmedId) &&
				(extracted.apiKey || extracted.oauthEnterpriseUrl)
			) {
				prov.baseUrl = extractGitHubCopilotBaseUrl(extracted.apiKey, extracted.oauthEnterpriseUrl);
			}
		}
	}

	// 3. Apply standard Pi environment variables for providers not already authenticated via pi-local
	for (const [providerId, spec] of Object.entries(BUILTIN_PI_PROVIDERS)) {
		// Avoid duplicating `google` when `gemini` is already configured (or vice versa) purely from env
		if (providerId === "google" && providers.gemini?.configured) continue;
		if (providerId === "gemini" && providers.google?.configured) continue;
		const existing = providers[providerId];
		if (existing?.configured) continue;
		for (const envName of spec.envVars) {
			const val = env[envName]?.trim();
			if (val) {
				const prov = ensureProvider(providerId, existing?.fromPiLocal ?? false);
				prov.apiKey = val;
				prov.authType = "api_key";
				prov.source = "env";
				prov.configured = true;
				break;
			}
		}
	}

	// 4. Parse settings.json (`defaultProvider`, `defaultModel`, `defaultThinkingLevel`)
	const settingsDefaultProvider =
		typeof settingsParsed.data?.defaultProvider === "string" && settingsParsed.data.defaultProvider.trim()
			? settingsParsed.data.defaultProvider.trim()
			: undefined;
	const settingsDefaultModel =
		typeof settingsParsed.data?.defaultModel === "string" && settingsParsed.data.defaultModel.trim()
			? settingsParsed.data.defaultModel.trim()
			: undefined;
	const defaultThinkingLevel =
		typeof settingsParsed.data?.defaultThinkingLevel === "string" && settingsParsed.data.defaultThinkingLevel.trim()
			? settingsParsed.data.defaultThinkingLevel.trim()
			: typeof settingsParsed.data?.thinkingLevel === "string" && settingsParsed.data.thinkingLevel.trim()
				? settingsParsed.data.thinkingLevel.trim()
				: undefined;

	// Resolve ready-to-use default provider/model:
	// Prefer settings.json defaultProvider if authenticated; otherwise first authenticated Pi-local provider.
	let defaultProvider: string | undefined;
	let defaultModel: string | undefined;

	const findProvider = (id: string | undefined): PiProviderConfig | undefined => {
		if (!id) return undefined;
		const trimmed = id.trim();
		if (!isSafeObjectKey(trimmed)) return undefined;
		if (Object.hasOwn(providers, trimmed)) return providers[trimmed];
		const lower = trimmed.toLowerCase();
		return isSafeObjectKey(lower) && Object.hasOwn(providers, lower) ? providers[lower] : undefined;
	};

	const preferred = findProvider(settingsDefaultProvider);
	if (preferred?.configured && preferred.fromPiLocal) {
		defaultProvider = preferred.id;
		defaultModel = settingsDefaultModel || preferred.models[0]?.id;
	} else {
		const firstLocalAuth = Object.values(providers).find((p) => p.fromPiLocal && p.configured);
		if (firstLocalAuth) {
			defaultProvider = firstLocalAuth.id;
			defaultModel =
				settingsDefaultProvider === firstLocalAuth.id && settingsDefaultModel
					? settingsDefaultModel
					: firstLocalAuth.models[0]?.id;
		}
	}

	const detected =
		authParsed.exists ||
		modelsParsed.exists ||
		settingsParsed.exists ||
		Object.values(providers).some((p) => p.fromPiLocal);

	return {
		agentDir,
		detected,
		hasAuthFile: authParsed.exists,
		hasModelsFile: modelsParsed.exists,
		hasSettingsFile: settingsParsed.exists,
		...(defaultProvider ? { defaultProvider } : {}),
		...(defaultModel ? { defaultModel } : {}),
		...(defaultThinkingLevel ? { defaultThinkingLevel } : {}),
		providers,
		warnings,
		loadedAt: Date.now(),
	};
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
 * Instantiates the appropriate `LLMProvider` adapter (`GeminiProvider`,
 * `GoogleCloudCodeAssistProvider`, `AnthropicProvider`, `OpenAIResponsesProvider`,
 * or `DeepSeekProvider` for OpenAI-compatible endpoints) from a `PiProviderConfig`.
 */
export function createProviderFromPiConfig(
	config: PiProviderConfig,
	options?: {
		apiKey?: string;
		authType?: PiAuthType;
		baseURL?: string;
		headers?: Record<string, string>;
		fetch?: typeof fetch;
		piConfig?: PiLocalConfigSnapshot;
	},
): LLMProvider {
	const sameOrigin = isSameOriginUrl(options?.baseURL, config.baseUrl);
	const apiKey = options?.apiKey ?? (sameOrigin ? config.apiKey : undefined);
	const authType = options?.authType ?? (sameOrigin ? config.authType : undefined);
	const baseURL = options?.baseURL ?? config.baseUrl;
	const headers = { ...(sameOrigin ? (config.headers ?? {}) : {}), ...(options?.headers ?? {}) };
	const hasHeaders = Object.keys(headers).length > 0;
	const effectiveFetch =
		authType === "oauth" && options?.piConfig && sameOrigin
			? createPiOAuthRetryFetch(options.fetch ?? globalThis.fetch, options.piConfig, config.id)
			: options?.fetch;

	if (config.api === "google-generative-ai") {
		return new GeminiProvider({
			providerName: config.id,
			apiKey,
			...(authType ? { authType } : {}),
			...(baseURL ? { baseURL } : {}),
			...(hasHeaders ? { headers } : {}),
			...(effectiveFetch ? { fetch: effectiveFetch } : {}),
		});
	}
	if (config.api === "google-gemini-cli") {
		return new GoogleCloudCodeAssistProvider({
			providerName: config.id,
			apiKey,
			...(config.oauthProjectId ? { projectId: config.oauthProjectId } : {}),
			...(baseURL ? { baseURL } : {}),
			...(hasHeaders ? { headers } : {}),
			...(effectiveFetch ? { fetch: effectiveFetch } : {}),
		});
	}
	if (config.api === "anthropic-messages") {
		return new AnthropicProvider({
			providerName: config.id,
			apiKey,
			...(authType ? { authType } : {}),
			...(baseURL ? { baseURL } : {}),
			...(hasHeaders ? { headers } : {}),
			...(effectiveFetch ? { fetch: effectiveFetch } : {}),
		});
	}
	if (config.api === "openai-responses" || config.api === "openai-codex-responses") {
		return new OpenAIResponsesProvider({
			providerName: config.id,
			apiKey,
			codexMode: config.api === "openai-codex-responses",
			...(config.oauthAccountId ? { accountId: config.oauthAccountId } : {}),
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
		...(config.compat ? { compat: config.compat } : {}),
		...(effectiveFetch ? { fetch: effectiveFetch } : {}),
	});
}
