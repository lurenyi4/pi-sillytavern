import { AsyncLocalStorage } from "node:async_hooks";
import { randomBytes } from "node:crypto";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	readFileSync,
	renameSync,
	statSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { getOAuthProvider, type OAuthCredentials, type OAuthProviderInterface } from "@mariozechner/pi-ai/oauth";
import {
	findPiProviderConfig,
	GITHUB_COPILOT_DEFAULT_HEADERS,
	isSafeObjectKey,
	type PiLocalConfigSnapshot,
	type PiProviderConfig,
} from "./pi-config-catalog.ts";

/** Proactively refresh OAuth tokens when <= 5 minutes remain before `expires`. */
export const DEFAULT_OAUTH_REFRESH_LEEWAY_MS = 5 * 60 * 1000;
const EXPIRY_SAFETY_BUFFER_MS = 5 * 60 * 1000;
const OPENAI_JWT_CLAIM_PATH = "https://api.openai.com/auth";

// Official OAuth token endpoints (Google OAuth client credentials are resolved from
// auth.json entry fields or environment variables — never hardcoded in source).
const GOOGLE_TOKEN_URL = "https://oauth2.googleapis.com/token";
const ANTHROPIC_TOKEN_URL = "https://platform.claude.com/v1/oauth/token";
const ANTHROPIC_CLIENT_ID = "9d1c250a-e61b-44d9-88ed-5944d1962f5e";
const OPENAI_CODEX_TOKEN_URL = "https://auth.openai.com/oauth/token";
const OPENAI_CODEX_CLIENT_ID = "app_EMoamEEZ73f0CkXaXp7hrann";

export interface RefreshedPiOAuthCredentials {
	access: string;
	refresh: string;
	expires: number;
	projectId?: string;
	accountId?: string;
	enterpriseUrl?: string;
}

export interface RefreshPiOAuthOptions {
	fetch?: typeof fetch;
	now?: () => number;
	signal?: AbortSignal;
}

export interface EnsureFreshPiAuthOptions extends RefreshPiOAuthOptions {
	/** Force refresh even if token has not reached the expiry leeway window. */
	forceRefresh?: boolean;
	/** Persist refreshed credentials atomically back to `<agentDir>/auth.json` (default: true). */
	persist?: boolean;
	/** Safety buffer window in ms before `expires` to trigger proactive refresh (default: 5 minutes). */
	leewayMs?: number;
}

export interface EnsureFreshPiAuthResult {
	refreshed: boolean;
	apiKey?: string;
	expires?: number;
	error?: string;
}

export interface PiOAuthRetryFetchOptions {
	now?: () => number;
	persist?: boolean;
	/** Optional callback invoked after a reactive 401 refresh succeeds (e.g. to invalidate provider caches). */
	onRefreshed?: (result: EnsureFreshPiAuthResult) => void;
}

const inFlightRefreshes = new Map<string, Promise<EnsureFreshPiAuthResult>>();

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
		const res = await underlyingFetch(input, {
			...init,
			redirect: "manual",
			...(mergedSignal ? { signal: mergedSignal } : {}),
		});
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

function sanitizeOAuthErrorText(raw: string, secrets: Array<string | undefined> = []): string {
	let cleaned = raw.trim();
	for (const secret of secrets) {
		const trimmed = secret?.trim();
		if (trimmed && trimmed.length >= 6) {
			cleaned = cleaned.split(trimmed).join("[REDACTED]");
		}
	}
	cleaned = cleaned
		.replace(/\b(Bearer\s+)[A-Za-z0-9._~+/=-]{6,}/gi, "$1[REDACTED]")
		.replace(/\b(refresh_token|access_token|client_secret|id_token)\s*[:=]\s*["']?[^\s"',&}]+["']?/gi, "$1=[REDACTED]");
	if (cleaned.length > 320) {
		cleaned = `${cleaned.slice(0, 317)}...`;
	}
	return cleaned;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
	if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
	return value as Record<string, unknown>;
}

function readNonEmptyString(rec: Record<string, unknown> | undefined, key: string): string | undefined {
	const v = rec?.[key];
	return typeof v === "string" && v.trim().length > 0 ? v.trim() : undefined;
}

function readPositiveNumber(rec: Record<string, unknown> | undefined, key: string): number | undefined {
	const v = rec?.[key];
	return typeof v === "number" && Number.isFinite(v) && v > 0 ? v : undefined;
}

/**
 * Extracts ChatGPT/Codex `chatgpt_account_id` from a JWT access token payload if present.
 */
export function extractOpenAICodexAccountId(token: string | undefined): string | undefined {
	if (!token) return undefined;
	const parts = token.split(".");
	if (parts.length !== 3) return undefined;
	try {
		const json = Buffer.from(parts[1], "base64url").toString("utf8");
		const payload = asRecord(JSON.parse(json));
		const authClaim = asRecord(payload?.[OPENAI_JWT_CLAIM_PATH]);
		return readNonEmptyString(authClaim, "chatgpt_account_id");
	} catch {
		return undefined;
	}
}

