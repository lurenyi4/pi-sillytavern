import { AsyncLocalStorage } from "node:async_hooks";
import { getOAuthProvider, type OAuthCredentials, type OAuthProviderInterface } from "@mariozechner/pi-ai/oauth";
import { GITHUB_COPILOT_DEFAULT_HEADERS, type PiProviderConfig } from "./pi-config-catalog.ts";
import {
	asRecord,
	EXPIRY_SAFETY_BUFFER_MS,
	extractOpenAICodexAccountId,
	type RefreshedPiOAuthCredentials,
	type RefreshPiOAuthOptions,
	readNonEmptyString,
	readPositiveNumber,
	sanitizeOAuthErrorText,
} from "./pi-oauth-store.ts";

// Official OAuth token endpoints (Google OAuth client credentials are resolved from
// auth.json entry fields or environment variables — never hardcoded in source).
const GOOGLE_TOKEN_URL = "https://oauth2.googleapis.com/token";
const ANTHROPIC_TOKEN_URL = "https://platform.claude.com/v1/oauth/token";
const ANTHROPIC_CLIENT_ID = "9d1c250a-e61b-44d9-88ed-5944d1962f5e";
const OPENAI_CODEX_TOKEN_URL = "https://auth.openai.com/oauth/token";
const OPENAI_CODEX_CLIENT_ID = "app_EMoamEEZ73f0CkXaXp7hrann";

const SDK_OAUTH_PROVIDER_CANDIDATES: Record<string, readonly string[]> = {
	"google-ai-ultra": ["google-ai-ultra", "google-gemini-cli", "google-antigravity"],
	"google-gemini-cli": ["google-gemini-cli", "google-antigravity"],
	"google-antigravity": ["google-antigravity", "google-gemini-cli"],
	google: ["google", "google-gemini-cli", "google-antigravity"],
	gemini: ["gemini", "google-gemini-cli", "google-antigravity"],
};

const scopedOAuthFetchStorage = new AsyncLocalStorage<typeof fetch>();
let activeScopedOAuthFetchCount = 0;
let savedGlobalFetch: typeof fetch | undefined;

/**
 * Resolves the matching `@mariozechner/pi-ai/oauth` provider for a Pi provider ID,
 * mapping Google OAuth aliases such as `google-ai-ultra` to `google-gemini-cli` /
 * `google-antigravity` when registered in the `@mariozechner/pi-ai/oauth` registry.
 */
export function resolveSdkOAuthProvider(providerId: string): OAuthProviderInterface | undefined {
	const trimmed = providerId.trim();
	const lower = trimmed.toLowerCase();
	const candidates = SDK_OAUTH_PROVIDER_CANDIDATES[lower] ?? [trimmed, lower];
	const seen = new Set<string>();
	for (const candidate of candidates) {
		if (!candidate || seen.has(candidate)) continue;
		seen.add(candidate);
		const found = getOAuthProvider(candidate);
		if (found) return found;
	}
	return undefined;
}

function combineAbortSignals(a: AbortSignal | null | undefined, b: AbortSignal | undefined): AbortSignal | undefined {
	if (!a) return b;
	if (!b) return a;
	if (typeof AbortSignal.any === "function") {
		return AbortSignal.any([a, b]);
	}
	return b;
}

/**
 * Executes an async `@mariozechner/pi-ai/oauth` refresh callback while scoping
 * `globalThis.fetch` for this async execution context via `AsyncLocalStorage`,
 * enforcing `options.fetch` (e.g. SSRF-safe fetch), `redirect: "manual"`,
 * explicit 3xx rejection, and `options.signal` without interfering with other
 * concurrent async operations.
 *
 * Calls `underlyingFetch` inside `scopedOAuthFetchStorage.exit(...)` so that
 * fetch wrappers delegating to `globalThis.fetch` (such as `createSsrfSafeFetch()`
 * with `allowPrivateUrls: true`) resolve to `savedGlobalFetch` instead of
 * infinitely recursing into `strictScopedFetch`.
 */
