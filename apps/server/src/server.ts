import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { createServer as createHttpServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { extname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
	type AIBridgeClient,
	createPiOAuthRetryFetch,
	ensureFreshPiProviderAuth,
	extractOpenAICodexAccountId,
	type FauxProvider,
	type PiLocalConfigSnapshot,
	redactPiLocalConfig,
} from "@pi-sillytavern/ai-bridge";
import {
	type CharacterCard,
	findLorebookByRef,
	getCharacterWorldbookBindings,
	type Lorebook,
	type LorebookScope,
	type Preset,
} from "@pi-sillytavern/core";
import { isEsModuleScript } from "@pi-sillytavern/plugin-compat";
import {
	BUILT_IN_EXTENSIONS,
	getBuiltInPreset,
	getBuiltInPresets,
	isBuiltInPresetId,
	isReservedBuiltInPresetId,
} from "./builtin-presets.ts";
import { ImportValidationError, importArtifact } from "./importer.ts";
import {
	ChatOrchestrator,
	type GenerateOptions,
	SettlementValidationError,
	type SettleTurnOptions,
} from "./orchestrator.ts";
import {
	DEFAULT_DEEPSEEK_BASE_URL,
	FileDataStore,
	findPiProviderConfig,
	type ModuleScope,
	resolveProviderCredential,
	type ServerSettings,
	sanitizeId,
} from "./store.ts";
import { createSsrfSafeFetch, ProviderUrlValidationError, validateProviderBaseUrl } from "./url-validator.ts";

export interface CreateServerOptions {
	port?: number;
	host?: string;
	dataDir?: string;
	webDir?: string;
	aiClient?: AIBridgeClient;
	fauxProvider?: FauxProvider;
	userName?: string;
	piAgentDir?: string;
}

export interface PiSillyTavernServer {
	readonly httpServer: Server;
	readonly store: FileDataStore;
	readonly orchestrator: ChatOrchestrator;
	readonly startedAt: number;
	start(): Promise<{ port: number; host: string; url: string }>;
	stop(): Promise<void>;
}

const MIME_TYPES: Record<string, string> = {
	".html": "text/html; charset=utf-8",
	".js": "application/javascript; charset=utf-8",
	".mjs": "application/javascript; charset=utf-8",
	".css": "text/css; charset=utf-8",
	".json": "application/json; charset=utf-8",
	".png": "image/png",
	".jpg": "image/jpeg",
	".jpeg": "image/jpeg",
	".webp": "image/webp",
	".gif": "image/gif",
	".svg": "image/svg+xml",
	".woff2": "font/woff2",
	".mp3": "audio/mpeg",
	".wav": "audio/wav",
};

const ACTIVE_ASSET_EXTENSIONS = new Set([".html", ".htm", ".svg", ".js", ".mjs", ".cjs", ".xml", ".xhtml"]);
const MUTATING_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);
const ALLOWED_IMPORT_CONTENT_TYPES = [
	"application/octet-stream",
	"application/json",
	"application/zip",
	"application/x-zip-compressed",
	"image/",
];

function decodeFilenameHeader(raw: string | string[] | undefined): string {
	const value = Array.isArray(raw) ? raw[0] : (raw ?? "");
	if (!value) return "";
	try {
		return decodeURIComponent(value);
	} catch {
		return value;
	}
}

