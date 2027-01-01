import type { GeminiUsageMetadataLike } from "@pi-sillytavern/prompt-engine";
import { isSameOriginUrl } from "../pi-config-types.ts";

export interface GeminiStreamPartLike {
	text?: string;
	thought?: boolean;
}

export interface GeminiStreamChunkLike {
	text?: string;
	candidates?: Array<{
		finishReason?: string;
		content?: {
			parts?: GeminiStreamPartLike[];
		};
	}>;
	usageMetadata?: GeminiUsageMetadataLike;
}

export interface GeminiCachedContentLike {
	name?: string;
	expireTime?: string;
	usageMetadata?: {
		totalTokenCount?: number;
	};
}

/**
 * Minimal structural interface matching `@google/genai`'s `GoogleGenAI` client
 * so tests can inject a lightweight mock without hitting the network.
 */
export interface GeminiClientLike {
	models: {
		generateContentStream(params: Record<string, any>): Promise<AsyncIterable<GeminiStreamChunkLike>>;
	};
	caches?: {
		create(params: Record<string, any>): Promise<GeminiCachedContentLike>;
		update(params: Record<string, any>): Promise<GeminiCachedContentLike>;
		delete?(params: Record<string, any>): Promise<unknown>;
	};
}

export const DEFAULT_GEMINI_BASE_URL = "https://generativelanguage.googleapis.com";

function resolveGeminiApiBase(baseURL: string | undefined): string {
	const trimmed = (baseURL?.trim() || DEFAULT_GEMINI_BASE_URL).replace(/\/+$/, "");
	if (/\/v1(alpha|beta)?$/i.test(trimmed)) {
		return trimmed;
	}
	return `${trimmed}/v1beta`;
}

function normalizeGeminiModelPath(model: string): string {
	const trimmed = model.trim().replace(/^\/+/, "");
	if (trimmed.startsWith("models/") || trimmed.startsWith("tunedModels/")) {
		const slashIdx = trimmed.indexOf("/");
		const prefix = trimmed.slice(0, slashIdx);
		const rest = trimmed.slice(slashIdx + 1);
		return `${prefix}/${encodeURIComponent(rest)}`;
	}
	return `models/${encodeURIComponent(trimmed)}`;
}

function normalizeGeminiCachePath(name: string): string {
	const trimmed = name.trim().replace(/^\/+/, "");
	if (trimmed.includes("/")) {
		return trimmed
			.split("/")
			.map((segment) => encodeURIComponent(segment))
			.join("/");
	}
	return `cachedContents/${encodeURIComponent(trimmed)}`;
}

function extractGeminiErrorMessage(parsed: unknown, fallback: string): string {
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return fallback;
	const rec = parsed as Record<string, unknown>;
	const err = rec.error;
	if (typeof err === "string" && err.trim()) return err.trim();
	if (err && typeof err === "object" && !Array.isArray(err)) {
		const msg = (err as Record<string, unknown>).message;
		if (typeof msg === "string" && msg.trim()) return msg.trim();
	}
	if (typeof rec.message === "string" && rec.message.trim()) return rec.message.trim();
	return fallback;
}

function createGeminiHttpError(status: number, message: string): Error & { status: number } {
	const err = new Error(message) as Error & { status: number };
	err.status = status;
	return err;
}

function parseGeminiCachedContent(raw: unknown): GeminiCachedContentLike {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
		return {};
	}
	const rec = raw as Record<string, unknown>;
	const result: GeminiCachedContentLike = {};
	if (typeof rec.name === "string") result.name = rec.name;
	if (typeof rec.expireTime === "string") result.expireTime = rec.expireTime;
	if (rec.usageMetadata && typeof rec.usageMetadata === "object" && !Array.isArray(rec.usageMetadata)) {
		const totalTokenCount = (rec.usageMetadata as Record<string, unknown>).totalTokenCount;
		if (typeof totalTokenCount === "number" && Number.isFinite(totalTokenCount)) {
			result.usageMetadata = { totalTokenCount };
		}
	}
	return result;
}

function parseGeminiUsageMetadata(raw: unknown): GeminiUsageMetadataLike | undefined {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
	const rec = raw as Record<string, unknown>;
	const out: GeminiUsageMetadataLike = {};
	let hasAny = false;
	const numField = (key: keyof GeminiUsageMetadataLike) => {
		const val = rec[key];
		if (typeof val === "number" && Number.isFinite(val)) {
			out[key] = val;
			hasAny = true;
		}
	};
	numField("promptTokenCount");
	numField("cachedContentTokenCount");
	numField("candidatesTokenCount");
	numField("thoughtsTokenCount");
	numField("totalTokenCount");
	return hasAny ? out : undefined;
}

