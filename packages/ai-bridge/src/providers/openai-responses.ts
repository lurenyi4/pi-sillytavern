import { type CompiledPrompt, type PromptMessage, stripReasoningTags } from "@pi-sillytavern/prompt-engine";
import { extractOpenAICodexAccountId } from "../pi-oauth.ts";
import type { GenerateRequest, GenerateResult, LLMProvider, StreamEvent, UsageMetrics } from "../types.ts";
import { collectStreamCompletion, createEmptyUsage, normalizeUsage } from "../usage.ts";
import { applyGithubCopilotHeaders, isGithubCopilotProvider } from "./copilot-headers.ts";

export interface OpenAIResponsesProviderOptions {
	apiKey?: string;
	baseURL?: string;
	headers?: Record<string, string>;
	providerName?: string;
	/** When true, uses ChatGPT/Codex backend path (`/codex/responses`) and Codex OAuth headers. */
	codexMode?: boolean;
	/** Optional ChatGPT account ID (auto-extracted from OAuth JWT if omitted). */
	accountId?: string;
	/** Optional custom fetch implementation (e.g. SSRF-safe pinned-IP fetch). */
	fetch?: typeof fetch;
}

export const DEFAULT_OPENAI_RESPONSES_BASE_URL = "https://api.openai.com/v1";
export const DEFAULT_CODEX_BASE_URL = "https://chatgpt.com/backend-api";
const DEFAULT_CODEX_INSTRUCTIONS = "You are a helpful assistant.";

function resolveStablePrefixEndIndex(compiled: CompiledPrompt): number {
	if (
		typeof compiled.stablePrefixEndIndex === "number" &&
		Number.isInteger(compiled.stablePrefixEndIndex) &&
		compiled.stablePrefixEndIndex >= 0 &&
		compiled.stablePrefixEndIndex <= compiled.allMessages.length
	) {
		return compiled.stablePrefixEndIndex;
	}
	const idx = compiled.allMessages.findIndex((m) => m.tier === 2);
	return idx === -1 ? compiled.allMessages.length : idx;
}

function buildOpenAIResponsesPayload(
	request: GenerateRequest,
	codexMode: boolean,
): {
	instructions?: string;
	input: Array<{ role: "user" | "assistant"; content: string }>;
} {
	const compiled = request.compiledPrompt;
	const prefixEnd = resolveStablePrefixEndIndex(compiled);
	const prefixSlice = compiled.allMessages.slice(0, prefixEnd);
	const suffixSlice = compiled.allMessages.slice(prefixEnd);

	const systemParts: string[] = [];
	const inputBlocks: PromptMessage[] = [];

	// Only lift stable Tier 0 `role: "system"` blocks from the stable prefix into `body.instructions`.
	// All post-prefix / Tier 1 / Tier 2 `role: "system"` blocks (depth-spliced injections, dynamic
	// lorebooks, MVU snapshots, `authorsNote`, `postHistoryInstructions`, `retry.steering`) remain
	// inline in `body.input` at their exact wire position so `body.instructions` stays KV-cache-invariant
	// across turns and wire-order depth splicing is preserved.
	for (const block of prefixSlice) {
		if (block.tier === 0 && block.role === "system") {
			if (block.content) systemParts.push(block.content);
		} else {
			inputBlocks.push(block);
		}
	}
	for (const block of suffixSlice) {
		inputBlocks.push(block);
	}

	const inputItems: Array<{ role: "user" | "assistant"; content: string }> = [];
	for (const msg of inputBlocks) {
		const rawContent = msg.role === "assistant" ? stripReasoningTags(msg.content) : msg.content;
		if (!rawContent) continue;
		if (msg.role === "assistant") {
			inputItems.push({ role: "assistant", content: rawContent });
		} else if (msg.role === "system") {
			// ChatGPT Codex `/codex/responses` only accepts `user`/`assistant` message roles in `input`
			// (matching `@mariozechner/pi-ai` `includeSystemPrompt: false`), so serialize inline
			// non-prefix system blocks as `[System Note]` user items at their exact wire position.
			inputItems.push({ role: "user", content: `[System Note]\n${rawContent}` });
		} else {
			inputItems.push({ role: "user", content: rawContent });
		}
	}

	const rawInstructions = systemParts.join("\n\n");
	const instructions =
		rawInstructions.trim().length > 0 ? rawInstructions : codexMode ? DEFAULT_CODEX_INSTRUCTIONS : undefined;

	return {
		...(instructions ? { instructions } : {}),
		input: inputItems.length > 0 ? inputItems : [{ role: "user", content: "Hello." }],
	};
}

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

function resolveResponsesEndpoint(baseURL: string, codexMode: boolean): string {
	const trimmed = baseURL.replace(/\/+$/, "");
	if (codexMode) {
		if (trimmed.endsWith("/codex/responses")) return trimmed;
		if (trimmed.endsWith("/codex")) return `${trimmed}/responses`;
		return `${trimmed}/codex/responses`;
	}
	if (trimmed.endsWith("/responses")) return trimmed;
	return `${trimmed}/responses`;
}

/**
 * Native-fetch SSE streaming provider for OpenAI Responses API (`api: "openai-responses"`)
 * and OpenAI Codex / ChatGPT OAuth (`api: "openai-codex-responses"`).
 */
export class OpenAIResponsesProvider implements LLMProvider {
	readonly name: string;
	readonly promptCacheTtlSeconds = 300;
	private readonly apiKey: string;
	private readonly baseURL: string;
	private readonly headers: Record<string, string>;
	private readonly codexMode: boolean;
	private readonly accountId?: string;
	private readonly fetchImpl: typeof fetch;