async function withScopedOAuthFetch<T>(
	fetchImpl: typeof fetch | undefined,
	signal: AbortSignal | undefined,
	fn: () => Promise<T>,
): Promise<T> {
	if (activeScopedOAuthFetchCount === 0) {
		savedGlobalFetch = globalThis.fetch;
		globalThis.fetch = ((input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
			const scoped = scopedOAuthFetchStorage.getStore();
			const fallback = savedGlobalFetch ?? globalThis.fetch;
			return (scoped ?? fallback)(input, init);
		}) as typeof fetch;
	}
	activeScopedOAuthFetchCount++;

	const underlyingFetch = fetchImpl ?? savedGlobalFetch ?? globalThis.fetch;
	const strictScopedFetch = (async (
		input: Parameters<typeof fetch>[0],
		init?: Parameters<typeof fetch>[1],
	): Promise<Response> => {
		const mergedSignal = combineAbortSignals(init?.signal, signal);
		const res = await scopedOAuthFetchStorage.exit(() =>
			underlyingFetch(input, {
				...init,
				redirect: "manual",
				...(mergedSignal ? { signal: mergedSignal } : {}),
			}),
		);
		if (res.status >= 300 && res.status < 400) {
			await res.body?.cancel().catch(() => {});
			throw new Error(`OAuth token endpoint returned unexpected HTTP ${res.status} redirect`);
		}
		return res;
	}) as typeof fetch;

	try {
		return await scopedOAuthFetchStorage.run(strictScopedFetch, fn);
	} finally {
		activeScopedOAuthFetchCount--;
		if (activeScopedOAuthFetchCount === 0 && savedGlobalFetch) {
			globalThis.fetch = savedGlobalFetch;
			savedGlobalFetch = undefined;
		}
	}
}

async function fetchJsonStrict(
	fetchImpl: typeof fetch,
	url: string,
	init: {
		method: "GET" | "POST";
		headers: Record<string, string>;
		body?: string;
		signal?: AbortSignal;
	},
): Promise<{ ok: boolean; status: number; data?: Record<string, unknown>; errorText: string }> {
	const res = await fetchImpl(url, {
		method: init.method,
		headers: init.headers,
		...(init.body !== undefined ? { body: init.body } : {}),
		redirect: "manual",
		...(init.signal ? { signal: init.signal } : {}),
	});

	if (res.status >= 300 && res.status < 400) {
		await res.body?.cancel().catch(() => {});
		return {
			ok: false,
			status: res.status,
			errorText: `OAuth token endpoint returned unexpected HTTP ${res.status} redirect`,
		};
	}

	const rawText = await res.text();
	if (!res.ok) {
		return {
			ok: false,
			status: res.status,
			errorText: rawText.trim() || `HTTP ${res.status}`,
		};
	}

	try {
		const parsed: unknown = JSON.parse(rawText);
		const rec = asRecord(parsed);
		if (!rec) {
			return {
				ok: false,
				status: res.status,
				errorText: "OAuth token endpoint returned non-object JSON payload",
			};
		}
		return { ok: true, status: res.status, data: rec, errorText: "" };
	} catch {
		return {
			ok: false,
			status: res.status,
			errorText: "OAuth token endpoint returned invalid JSON",
		};
	}
}

function normalizeEnterpriseDomain(enterpriseUrl: string | undefined): string {
	if (!enterpriseUrl?.trim()) return "github.com";
	const trimmed = enterpriseUrl.trim();
	try {
		return trimmed.includes("://") ? new URL(trimmed).hostname : trimmed;
	} catch {
		return "github.com";
	}
}

/**
 * Refreshes an OAuth token for any Pi native OAuth provider (`google-ai-ultra`,
 * `google-gemini-cli`, `google-antigravity`, `anthropic`, `openai-codex`, `github-copilot`,
 * or custom `tokenUrl` / `@mariozechner/pi-ai/oauth` registry providers).
 *
 * All HTTP calls use `options.fetch` (e.g. SSRF-safe fetch on the server) with `redirect: "manual"`.
 */