function parseGeminiStreamChunk(raw: unknown): GeminiStreamChunkLike | undefined {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
	const rec = raw as Record<string, unknown>;
	if (rec.error !== undefined) {
		const errObj =
			rec.error && typeof rec.error === "object" && !Array.isArray(rec.error)
				? (rec.error as Record<string, unknown>)
				: undefined;
		const code = typeof errObj?.code === "number" ? errObj.code : 500;
		throw createGeminiHttpError(code, extractGeminiErrorMessage(rec, "Gemini stream returned an error"));
	}

	const chunk: GeminiStreamChunkLike = {};
	if (typeof rec.text === "string") {
		chunk.text = rec.text;
	}
	if (Array.isArray(rec.candidates)) {
		const candidates: NonNullable<GeminiStreamChunkLike["candidates"]> = [];
		for (const rawCand of rec.candidates) {
			if (!rawCand || typeof rawCand !== "object" || Array.isArray(rawCand)) continue;
			const candRec = rawCand as Record<string, unknown>;
			const cand: NonNullable<GeminiStreamChunkLike["candidates"]>[number] = {};
			if (typeof candRec.finishReason === "string") {
				cand.finishReason = candRec.finishReason;
			}
			if (candRec.content && typeof candRec.content === "object" && !Array.isArray(candRec.content)) {
				const rawParts = (candRec.content as Record<string, unknown>).parts;
				if (Array.isArray(rawParts)) {
					const parts: GeminiStreamPartLike[] = [];
					for (const rawPart of rawParts) {
						if (!rawPart || typeof rawPart !== "object" || Array.isArray(rawPart)) continue;
						const partRec = rawPart as Record<string, unknown>;
						const part: GeminiStreamPartLike = {};
						if (typeof partRec.text === "string") part.text = partRec.text;
						if (typeof partRec.thought === "boolean") part.thought = partRec.thought;
						parts.push(part);
					}
					cand.content = { parts };
				}
			}
			candidates.push(cand);
		}
		if (candidates.length > 0) {
			chunk.candidates = candidates;
		}
	}
	const usageMetadata = parseGeminiUsageMetadata(rec.usageMetadata);
	if (usageMetadata) {
		chunk.usageMetadata = usageMetadata;
	}
	return chunk;
}

