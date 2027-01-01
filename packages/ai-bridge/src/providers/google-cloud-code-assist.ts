import { computeGeminiCacheStats, formatForGemini, type GeminiUsageMetadataLike } from "@pi-sillytavern/prompt-engine";
import { CLOUD_CODE_ASSIST_DEFAULT_HEADERS } from "../pi-config-catalog.ts";
import type { GenerateRequest, GenerateResult, LLMProvider, StreamEvent, UsageMetrics } from "../types.ts";
import { collectStreamCompletion, createEmptyUsage, normalizeUsage } from "../usage.ts";
import { DEFAULT_GEMINI_PROMPT_CACHE_TTL_SECONDS } from "./gemini.ts";

export interface GoogleCloudCodeAssistProviderOptions {
	apiKey?: string;
	projectId?: string;
	baseURL?: string;
	headers?: Record<string, string>;
	providerName?: string;
	/** Optional custom fetch implementation (e.g. SSRF-safe pinned-IP fetch). */
	fetch?: typeof fetch;
}

export const DEFAULT_CLOUD_CODE_ASSIST_BASE_URL = "https://cloudcode-pa.googleapis.com";

function asRecord(value: unknown): Record<string, unknown> | undefined {
	if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
	return value as Record<string, unknown>;
}

function extractErrorMessage(raw: unknown, fallback: string): string {
	const rec = asRecord(raw);
	if (!rec) return fallback;
	const err = rec.error;
	if (typeof err === "string" && err.trim()) return err.trim();
	const errRec = asRecord(err);
	if (typeof errRec?.message === "string" && errRec.message.trim()) return errRec.message.trim();
	if (typeof rec.message === "string" && rec.message.trim()) return rec.message.trim();
	return fallback;
}

function parseUsageMetadata(raw: unknown): GeminiUsageMetadataLike | undefined {
	const rec = asRecord(raw);
	if (!rec) return undefined;
	const out: GeminiUsageMetadataLike = {};
	let hasAny = false;
	for (const key of [
		"promptTokenCount",
		"cachedContentTokenCount",
		"candidatesTokenCount",
		"thoughtsTokenCount",
		"totalTokenCount",
	] as const) {
		const v = rec[key];
		if (typeof v === "number" && Number.isFinite(v)) {
			out[key] = v;
			hasAny = true;
		}
	}
	return hasAny ? out : undefined;
}

/**
 * Native-fetch streaming provider for Google Cloud Code Assist (`api: "google-gemini-cli"`),
 * used by Pi's `google-gemini-cli` and `google-antigravity` OAuth login methods.
 */
export class GoogleCloudCodeAssistProvider implements LLMProvider {
	readonly name: string;
	readonly promptCacheTtlSeconds = DEFAULT_GEMINI_PROMPT_CACHE_TTL_SECONDS;
	private readonly apiKey: string;
	private readonly projectId?: string;
	private readonly baseURL: string;
	private readonly headers: Record<string, string>;
	private readonly fetchImpl: typeof fetch;

	constructor(options: GoogleCloudCodeAssistProviderOptions = {}) {
		this.name = options.providerName ?? "google-gemini-cli";
		this.apiKey = options.apiKey ?? "";
		this.projectId = options.projectId?.trim() || undefined;
		this.baseURL = (options.baseURL?.trim() || DEFAULT_CLOUD_CODE_ASSIST_BASE_URL).replace(/\/+$/, "");
		this.headers = { ...CLOUD_CODE_ASSIST_DEFAULT_HEADERS, ...(options.headers ?? {}) };
		this.fetchImpl = options.fetch ?? globalThis.fetch;
	}