export async function refreshPiOAuthToken(
	providerId: string,
	provider: PiProviderConfig,
	options?: RefreshPiOAuthOptions,
): Promise<RefreshedPiOAuthCredentials> {
	const refreshToken = provider.oauthRefreshToken?.trim();
	if (!refreshToken) {
		throw new Error(`No OAuth refresh token available for "${providerId}".`);
	}

	const fetchImpl = options?.fetch ?? globalThis.fetch;
	const now = options?.now ?? (() => Date.now());
	const lower = providerId.trim().toLowerCase();
	const raw = provider.oauthRawEntry;

	const customTokenUrl = readNonEmptyString(raw, "tokenUrl") ?? readNonEmptyString(raw, "token_url");
	const customClientId = readNonEmptyString(raw, "clientId") ?? readNonEmptyString(raw, "client_id");
	const customClientSecret = readNonEmptyString(raw, "clientSecret") ?? readNonEmptyString(raw, "client_secret");
	const isGoogleProvider =
		lower === "google-ai-ultra" ||
		lower === "google-gemini-cli" ||
		lower === "google-antigravity" ||
		lower === "google" ||
		lower === "gemini";
	const envGoogleClientId = isGoogleProvider
		? process.env.PI_GOOGLE_OAUTH_CLIENT_ID?.trim() ||
			process.env.GEMINI_CLI_OAUTH_CLIENT_ID?.trim() ||
			process.env.GOOGLE_OAUTH_CLIENT_ID?.trim() ||
			undefined
		: undefined;
	const envGoogleClientSecret = isGoogleProvider
		? process.env.PI_GOOGLE_OAUTH_CLIENT_SECRET?.trim() ||
			process.env.GEMINI_CLI_OAUTH_CLIENT_SECRET?.trim() ||
			process.env.GOOGLE_OAUTH_CLIENT_SECRET?.trim() ||
			undefined
		: undefined;

	const hasCustomOverride = Boolean(
		customTokenUrl || customClientId || customClientSecret || envGoogleClientId || envGoogleClientSecret,
	);

	// 1. Source-of-truth parity: when no custom tokenUrl/clientId/clientSecret override is configured,
	// delegate to `@mariozechner/pi-ai/oauth` (built-in `anthropic`, `openai-codex`, `github-copilot`,
	// or any registered Google/custom OAuth provider such as `google-ai-ultra` -> `google-gemini-cli`).
	if (!hasCustomOverride) {
		const sdkProvider = resolveSdkOAuthProvider(providerId);
		if (sdkProvider) {
			const inputCreds: OAuthCredentials = {
				...(raw ?? {}),
				access: provider.apiKey ?? "",
				refresh: refreshToken,
				expires: provider.oauthExpiresAt ?? 0,
				...(provider.oauthProjectId ? { projectId: provider.oauthProjectId } : {}),
				...(provider.oauthAccountId ? { accountId: provider.oauthAccountId } : {}),
				...(provider.oauthEnterpriseUrl ? { enterpriseUrl: provider.oauthEnterpriseUrl } : {}),
			};
			let updated: OAuthCredentials;
			try {
				updated = await withScopedOAuthFetch(options?.fetch, options?.signal, () =>
					sdkProvider.refreshToken(inputCreds),
				);
			} catch (err) {
				const rawMessage = err instanceof Error ? err.message : String(err);
				throw new Error(
					`OAuth token refresh failed for "${providerId}": ${sanitizeOAuthErrorText(rawMessage, [refreshToken, provider.apiKey])}`,
				);
			}
			const access = typeof updated.access === "string" ? updated.access.trim() : "";
			if (!access) {
				throw new Error(`OAuth token refresh for "${providerId}" omitted access_token`);
			}
			const nextRefresh =
				typeof updated.refresh === "string" && updated.refresh.trim().length > 0
					? updated.refresh.trim()
					: refreshToken;
			const expires =
				typeof updated.expires === "number" && Number.isFinite(updated.expires) && updated.expires > 0
					? updated.expires
					: now() + 3600 * 1000 - EXPIRY_SAFETY_BUFFER_MS;
			const projectId =
				typeof updated.projectId === "string" && updated.projectId.trim()
					? updated.projectId.trim()
					: provider.oauthProjectId;
			const accountId =
				typeof updated.accountId === "string" && updated.accountId.trim()
					? updated.accountId.trim()
					: lower === "openai-codex"
						? (extractOpenAICodexAccountId(access) ?? provider.oauthAccountId)
						: provider.oauthAccountId;
			const enterpriseUrl =
				typeof updated.enterpriseUrl === "string" && updated.enterpriseUrl.trim()
					? updated.enterpriseUrl.trim()
					: provider.oauthEnterpriseUrl;
			return {
				access,
				refresh: nextRefresh,
				expires,
				...(projectId ? { projectId } : {}),
				...(accountId ? { accountId } : {}),
				...(enterpriseUrl ? { enterpriseUrl } : {}),
			};
		}
	}

	// 2. Google OAuth2 providers (`google-ai-ultra`, `google-gemini-cli`, `google-antigravity`, `google`)
	// with custom auth.json/env credentials. Fail fast before issuing a doomed client_id-less POST.
	if (isGoogleProvider) {
		const clientId = customClientId ?? envGoogleClientId;
		const clientSecret = customClientSecret ?? envGoogleClientSecret;
		const tokenUrl = customTokenUrl ?? GOOGLE_TOKEN_URL;

		if (!clientId) {
			throw new Error(
				`Google OAuth token refresh failed for "${providerId}": no OAuth client_id is configured and no Google OAuth provider is registered in @mariozechner/pi-ai/oauth. Set PI_GOOGLE_OAUTH_CLIENT_ID (and PI_GOOGLE_OAUTH_CLIENT_SECRET if required), add clientId to auth.json, or re-authenticate in Pi.`,
			);
		}

		const params = new URLSearchParams({
			client_id: clientId,
			...(clientSecret ? { client_secret: clientSecret } : {}),
			refresh_token: refreshToken,
			grant_type: "refresh_token",
		});

		const result = await fetchJsonStrict(fetchImpl, tokenUrl, {
			method: "POST",
			headers: { "Content-Type": "application/x-www-form-urlencoded" },
			body: params.toString(),
			signal: options?.signal,
		});
		if (!result.ok || !result.data) {
			throw new Error(
				`Google OAuth token refresh failed for "${providerId}": ${sanitizeOAuthErrorText(result.errorText, [refreshToken, clientSecret, provider.apiKey])}`,
			);
		}
		const access = readNonEmptyString(result.data, "access_token");
		if (!access) {
			throw new Error(`Google OAuth token refresh for "${providerId}" omitted access_token`);
		}
		const expiresInSec = readPositiveNumber(result.data, "expires_in") ?? 3600;
		const nextRefresh = readNonEmptyString(result.data, "refresh_token") ?? refreshToken;
		return {
			access,
			refresh: nextRefresh,
			expires: now() + expiresInSec * 1000 - EXPIRY_SAFETY_BUFFER_MS,
			...(provider.oauthProjectId ? { projectId: provider.oauthProjectId } : {}),
		};
	}

	// 3. Anthropic OAuth (custom tokenUrl/clientId override)
	if (lower === "anthropic") {
		const result = await fetchJsonStrict(fetchImpl, customTokenUrl ?? ANTHROPIC_TOKEN_URL, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				grant_type: "refresh_token",
				client_id: customClientId ?? ANTHROPIC_CLIENT_ID,
				refresh_token: refreshToken,
			}),
			signal: options?.signal,
		});
		if (!result.ok || !result.data) {
			throw new Error(
				`Anthropic OAuth token refresh failed: ${sanitizeOAuthErrorText(result.errorText, [refreshToken, provider.apiKey])}`,
			);
		}
		const access = readNonEmptyString(result.data, "access_token");
		if (!access) {
			throw new Error("Anthropic OAuth token refresh omitted access_token");
		}
		const expiresInSec = readPositiveNumber(result.data, "expires_in") ?? 3600;
		const nextRefresh = readNonEmptyString(result.data, "refresh_token") ?? refreshToken;
		return {
			access,
			refresh: nextRefresh,
			expires: now() + expiresInSec * 1000 - EXPIRY_SAFETY_BUFFER_MS,
		};
	}

	// 4. OpenAI Codex (custom tokenUrl/clientId override)
	if (lower === "openai-codex") {
		const params = new URLSearchParams({
			grant_type: "refresh_token",
			refresh_token: refreshToken,
			client_id: customClientId ?? OPENAI_CODEX_CLIENT_ID,
		});
		const result = await fetchJsonStrict(fetchImpl, customTokenUrl ?? OPENAI_CODEX_TOKEN_URL, {
			method: "POST",
			headers: { "Content-Type": "application/x-www-form-urlencoded" },
			body: params.toString(),
			signal: options?.signal,
		});
		if (!result.ok || !result.data) {
			throw new Error(
				`OpenAI Codex OAuth token refresh failed: ${sanitizeOAuthErrorText(result.errorText, [refreshToken, provider.apiKey])}`,
			);
		}
		const access = readNonEmptyString(result.data, "access_token");
		if (!access) {
			throw new Error("OpenAI Codex OAuth token refresh omitted access_token");
		}
		const expiresInSec = readPositiveNumber(result.data, "expires_in") ?? 3600;
		const nextRefresh = readNonEmptyString(result.data, "refresh_token") ?? refreshToken;
		const accountId = extractOpenAICodexAccountId(access) ?? provider.oauthAccountId;
		return {
			access,
			refresh: nextRefresh,
			expires: now() + expiresInSec * 1000 - EXPIRY_SAFETY_BUFFER_MS,
			...(accountId ? { accountId } : {}),
		};
	}

	// 5. GitHub Copilot OAuth (custom tokenUrl override)
	if (lower === "github-copilot") {
		const domain = normalizeEnterpriseDomain(provider.oauthEnterpriseUrl);
		const tokenUrl = customTokenUrl ?? `https://api.${domain}/copilot_internal/v2/token`;
		const result = await fetchJsonStrict(fetchImpl, tokenUrl, {
			method: "GET",
			headers: {
				Accept: "application/json",
				Authorization: `Bearer ${refreshToken}`,
				...GITHUB_COPILOT_DEFAULT_HEADERS,
			},
			signal: options?.signal,
		});
		if (!result.ok || !result.data) {
			throw new Error(
				`GitHub Copilot token refresh failed: ${sanitizeOAuthErrorText(result.errorText, [refreshToken, provider.apiKey])}`,
			);
		}
		const access = readNonEmptyString(result.data, "token");
		if (!access) {
			throw new Error("GitHub Copilot token refresh omitted token");
		}
		const expiresAtSec = readPositiveNumber(result.data, "expires_at");
		const expires = expiresAtSec ? expiresAtSec * 1000 - EXPIRY_SAFETY_BUFFER_MS : now() + 25 * 60 * 1000;
		return {
			access,
			refresh: refreshToken,
			expires,
			...(provider.oauthEnterpriseUrl ? { enterpriseUrl: provider.oauthEnterpriseUrl } : {}),
		};
	}

	// 6. Custom OAuth provider with explicit `tokenUrl` in auth.json
	if (customTokenUrl) {
		const params = new URLSearchParams({
			grant_type: "refresh_token",
			refresh_token: refreshToken,
			...(customClientId ? { client_id: customClientId } : {}),
			...(customClientSecret ? { client_secret: customClientSecret } : {}),
		});
		const result = await fetchJsonStrict(fetchImpl, customTokenUrl, {
			method: "POST",
			headers: { "Content-Type": "application/x-www-form-urlencoded" },
			body: params.toString(),
			signal: options?.signal,
		});
		if (!result.ok || !result.data) {
			throw new Error(
				`OAuth token refresh failed for "${providerId}": ${sanitizeOAuthErrorText(result.errorText, [refreshToken, customClientSecret, provider.apiKey])}`,
			);
		}
		const access = readNonEmptyString(result.data, "access_token") ?? readNonEmptyString(result.data, "access");
		if (!access) {
			throw new Error(`OAuth token refresh for "${providerId}" omitted access_token`);
		}
		const expiresInSec = readPositiveNumber(result.data, "expires_in") ?? 3600;
		const nextRefresh = readNonEmptyString(result.data, "refresh_token") ?? refreshToken;
		return {
			access,
			refresh: nextRefresh,
			expires: now() + expiresInSec * 1000 - EXPIRY_SAFETY_BUFFER_MS,
		};
	}

	throw new Error(`OAuth token refresh is not supported for provider "${providerId}".`);
}