function buildAttachmentContentDisposition(assetPath: string): string {
	const base = (assetPath.split(/[\\/]/).pop() || "asset").replace(/[\r\n]/g, "_");
	const asciiFallback = base.replace(/[^\x20-\x7e]/g, "_").replace(/["\\]/g, "_") || "asset";
	const rfc5987 = encodeURIComponent(base).replace(
		/['()*]/g,
		(ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`,
	);
	return `attachment; filename="${asciiFallback}"; filename*=UTF-8''${rfc5987}`;
}

function normalizeHostHeader(hostHeader: string | undefined): { host: string; hostname: string } | null {
	if (!hostHeader) return null;
	const trimmed = hostHeader.trim().toLowerCase();
	if (!trimmed || /[\s/@\\?#]/.test(trimmed)) return null;
	try {
		const url = new URL(`http://${trimmed}`);
		if (url.pathname !== "/" || url.search || url.hash) return null;
		return {
			host: url.host.toLowerCase(),
			hostname: url.hostname.toLowerCase().replace(/^\[|\]$/g, ""),
		};
	} catch {
		return null;
	}
}

function normalizeHostForProtocol(rawHost: string, protocol: string): string {
	try {
		return new URL(`${protocol}//${rawHost}`).host.toLowerCase();
	} catch {
		return rawHost.toLowerCase();
	}
}

function buildAllowedApiHostnames(boundHost: string): Set<string> {
	const allowed = new Set<string>(["localhost", "127.0.0.1", "::1"]);
	const cleanBound = boundHost
		.trim()
		.toLowerCase()
		.replace(/^\[|\]$/g, "");
	if (cleanBound && cleanBound !== "0.0.0.0" && cleanBound !== "::") {
		allowed.add(cleanBound);
	}
	const extra = process.env.PI_ST_ALLOWED_HOSTS;
	if (extra) {
		for (const item of extra.split(",")) {
			const normalized = item
				.trim()
				.toLowerCase()
				.replace(/^\[|\]$/g, "");
			if (normalized) allowed.add(normalized);
		}
	}
	return allowed;
}

function validateApiRequest(
	req: IncomingMessage,
	pathname: string,
	allowedHostnames: ReadonlySet<string>,
): { status: number; message: string } | null {
	if (!pathname.startsWith("/api/")) {
		return null;
	}

	// 1. Validate Host header syntax & allowlist on ALL /api/* requests (DNS rebinding protection)
	if (req.headers.host === undefined) {
		return { status: 403, message: "Missing Host header" };
	}
	const parsedHost = normalizeHostHeader(req.headers.host);
	if (!parsedHost) {
		return { status: 400, message: "Invalid Host header" };
	}
	if (!allowedHostnames.has(parsedHost.hostname)) {
		return { status: 403, message: `Disallowed Host header "${parsedHost.hostname}"` };
	}

	const method = (req.method ?? "GET").toUpperCase();
	if (!MUTATING_METHODS.has(method)) {
		return null;
	}

	const normalizedHost = parsedHost.host;

	// 2. Reject cross-site Sec-Fetch-Site requests (CSRF protection)
	const secFetchSite =
		typeof req.headers["sec-fetch-site"] === "string" ? req.headers["sec-fetch-site"].toLowerCase() : "";
	if (secFetchSite === "cross-site") {
		return { status: 403, message: "Cross-site mutating API requests are forbidden" };
	}

	// 3. Reject cross-origin Origin headers
	const originHeader = typeof req.headers.origin === "string" ? req.headers.origin.trim() : "";
	if (originHeader) {
		if (originHeader === "null") {
			return { status: 403, message: "Null origin is not permitted for mutating API requests" };
		}
		let parsedOrigin: URL;
		try {
			parsedOrigin = new URL(originHeader);
		} catch {
			return { status: 403, message: "Invalid Origin header" };
		}
		const expectedHost = normalizeHostForProtocol(normalizedHost, parsedOrigin.protocol);
		if (expectedHost && parsedOrigin.host.toLowerCase() !== expectedHost) {
			return { status: 403, message: `Cross-origin request from "${parsedOrigin.origin}" is forbidden` };
		}
	}

	// 4. Enforce strict Content-Type to prevent simple-request CSRF (text/plain, form-urlencoded, etc.)
	const contentTypeRaw = typeof req.headers["content-type"] === "string" ? req.headers["content-type"].trim() : "";
	const mediaType = contentTypeRaw.split(";")[0]?.trim().toLowerCase() ?? "";
	const contentLength = Number(req.headers["content-length"] ?? 0);
	const hasBody = (Number.isFinite(contentLength) && contentLength > 0) || Boolean(req.headers["transfer-encoding"]);

	if (pathname === "/api/import" || pathname === "/api/import/inspect") {
		if (
			mediaType &&
			!ALLOWED_IMPORT_CONTENT_TYPES.some((prefix) => mediaType === prefix || mediaType.startsWith(prefix))
		) {
			return { status: 415, message: `Unsupported Content-Type "${mediaType}" for import endpoint` };
		}
		return null;
	}

	if (mediaType) {
		if (mediaType !== "application/json") {
			return {
				status: 415,
				message: `Unsupported Content-Type "${mediaType}": expected application/json`,
			};
		}
	} else if (hasBody) {
		return {
			status: 415,
			message: "Missing Content-Type header: expected application/json",
		};
	}

	return null;
}

const MAX_BODY_BYTES = 64 * 1024 * 1024; // 64MB for .charx / PNG cards

async function readRawBody(req: IncomingMessage): Promise<Uint8Array> {
	const chunks: Buffer[] = [];
	let total = 0;
	for await (const chunk of req) {
		const buf = typeof chunk === "string" ? Buffer.from(chunk) : (chunk as Buffer);
		total += buf.length;
		if (total > MAX_BODY_BYTES) {
			throw new Error("Request body exceeds maximum allowed size");
		}
		chunks.push(buf);
	}
	const combined = Buffer.concat(chunks);
	return new Uint8Array(combined.buffer, combined.byteOffset, combined.byteLength);
}

class BadRequestError extends Error {
	readonly statusCode = 400;
	constructor(message: string) {
		super(message);
		this.name = "BadRequestError";
	}
}

async function readJsonBody<T = Record<string, unknown>>(
	req: IncomingMessage,
	options: { allowAnyJson?: boolean } = {},
): Promise<T> {
	const raw = await readRawBody(req);
	if (raw.length === 0) return {} as T;
	let parsed: unknown;
	try {
		parsed = JSON.parse(new TextDecoder("utf-8").decode(raw));
	} catch {
		throw new BadRequestError("Invalid JSON request body");
	}
	if (!options.allowAnyJson) {
		if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
			throw new BadRequestError("Invalid JSON request body: expected a JSON object");
		}
	}
	return parsed as T;
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
	const body = JSON.stringify(payload);
	res.writeHead(status, {
		"Content-Type": "application/json; charset=utf-8",
		"Content-Length": Buffer.byteLength(body),
		"Cache-Control": "no-store",
	});
	res.end(body);
}

function sendError(res: ServerResponse, status: number, message: string, code?: string): void {
	sendJson(res, status, code ? { error: message, code } : { error: message });
}

export function resolveDefaultWebDir(): string {
	// 1. Standalone packaged assets bundled inside @pi-sillytavern/server (dist/web)
	// 2. Monorepo dev/test layout (apps/web)
	// 3. Built dist/web fallback when running directly from src/
	const candidates = [
		resolve(fileURLToPath(new URL("./web", import.meta.url))),
		resolve(fileURLToPath(new URL("../../web", import.meta.url))),
		resolve(fileURLToPath(new URL("../dist/web", import.meta.url))),
	];
	for (const candidate of candidates) {
		if (existsSync(join(candidate, "public", "index.html"))) {
			return candidate;
		}
	}
	return candidates[0];
}

async function tryServeFile(res: ServerResponse, filePath: string, headOnly = false): Promise<boolean> {
	try {
		const content = await readFile(filePath);
		const mime = MIME_TYPES[extname(filePath).toLowerCase()] ?? "application/octet-stream";
		res.writeHead(200, {
			"Content-Type": mime,
			"Content-Length": content.length,
			"Cache-Control": "no-cache",
		});
		res.end(headOnly ? undefined : content);
		return true;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") {
			return false;
		}
		throw error;
	}
}

function defaultModelForProvider(provider: string, piConfig?: PiLocalConfigSnapshot): string {
	const piProv = findPiProviderConfig(piConfig, provider);
	if (piProv?.models[0]?.id) return piProv.models[0].id;
	if (provider === "gemini" || provider === "google") return "gemini-2.5-flash";
	if (provider === "deepseek") return "deepseek-chat";
	return "faux-demo";
}

function serializeSettings(
	settings: ServerSettings,
	activeProviderSource: "manual" | "pi-local" | "builtin",
	piConfig: PiLocalConfigSnapshot,
) {
	const activeCred = resolveProviderCredential(settings, settings.provider, settings.baseURL, undefined, piConfig);
	const savedScopes = Object.keys(settings.apiKeys ?? {}).filter((scope) => Boolean(settings.apiKeys?.[scope]?.trim()));
	return {
		provider: settings.provider,
		model: settings.model,
		baseURL: settings.baseURL,
		geminiExplicitCache: settings.geminiExplicitCache,
		backgroundSettlement: Boolean(settings.backgroundSettlement),
		userName: settings.userName ?? "User",
		userPersona: settings.userPersona ?? "",
		...(settings.temperature !== undefined ? { temperature: settings.temperature } : {}),
		...(settings.topP !== undefined ? { topP: settings.topP } : {}),
		...(settings.maxTokens !== undefined ? { maxTokens: settings.maxTokens } : {}),
		activePresetId: settings.activePresetId ?? "",
		...(settings.language ? { language: settings.language } : {}),
		activeProviderSource,
		hasApiKey: activeCred.keySource !== "none",
		keySource: activeCred.keySource,
		...(activeCred.authType ? { authType: activeCred.authType } : {}),
		...(activeCred.maskedKey ? { maskedKey: activeCred.maskedKey } : {}),
		savedScopes,
		envProviders: {
			gemini: Boolean(process.env.GEMINI_API_KEY?.trim() || process.env.GOOGLE_API_KEY?.trim()),
			deepseek: Boolean(process.env.DEEPSEEK_API_KEY?.trim()),
		},
		piConfig: redactPiLocalConfig(piConfig),
	};
}

async function testProviderConnection(
	saved: ServerSettings,
	submitted: Partial<ServerSettings> & { clearApiKey?: boolean },
	piConfig: PiLocalConfigSnapshot,
): Promise<{ ok: boolean; provider: string; model: string; message: string }> {
	const provider: string =
		typeof submitted.provider === "string" && submitted.provider.trim().length > 0
			? submitted.provider.trim()
			: saved.provider;
	const model =
		submitted.model?.trim() ||
		(provider === saved.provider ? saved.model : "") ||
		defaultModelForProvider(provider, piConfig);

	if (provider === "faux") {
		return {
			ok: true,
			provider,
			model,
			message: `Faux offline demo provider (${model}) is ready.`,
		};
	}

	const piProv = findPiProviderConfig(piConfig, provider);
	const submittedBaseURL =
		submitted.baseURL !== undefined
			? submitted.baseURL.trim() || undefined
			: provider === saved.provider
				? saved.baseURL
				: piProv?.baseUrl;

	if (submittedBaseURL) {
		await validateProviderBaseUrl(submittedBaseURL);
	}

	const isPiOAuth = Boolean(
		!submitted.apiKey?.trim() && !submitted.clearApiKey && piProv?.fromPiLocal && piProv.authType === "oauth",
	);
	if (isPiOAuth) {
		const refreshResult = await ensureFreshPiProviderAuth(piConfig, provider, {
			fetch: createSsrfSafeFetch(),
		});
		if (refreshResult.error && !refreshResult.apiKey) {
			return {
				ok: false,
				provider,
				model,
				message: `${provider} OAuth token refresh failed: ${refreshResult.error}`,
			};
		}
	}

	const cred = resolveProviderCredential(
		saved,
		provider,
		submittedBaseURL,
		{
			apiKey: submitted.apiKey,
			clearApiKey: submitted.clearApiKey,
		},
		piConfig,
		model,
	);
	const apiKey = cred.apiKey;

	if (!apiKey) {
		if (cred.isCustomBaseUrl) {
			return {
				ok: false,
				provider,
				model,
				message: `No API key configured for custom ${provider} endpoint (${cred.normalizedOrigin}). Enter an API key for this endpoint.`,
			};
		}
		const envName =
			provider === "gemini" || provider === "google"
				? "GEMINI_API_KEY"
				: provider === "deepseek"
					? "DEEPSEEK_API_KEY"
					: `${provider.toUpperCase().replace(/[^A-Z0-9]+/g, "_")}_API_KEY`;
		return {
			ok: false,
			provider,
			model,
			message: `No API key configured for ${provider}. Enter an API key, configure local Pi, or set ${envName}.`,
		};
	}

	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), 8000);
	const baseFetch = createSsrfSafeFetch();
	const testFetch =
		isPiOAuth && !cred.isCustomBaseUrl ? createPiOAuthRetryFetch(baseFetch, piConfig, provider) : baseFetch;
	try {
		if (cred.api === "google-gemini-cli") {
			const ccaBase = (cred.effectiveBaseURL || "https://cloudcode-pa.googleapis.com").replace(/\/+$/, "");
			if (cred.effectiveBaseURL) {
				await validateProviderBaseUrl(cred.effectiveBaseURL);
			}
			const url = `${ccaBase}/v1internal:loadCodeAssist`;
			const res = await testFetch(url, {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Authorization: `Bearer ${apiKey}`,
					...(cred.headers ?? {}),
				},
				body: JSON.stringify({
					metadata: {
						ideType: "IDE_UNSPECIFIED",
						platform: "PLATFORM_UNSPECIFIED",
						pluginType: "GEMINI",
					},
				}),
				redirect: "manual",
				signal: controller.signal,
			});
			if (res.ok) {
				const rawText = await res.text();
				try {
					const parsed: unknown = JSON.parse(rawText);
					if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
						return {
							ok: true,
							provider,
							model,
							message: `Connected to Google Cloud Code Assist (${model}).`,
						};
					}
				} catch {
					// Fall through to error
				}
				return {
					ok: false,
					provider,
					model,
					message: `${provider} connection failed: invalid JSON response from Cloud Code Assist`,
				};
			}
			let detail = `HTTP ${res.status}`;
			try {
				const body = (await res.json()) as unknown;
				const extracted = extractProviderErrorDetail(body);
				if (extracted) detail = extracted;
			} catch {
				// Ignore JSON parse errors
			}
			return {
				ok: false,
				provider,
				model,
				message: `${provider} connection failed: ${detail}`,
			};
		}

		if (cred.api === "google-generative-ai" || provider === "gemini" || provider === "google") {
			const geminiBase = (cred.effectiveBaseURL || "https://generativelanguage.googleapis.com").replace(/\/+$/, "");
			if (cred.effectiveBaseURL) {
				await validateProviderBaseUrl(cred.effectiveBaseURL);
			}
			const isOAuth = cred.authType === "oauth";
			const url = isOAuth
				? `${geminiBase}/v1beta/models?pageSize=1`
				: `${geminiBase}/v1beta/models?key=${encodeURIComponent(apiKey)}&pageSize=1`;
			const testHeaders: Record<string, string> = { ...(cred.headers ?? {}) };
			if (isOAuth && !Object.keys(testHeaders).some((k) => k.toLowerCase() === "authorization")) {
				testHeaders.Authorization = `Bearer ${apiKey}`;
			}
			const res = await testFetch(url, {
				method: "GET",
				headers: Object.keys(testHeaders).length > 0 ? testHeaders : undefined,
				redirect: "manual",
				signal: controller.signal,
			});
			if (res.ok) {
				const validation = await validateProviderTestJsonResponse(res, "models");
				if (validation.ok) {
					return {
						ok: true,
						provider,
						model,
						message: `Connected to Google Gemini API (${model}).`,
					};
				}
				return {
					ok: false,
					provider,
					model,
					message: `Gemini connection failed: ${validation.detail}`,
				};
			}
			let detail = `HTTP ${res.status}`;
			try {
				const body = (await res.json()) as unknown;
				const extracted = extractProviderErrorDetail(body);
				if (extracted) detail = extracted;
			} catch {
				// Ignore JSON parse errors
			}
			return {
				ok: false,
				provider,
				model,
				message: `Gemini connection failed: ${detail}`,
			};
		}

		if (cred.api === "anthropic-messages") {
			const rawBase = (cred.effectiveBaseURL || "https://api.anthropic.com").replace(/\/+$/, "");
			if (cred.effectiveBaseURL) {
				await validateProviderBaseUrl(cred.effectiveBaseURL);
			}
			const modelsUrl = rawBase.endsWith("/v1") ? `${rawBase}/models` : `${rawBase}/v1/models`;
			const testHeaders: Record<string, string> = {
				"anthropic-version": "2023-06-01",
				...(cred.headers ?? {}),
			};
			if (
				!Object.keys(testHeaders).some((k) => k.toLowerCase() === "x-api-key" || k.toLowerCase() === "authorization")
			) {
				if (cred.authType === "oauth") {
					testHeaders.Authorization = `Bearer ${apiKey}`;
				} else {
					testHeaders["x-api-key"] = apiKey;
				}
			}
			if (cred.authType === "oauth") {
				const existingBetaKey = Object.keys(testHeaders).find((k) => k.toLowerCase() === "anthropic-beta");
				if (existingBetaKey) {
					if (!testHeaders[existingBetaKey].includes("oauth-2025-04-20")) {
						testHeaders[existingBetaKey] = `${testHeaders[existingBetaKey]},oauth-2025-04-20`;
					}
				} else {
					testHeaders["anthropic-beta"] = "oauth-2025-04-20";
				}
			}
			const res = await testFetch(modelsUrl, {
				method: "GET",
				headers: testHeaders,
				redirect: "manual",
				signal: controller.signal,
			});
			if (res.ok) {
				const validation = await validateProviderTestJsonResponse(res, "data");
				if (validation.ok) {
					return {
						ok: true,
						provider,
						model,
						message: `Connected to ${rawBase} (${model}).`,
					};
				}
				return {
					ok: false,
					provider,
					model,
					message: `${provider} connection failed: ${validation.detail}`,
				};
			}
			let detail = `HTTP ${res.status}`;
			try {
				const body = (await res.json()) as unknown;
				const extracted = extractProviderErrorDetail(body);
				if (extracted) detail = extracted;
			} catch {
				// Ignore JSON parse errors
			}
			return {
				ok: false,
				provider,
				model,
				message: `${provider} connection failed: ${detail}`,
			};
		}

		// deepseek / OpenAI-compatible / openai-codex-responses
		const rawBase = cred.effectiveBaseURL || DEFAULT_DEEPSEEK_BASE_URL;
		if (cred.effectiveBaseURL) {
			await validateProviderBaseUrl(cred.effectiveBaseURL);
		}
		const baseURL = rawBase.replace(/\/+$/, "");
		const openaiTestHeaders: Record<string, string> = {
			Authorization: `Bearer ${apiKey}`,
			...(cred.headers ?? {}),
		};
		if (cred.api === "openai-codex-responses") {
			const accountId = cred.oauthAccountId ?? extractOpenAICodexAccountId(apiKey);
			if (accountId && !Object.keys(openaiTestHeaders).some((k) => k.toLowerCase() === "chatgpt-account-id")) {
				openaiTestHeaders["chatgpt-account-id"] = accountId;
			}
		}
		const res = await testFetch(`${baseURL}/models`, {
			method: "GET",
			headers: openaiTestHeaders,
			redirect: "manual",
			signal: controller.signal,
		});
		if (res.ok) {
			const validation = await validateProviderTestJsonResponse(res, "data");
			if (validation.ok) {
				return {
					ok: true,
					provider,
					model,
					message: `Connected to ${baseURL} (${model}).`,
				};
			}
			return {
				ok: false,
				provider,
				model,
				message: `${provider === "deepseek" ? "DeepSeek" : provider} connection failed: ${validation.detail}`,
			};
		}
		let detail = `HTTP ${res.status}`;
		try {
			const body = (await res.json()) as unknown;
			const extracted = extractProviderErrorDetail(body);
			if (extracted) detail = extracted;
		} catch {
			// Ignore JSON parse errors
		}
		return {
			ok: false,
			provider,
			model,
			message: `${provider === "deepseek" ? "DeepSeek" : provider} connection failed: ${detail}`,
		};
	} catch (error) {
		const err = error as Error;
		const reason = err.name === "AbortError" ? "Request timed out after 8s" : err.message;
		return {
			ok: false,
			provider,
			model,
			message: `Connection test failed: ${reason}`,
		};
	} finally {
		clearTimeout(timer);
	}
}