	async *stream(request: GenerateRequest): AsyncGenerator<StreamEvent, void, unknown> {
		const formatted = formatForGemini(request.compiledPrompt);
		const cacheKey = `${request.model}:${request.compiledPrompt.stablePrefixHash}`;

		yield {
			type: "start",
			provider: this.name,
			model: request.model,
			cacheKey,
			explicitCacheUsed: false,
		};

		const generationConfig: Record<string, unknown> = {};
		if (request.temperature !== undefined) generationConfig.temperature = request.temperature;
		if (request.topP !== undefined) generationConfig.topP = request.topP;
		if (request.topK !== undefined) generationConfig.topK = request.topK;
		if (request.maxTokens !== undefined) generationConfig.maxOutputTokens = request.maxTokens;
		if (request.stopSequences && request.stopSequences.length > 0) {
			generationConfig.stopSequences = request.stopSequences;
		}

		const innerRequest: Record<string, unknown> = {
			contents: formatted.contents,
			...(formatted.systemInstruction ? { systemInstruction: { parts: formatted.systemInstruction.parts } } : {}),
			...(Object.keys(generationConfig).length > 0 ? { generationConfig } : {}),
		};

		const body: Record<string, unknown> = {
			...(this.projectId ? { project: this.projectId } : {}),
			model: request.model,
			request: innerRequest,
			userAgent: "pi-sillytavern",
		};

		const headers: Record<string, string> = {
			"Content-Type": "application/json",
			Accept: "text/event-stream",
			...this.headers,
		};
		if (this.apiKey && !Object.keys(headers).some((k) => k.toLowerCase() === "authorization")) {
			headers.Authorization = `Bearer ${this.apiKey}`;
		}

		const endpoint = `${this.baseURL}/v1internal:streamGenerateContent?alt=sse`;
		let content = "";
		let reasoning = "";
		let finishReason: string | undefined;
		let latestUsage: UsageMetrics = createEmptyUsage();

		try {
			const res = await this.fetchImpl(endpoint, {
				method: "POST",
				headers,
				body: JSON.stringify(body),
				redirect: "manual",
				...(request.signal ? { signal: request.signal } : {}),
			});

			if (res.status >= 300 && res.status < 400) {
				await res.body?.cancel().catch(() => {});
				throw new Error(`Provider returned unexpected HTTP ${res.status} redirect`);
			}

			if (!res.ok) {
				let detail = `HTTP ${res.status}`;
				try {
					const raw = await res.text();
					if (raw.trim()) {
						detail = extractErrorMessage(JSON.parse(raw), raw.trim());
					}
				} catch {
					// Keep HTTP status detail
				}
				throw new Error(`Google Cloud Code Assist error (${this.name}): ${detail}`);
			}

			const contentType = (res.headers.get("content-type") ?? "").toLowerCase();
			if (!contentType.includes("text/event-stream")) {
				await res.body?.cancel().catch(() => {});
				throw new Error(
					`Provider returned HTTP ${res.status} with unexpected Content-Type "${contentType || "missing"}"`,
				);
			}
			if (!res.body) {
				throw new Error("Provider returned an empty stream response");
			}

			const reader = res.body.getReader();
			const decoder = new TextDecoder("utf-8");
			let buffer = "";
			let eventCount = 0;

			const processFrame = function* (dataLines: string[]): Generator<StreamEvent, void, unknown> {
				if (dataLines.length === 0) return;
				const payload = dataLines.join("\n").trim();
				if (!payload || payload === "[DONE]") return;
				let parsed: unknown;
				try {
					parsed = JSON.parse(payload);
				} catch (parseErr) {
					const detail = parseErr instanceof Error ? parseErr.message : String(parseErr);
					throw new Error(`Google Cloud Code Assist stream returned malformed SSE JSON frame: ${detail}`);
				}
				const root = asRecord(parsed);
				if (!root) return;
				eventCount++;
				if (root.error !== undefined) {
					throw new Error(extractErrorMessage(root, "Cloud Code Assist stream error"));
				}
				const responseObj = asRecord(root.response) ?? root;
				const candidates = Array.isArray(responseObj.candidates) ? responseObj.candidates : [];
				const firstCand = asRecord(candidates[0]);
				if (typeof firstCand?.finishReason === "string" && firstCand.finishReason.length > 0) {
					finishReason = firstCand.finishReason;
				}
				const contentObj = asRecord(firstCand?.content);
				const parts = Array.isArray(contentObj?.parts) ? contentObj.parts : [];
				for (const rawPart of parts) {
					const part = asRecord(rawPart);
					const text = typeof part?.text === "string" ? part.text : "";
					if (!text) continue;
					if (part?.thought === true) {
						reasoning += text;
						yield { type: "reasoning_delta", text };
					} else {
						content += text;
						yield { type: "text_delta", text };
					}
				}
				const usageMeta = parseUsageMetadata(responseObj.usageMetadata);
				if (usageMeta) {
					const stats = computeGeminiCacheStats(usageMeta);
					latestUsage = normalizeUsage({
						inputTokens: stats.promptTokenCount,
						outputTokens: usageMeta.candidatesTokenCount ?? 0,
						cacheReadTokens: stats.cachedContentTokenCount,
						reasoningTokens: usageMeta.thoughtsTokenCount,
						totalTokens: usageMeta.totalTokenCount,
					});
					yield { type: "usage", usage: latestUsage };
				}
			};

			try {
				while (true) {
					const { done, value } = await reader.read();
					if (done) break;
					if (request.signal?.aborted) {
						throw new Error("Generation aborted");
					}
					buffer += decoder.decode(value, { stream: true });
					const lines = buffer.split(/\r?\n/);
					buffer = lines.pop() ?? "";
					let dataLines: string[] = [];
					for (const line of lines) {
						if (line.trim() === "") {
							yield* processFrame(dataLines);
							dataLines = [];
						} else if (line.startsWith("data:")) {
							dataLines.push(line.slice(5).trimStart());
						}
					}
					if (dataLines.length > 0) {
						// Put partial frame back in buffer until blank line or EOF
						buffer = `${dataLines.map((d) => `data: ${d}`).join("\n")}\n${buffer}`;
					}
				}
				buffer += decoder.decode();
				if (buffer.trim()) {
					const dataLines: string[] = [];
					for (const line of buffer.split(/\r?\n/)) {
						if (line.startsWith("data:")) {
							dataLines.push(line.slice(5).trimStart());
						}
					}
					yield* processFrame(dataLines);
				}
			} finally {
				await reader.cancel().catch(() => {});
				reader.releaseLock();
			}

			if (request.signal?.aborted) {
				throw new Error("Generation aborted");
			}
			if (eventCount === 0) {
				throw new Error("Provider returned an empty stream response");
			}
			if (finishReason === undefined) {
				throw new Error("Google Cloud Code Assist stream ended prematurely without a terminal finishReason");
			}

			yield {
				type: "done",
				content,
				...(reasoning ? { reasoning } : {}),
				usage: latestUsage,
				...(finishReason ? { finishReason } : {}),
			};
		} catch (error) {
			const err = error instanceof Error ? error : new Error(String(error));
			yield { type: "error", error: err };
			throw err;
		}
	}

	async complete(request: GenerateRequest): Promise<GenerateResult> {
		return collectStreamCompletion(this.name, request.model, this.stream(request));
	}
}