/**
 * Derives the GitHub Copilot API base URL from the `proxy-ep=...` parameter embedded
 * in Copilot's OAuth session token, or falls back to enterprise/individual defaults.
 */
export function extractGitHubCopilotBaseUrl(token?: string, enterpriseUrl?: string): string {
	if (token) {
		const match = token.match(/proxy-ep=([^;\s]+)/);
		if (match?.[1]) {
			const apiHost = match[1].replace(/^proxy\./, "api.");
			return `https://${apiHost}`;
		}
	}
	if (enterpriseUrl) {
		const trimmed = enterpriseUrl.trim();
		try {
			const host = trimmed.includes("://") ? new URL(trimmed).hostname : trimmed;
			if (host) return `https://copilot-api.${host}`;
		} catch {
			// Fall through to default
		}
	}
	return "https://api.individual.githubcopilot.com";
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
	// with custom auth.json/env credentials or fallback when not registered in `@mariozechner/pi-ai/oauth`.
	if (isGoogleProvider) {
		const clientId = customClientId ?? envGoogleClientId;
		const clientSecret = customClientSecret ?? envGoogleClientSecret;
		const tokenUrl = customTokenUrl ?? GOOGLE_TOKEN_URL;

		const params = new URLSearchParams({
			...(clientId ? { client_id: clientId } : {}),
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
			const missingClientHint = !clientId
				? " (No Google OAuth provider is registered in @mariozechner/pi-ai/oauth and no client_id was configured; set PI_GOOGLE_OAUTH_CLIENT_ID / PI_GOOGLE_OAUTH_CLIENT_SECRET, add clientId/clientSecret to auth.json, or re-authenticate in Pi.)"
				: "";
			throw new Error(
				`Google OAuth token refresh failed for "${providerId}": ${sanitizeOAuthErrorText(result.errorText, [refreshToken, clientSecret, provider.apiKey])}${missingClientHint}`,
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

/**
 * Atomically updates a single provider entry in `<agentDir>/auth.json`,
 * preserving file permissions (default `0o600`), all other provider entries,
 * and extra metadata fields on the updated entry.
 */
export function persistRefreshedOAuthToAuthJson(
	agentDir: string,
	providerId: string,
	refreshed: RefreshedPiOAuthCredentials,
	existingRawEntry?: Record<string, unknown>,
): void {
	if (!isSafeObjectKey(providerId)) return;
	const authPath = join(agentDir, "auth.json");
	let mode = 0o600;
	let currentData: Record<string, unknown> = {};

	if (existsSync(authPath)) {
		try {
			mode = statSync(authPath).mode & 0o777;
		} catch {
			mode = 0o600;
		}
		try {
			const parsed: unknown = JSON.parse(readFileSync(authPath, "utf8"));
			const rec = asRecord(parsed);
			if (rec) {
				currentData = { ...rec };
			}
		} catch {
			// If auth.json was unreadable/corrupt, avoid clobbering unrelated data
			return;
		}
	} else {
		mkdirSync(dirname(authPath), { recursive: true });
	}

	const existingOnDisk = asRecord(currentData[providerId]);
	const mergedEntry: Record<string, unknown> = {
		...(existingRawEntry ?? {}),
		...(existingOnDisk ?? {}),
		type: "oauth",
		access: refreshed.access,
		refresh: refreshed.refresh,
		expires: refreshed.expires,
		...(refreshed.projectId ? { projectId: refreshed.projectId } : {}),
		...(refreshed.accountId ? { accountId: refreshed.accountId } : {}),
		...(refreshed.enterpriseUrl ? { enterpriseUrl: refreshed.enterpriseUrl } : {}),
	};

	currentData[providerId] = mergedEntry;

	const tmpPath = join(dirname(authPath), `.auth.json.${process.pid}.${randomBytes(6).toString("hex")}.tmp`);
	try {
		writeFileSync(tmpPath, `${JSON.stringify(currentData, null, 2)}\n`, { encoding: "utf8", mode });
		try {
			chmodSync(tmpPath, mode);
		} catch {
			// Ignore chmod failures on filesystems that don't support POSIX modes (e.g. Windows)
		}
		renameSync(tmpPath, authPath);
	} catch (err) {
		try {
			unlinkSync(tmpPath);
		} catch {
			// Ignore cleanup errors
		}
		throw err;
	}
}

/**
 * Ensures a Pi local OAuth provider has a fresh (non-expired) access token.
 * If expired (or expiring within the 5-minute safety buffer) and a `refresh` token is present,
 * refreshes it via `refreshPiOAuthToken()`, updates the in-memory snapshot, and atomically persists
 * the updated credentials back to `<agentDir>/auth.json`.
 *
 * Concurrent callers for the same `(authFilePath, providerId)` share a single in-flight refresh promise.
 */
export async function ensureFreshPiProviderAuth(
	snapshot: PiLocalConfigSnapshot | undefined,
	providerId: string | undefined,
	options?: EnsureFreshPiAuthOptions,
): Promise<EnsureFreshPiAuthResult> {
	if (!snapshot || !providerId) {
		return { refreshed: false };
	}
	const prov = findPiProviderConfig(snapshot, providerId);
	if (prov?.authType !== "oauth") {
		return { refreshed: false, apiKey: prov?.apiKey };
	}

	const now = options?.now ?? (() => Date.now());
	const leewayMs = options?.leewayMs ?? DEFAULT_OAUTH_REFRESH_LEEWAY_MS;
	const nowMs = now();
	const isAlreadyExpired = prov.oauthExpiresAt !== undefined && prov.oauthExpiresAt <= nowMs;
	const needsRefresh =
		options?.forceRefresh === true ||
		prov.oauthStatus === "refreshable" ||
		(prov.oauthExpiresAt !== undefined && prov.oauthExpiresAt <= nowMs + leewayMs);

	if (!needsRefresh) {
		return { refreshed: false, apiKey: prov.apiKey, expires: prov.oauthExpiresAt };
	}

	if (!prov.oauthRefreshToken) {
		if (isAlreadyExpired || options?.forceRefresh === true) {
			if (isAlreadyExpired) {
				prov.oauthStatus = "expired";
				prov.configured = false;
				prov.apiKey = undefined;
			}
			return {
				refreshed: false,
				error: `OAuth token for "${prov.id}" has expired or was rejected and has no refresh token; re-authenticate in Pi.`,
			};
		}
		// Still valid within safety window but no refresh token configured; keep using current token until expiry
		return { refreshed: false, apiKey: prov.apiKey, expires: prov.oauthExpiresAt };
	}

	const authFilePath = join(snapshot.agentDir, "auth.json");
	const dedupeKey = `${authFilePath}::${prov.id}`;
	const existingFlight = inFlightRefreshes.get(dedupeKey);
	if (existingFlight) {
		return existingFlight.then((res) => {
			if (res.refreshed && res.apiKey) {
				prov.apiKey = res.apiKey;
				if (res.expires !== undefined) prov.oauthExpiresAt = res.expires;
				prov.oauthStatus = "active";
				prov.configured = true;
			}
			return res;
		});
	}

	const run = (async (): Promise<EnsureFreshPiAuthResult> => {
		try {
			const refreshed = await refreshPiOAuthToken(prov.id, prov, {
				fetch: options?.fetch,
				now,
				signal: options?.signal,
			});

			prov.apiKey = refreshed.access;
			prov.oauthRefreshToken = refreshed.refresh;
			prov.oauthExpiresAt = refreshed.expires;
			prov.oauthStatus = "active";
			prov.configured = true;
			if (refreshed.projectId) prov.oauthProjectId = refreshed.projectId;
			if (refreshed.accountId) prov.oauthAccountId = refreshed.accountId;
			if (refreshed.enterpriseUrl) prov.oauthEnterpriseUrl = refreshed.enterpriseUrl;
			if (prov.id.toLowerCase() === "github-copilot") {
				prov.baseUrl = extractGitHubCopilotBaseUrl(refreshed.access, prov.oauthEnterpriseUrl);
			}
			prov.oauthRawEntry = {
				...(prov.oauthRawEntry ?? {}),
				type: "oauth",
				access: refreshed.access,
				refresh: refreshed.refresh,
				expires: refreshed.expires,
			};

			if (options?.persist !== false && snapshot.agentDir) {
				persistRefreshedOAuthToAuthJson(snapshot.agentDir, prov.id, refreshed, prov.oauthRawEntry);
			}

			return {
				refreshed: true,
				apiKey: refreshed.access,
				expires: refreshed.expires,
			};
		} catch (err) {
			const rawMessage = err instanceof Error ? err.message : String(err);
			const message = sanitizeOAuthErrorText(rawMessage, [
				prov.oauthRefreshToken,
				prov.apiKey,
				readNonEmptyString(prov.oauthRawEntry, "clientSecret"),
				readNonEmptyString(prov.oauthRawEntry, "client_secret"),
			]);
			return {
				refreshed: false,
				apiKey: prov.oauthExpiresAt !== undefined && prov.oauthExpiresAt > now() ? prov.apiKey : undefined,
				error: message,
			};
		} finally {
			inFlightRefreshes.delete(dedupeKey);
		}
	})();

	inFlightRefreshes.set(dedupeKey, run);
	return run;
}

function isReplayableBody(body: unknown): boolean {
	return (
		body === undefined ||
		body === null ||
		typeof body === "string" ||
		body instanceof Uint8Array ||
		body instanceof ArrayBuffer ||
		body instanceof URLSearchParams
	);
}

function buildUpdatedOAuthHeaders(
	existing: RequestInit["headers"] | undefined,
	newAccessToken: string,
	codexAccountId?: string,
): Headers {
	const headers = new Headers(existing ?? undefined);
	headers.set("Authorization", `Bearer ${newAccessToken}`);
	if (codexAccountId) {
		headers.set("chatgpt-account-id", codexAccountId);
	}
	return headers;
}

/**
 * Wraps a `fetch` implementation with reactive HTTP 401 retry-once for Pi OAuth providers.
 * If an upstream request returns HTTP 401, forces a single OAuth token refresh (sharing
 * single-flight deduplication and atomic `auth.json` writeback) and retries the request
 * exactly once with the refreshed Bearer token. Never loops more than once.
 */
export function createPiOAuthRetryFetch(
	baseFetch: typeof fetch,
	snapshot: PiLocalConfigSnapshot | undefined,
	providerId: string | undefined,
	options?: PiOAuthRetryFetchOptions,
): typeof fetch {
	return (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]): Promise<Response> => {
		const firstRes = await baseFetch(input, init);
		if (firstRes.status !== 401 || !snapshot || !providerId) {
			return firstRes;
		}
		const prov = findPiProviderConfig(snapshot, providerId);
		if (prov?.authType !== "oauth" || !isReplayableBody(init?.body)) {
			return firstRes;
		}

		await firstRes.body?.cancel().catch(() => {});

		const refreshResult = await ensureFreshPiProviderAuth(snapshot, providerId, {
			fetch: baseFetch,
			forceRefresh: true,
			now: options?.now,
			persist: options?.persist,
			signal: init?.signal ?? undefined,
		});

		if (!refreshResult.refreshed || !refreshResult.apiKey) {
			const errMsg =
				refreshResult.error ?? `OAuth token refresh failed for "${prov.id}" after HTTP 401; re-authenticate in Pi.`;
			return new Response(JSON.stringify({ error: { message: errMsg } }), {
				status: 401,
				statusText: "Unauthorized",
				headers: { "Content-Type": "application/json" },
			});
		}

		options?.onRefreshed?.(refreshResult);

		const codexAccountId =
			prov.api === "openai-codex-responses"
				? (prov.oauthAccountId ?? extractOpenAICodexAccountId(refreshResult.apiKey))
				: undefined;
		const existingHeaders =
			init?.headers ?? (typeof Request !== "undefined" && input instanceof Request ? input.headers : undefined);
		const retryHeaders = buildUpdatedOAuthHeaders(existingHeaders, refreshResult.apiKey, codexAccountId);

		// Call baseFetch directly so a second 401 NEVER triggers another refresh/retry.
		return baseFetch(input, {
			...init,
			headers: retryHeaders,
		});
	}) as typeof fetch;
}

/**
 * Proactively refreshes any expired or near-expiry (<= leewayMs) OAuth providers
 * present in a loaded `PiLocalConfigSnapshot` (e.g. during `/api/pi-config/reload`).
 * Never throws; individual refresh failures are recorded as redacted warnings on `snapshot.warnings`.
 */
export async function refreshExpiringPiOAuthProviders(
	snapshot: PiLocalConfigSnapshot,
	options?: EnsureFreshPiAuthOptions,
): Promise<{ refreshed: string[]; failed: Array<{ providerId: string; error: string }> }> {
	const now = options?.now ?? (() => Date.now());
	const leewayMs = options?.leewayMs ?? DEFAULT_OAUTH_REFRESH_LEEWAY_MS;
	const nowMs = now();

	const candidates = Object.values(snapshot.providers).filter((p) => {
		if (!p.fromPiLocal || p.authType !== "oauth" || !p.oauthRefreshToken) return false;
		return (
			options?.forceRefresh === true ||
			p.oauthStatus === "refreshable" ||
			(p.oauthExpiresAt !== undefined && p.oauthExpiresAt <= nowMs + leewayMs)
		);
	});

	const refreshed: string[] = [];
	const failed: Array<{ providerId: string; error: string }> = [];

	await Promise.all(
		candidates.map(async (prov) => {
			const res = await ensureFreshPiProviderAuth(snapshot, prov.id, options);
			if (res.refreshed) {
				refreshed.push(prov.id);
			} else if (res.error) {
				failed.push({ providerId: prov.id, error: res.error });
				snapshot.warnings.push(`OAuth refresh failed for "${prov.id}": ${res.error}`);
			}
		}),
	);

	return { refreshed, failed };
}