	constructor(options: OpenAIResponsesProviderOptions = {}) {
		this.codexMode = Boolean(options.codexMode);
		this.name = options.providerName ?? (this.codexMode ? "openai-codex" : "openai");
		this.apiKey = options.apiKey ?? "";
		this.baseURL =
			options.baseURL?.trim() || (this.codexMode ? DEFAULT_CODEX_BASE_URL : DEFAULT_OPENAI_RESPONSES_BASE_URL);
		this.headers = { ...(options.headers ?? {}) };
		this.accountId = options.accountId?.trim() || extractOpenAICodexAccountId(this.apiKey);
		this.fetchImpl = options.fetch ?? globalThis.fetch;
	}

	async *stream(request: GenerateRequest): AsyncGenerator<StreamEvent, void, unknown> {
		const { instructions, input } = buildOpenAIResponsesPayload(request, this.codexMode);
		const cacheKey = `${request.model}:${request.compiledPrompt.stablePrefixHash}`;

		yield {
			type: "start",
			provider: this.name,
			model: request.model,
			cacheKey,
			explicitCacheUsed: false,
		};

		const body: Record<string, unknown> = {
			model: request.model,
			stream: true,
			input,
			...(instructions ? { instructions } : {}),
			...(this.codexMode ? { store: false } : {}),
			...(request.temperature !== undefined && !this.codexMode ? { temperature: request.temperature } : {}),
			...(request.topP !== undefined && !this.codexMode ? { top_p: request.topP } : {}),
			...(request.maxTokens !== undefined && !this.codexMode ? { max_output_tokens: request.maxTokens } : {}),
		};

		const headers: Record<string, string> = {
			"Content-Type": "application/json",
			Accept: "text/event-stream",
			...(this.codexMode ? { "OpenAI-Beta": "responses=experimental", originator: "pi" } : {}),
			...this.headers,
		};
		if (this.apiKey && !Object.keys(headers).some((k) => k.toLowerCase() === "authorization")) {
			headers.Authorization = `Bearer ${this.apiKey}`;
		}
		if (
			this.codexMode &&
			this.accountId &&
			!Object.keys(headers).some((k) => k.toLowerCase() === "chatgpt-account-id")
		) {
			headers["chatgpt-account-id"] = this.accountId;
		}
		if (!this.codexMode && isGithubCopilotProvider(this.name)) {
			applyGithubCopilotHeaders(headers, input);
		}

		const endpoint = resolveResponsesEndpoint(this.baseURL, this.codexMode);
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
				throw new Error(`OpenAI Responses error (${this.name}): ${detail}`);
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
			let sawTerminalEvent = false;

			const processFrame = function* (dataLines: string[]): Generator<StreamEvent, void, unknown> {
				if (dataLines.length === 0) return;
				const payload = dataLines.join("\n").trim();
				if (!payload || payload === "[DONE]") return;
				let parsed: unknown;
				try {
					parsed = JSON.parse(payload);
				} catch (parseErr) {
					const detail = parseErr instanceof Error ? parseErr.message : String(parseErr);
					throw new Error(`OpenAI Responses stream returned malformed SSE JSON frame: ${detail}`);
				}
				const ev = asRecord(parsed);
				if (!ev) return;
				eventCount++;
				const evType = typeof ev.type === "string" ? ev.type : "";

				if (evType === "response.output_text.delta" && typeof ev.delta === "string" && ev.delta.length > 0) {
					content += ev.delta;
					yield { type: "text_delta", text: ev.delta };
					return;
				}
				if (
					(evType === "response.reasoning_summary_text.delta" || evType === "response.reasoning_text.delta") &&
					typeof ev.delta === "string" &&
					ev.delta.length > 0
				) {
					reasoning += ev.delta;
					yield { type: "reasoning_delta", text: ev.delta };
					return;
				}
				if (evType === "response.done" || evType === "response.completed" || evType === "response.incomplete") {
					sawTerminalEvent = true;
					const responseRec = asRecord(ev.response);
					if (typeof responseRec?.status === "string") {
						finishReason = responseRec.status;
					}
					const usageRec = asRecord(responseRec?.usage);
					if (usageRec) {
						const inputTokens = typeof usageRec.input_tokens === "number" ? usageRec.input_tokens : 0;
						const outputTokens = typeof usageRec.output_tokens === "number" ? usageRec.output_tokens : 0;
						const inputDetails = asRecord(usageRec.input_tokens_details);
						const outputDetails = asRecord(usageRec.output_tokens_details);
						const cacheReadTokens =
							typeof inputDetails?.cached_tokens === "number" ? inputDetails.cached_tokens : undefined;
						const reasoningTokens =
							typeof outputDetails?.reasoning_tokens === "number" ? outputDetails.reasoning_tokens : 0;
						latestUsage = normalizeUsage({
							inputTokens,
							outputTokens,
							cacheReadTokens,
							reasoningTokens,
							totalTokens:
								typeof usageRec.total_tokens === "number" ? usageRec.total_tokens : inputTokens + outputTokens,
						});
						yield { type: "usage", usage: latestUsage };
					}
					return;
				}
				if (evType === "response.failed" || evType === "error") {
					const respRec = asRecord(ev.response);
					throw new Error(extractErrorMessage(respRec ?? ev, "OpenAI Responses stream error"));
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
			if (!sawTerminalEvent) {
				throw new Error("OpenAI Responses stream ended prematurely without a terminal response completion event");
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