const JSON_CONTENT_TYPE_RE = /^application\/(?:[\w.+-]+\+)?json\b/i;

function extractProviderErrorDetail(parsed: unknown): string | undefined {
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
	const errField = (parsed as Record<string, unknown>).error;
	if (errField === undefined || errField === null || errField === false) return undefined;
	if (typeof errField === "string") {
		return errField.trim() || "API returned error payload";
	}
	if (typeof errField === "object") {
		const msg = (errField as Record<string, unknown>).message;
		if (typeof msg === "string" && msg.trim().length > 0) return msg.trim();
	}
	return "API returned error payload";
}

export async function validateProviderTestJsonResponse(
	res: Response,
	requiredArrayField: "models" | "data",
): Promise<{ ok: true } | { ok: false; detail: string }> {
	const contentType = (res.headers.get("content-type") ?? "").trim();
	if (!JSON_CONTENT_TYPE_RE.test(contentType)) {
		return {
			ok: false,
			detail: `unexpected Content-Type "${contentType || "missing"}" (expected application/json)`,
		};
	}

	const rawBody = await res.text();
	if (rawBody.trim().length === 0) {
		return { ok: false, detail: "empty response body" };
	}

	let parsed: unknown;
	try {
		parsed = JSON.parse(rawBody);
	} catch {
		return { ok: false, detail: "invalid JSON response body" };
	}

	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
		return { ok: false, detail: "unexpected JSON response shape (expected object)" };
	}

	const embeddedError = extractProviderErrorDetail(parsed);
	if (embeddedError) {
		return { ok: false, detail: embeddedError };
	}

	const record = parsed as Record<string, unknown>;
	if (!Array.isArray(record[requiredArrayField])) {
		return {
			ok: false,
			detail: `unexpected JSON response shape (missing "${requiredArrayField}" array)`,
		};
	}

	return { ok: true };
}

/**
 * Creates a lightweight, zero-Express Node 22 HTTP + SSE server for `pi-sillytavern`.
 */