export function createFetchGeminiClient(options: {
	apiKey?: string;
	authType?: "api_key" | "oauth";
	baseURL?: string;
	headers?: Record<string, string>;
	fetch: typeof fetch;
}): GeminiClientLike {
	const trimmedBaseURL = options.baseURL?.trim() || undefined;
	const apiBase = resolveGeminiApiBase(trimmedBaseURL);
	const allowEnvFallback = isSameOriginUrl(trimmedBaseURL, DEFAULT_GEMINI_BASE_URL);
	const apiKey =
		options.apiKey ?? (allowEnvFallback ? (process.env.GEMINI_API_KEY ?? process.env.GOOGLE_API_KEY ?? "") : "");
	const authType = options.authType ?? "api_key";
	const customHeaders = { ...(options.headers ?? {}) };
	const fetchImpl = options.fetch;

	const buildHeaders = (includeJsonContentType: boolean): Record<string, string> => {
		const headers: Record<string, string> = {
			...(includeJsonContentType ? { "content-type": "application/json" } : {}),
			...customHeaders,
		};
		if (
			apiKey &&
			!Object.keys(headers).some((k) => k.toLowerCase() === "x-goog-api-key" || k.toLowerCase() === "authorization")
		) {
			if (authType === "oauth") {
				headers.Authorization = `Bearer ${apiKey}`;
			} else {
				headers["x-goog-api-key"] = apiKey;
			}
		}
		return headers;
	};

	const executeFetch = async (
		url: string,
		init: { method: string; headers: Record<string, string>; body?: string; signal?: AbortSignal },
	): Promise<Response> => {
		const res = await fetchImpl(url, {
			method: init.method,
			headers: init.headers,
			...(init.body !== undefined ? { body: init.body } : {}),
			redirect: "manual",
			...(init.signal ? { signal: init.signal } : {}),
		});
		if (res.status >= 300 && res.status < 400) {
			await res.body?.cancel().catch(() => {});
			throw createGeminiHttpError(res.status, `Gemini provider returned unexpected HTTP ${res.status} redirect`);
		}
		if (!res.ok) {
			let detail = `HTTP ${res.status}`;
			try {
				const raw = await res.text();
				if (raw.trim()) {
					detail = extractGeminiErrorMessage(JSON.parse(raw), detail);
				}
			} catch {
				// Keep HTTP status detail
			}
			throw createGeminiHttpError(res.status, `Gemini provider error: ${detail}`);
		}
		return res;
	};

	return {
		models: {
			async generateContentStream(params: Record<string, any>): Promise<AsyncIterable<GeminiStreamChunkLike>> {
				const model = typeof params.model === "string" ? params.model : "";
				const config =
					params.config && typeof params.config === "object" && !Array.isArray(params.config)
						? (params.config as Record<string, unknown>)
						: {};
				const abortSignal = config.abortSignal instanceof AbortSignal ? config.abortSignal : undefined;

				const body: Record<string, unknown> = {
					contents: params.contents ?? [],
				};
				if (config.systemInstruction !== undefined) {
					body.systemInstruction = config.systemInstruction;
				}
				if (typeof config.cachedContent === "string" && config.cachedContent) {
					body.cachedContent = config.cachedContent;
				}

				const generationConfig: Record<string, unknown> = {};
				if (config.temperature !== undefined) generationConfig.temperature = config.temperature;
				if (config.topP !== undefined) generationConfig.topP = config.topP;
				if (config.topK !== undefined) generationConfig.topK = config.topK;
				if (config.maxOutputTokens !== undefined) generationConfig.maxOutputTokens = config.maxOutputTokens;
				if (Array.isArray(config.stopSequences) && config.stopSequences.length > 0) {
					generationConfig.stopSequences = config.stopSequences;
				}
				if (Object.keys(generationConfig).length > 0) {
					body.generationConfig = generationConfig;
				}

				const url = `${apiBase}/${normalizeGeminiModelPath(model)}:streamGenerateContent?alt=sse`;
				const res = await executeFetch(url, {
					method: "POST",
					headers: buildHeaders(true),
					body: JSON.stringify(body),
					...(abortSignal ? { signal: abortSignal } : {}),
				});

				const contentType = (res.headers.get("content-type") ?? "").toLowerCase();
				if (!contentType.includes("text/event-stream")) {
					await res.body?.cancel().catch(() => {});
					throw createGeminiHttpError(
						res.status,
						`Gemini provider returned HTTP ${res.status} with unexpected Content-Type "${contentType || "missing"}"`,
					);
				}

				if (!res.body) {
					throw new Error("Provider returned an empty stream response");
				}

				const responseBody = res.body;
				return {
					async *[Symbol.asyncIterator](): AsyncGenerator<GeminiStreamChunkLike, void, unknown> {
						const reader = responseBody.getReader();
						const decoder = new TextDecoder("utf-8");
						let buffer = "";

						const processLine = (rawLine: string): GeminiStreamChunkLike | undefined => {
							const line = rawLine.trim();
							if (!line.startsWith("data:")) return undefined;
							const payloadStr = line.slice(5).trim();
							if (!payloadStr || payloadStr === "[DONE]") return undefined;
							let parsed: unknown;
							try {
								parsed = JSON.parse(payloadStr);
							} catch (parseErr) {
								const detail = parseErr instanceof Error ? parseErr.message : String(parseErr);
								throw new Error(`Gemini stream returned malformed SSE JSON frame: ${detail}`);
							}
							return parseGeminiStreamChunk(parsed);
						};

						try {
							while (true) {
								const { done, value } = await reader.read();
								if (done) {
									buffer += decoder.decode();
									if (buffer.length > 0) {
										for (const rawLine of buffer.split(/\r?\n/)) {
											const chunk = processLine(rawLine);
											if (chunk) yield chunk;
										}
										buffer = "";
									}
									break;
								}
								if (abortSignal?.aborted) {
									throw new Error("Generation aborted");
								}
								buffer += decoder.decode(value, { stream: true });
								const lines = buffer.split(/\r?\n/);
								buffer = lines.pop() ?? "";
								for (const rawLine of lines) {
									const chunk = processLine(rawLine);
									if (chunk) yield chunk;
								}
							}
						} finally {
							await reader.cancel().catch(() => {});
							reader.releaseLock();
						}
					},
				};
			},
		},
		caches: {
			async create(params: Record<string, any>): Promise<GeminiCachedContentLike> {
				const model = typeof params.model === "string" ? params.model : "";
				const config =
					params.config && typeof params.config === "object" && !Array.isArray(params.config)
						? (params.config as Record<string, unknown>)
						: {};
				const body: Record<string, unknown> = {
					model: normalizeGeminiModelPath(model),
				};
				if (typeof config.displayName === "string") body.displayName = config.displayName;
				if (typeof config.ttl === "string") body.ttl = config.ttl;
				if (config.systemInstruction !== undefined) body.systemInstruction = config.systemInstruction;
				if (config.contents !== undefined) body.contents = config.contents;

				const res = await executeFetch(`${apiBase}/cachedContents`, {
					method: "POST",
					headers: buildHeaders(true),
					body: JSON.stringify(body),
				});
				const raw: unknown = await res.json();
				return parseGeminiCachedContent(raw);
			},
			async update(params: Record<string, any>): Promise<GeminiCachedContentLike> {
				const name = typeof params.name === "string" ? params.name : "";
				const config =
					params.config && typeof params.config === "object" && !Array.isArray(params.config)
						? (params.config as Record<string, unknown>)
						: {};
				const body: Record<string, unknown> = {};
				if (typeof config.ttl === "string") body.ttl = config.ttl;
				const query = typeof config.ttl === "string" ? "?updateMask=ttl" : "";

				const res = await executeFetch(`${apiBase}/${normalizeGeminiCachePath(name)}${query}`, {
					method: "PATCH",
					headers: buildHeaders(true),
					body: JSON.stringify(body),
				});
				const raw: unknown = await res.json();
				return parseGeminiCachedContent(raw);
			},
			async delete(params: Record<string, any>): Promise<unknown> {
				const name = typeof params.name === "string" ? params.name : "";
				const res = await executeFetch(`${apiBase}/${normalizeGeminiCachePath(name)}`, {
					method: "DELETE",
					headers: buildHeaders(false),
				});
				await res.body?.cancel().catch(() => {});
				return {};
			},
		},
	};
}
