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
import { isSafeObjectKey } from "./pi-config-catalog.ts";

/** Proactively refresh OAuth tokens when <= 5 minutes remain before `expires`. */
export const DEFAULT_OAUTH_REFRESH_LEEWAY_MS = 5 * 60 * 1000;
export const EXPIRY_SAFETY_BUFFER_MS = 5 * 60 * 1000;
const OPENAI_JWT_CLAIM_PATH = "https://api.openai.com/auth";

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

export function sanitizeOAuthErrorText(raw: string, secrets: Array<string | undefined> = []): string {
	let cleaned = raw.trim();
	for (const secret of secrets) {
		const trimmed = secret?.trim();
		if (trimmed && trimmed.length >= 6) {
			cleaned = cleaned.split(trimmed).join("[REDACTED]");
		}
	}
	cleaned = cleaned
		.replace(/\b(Bearer\s+)[A-Za-z0-9._~+/=-]{6,}/gi, "$1[REDACTED]")
		.replace(
			/["']?(refresh_token|access_token|client_secret|id_token)["']?\s*[:=]\s*["']?[^\s"',&}]+["']?/gi,
			"$1=[REDACTED]",
		);
	if (cleaned.length > 320) {
		cleaned = `${cleaned.slice(0, 317)}...`;
	}
	return cleaned;
}

export function asRecord(value: unknown): Record<string, unknown> | undefined {
	if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
	return value as Record<string, unknown>;
}

export function readNonEmptyString(rec: Record<string, unknown> | undefined, key: string): string | undefined {
	const v = rec?.[key];
	return typeof v === "string" && v.trim().length > 0 ? v.trim() : undefined;
}

export function readPositiveNumber(rec: Record<string, unknown> | undefined, key: string): number | undefined {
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