export function createServer(options: CreateServerOptions = {}): PiSillyTavernServer {
	const bootStart = performance.now();
	const startedAt = Date.now();
	const port = options.port ?? 8080;
	const host = options.host ?? "127.0.0.1";
	const webDir = options.webDir ? resolve(options.webDir) : resolveDefaultWebDir();

	const store = new FileDataStore(options.dataDir ?? "./data");
	const orchestrator = new ChatOrchestrator({
		store,
		aiClient: options.aiClient,
		fauxProvider: options.fauxProvider,
		userName: options.userName,
		piAgentDir: options.piAgentDir,
	});

	let initialized = false;
	const ensureInit = async () => {
		if (!initialized) {
			await store.init();
			initialized = true;
		}
	};

	const handleRequest = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
		await ensureInit();
		const method = (req.method ?? "GET").toUpperCase();
		const parsedUrl = new URL(req.url ?? "/", "http://localhost");
		const pathname = parsedUrl.pathname;

		const allowedHostnames = buildAllowedApiHostnames(host);
		const securityViolation = validateApiRequest(req, pathname, allowedHostnames);
		if (securityViolation) {
			sendError(res, securityViolation.status, securityViolation.message);
			return;
		}

		// ---- Health ----
		if (method === "GET" && pathname === "/api/health") {
			sendJson(res, 200, {
				status: "ok",
				name: "@pi-sillytavern/server",
				version: "0.1.0",
				startedAt,
				startupMs: Math.round((performance.now() - bootStart) * 100) / 100,
				uptimeSeconds: Math.round((Date.now() - startedAt) / 1000),
				packages: [
					"@pi-sillytavern/core",
					"@pi-sillytavern/prompt-engine",
					"@pi-sillytavern/ai-bridge",
					"@pi-sillytavern/risu-compat",
					"@pi-sillytavern/plugin-compat",
				],
				extensions: BUILT_IN_EXTENSIONS,
			});
			return;
		}

		// ---- Built-in Extensions ----
		if (method === "GET" && pathname === "/api/extensions") {
			sendJson(res, 200, { extensions: BUILT_IN_EXTENSIONS });
			return;
		}

		// ---- Local Pi Config ----
		if (pathname === "/api/pi-config" && method === "GET") {
			sendJson(res, 200, { piConfig: redactPiLocalConfig(orchestrator.getPiConfig()) });
			return;
		}
		if (pathname === "/api/pi-config/reload" && method === "POST") {
			const piConfig = await orchestrator.reloadPiConfigWithRefresh();
			const { settings, activeProviderSource } = await orchestrator.getEffectiveSettings();
			sendJson(res, 200, {
				piConfig: redactPiLocalConfig(piConfig),
				settings: serializeSettings(settings, activeProviderSource, piConfig),
			});
			return;
		}

		// ---- Settings ----
		if (pathname === "/api/settings") {
			if (method === "GET") {
				const piConfig = orchestrator.getPiConfig();
				const { settings, activeProviderSource } = await orchestrator.getEffectiveSettings();
				sendJson(res, 200, serializeSettings(settings, activeProviderSource, piConfig));
				return;
			}
			if (method === "POST" || method === "PUT") {
				const body = await readJsonBody<Partial<ServerSettings> & { clearApiKey?: boolean; clearKeyOnly?: boolean }>(
					req,
				);
				if (typeof body.baseURL === "string" && body.baseURL.trim().length > 0) {
					await validateProviderBaseUrl(body.baseURL);
				}
				const piConfig = orchestrator.getPiConfig();
				const updated = await store.saveSettings(body, piConfig);
				if (body.apiKeys !== undefined) {
					orchestrator.invalidateProviderCache();
				} else if (body.clearApiKey || body.apiKey !== undefined || body.baseURL !== undefined) {
					if (body.provider && body.provider !== updated.provider) {
						orchestrator.invalidateProviderCache(body.provider);
					}
					orchestrator.invalidateProviderCache(updated.provider);
				}
				const { settings: effective, activeProviderSource } = await orchestrator.getEffectiveSettings();
				sendJson(res, 200, serializeSettings(effective, activeProviderSource, piConfig));
				return;
			}
		}
		if (pathname === "/api/settings/test" && method === "POST") {
			const piConfig = orchestrator.getPiConfig();
			const { settings: saved } = await orchestrator.getEffectiveSettings();
			const body = await readJsonBody<Partial<ServerSettings> & { clearApiKey?: boolean }>(req);
			const result = await testProviderConnection(saved, body, piConfig);
			sendJson(res, 200, result);
			return;
		}

		// ---- Characters ----
		const deleteCharacterAndOrphanedChats = async (id: string) => {
			const deleted = await store.deleteCharacter(id);
			const deletedChatIds: string[] = [];
			const deletedLorebookIds: string[] = [];
			if (deleted) {
				const [chats, remainingCharacters, storedLorebooks] = await Promise.all([
					store.listChats(),
					store.listCharacters(),
					store.listLorebooks(),
				]);
				for (const chat of chats) {
					if (chat.characterId === id) {
						orchestrator.disposeChat(chat.id);
						await store.deleteChat(chat.id);
						deletedChatIds.push(chat.id);
					}
				}
				// Clean up or unbind exclusive character-bound lorebooks owned by this deleted character
				for (const book of storedLorebooks) {
					if (book.boundCharacterId !== id) continue;
					const referencedElsewhere = remainingCharacters.some((char) => {
						if (char.characterBook?.id === book.id) return true;
						const bindings = getCharacterWorldbookBindings(char);
						const refs = [bindings.primary, ...bindings.additional].filter((r): r is string => Boolean(r));
						return refs.some((ref) => ref === book.id || ref.toLowerCase() === book.name.trim().toLowerCase());
					});
					if (!referencedElsewhere) {
						if (await store.deleteLorebook(book.id)) {
							deletedLorebookIds.push(book.id);
						}
					} else {
						await store.updateLorebook(book.id, { boundCharacterId: undefined });
					}
				}
			}
			return { deleted, id, deletedChatIds, deletedLorebookIds };
		};

		const attachAvatarUrl = async (char: CharacterCard) => {
			const assetPaths = await store.listAssets(char.id);
			const avatarPath = assetPaths.find((p) => /\.(png|jpe?g|webp|gif)$/i.test(p));
			return {
				...char,
				...(avatarPath
					? {
							avatarUrl: `/api/assets/${encodeURIComponent(char.id)}/${avatarPath.split("/").map(encodeURIComponent).join("/")}`,
						}
					: {}),
				assetPaths,
			};
		};

		if (pathname === "/api/characters") {
			if (method === "GET") {
				const characters = await store.listCharacters();
				const enriched = await Promise.all(characters.map((c) => attachAvatarUrl(c)));
				sendJson(res, 200, { characters: enriched });
				return;
			}
			if (method === "POST") {
				const body = await readJsonBody<CharacterCard>(req);
				const saved = await store.saveCharacter(body);
				sendJson(res, 201, { character: await attachAvatarUrl(saved) });
				return;
			}
			if (method === "DELETE") {
				const id = parsedUrl.searchParams.get("id");
				if (!id) {
					sendError(res, 400, "Missing id query parameter");
					return;
				}
				const result = await deleteCharacterAndOrphanedChats(id);
				sendJson(res, result.deleted ? 200 : 404, result);
				return;
			}
		}
		if (pathname.startsWith("/api/characters/")) {
			const rest = pathname.slice("/api/characters/".length);
			const parts = rest.split("/").filter(Boolean);
			const id = decodeURIComponent(parts[0] ?? "");
			const sub = parts[1];
			if (sub === "assets" && method === "GET") {
				const character = await store.getCharacter(id);
				if (!character) {
					sendError(res, 404, `Character "${id}" not found`);
					return;
				}
				const assetPaths = await store.listAssets(id);
				sendJson(res, 200, {
					characterId: id,
					assets: assetPaths.map((assetPath) => ({
						path: assetPath,
						url: `/api/assets/${encodeURIComponent(id)}/${assetPath.split("/").map(encodeURIComponent).join("/")}`,
					})),
				});
				return;
			}
			if (!sub && method === "GET") {
				const character = await store.getCharacter(id);
				if (!character) {
					sendError(res, 404, `Character "${id}" not found`);
					return;
				}
				sendJson(res, 200, { character: await attachAvatarUrl(character) });
				return;
			}
			if (!sub && (method === "PUT" || method === "PATCH")) {
				const body = await readJsonBody<Partial<CharacterCard>>(req);
				const existing = await store.getCharacter(id);
				if (!existing) {
					sendError(res, 404, `Character "${id}" not found`);
					return;
				}
				let nextExtensions: Record<string, unknown> | undefined;
				let nextCharacterBook: Lorebook | undefined | null = null;
				if (body.extensions && typeof body.extensions === "object" && !Array.isArray(body.extensions)) {
					const incomingExt = body.extensions as Record<string, unknown>;
					nextExtensions = {
						...(existing.extensions ?? {}),
						...incomingExt,
					};
					if (Object.hasOwn(incomingExt, "extraWorldbooks")) {
						const rawExtras = incomingExt.extraWorldbooks;
						nextExtensions.extraWorldbooks = Array.isArray(rawExtras)
							? rawExtras.filter((v): v is string => typeof v === "string" && v.trim().length > 0)
							: [];
						for (const legacyKey of ["extra_worldbooks", "charLore", "worldbooks"] as const) {
							if (!Object.hasOwn(incomingExt, legacyKey) || incomingExt[legacyKey] == null) {
								delete nextExtensions[legacyKey];
							}
						}
					}
					if (Object.hasOwn(incomingExt, "world")) {
						const rawWorld = incomingExt.world;
						const worldRef = typeof rawWorld === "string" ? rawWorld.trim() : "";
						nextExtensions.world = worldRef;
						if (worldRef) {
							const allBooks = await store.listLorebooks();
							const matched = findLorebookByRef(worldRef, allBooks);
							nextCharacterBook = matched;
						} else {
							nextCharacterBook = undefined;
						}
					}
				}
				const updated = await store.updateCharacter(id, {
					...(typeof body.name === "string" && body.name.trim() ? { name: body.name.trim() } : {}),
					...(typeof body.nickname === "string" ? { nickname: body.nickname } : {}),
					...(typeof body.description === "string" ? { description: body.description } : {}),
					...(typeof body.personality === "string" ? { personality: body.personality } : {}),
					...(typeof body.scenario === "string" ? { scenario: body.scenario } : {}),
					...(typeof body.firstMes === "string" ? { firstMes: body.firstMes } : {}),
					...(typeof body.mesExample === "string" ? { mesExample: body.mesExample } : {}),
					...(typeof body.creatorNotes === "string" ? { creatorNotes: body.creatorNotes } : {}),
					...(typeof body.systemPrompt === "string" ? { systemPrompt: body.systemPrompt } : {}),
					...(typeof body.postHistoryInstructions === "string"
						? { postHistoryInstructions: body.postHistoryInstructions }
						: {}),
					...(Array.isArray(body.alternateGreetings)
						? { alternateGreetings: body.alternateGreetings.filter((g): g is string => typeof g === "string") }
						: {}),
					...(Array.isArray(body.tags) ? { tags: body.tags.filter((t): t is string => typeof t === "string") } : {}),
					...(nextExtensions !== undefined ? { extensions: nextExtensions } : {}),
					...(nextCharacterBook !== null ? { characterBook: nextCharacterBook } : {}),
				});
				if (!updated) {
					sendError(res, 404, `Character "${id}" not found`);
					return;
				}
				// Clear boundCharacterId on any lorebook previously owned by this character that is no longer referenced
				if (
					body.extensions &&
					typeof body.extensions === "object" &&
					!Array.isArray(body.extensions) &&
					(Object.hasOwn(body.extensions, "world") || Object.hasOwn(body.extensions, "extraWorldbooks"))
				) {
					const allBooks = await store.listLorebooks();
					const updatedBindings = getCharacterWorldbookBindings(updated);
					const newPrimaryId = updatedBindings.primary
						? findLorebookByRef(updatedBindings.primary, allBooks)?.id
						: undefined;
					const newAuxIds = new Set<string>();
					for (const ref of updatedBindings.additional) {
						const matched = findLorebookByRef(ref, allBooks);
						if (matched) newAuxIds.add(matched.id);
					}
					for (const book of allBooks) {
						if (book.boundCharacterId === id && book.id !== newPrimaryId && !newAuxIds.has(book.id)) {
							await store.updateLorebook(book.id, { boundCharacterId: undefined });
						}
					}
				}
				sendJson(res, 200, { character: await attachAvatarUrl(updated) });
				return;
			}
			if (!sub && method === "DELETE") {
				const result = await deleteCharacterAndOrphanedChats(id);
				sendJson(res, result.deleted ? 200 : 404, result);
				return;
			}
		}

		// ---- Presets ----
		if (pathname === "/api/presets") {
			if (method === "GET") {
				const presets = await store.listPresets();
				sendJson(res, 200, { presets, builtInPresets: getBuiltInPresets() });
				return;
			}
			if (method === "POST") {
				const body = await readJsonBody<Preset>(req);
				const candidateId = sanitizeId(body.id || body.name || "preset", "preset");
				if (
					(typeof body.id === "string" && isReservedBuiltInPresetId(body.id)) ||
					isReservedBuiltInPresetId(candidateId)
				) {
					sendError(res, 403, `Preset ID "${body.id || candidateId}" is reserved for built-in presets`);
					return;
				}
				const saved = await store.savePreset(body);
				sendJson(res, 201, { preset: saved });
				return;
			}
			if (method === "DELETE") {
				const id = parsedUrl.searchParams.get("id");
				if (!id) {
					sendError(res, 400, "Missing id query parameter");
					return;
				}
				if (isBuiltInPresetId(id)) {
					sendError(res, 403, `Built-in preset "${id}" cannot be deleted`);
					return;
				}
				const deleted = await store.deletePreset(id);
				sendJson(res, deleted ? 200 : 404, { deleted, id });
				return;
			}
		}
		if (pathname.startsWith("/api/presets/")) {
			const id = decodeURIComponent(pathname.slice("/api/presets/".length));
			if (method === "GET") {
				const preset = (await store.getPreset(id)) ?? getBuiltInPreset(id);
				if (!preset) {
					sendError(res, 404, `Preset "${id}" not found`);
					return;
				}
				sendJson(res, 200, { preset });
				return;
			}
			if (method === "DELETE") {
				if (isBuiltInPresetId(id)) {
					sendError(res, 403, `Built-in preset "${id}" cannot be deleted`);
					return;
				}
				const deleted = await store.deletePreset(id);
				sendJson(res, deleted ? 200 : 404, { deleted, id });
				return;
			}
		}

		// ---- Lorebooks ----
		const serializeLorebook = (b: Lorebook) => ({
			...b,
			enabled: b.enabled !== false,
			scope: (b.scope ?? "global") as LorebookScope,
			entryCount: b.entries.length,
		});

		const normalizeLorebookEntriesInput = (rawEntries: unknown): Lorebook["entries"] | undefined => {
			if (!Array.isArray(rawEntries)) return undefined;
			return rawEntries.map((raw, idx) => {
				const entry = (raw ?? {}) as Partial<Lorebook["entries"][number]>;
				const validSelectiveLogic =
					entry.selectiveLogic === "AND_ANY" ||
					entry.selectiveLogic === "AND_ALL" ||
					entry.selectiveLogic === "NOT_ALL" ||
					entry.selectiveLogic === "NOT_ANY"
						? entry.selectiveLogic
						: undefined;
				const validExtensions =
					entry.extensions && typeof entry.extensions === "object" && !Array.isArray(entry.extensions)
						? (entry.extensions as Record<string, unknown>)
						: undefined;
				return {
					uid: typeof entry.uid === "string" && entry.uid.trim() ? entry.uid.trim() : `entry-${idx + 1}`,
					keys: Array.isArray(entry.keys) ? entry.keys.map((k) => String(k).trim()).filter(Boolean) : [],
					secondaryKeys: Array.isArray(entry.secondaryKeys)
						? entry.secondaryKeys.map((k) => String(k).trim()).filter(Boolean)
						: [],
					comment: typeof entry.comment === "string" ? entry.comment : "",
					content: typeof entry.content === "string" ? entry.content : "",
					constant: Boolean(entry.constant),
					selective: Boolean(entry.selective),
					...(validSelectiveLogic ? { selectiveLogic: validSelectiveLogic } : {}),
					insertionOrder:
						typeof entry.insertionOrder === "number" && Number.isFinite(entry.insertionOrder)
							? entry.insertionOrder
							: 100,
					enabled: entry.enabled !== false,
					...(entry.position ? { position: entry.position } : {}),
					...(typeof entry.depth === "number" && Number.isFinite(entry.depth) ? { depth: entry.depth } : {}),
					...(entry.role ? { role: entry.role } : {}),
					...(typeof entry.caseSensitive === "boolean" ? { caseSensitive: entry.caseSensitive } : {}),
					...(typeof entry.matchWholeWords === "boolean" ? { matchWholeWords: entry.matchWholeWords } : {}),
					...(typeof entry.useRegex === "boolean" ? { useRegex: entry.useRegex } : {}),
					...(typeof entry.probability === "number" && Number.isFinite(entry.probability)
						? { probability: entry.probability }
						: {}),
					...(validExtensions ? { extensions: validExtensions } : {}),
				};
			});
		};

		const linkCharacterToLorebook = async (characterId: string, book: Lorebook): Promise<void> => {
			const targetChar = await store.getCharacter(characterId);
			if (!targetChar) return;
			const ext: Record<string, unknown> =
				targetChar.extensions && typeof targetChar.extensions === "object" && !Array.isArray(targetChar.extensions)
					? { ...targetChar.extensions }
					: {};
			const currentWorld = typeof ext.world === "string" ? ext.world.trim() : "";
			const isAlreadyPrimary =
				currentWorld === book.id ||
				(currentWorld !== "" && currentWorld.toLowerCase() === book.name.trim().toLowerCase());
			if (isAlreadyPrimary) {
				await store.updateCharacter(targetChar.id, { characterBook: book });
				return;
			}
			if (!currentWorld && !targetChar.characterBook) {
				ext.world = book.id;
				await store.updateCharacter(targetChar.id, {
					extensions: ext,
					characterBook: book,
				});
				return;
			}
			const existingExtras = Array.isArray(ext.extraWorldbooks)
				? (ext.extraWorldbooks as unknown[]).filter((v): v is string => typeof v === "string" && v.trim().length > 0)
				: [];
			const alreadyInExtras = existingExtras.some(
				(ref) => ref.trim() === book.id || ref.trim().toLowerCase() === book.name.trim().toLowerCase(),
			);
			if (!alreadyInExtras) {
				ext.extraWorldbooks = [...existingExtras, book.id];
				await store.updateCharacter(targetChar.id, { extensions: ext });
			}
		};

		if (pathname === "/api/lorebooks") {
			if (method === "GET") {
				const lorebooks = await store.listLorebooks();
				sendJson(res, 200, {
					lorebooks: lorebooks.map(serializeLorebook),
				});
				return;
			}
			if (method === "POST") {
				const body = await readJsonBody<Partial<Lorebook>>(req);
				const name = typeof body.name === "string" && body.name.trim() ? body.name.trim() : "New Lorebook";
				const scope: LorebookScope = body.scope === "character" ? "character" : "global";
				const preferredId = typeof body.id === "string" && body.id.trim() ? body.id.trim() : name;
				const uniqueId = await store.allocateUniqueLorebookId(preferredId);
				const boundCharacterId =
					scope === "character" && typeof body.boundCharacterId === "string" && body.boundCharacterId.trim()
						? body.boundCharacterId.trim()
						: undefined;
				const saved = await store.saveLorebook({
					id: uniqueId,
					name,
					...(typeof body.description === "string" ? { description: body.description } : {}),
					enabled: body.enabled !== false,
					scope,
					...(boundCharacterId ? { boundCharacterId } : {}),
					entries: normalizeLorebookEntriesInput(body.entries) ?? [],
				});
				if (scope === "character" && boundCharacterId) {
					await linkCharacterToLorebook(boundCharacterId, saved);
				}
				sendJson(res, 201, { lorebook: serializeLorebook(saved) });
				return;
			}
			if (method === "DELETE") {
				const id = parsedUrl.searchParams.get("id");
				if (!id) {
					sendError(res, 400, "Missing id query parameter");
					return;
				}
				const deleted = await store.deleteLorebook(id);
				sendJson(res, deleted ? 200 : 404, { deleted, id });
				return;
			}
		}
		if (pathname.startsWith("/api/lorebooks/")) {
			const id = decodeURIComponent(pathname.slice("/api/lorebooks/".length));
			if (method === "GET") {
				const lorebook = await store.getLorebook(id);
				if (!lorebook) {
					sendError(res, 404, `Lorebook "${id}" not found`);
					return;
				}
				sendJson(res, 200, { lorebook: serializeLorebook(lorebook) });
				return;
			}
			if (method === "PATCH" || method === "PUT") {
				const existing = await store.getLorebook(id);
				if (!existing) {
					sendError(res, 404, `Lorebook "${id}" not found`);
					return;
				}
				const prevName = existing.name;
				const prevScope: LorebookScope = existing.scope ?? "global";
				const prevBoundCharId = existing.boundCharacterId;

				const body = await readJsonBody<{
					enabled?: boolean;
					name?: string;
					description?: string;
					scope?: LorebookScope;
					boundCharacterId?: string | null;
					entries?: Lorebook["entries"];
				}>(req);
				const normalizedEntries = normalizeLorebookEntriesInput(body.entries);
				const scopePatch: { scope?: LorebookScope } =
					body.scope === "global" || body.scope === "character" ? { scope: body.scope } : {};
				const boundPatch: { boundCharacterId?: string } = {};
				if (body.boundCharacterId === null || body.boundCharacterId === "") {
					boundPatch.boundCharacterId = undefined;
				} else if (typeof body.boundCharacterId === "string" && body.boundCharacterId.trim()) {
					boundPatch.boundCharacterId = body.boundCharacterId.trim();
				} else if (body.scope === "global") {
					boundPatch.boundCharacterId = undefined;
				}
				const updated = await store.updateLorebook(id, {
					...(typeof body.enabled === "boolean" ? { enabled: body.enabled } : {}),
					...(typeof body.name === "string" && body.name.trim() ? { name: body.name.trim() } : {}),
					...(typeof body.description === "string" ? { description: body.description } : {}),
					...scopePatch,
					...(Object.hasOwn(boundPatch, "boundCharacterId") ? boundPatch : {}),
					...(normalizedEntries !== undefined ? { entries: normalizedEntries } : {}),
				});
				if (!updated) {
					sendError(res, 404, `Lorebook "${id}" not found`);
					return;
				}

				// Synchronize character bindings, renames, ownership changes, and characterBook snapshots
				const nextScope: LorebookScope = updated.scope ?? "global";
				const nextBoundCharId = updated.boundCharacterId;
				const prevNameLower = prevName.trim().toLowerCase();
				const nextNameLower = updated.name.trim().toLowerCase();
				const renamed = prevNameLower !== nextNameLower;
				const ownerUnbound =
					prevBoundCharId !== undefined && (nextScope !== "character" || nextBoundCharId !== prevBoundCharId);
				const auxKeys = ["extraWorldbooks", "extra_worldbooks", "charLore", "worldbooks"] as const;

				const matchesRef = (rawRef: unknown, matchPrevName: boolean): boolean => {
					const str =
						typeof rawRef === "string"
							? rawRef.trim()
							: rawRef && typeof rawRef === "object" && typeof (rawRef as Record<string, unknown>).name === "string"
								? ((rawRef as Record<string, unknown>).name as string).trim()
								: "";
					if (!str) return false;
					if (str === updated.id) return true;
					const lower = str.toLowerCase();
					if (lower === nextNameLower) return true;
					if (matchPrevName && lower === prevNameLower) return true;
					return false;
				};

				const characters = await store.listCharacters();
				for (const char of characters) {
					const ext: Record<string, unknown> =
						char.extensions && typeof char.extensions === "object" && !Array.isArray(char.extensions)
							? { ...char.extensions }
							: {};
					let extChanged = false;
					let hasCharBookPatch = false;
					let nextCharBook: Lorebook | undefined;

					// 1. Migrate name-based bindings to stable lorebook ID when renamed
					if (renamed) {
						if (typeof ext.world === "string" && ext.world.trim().toLowerCase() === prevNameLower) {
							ext.world = updated.id;
							extChanged = true;
						}
						for (const key of auxKeys) {
							const arr = ext[key];
							if (!Array.isArray(arr)) continue;
							let arrChanged = false;
							const migrated = arr.map((item) => {
								if (typeof item === "string" && item.trim().toLowerCase() === prevNameLower) {
									arrChanged = true;
									return updated.id;
								}
								if (
									item &&
									typeof item === "object" &&
									!Array.isArray(item) &&
									typeof (item as Record<string, unknown>).name === "string" &&
									((item as Record<string, unknown>).name as string).trim().toLowerCase() === prevNameLower
								) {
									arrChanged = true;
									return updated.id;
								}
								return item;
							});
							if (arrChanged) {
								ext[key] = migrated;
								extChanged = true;
							}
						}
					}

					// 2. Clean up previous owner references if ownership was removed or reassigned
					if (ownerUnbound && char.id === prevBoundCharId) {
						if (
							(typeof ext.world === "string" && matchesRef(ext.world, true)) ||
							char.characterBook?.id === updated.id
						) {
							ext.world = "";
							extChanged = true;
							nextCharBook = undefined;
							hasCharBookPatch = true;
						}
						if (prevScope === "character") {
							for (const key of auxKeys) {
								const arr = ext[key];
								if (!Array.isArray(arr)) continue;
								const filtered = arr.filter((item) => !matchesRef(item, true));
								if (filtered.length !== arr.length) {
									ext[key] = filtered;
									extChanged = true;
								}
							}
						}
					}

					// 3. Link new owner if scope === "character" and boundCharacterId matches this character
					if (nextScope === "character" && nextBoundCharId === char.id) {
						const currentWorld = typeof ext.world === "string" ? ext.world.trim() : "";
						const isPrimary = currentWorld !== "" && matchesRef(currentWorld, false);
						if (!currentWorld && (!char.characterBook || (hasCharBookPatch && nextCharBook === undefined))) {
							ext.world = updated.id;
							extChanged = true;
							nextCharBook = updated;
							hasCharBookPatch = true;
						} else if (!isPrimary) {
							const existingExtras = Array.isArray(ext.extraWorldbooks)
								? (ext.extraWorldbooks as unknown[]).filter(
										(v): v is string => typeof v === "string" && v.trim().length > 0,
									)
								: [];
							if (!existingExtras.some((ref) => matchesRef(ref, false))) {
								ext.extraWorldbooks = [...existingExtras, updated.id];
								extChanged = true;
							}
						}
					}

					// 4. Keep primary characterBook snapshot in sync
					if (!hasCharBookPatch) {
						const worldRef = typeof ext.world === "string" ? ext.world.trim() : "";
						if (
							char.characterBook?.id === updated.id ||
							worldRef === updated.id ||
							(worldRef && worldRef.toLowerCase() === nextNameLower)
						) {
							nextCharBook = updated;
							hasCharBookPatch = true;
						}
					}

					if (extChanged || hasCharBookPatch) {
						await store.updateCharacter(char.id, {
							...(extChanged ? { extensions: ext } : {}),
							...(hasCharBookPatch ? { characterBook: nextCharBook } : {}),
						});
					}
				}
				sendJson(res, 200, {
					lorebook: serializeLorebook(updated),
				});
				return;
			}
			if (method === "DELETE") {
				const deleted = await store.deleteLorebook(id);
				sendJson(res, deleted ? 200 : 404, { deleted, id });
				return;
			}
		}

		// ---- Modules ----
		if (pathname === "/api/modules") {
			if (method === "GET") {
				const modules = await store.listModules();
				sendJson(res, 200, {
					modules: modules.map((m) => ({
						...m,
						enabled: m.enabled !== false,
						scope: m.scope ?? "global",
						characterIds: m.characterIds ?? [],
						chatIds: m.chatIds ?? [],
						regexCount: m.regexScripts?.length ?? 0,
						triggerCount: m.triggerScripts?.length ?? 0,
					})),
				});
				return;
			}
		}
		if (pathname.startsWith("/api/modules/")) {
			const id = decodeURIComponent(pathname.slice("/api/modules/".length));
			if (method === "GET") {
				const mod = await store.getModule(id);
				if (!mod) {
					sendError(res, 404, `Module "${id}" not found`);
					return;
				}
				sendJson(res, 200, {
					module: {
						...mod,
						enabled: mod.enabled !== false,
						scope: mod.scope ?? "global",
						characterIds: mod.characterIds ?? [],
						chatIds: mod.chatIds ?? [],
						regexCount: mod.regexScripts?.length ?? 0,
						triggerCount: mod.triggerScripts?.length ?? 0,
					},
				});
				return;
			}
			if (method === "PATCH") {
				const body = await readJsonBody<{
					enabled?: boolean;
					name?: string;
					description?: string;
					scope?: ModuleScope;
					characterIds?: string[];
					chatIds?: string[];
				}>(req);
				const validScope =
					body.scope === "global" || body.scope === "character" || body.scope === "chat" ? body.scope : undefined;
				const updated = await store.updateModule(id, {
					...(typeof body.enabled === "boolean" ? { enabled: body.enabled } : {}),
					...(typeof body.name === "string" ? { name: body.name } : {}),
					...(typeof body.description === "string" ? { description: body.description } : {}),
					...(validScope ? { scope: validScope } : {}),
					...(Array.isArray(body.characterIds)
						? { characterIds: body.characterIds.filter((s): s is string => typeof s === "string") }
						: {}),
					...(Array.isArray(body.chatIds)
						? { chatIds: body.chatIds.filter((s): s is string => typeof s === "string") }
						: {}),
				});
				if (!updated) {
					sendError(res, 404, `Module "${id}" not found`);
					return;
				}
				sendJson(res, 200, {
					module: {
						...updated,
						enabled: updated.enabled !== false,
						scope: updated.scope ?? "global",
						characterIds: updated.characterIds ?? [],
						chatIds: updated.chatIds ?? [],
						regexCount: updated.regexScripts?.length ?? 0,
						triggerCount: updated.triggerScripts?.length ?? 0,
					},
				});
				return;
			}
			if (method === "DELETE") {
				const deleted = await store.deleteModule(id);
				sendJson(res, deleted ? 200 : 404, { deleted, id });
				return;
			}
		}

		// ---- Regex Scripts ----
		if (pathname === "/api/regex-scripts") {
			if (method === "GET") {
				const charId = parsedUrl.searchParams.get("characterId")?.trim() || "";
				const scripts = charId
					? await store.listRegexScriptsForCharacter(charId)
					: await store.listRegexScripts("global");
				sendJson(res, 200, { scripts });
				return;
			}
			if (method === "POST") {
				const body = await readJsonBody<{
					ownerId?: string;
					scope?: string;
					characterId?: string;
					scriptName?: string;
					findRegex?: string;
					replaceString?: string;
					trimStrings?: string[];
					placement?: string[];
					disabled?: boolean;
					markdownOnly?: boolean;
					promptOnly?: boolean;
					runOnEdit?: boolean;
					substituteRegex?: number;
					minDepth?: number;
					maxDepth?: number;
				}>(req);
				const resolveOwner = (rawOwner?: string, rawScope?: string, rawCharId?: string): string => {
					if (rawOwner?.trim()) return rawOwner.trim();
					const s = rawScope?.trim() ?? "";
					if (!s || s === "global") return "global";
					if (s.startsWith("character:")) return s.slice("character:".length).trim() || "global";
					if (s === "character" && rawCharId?.trim()) return rawCharId.trim();
					return "global";
				};
				const ownerId = resolveOwner(body.ownerId, body.scope, body.characterId);
				const existing = await store.listRegexScripts(ownerId);
				const created = {
					id: `regex-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
					scriptName: body.scriptName?.trim() || "New Regex Script",
					findRegex: typeof body.findRegex === "string" ? body.findRegex : "",
					replaceString: typeof body.replaceString === "string" ? body.replaceString : "",
					trimStrings: Array.isArray(body.trimStrings)
						? body.trimStrings.filter((s): s is string => typeof s === "string")
						: [],
					placement:
						Array.isArray(body.placement) && body.placement.length > 0
							? (body.placement as Array<
									| "md_display"
									| "user_input"
									| "ai_output"
									| "slash_command"
									| "world_info"
									| "reasoning"
									| "prompt"
									| "translation"
								>)
							: (["ai_output"] as const),
					disabled: Boolean(body.disabled),
					markdownOnly: body.markdownOnly ?? true,
					promptOnly: Boolean(body.promptOnly),
					runOnEdit: body.runOnEdit ?? true,
					substituteRegex: typeof body.substituteRegex === "number" ? body.substituteRegex : 0,
					...(typeof body.minDepth === "number" ? { minDepth: body.minDepth } : {}),
					...(typeof body.maxDepth === "number" ? { maxDepth: body.maxDepth } : {}),
					scope: ownerId === "global" ? ("global" as const) : (`character:${ownerId}` as const),
				};
				await store.saveRegexScripts(ownerId, [...existing, { ...created, placement: [...created.placement] }]);
				sendJson(res, 201, { script: created });
				return;
			}
		}
		if (pathname.startsWith("/api/regex-scripts/")) {
			const parts = pathname
				.slice("/api/regex-scripts/".length)
				.split("/")
				.map((p) => decodeURIComponent(p));
			if (parts.length === 2 && parts[0] && parts[1]) {
				const [rawScope, scriptId] = parts;
				const queryCharId = parsedUrl.searchParams.get("characterId")?.trim() || "";
				const ownerId =
					rawScope === "character" && queryCharId
						? queryCharId
						: rawScope.startsWith("character:")
							? rawScope.slice("character:".length)
							: rawScope.startsWith("module:")
								? rawScope.slice("module:".length)
								: rawScope;
				const existing = await store.listRegexScripts(ownerId);
				const idx = existing.findIndex((s) => s.id === scriptId);
				if (idx === -1) {
					sendError(res, 404, `Regex script "${scriptId}" not found in scope "${ownerId}"`);
					return;
				}
				if (method === "PATCH") {
					const body = await readJsonBody<{
						disabled?: boolean;
						scriptName?: string;
						findRegex?: string;
						replaceString?: string;
						placement?: Array<
							| "md_display"
							| "user_input"
							| "ai_output"
							| "slash_command"
							| "world_info"
							| "reasoning"
							| "prompt"
							| "translation"
						>;
						markdownOnly?: boolean;
						promptOnly?: boolean;
						runOnEdit?: boolean;
						substituteRegex?: number;
						minDepth?: number | null;
						maxDepth?: number | null;
					}>(req);
					const next = {
						...existing[idx],
						...(typeof body.disabled === "boolean" ? { disabled: body.disabled } : {}),
						...(typeof body.scriptName === "string" ? { scriptName: body.scriptName } : {}),
						...(typeof body.findRegex === "string" ? { findRegex: body.findRegex } : {}),
						...(typeof body.replaceString === "string" ? { replaceString: body.replaceString } : {}),
						...(Array.isArray(body.placement) && body.placement.length > 0 ? { placement: body.placement } : {}),
						...(typeof body.markdownOnly === "boolean" ? { markdownOnly: body.markdownOnly } : {}),
						...(typeof body.promptOnly === "boolean" ? { promptOnly: body.promptOnly } : {}),
						...(typeof body.runOnEdit === "boolean" ? { runOnEdit: body.runOnEdit } : {}),
						...(typeof body.substituteRegex === "number" ? { substituteRegex: body.substituteRegex } : {}),
					};
					if (body.minDepth === null) delete next.minDepth;
					else if (typeof body.minDepth === "number") next.minDepth = body.minDepth;
					if (body.maxDepth === null) delete next.maxDepth;
					else if (typeof body.maxDepth === "number") next.maxDepth = body.maxDepth;
					const updatedList = existing.slice();
					updatedList[idx] = next;
					await store.saveRegexScripts(ownerId, updatedList);
					sendJson(res, 200, { script: next });
					return;
				}
				if (method === "DELETE") {
					const filtered = existing.filter((s) => s.id !== scriptId);
					await store.saveRegexScripts(ownerId, filtered);
					sendJson(res, 200, { deleted: true, id: scriptId });
					return;
				}
			}
		}

		// ---- Tavern Helper Scripts ----
		if (pathname === "/api/tavern-scripts") {
			if (method === "GET") {
				const charId = parsedUrl.searchParams.get("characterId")?.trim() || "";
				const scripts = charId
					? await store.listTavernScriptsForCharacter(charId)
					: await store.listTavernScripts("global");
				sendJson(res, 200, {
					scripts: scripts.map((s) => ({
						...s,
						isEsModule: isEsModuleScript(s.content),
					})),
				});
				return;
			}
			if (method === "POST") {
				const body = await readJsonBody<{
					ownerId?: string;
					scope?: string;
					characterId?: string;
					id?: string;
					name?: string;
					content?: string;
					info?: string;
					enabled?: boolean;
				}>(req);
				const resolveOwner = (rawOwner?: string, rawScope?: string, rawCharId?: string): string => {
					if (rawOwner?.trim()) return rawOwner.trim();
					const s = rawScope?.trim() ?? "";
					if (!s || s === "global") return "global";
					if (s.startsWith("character:")) return s.slice("character:".length).trim() || "global";
					if (s === "character" && rawCharId?.trim()) return rawCharId.trim();
					return "global";
				};
				const ownerId = resolveOwner(body.ownerId, body.scope, body.characterId);
				const content = typeof body.content === "string" ? body.content : "";
				if (!content.trim()) {
					sendError(res, 400, "Script content is required");
					return;
				}
				const existing = await store.listTavernScripts(ownerId);
				const created = {
					id: body.id?.trim() || `th-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
					name: body.name?.trim() || "Tavern Helper Script",
					content,
					...(typeof body.info === "string" && body.info.trim() ? { info: body.info.trim() } : {}),
					enabled: body.enabled !== false,
					scope: ownerId === "global" ? ("global" as const) : (`character:${ownerId}` as const),
				};
				await store.saveTavernScripts(ownerId, [...existing, created]);
				sendJson(res, 201, {
					script: {
						...created,
						isEsModule: isEsModuleScript(created.content),
					},
				});
				return;
			}
		}
		if (pathname.startsWith("/api/tavern-scripts/")) {
			const parts = pathname
				.slice("/api/tavern-scripts/".length)
				.split("/")
				.map((p) => decodeURIComponent(p));
			if (parts.length === 2 && parts[0] && parts[1]) {
				const [rawScope, scriptId] = parts;
				const queryCharId = parsedUrl.searchParams.get("characterId")?.trim() || "";
				const ownerId =
					rawScope === "character" && queryCharId
						? queryCharId
						: rawScope.startsWith("character:")
							? rawScope.slice("character:".length)
							: rawScope;
				const existing = await store.listTavernScripts(ownerId);
				const idx = existing.findIndex((s) => s.id === scriptId);
				if (idx === -1) {
					sendError(res, 404, `Tavern Helper script "${scriptId}" not found in scope "${ownerId}"`);
					return;
				}
				if (method === "PATCH") {
					const body = await readJsonBody<{
						enabled?: boolean;
						name?: string;
						content?: string;
						info?: string;
					}>(req);
					const next = {
						...existing[idx],
						...(typeof body.enabled === "boolean" ? { enabled: body.enabled } : {}),
						...(typeof body.name === "string" ? { name: body.name } : {}),
						...(typeof body.content === "string" ? { content: body.content } : {}),
						...(typeof body.info === "string" ? { info: body.info } : {}),
					};
					const updatedList = existing.slice();
					updatedList[idx] = next;
					await store.saveTavernScripts(ownerId, updatedList);
					sendJson(res, 200, {
						script: {
							...next,
							isEsModule: isEsModuleScript(next.content),
						},
					});
					return;
				}
				if (method === "DELETE") {
					const filtered = existing.filter((s) => s.id !== scriptId);
					await store.saveTavernScripts(ownerId, filtered);
					sendJson(res, 200, { deleted: true, id: scriptId });
					return;
				}
			}
		}

		// ---- Unified Import ----
		if (method === "POST" && pathname === "/api/import") {
			const filename = decodeFilenameHeader(req.headers["x-filename"]);
			const rawBytes = await readRawBody(req);
			if (rawBytes.length === 0) {
				sendError(res, 400, "Empty import payload");
				return;
			}
			const result = await importArtifact(store, rawBytes, filename);
			sendJson(res, 201, result);
			return;
		}

		// ---- Chats Collection ----
		if (pathname === "/api/chats") {
			if (method === "GET") {
				const chats = await store.listChats();
				sendJson(res, 200, { chats });
				return;
			}
			if (method === "POST") {
				const body = await readJsonBody<{ characterId?: string; presetId?: string; title?: string }>(req);
				const created = await orchestrator.createChat(body);
				sendJson(res, 201, created);
				return;
			}
		}

		// ---- Global Chat Search ----
		if (method === "GET" && pathname === "/api/chats/search") {
			const q = parsedUrl.searchParams.get("q") ?? "";
			const results = await orchestrator.searchChats(q);
			sendJson(res, 200, { query: q, results });
			return;
		}

		// ---- Chat Sub-routes (/api/chats/:id/...) ----
		if (pathname.startsWith("/api/chats/")) {
			const rest = pathname.slice("/api/chats/".length);
			const parts = rest.split("/").filter(Boolean);
			const chatId = decodeURIComponent(parts[0] ?? "");
			const sub = parts[1];

			if (!chatId) {
				sendError(res, 400, "Missing chat id");
				return;
			}

			if (!sub) {
				if (method === "GET") {
					const view = await orchestrator.getChatView(chatId);
					if (!view) {
						sendError(res, 404, `Chat "${chatId}" not found`);
						return;
					}
					sendJson(res, 200, view);
					return;
				}
				if (method === "PATCH") {
					const body = await readJsonBody<{ title?: string; presetId?: string }>(req);
					const updated = await orchestrator.updateChatMeta(chatId, body);
					if (!updated) {
						sendError(res, 404, `Chat "${chatId}" not found`);
						return;
					}
					sendJson(res, 200, updated);
					return;
				}
				if (method === "DELETE") {
					orchestrator.disposeChat(chatId);
					await store.deleteChat(chatId);
					sendJson(res, 200, { deleted: true, id: chatId });
					return;
				}
			}

			if (sub === "fork" && method === "POST") {
				const body = await readJsonBody<{ messageId?: string }>(req);
				const forked = await orchestrator.forkChat(chatId, body.messageId);
				sendJson(res, 201, forked);
				return;
			}

			if (sub === "messages" && !parts[2] && method === "POST") {
				const body = await readJsonBody<{
					action: "edit" | "delete" | "swipe" | "slash";
					messageId?: string;
					content?: string;
					direction?: number;
					swipeId?: number;
					command?: string;
				}>(req);
				const result = await orchestrator.mutateMessage(chatId, body);
				sendJson(res, 200, {
					...result.chat,
					...(result.slashResult !== undefined ? { slashResult: result.slashResult } : {}),
				});
				return;
			}

			if (sub === "rpc" && method === "POST") {
				const body = await readJsonBody<unknown>(req, { allowAnyJson: true });
				const rpcResponse = await orchestrator.executeRpc(chatId, body);
				sendJson(res, 200, rpcResponse);
				return;
			}

			if (sub === "trigger" && method === "POST") {
				const body = await readJsonBody<{ triggerName?: string; data?: string; triggerData?: string; mode?: string }>(
					req,
				);
				const triggerRes = await orchestrator.runManualTrigger(chatId, {
					triggerName: body.triggerName,
					data: body.data ?? body.triggerData,
				});
				sendJson(res, 200, triggerRes);
				return;
			}

			if (sub === "cache-diagnostics" && method === "GET") {
				sendJson(res, 200, orchestrator.getCacheDiagnostics(chatId));
				return;
			}

			if (sub === "guide" && method === "PUT") {
				const body = await readJsonBody<{ guide?: unknown }>(req);
				if (typeof body.guide !== "string") {
					sendError(res, 400, "guide must be a string");
					return;
				}
				const result = await orchestrator.setSessionGuide(chatId, body.guide);
				sendJson(res, 200, result);
				return;
			}

			if (sub === "options" && method === "GET") {
				const result = await orchestrator.getSessionOptions(chatId);
				sendJson(res, 200, result);
				return;
			}

			if (sub === "settle" && method === "POST") {
				const body = await readJsonBody<SettleTurnOptions>(req);
				const abortController = new AbortController();
				res.on("close", () => {
					if (!res.writableEnded) {
						abortController.abort();
					}
				});
				const settlement = await orchestrator.settleTurn(chatId, {
					...body,
					signal: abortController.signal,
				});
				const updated = await store.getChat(chatId);
				sendJson(res, 200, {
					settlement,
					suggestedOptions: settlement.suggestedOptions,
					variables: updated?.variables ?? {},
				});
				return;
			}

			if (sub === "turns" && method === "GET") {
				const turnIndexRaw = parts[2];
				if (turnIndexRaw !== undefined) {
					if (!/^-?\d+$/.test(turnIndexRaw)) {
						sendError(res, 400, `Invalid turn index "${turnIndexRaw}"`);
						return;
					}
					const index = Number.parseInt(turnIndexRaw, 10);
					const result = await orchestrator.getOriginalTurn(chatId, index);
					if (!result.turn) {
						sendError(res, 404, `Turn index ${index} out of range (totalTurns=${result.totalTurns})`);
						return;
					}
					sendJson(res, 200, result);
					return;
				}
				const fromRaw = parsedUrl.searchParams.get("from");
				const toRaw = parsedUrl.searchParams.get("to");
				const q = parsedUrl.searchParams.get("q") ?? undefined;
				if (fromRaw !== null && fromRaw !== "" && !/^-?\d+$/.test(fromRaw)) {
					sendError(res, 400, `Invalid "from" query parameter: "${fromRaw}"`);
					return;
				}
				if (toRaw !== null && toRaw !== "" && !/^-?\d+$/.test(toRaw)) {
					sendError(res, 400, `Invalid "to" query parameter: "${toRaw}"`);
					return;
				}
				const result = await orchestrator.lookupOriginalTurns(chatId, {
					...(fromRaw !== null && fromRaw !== "" ? { from: Number.parseInt(fromRaw, 10) } : {}),
					...(toRaw !== null && toRaw !== "" ? { to: Number.parseInt(toRaw, 10) } : {}),
					...(q ? { q } : {}),
				});
				sendJson(res, 200, result);
				return;
			}

			const streamGeneration = async (genOptions: GenerateOptions): Promise<void> => {
				const targetError = await orchestrator.validateGenerationTarget(chatId, genOptions);
				if (targetError) {
					sendError(res, targetError.status, targetError.message);
					return;
				}

				const abortController = new AbortController();

				res.on("close", () => {
					if (!res.writableEnded) {
						abortController.abort();
					}
				});

				res.writeHead(200, {
					"Content-Type": "text/event-stream; charset=utf-8",
					"Cache-Control": "no-cache, no-transform",
					Connection: "keep-alive",
					"X-Accel-Buffering": "no",
				});

				const writeSse = (event: string, data: unknown) => {
					if (res.writableEnded || res.destroyed) return;
					res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
				};

				try {
					for await (const sse of orchestrator.generateStream(chatId, {
						...genOptions,
						signal: abortController.signal,
					})) {
						writeSse(sse.event, sse.data);
					}
				} catch (error) {
					writeSse("error", { message: (error as Error).message });
				} finally {
					if (!res.writableEnded) {
						res.end();
					}
				}
			};

			if (sub === "generate" && method === "POST") {
				const body = await readJsonBody<GenerateOptions>(req);
				await streamGeneration(body);
				return;
			}

			if (sub === "regenerate" && method === "POST") {
				const body = await readJsonBody<GenerateOptions>(req);
				await streamGeneration({ ...body, regenerate: true });
				return;
			}

			if (sub === "continue" && method === "POST") {
				const body = await readJsonBody<GenerateOptions>(req);
				await streamGeneration({ ...body, continue: true });
				return;
			}

			if (sub === "messages" && parts[2] && parts[3] === "retry" && method === "POST") {
				const messageId = decodeURIComponent(parts[2]);
				const body = await readJsonBody<GenerateOptions>(req);
				await streamGeneration({ ...body, regenerate: true, swipeMessageId: messageId });
				return;
			}
		}

		// ---- Character / Module Binary Assets ----
		if (method === "GET" && pathname.startsWith("/api/assets/")) {
			const rest = pathname.slice("/api/assets/".length);
			const slashIdx = rest.indexOf("/");
			if (slashIdx <= 0) {
				sendError(res, 400, "Expected /api/assets/:characterId/:assetPath");
				return;
			}
			const ownerId = decodeURIComponent(rest.slice(0, slashIdx));
			const assetPath = decodeURIComponent(rest.slice(slashIdx + 1));
			const bytes = await store.readAsset(ownerId, assetPath);
			if (!bytes) {
				sendError(res, 404, "Asset not found");
				return;
			}
			const ext = extname(assetPath).toLowerCase();
			const isActiveAsset = ACTIVE_ASSET_EXTENSIONS.has(ext);
			const mime = isActiveAsset ? "application/octet-stream" : (MIME_TYPES[ext] ?? "application/octet-stream");
			const headers: Record<string, string | number> = {
				"Content-Type": mime,
				"Content-Length": bytes.length,
				"Cache-Control": "public, max-age=3600",
				"X-Content-Type-Options": "nosniff",
				"Content-Security-Policy": "sandbox; default-src 'none'",
			};
			if (isActiveAsset) {
				headers["Content-Disposition"] = buildAttachmentContentDisposition(assetPath);
			}
			res.writeHead(200, headers);
			res.end(Buffer.from(bytes));
			return;
		}

		// ---- Static Web UI Assets ----
		if (method === "GET" || method === "HEAD") {
			const headOnly = method === "HEAD";
			if (pathname === "/favicon.ico") {
				res.writeHead(204, { "Cache-Control": "public, max-age=86400" });
				res.end();
				return;
			}
			if (pathname === "/version") {
				sendJson(res, 200, {
					pkgVersion: "1.12.14",
					gitBranch: "release",
					gitRevision: "pi-sillytavern",
					commitDate: "",
					isLatest: true,
					agent: "pi-sillytavern",
				});
				return;
			}
			if (pathname === "/" || pathname === "/index.html") {
				if (await tryServeFile(res, join(webDir, "public", "index.html"), headOnly)) return;
			} else if (pathname === "/styles.css") {
				if (await tryServeFile(res, join(webDir, "public", "styles.css"), headOnly)) return;
			} else if (/^\/vendor\/[a-zA-Z0-9._-]+\.js$/.test(pathname)) {
				if (await tryServeFile(res, join(webDir, "dist", pathname.slice(1)), headOnly)) return;
			} else if (/^\/[a-zA-Z0-9._-]+\.(?:js|js\.map)$/.test(pathname)) {
				if (await tryServeFile(res, join(webDir, "dist", pathname.slice(1)), headOnly)) return;
			}
		}

		sendError(res, 404, `Not found: ${method} ${pathname}`);
	};

	const httpServer = createHttpServer((req, res) => {
		handleRequest(req, res).catch((error) => {
			if (!res.headersSent) {
				const message = error instanceof Error ? error.message : String(error);
				const code = error instanceof SettlementValidationError ? error.code : undefined;
				const status =
					error instanceof BadRequestError
						? error.statusCode
						: error instanceof ImportValidationError
							? error.statusCode
							: error instanceof ProviderUrlValidationError
								? error.statusCode
								: error instanceof SettlementValidationError
									? error.statusCode
									: message.includes("not found")
										? 404
										: message.includes("Invalid")
											? 400
											: 500;
				sendError(res, status, message, code);
			} else if (!res.writableEnded) {
				res.end();
			}
		});
	});

	return {
		httpServer,
		store,
		orchestrator,
		startedAt,
		async start() {
			await ensureInit();
			await new Promise<void>((resolveListen, rejectListen) => {
				httpServer.once("error", rejectListen);
				httpServer.listen(port, host, () => {
					httpServer.off("error", rejectListen);
					resolveListen();
				});
			});
			const addr = httpServer.address() as AddressInfo;
			const actualPort = addr.port;
			const actualHost = addr.address === "::" ? "127.0.0.1" : addr.address;
			return {
				port: actualPort,
				host: actualHost,
				url: `http://${actualHost}:${actualPort}`,
			};
		},
		async stop() {
			orchestrator.dispose();
			await new Promise<void>((resolveClose) => {
				httpServer.close(() => resolveClose());
			});
		},
	};
}
