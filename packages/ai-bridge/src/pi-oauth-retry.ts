import { join } from "node:path";
import { findPiProviderConfig, type PiLocalConfigSnapshot, type PiProviderConfig } from "./pi-config-catalog.ts";
import { refreshPiOAuthToken } from "./pi-oauth-refresh.ts";
import {
	DEFAULT_OAUTH_REFRESH_LEEWAY_MS,
	type EnsureFreshPiAuthOptions,
	type EnsureFreshPiAuthResult,
	extractGitHubCopilotBaseUrl,
	extractOpenAICodexAccountId,
	type PiOAuthRetryFetchOptions,
	persistRefreshedOAuthToAuthJson,
	type RefreshedPiOAuthCredentials,
	readNonEmptyString,
	sanitizeOAuthErrorText,
} from "./pi-oauth-store.ts";

interface InFlightRefreshOutcome {
	result: EnsureFreshPiAuthResult;
	credentials?: RefreshedPiOAuthCredentials;
}

const inFlightRefreshes = new Map<string, Promise<InFlightRefreshOutcome>>();

function applyRefreshedOAuthToProvider(prov: PiProviderConfig, refreshed: RefreshedPiOAuthCredentials): void {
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
		...(refreshed.projectId ? { projectId: refreshed.projectId } : {}),
		...(refreshed.accountId ? { accountId: refreshed.accountId } : {}),
		...(refreshed.enterpriseUrl ? { enterpriseUrl: refreshed.enterpriseUrl } : {}),
	};
}

/**
 * Ensures a Pi local OAuth provider has a fresh (non-expired) access token.
 * If expired (or expiring within the 5-minute safety buffer) and a `refresh` token is present,
 * refreshes it via `refreshPiOAuthToken()`, updates the in-memory snapshot, and atomically persists
 * the updated credentials back to `<agentDir>/auth.json`.
 *
 * Concurrent callers for the same `(authFilePath, providerId)` share a single in-flight refresh promise
 * and propagate all rotated credentials & metadata to secondary snapshots.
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
		return existingFlight.then((outcome) => {
			if (outcome.result.refreshed && outcome.credentials) {
				applyRefreshedOAuthToProvider(prov, outcome.credentials);
			}
			return outcome.result;
		});
	}

	const run = (async (): Promise<InFlightRefreshOutcome> => {
		try {
			const refreshed = await refreshPiOAuthToken(prov.id, prov, {
				fetch: options?.fetch,
				now,
				signal: options?.signal,
			});

			applyRefreshedOAuthToProvider(prov, refreshed);

			if (options?.persist !== false && snapshot.agentDir) {
				try {
					persistRefreshedOAuthToAuthJson(snapshot.agentDir, prov.id, refreshed, prov.oauthRawEntry);
				} catch {
					// Read-only or unavailable ~/.pi/agent filesystem must not turn a successful
					// in-memory OAuth refresh into a failed request / 401.
				}
			}

			return {
				result: {
					refreshed: true,
					apiKey: refreshed.access,
					expires: refreshed.expires,
				},
				credentials: refreshed,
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
				result: {
					refreshed: false,
					apiKey: prov.oauthExpiresAt !== undefined && prov.oauthExpiresAt > now() ? prov.apiKey : undefined,
					error: message,
				},
			};
		} finally {
			inFlightRefreshes.delete(dedupeKey);
		}
	})();

	inFlightRefreshes.set(dedupeKey, run);
	return run.then((outcome) => outcome.result);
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

function isReplayableRequest(input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]): boolean {
	if (typeof Request !== "undefined" && input instanceof Request && input.body !== null) {
		return false;
	}
	return isReplayableBody(init?.body);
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

function rebaseRequestInputOrigin(
	input: Parameters<typeof fetch>[0],
	newBaseUrl: string | undefined,
): Parameters<typeof fetch>[0] {
	if (!newBaseUrl) return input;
	let targetOrigin: string;
	try {
		targetOrigin = new URL(newBaseUrl).origin;
	} catch {
		return input;
	}
	const rebaseUrlString = (rawUrl: string): string => {
		try {
			const parsed = new URL(rawUrl);
			if (parsed.origin === targetOrigin) return rawUrl;
			return `${targetOrigin}${parsed.pathname}${parsed.search}${parsed.hash}`;
		} catch {
			return rawUrl;
		}
	};
	if (typeof input === "string") {
		return rebaseUrlString(input);
	}
	if (input instanceof URL) {
		return new URL(rebaseUrlString(input.toString()));
	}
	if (typeof Request !== "undefined" && input instanceof Request) {
		const rebased = rebaseUrlString(input.url);
		if (rebased === input.url) return input;
		return new Request(rebased, input);
	}
	return input;
}

/**
 * Wraps a `fetch` implementation with reactive HTTP 401 retry-once for Pi OAuth providers.
 * If an upstream request returns HTTP 401, forces a single OAuth token refresh (sharing
 * single-flight deduplication and atomic `auth.json` writeback) and retries the request
 * exactly once with the refreshed Bearer token (and rebased Copilot origin if `proxy-ep` rotated).
 * Never loops more than once.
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
		if (prov?.authType !== "oauth" || !isReplayableRequest(input, init)) {
			return firstRes;
		}

		const previousBaseUrl = prov.baseUrl;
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
		const retryInput =
			prov.id.toLowerCase() === "github-copilot" && prov.baseUrl && prov.baseUrl !== previousBaseUrl
				? rebaseRequestInputOrigin(input, prov.baseUrl)
				: input;

		// Call baseFetch directly so a second 401 NEVER triggers another refresh/retry.
		return baseFetch(retryInput, {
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
