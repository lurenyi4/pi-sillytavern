import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { getOAuthProvider, type OAuthCredentials } from "@mariozechner/pi-ai/oauth";
import {
	findPiProviderConfig,
	GITHUB_COPILOT_DEFAULT_HEADERS,
	isSafeObjectKey,
	type PiLocalConfigSnapshot,
	type PiProviderConfig,
} from "./pi-config-catalog.ts";

const REFRESH_LEEWAY_MS = 60_000;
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
}

export interface EnsureFreshPiAuthResult {
	refreshed: boolean;
	apiKey?: string;
	expires?: number;
	error?: string;
}

const inFlightRefreshes = new Map<string, Promise<EnsureFreshPiAuthResult>>();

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

	// 1. Google OAuth2 providers (`google-ai-ultra`, `google-gemini-cli`, `google-antigravity`, `google`)
	if (
		lower === "google-ai-ultra" ||
		lower === "google-gemini-cli" ||
		lower === "google-antigravity" ||
		lower === "google" ||
		lower === "gemini"
	) {
		const clientId =
			customClientId ??
			process.env.PI_GOOGLE_OAUTH_CLIENT_ID?.trim() ??
			process.env.GEMINI_CLI_OAUTH_CLIENT_ID?.trim() ??
			process.env.GOOGLE_OAUTH_CLIENT_ID?.trim();
		const clientSecret =
			customClientSecret ??
			process.env.PI_GOOGLE_OAUTH_CLIENT_SECRET?.trim() ??
			process.env.GEMINI_CLI_OAUTH_CLIENT_SECRET?.trim() ??
			process.env.GOOGLE_OAUTH_CLIENT_SECRET?.trim();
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
			throw new Error(`Google OAuth token refresh failed for "${providerId}": ${result.errorText}`);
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

	// 2. Anthropic OAuth (Claude Pro / Max)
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
			throw new Error(`Anthropic OAuth token refresh failed: ${result.errorText}`);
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

	// 3. OpenAI Codex (ChatGPT OAuth)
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
			throw new Error(`OpenAI Codex OAuth token refresh failed: ${result.errorText}`);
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

	// 4. GitHub Copilot OAuth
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
			throw new Error(`GitHub Copilot token refresh failed: ${result.errorText}`);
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

	// 5. Custom OAuth provider with explicit `tokenUrl` in auth.json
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
			throw new Error(`OAuth token refresh failed for "${providerId}": ${result.errorText}`);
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

	// 6. Delegate to @mariozechner/pi-ai/oauth registry if registered and no custom fetch override was requested
	const sdkProvider = getOAuthProvider(providerId) ?? getOAuthProvider(lower);
	if (sdkProvider && !options?.fetch) {
		const inputCreds: OAuthCredentials = {
			...(raw ?? {}),
			access: provider.apiKey ?? "",
			refresh: refreshToken,
			expires: provider.oauthExpiresAt ?? 0,
		};
		const updated = await sdkProvider.refreshToken(inputCreds);
		return {
			access: updated.access,
			refresh: updated.refresh || refreshToken,
			expires: updated.expires,
			...(typeof updated.projectId === "string" ? { projectId: updated.projectId } : {}),
			...(typeof updated.accountId === "string" ? { accountId: updated.accountId } : {}),
			...(typeof updated.enterpriseUrl === "string" ? { enterpriseUrl: updated.enterpriseUrl } : {}),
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
	writeFileSync(tmpPath, `${JSON.stringify(currentData, null, 2)}\n`, { encoding: "utf8", mode });
	try {
		chmodSync(tmpPath, mode);
	} catch {
		// Ignore chmod failures on filesystems that don't support POSIX modes (e.g. Windows)
	}
	renameSync(tmpPath, authPath);
}

/**
 * Ensures a Pi local OAuth provider has a fresh (non-expired) access token.
 * If expired (or expiring within 60s) and a `refresh` token is present, refreshes it
 * via `refreshPiOAuthToken()`, updates the in-memory snapshot, and atomically persists
 * the updated credentials back to `<agentDir>/auth.json`.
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
	const needsRefresh =
		options?.forceRefresh === true ||
		prov.oauthStatus === "refreshable" ||
		(prov.oauthExpiresAt !== undefined && prov.oauthExpiresAt <= now() + REFRESH_LEEWAY_MS);

	if (!needsRefresh) {
		return { refreshed: false, apiKey: prov.apiKey, expires: prov.oauthExpiresAt };
	}

	if (!prov.oauthRefreshToken) {
		prov.oauthStatus = "expired";
		prov.configured = false;
		prov.apiKey = undefined;
		return {
			refreshed: false,
			error: `OAuth token for "${prov.id}" has expired and has no refresh token; re-authenticate in Pi.`,
		};
	}

	const dedupeKey = `${snapshot.agentDir}::${prov.id}`;
	const existingFlight = inFlightRefreshes.get(dedupeKey);
	if (existingFlight) {
		return existingFlight;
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
			const message = err instanceof Error ? err.message : String(err);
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
