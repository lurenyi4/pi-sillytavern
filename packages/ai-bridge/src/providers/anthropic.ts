import { type CompiledPrompt, type PromptMessage, stripReasoningTags } from "@pi-sillytavern/prompt-engine";
import { isSameOriginUrl } from "../pi-config-types.ts";
import type { GenerateRequest, GenerateResult, LLMProvider, StreamEvent, UsageMetrics } from "../types.ts";
import { collectStreamCompletion, createEmptyUsage, normalizeUsage } from "../usage.ts";
import { applyGithubCopilotHeaders, isGithubCopilotProvider } from "./copilot-headers.ts";

export interface AnthropicProviderOptions {
	apiKey?: string;
	authType?: "api_key" | "oauth";
	baseURL?: string;
	providerName?: string;
	headers?: Record<string, string>;
	/** Optional Anthropic API version header (default: "2023-06-01"). */
	anthropicVersion?: string;
	/** Optional custom fetch implementation (e.g. SSRF-safe pinned-IP fetch). */
	fetch?: typeof fetch;
}

export const DEFAULT_ANTHROPIC_BASE_URL = "https://api.anthropic.com";
const DEFAULT_ANTHROPIC_VERSION = "2023-06-01";
const DEFAULT_ANTHROPIC_MAX_TOKENS = 4096;
export const DEFAULT_ANTHROPIC_PROMPT_CACHE_TTL_SECONDS = 300;
const CLAUDE_CODE_IDENTITY_TEXT = "You are Claude Code, Anthropic's official CLI for Claude.";
const CLAUDE_CODE_BETA = "claude-code-20250219";
const ANTHROPIC_OAUTH_BETA = "oauth-2025-04-20";
const DEFAULT_CLAUDE_CLI_USER_AGENT = "claude-cli/2.1.75";
const DEFAULT_CLAUDE_CLI_X_APP = "cli";

function mergeBetaFlags(headers: Record<string, string>, requiredFlags: readonly string[]): void {
	const existingBetaKey = Object.keys(headers).find((k) => k.toLowerCase() === "anthropic-beta");
	const existingTokens = existingBetaKey
		? headers[existingBetaKey]
				.split(",")
				.map((t) => t.trim())
				.filter(Boolean)
		: [];
	const merged = [...existingTokens];
	for (const flag of requiredFlags) {
		if (!merged.includes(flag)) {
			merged.push(flag);
		}
	}
	headers[existingBetaKey ?? "anthropic-beta"] = merged.join(",");
}

/**
 * Applies Anthropic API-key, Anthropic OAuth (`sk-ant-oat*`), or GitHub Copilot Claude
 * authentication & identity headers without clobbering explicit caller-supplied overrides.
 */
export function applyAnthropicAuthHeaders(
	headers: Record<string, string>,
	options: {
		providerName: string;
		authType: "api_key" | "oauth";
		apiKey: string;
		messages?: ReadonlyArray<{ role: string }>;
	},
): { isGithubCopilot: boolean; isAnthropicOAuth: boolean } {
	const isGithubCopilot = isGithubCopilotProvider(options.providerName);
	const isAnthropicOAuth = !isGithubCopilot && (options.authType === "oauth" || options.apiKey.includes("sk-ant-oat"));
	const hasHeader = (name: string) => Object.keys(headers).some((k) => k.toLowerCase() === name);

	if (options.apiKey && !hasHeader("x-api-key") && !hasHeader("authorization")) {
		if (isAnthropicOAuth || isGithubCopilot) {
			headers.Authorization = `Bearer ${options.apiKey}`;
		} else {
			headers["x-api-key"] = options.apiKey;
		}
	}

	if (isAnthropicOAuth) {
		mergeBetaFlags(headers, [CLAUDE_CODE_BETA, ANTHROPIC_OAUTH_BETA]);
		if (!hasHeader("user-agent")) {
			headers["user-agent"] = DEFAULT_CLAUDE_CLI_USER_AGENT;
		}
		if (!hasHeader("x-app")) {
			headers["x-app"] = DEFAULT_CLAUDE_CLI_X_APP;
		}
	} else if (isGithubCopilot) {
		applyGithubCopilotHeaders(headers, options.messages ?? [{ role: "user" }]);
	}

	return { isGithubCopilot, isAnthropicOAuth };
}

interface AnthropicMessage {
	role: "user" | "assistant";
	content: string;
}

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

function buildAnthropicPayload(request: GenerateRequest): {
	system?: string;
	messages: AnthropicMessage[];
	stablePrefixHash: string;
} {
	const compiled = request.compiledPrompt;
	const prefixEnd = resolveStablePrefixEndIndex(compiled);
	const prefixSlice = compiled.allMessages.slice(0, prefixEnd);
	const suffixSlice = compiled.allMessages.slice(prefixEnd);

	const systemParts: string[] = [];
	const conversationBlocks: PromptMessage[] = [];

	// Only extract stable Tier 0 `role: "system"` blocks from the stable prefix into `body.system`.
	// All post-prefix / Tier 2 `role: "system"` blocks (depth-spliced injections, dynamic lorebooks,
	// MVU snapshots, `postHistoryInstructions`) stay in `messages` at their exact wire position so
	// `body.system` remains KV-cache-invariant across turns and wire-order depth splicing is preserved.
	for (const block of prefixSlice) {
		if (block.tier === 0 && block.role === "system") {
			if (block.content) systemParts.push(block.content);
		} else {
			conversationBlocks.push(block);
		}
	}
	for (const block of suffixSlice) {
		conversationBlocks.push(block);
	}

	const rawMessages: AnthropicMessage[] = [];
	for (const msg of conversationBlocks) {
		const rawContent = msg.role === "assistant" ? stripReasoningTags(msg.content) : msg.content;
		if (!rawContent) continue;
		const role: "user" | "assistant" = msg.role === "assistant" ? "assistant" : "user";
		const text = msg.role === "system" ? `[System Note]\n${rawContent}` : rawContent;
		const last = rawMessages[rawMessages.length - 1];
		if (last && last.role === role) {
			last.content = `${last.content}\n\n${text}`;
		} else {
			rawMessages.push({ role, content: text });
		}
	}

	if (rawMessages.length === 0) {
		rawMessages.push({ role: "user", content: "Hello." });
	} else if (rawMessages[0].role !== "user") {
		rawMessages.unshift({ role: "user", content: "(conversation begins)" });
	}

	return {
		...(systemParts.length > 0 ? { system: systemParts.join("\n\n") } : {}),
		messages: rawMessages,
		stablePrefixHash: compiled.stablePrefixHash,
	};
}

function resolveMessagesEndpoint(baseURL: string): string {
	const trimmed = baseURL.replace(/\/+$/, "");
	if (trimmed.endsWith("/v1/messages")) return trimmed;
	if (trimmed.endsWith("/v1")) return `${trimmed}/messages`;
	return `${trimmed}/v1/messages`;
}

function extractErrorMessage(parsed: unknown, fallback: string): string {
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

/**
 * Native-fetch Anthropic Messages API streaming provider (`api: "anthropic-messages"`).
 *
 * Supports official Anthropic endpoints and Pi-configured Anthropic-compatible partner
 * coding plan endpoints with custom `baseURL` and `headers`, prompt cache metrics
 * (`cache_read_input_tokens` / `cache_creation_input_tokens`), and fail-closed HTTP handling.
 */
export class AnthropicProvider implements LLMProvider {
	readonly name: string;
	readonly promptCacheTtlSeconds = DEFAULT_ANTHROPIC_PROMPT_CACHE_TTL_SECONDS;
	private readonly apiKey: string;
	private readonly authType: "api_key" | "oauth";
	private readonly baseURL: string;
	private readonly headers: Record<string, string>;
	private readonly anthropicVersion: string;
	private readonly fetchImpl: typeof fetch;

	constructor(options: AnthropicProviderOptions = {}) {
		this.name = options.providerName ?? "anthropic";
		const trimmedBaseURL = options.baseURL?.trim() || undefined;
		this.baseURL = trimmedBaseURL || DEFAULT_ANTHROPIC_BASE_URL;
		const allowEnvFallback = isSameOriginUrl(trimmedBaseURL, DEFAULT_ANTHROPIC_BASE_URL);
		this.apiKey = options.apiKey ?? (allowEnvFallback ? (process.env.ANTHROPIC_API_KEY ?? "") : "");
		this.authType = options.authType ?? "api_key";
		this.headers = { ...(options.headers ?? {}) };
		this.anthropicVersion = options.anthropicVersion ?? DEFAULT_ANTHROPIC_VERSION;
		this.fetchImpl = options.fetch ?? globalThis.fetch;
	}

	async *stream(request: GenerateRequest): AsyncGenerator<StreamEvent, void, unknown> {
		const { system, messages, stablePrefixHash } = buildAnthropicPayload(request);
		const cacheKey = `${request.model}:${stablePrefixHash}`;

		yield {
			type: "start",
			provider: this.name,
			model: request.model,
			cacheKey,
			explicitCacheUsed: false,
		};

		const usePromptCache = request.cache?.enabled !== false;
		const headers: Record<string, string> = {
			"content-type": "application/json",
			"anthropic-version": this.anthropicVersion,
			...this.headers,
		};
		const { isAnthropicOAuth } = applyAnthropicAuthHeaders(headers, {
			providerName: this.name,
			authType: this.authType,
			apiKey: this.apiKey,
			messages,
		});

		const body: Record<string, unknown> = {
			model: request.model,
			max_tokens: request.maxTokens ?? DEFAULT_ANTHROPIC_MAX_TOKENS,
			stream: true,
			messages,
		};
		if (isAnthropicOAuth) {
			const systemBlocks: Array<Record<string, unknown>> = [
				{
					type: "text",
					text: CLAUDE_CODE_IDENTITY_TEXT,
					...(usePromptCache ? { cache_control: { type: "ephemeral" } } : {}),
				},
			];
			if (system) {
				systemBlocks.push({
					type: "text",
					text: system,
					...(usePromptCache ? { cache_control: { type: "ephemeral" } } : {}),
				});
			}
			body.system = systemBlocks;
		} else if (system) {
			body.system = usePromptCache ? [{ type: "text", text: system, cache_control: { type: "ephemeral" } }] : system;
		}
		if (request.temperature !== undefined) body.temperature = request.temperature;
		if (request.topP !== undefined) body.top_p = request.topP;
		if (request.topK !== undefined) body.top_k = request.topK;
		if (request.stopSequences && request.stopSequences.length > 0) {
			body.stop_sequences = request.stopSequences;
		}

		const endpoint = resolveMessagesEndpoint(this.baseURL);
		let content = "";
		let reasoning = "";
		let finishReason: string | undefined;
		let inputTokens = 0;
		let outputTokens = 0;
		let cacheReadTokens: number | undefined;
		let cacheWriteTokens = 0;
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
						detail = extractErrorMessage(JSON.parse(raw), detail);
					}
				} catch {
					// Keep HTTP status detail
				}
				throw new Error(`Anthropic provider error (${this.name}): ${detail}`);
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
			let sawMessageStop = false;

			const processLine = (rawLine: string): StreamEvent | undefined => {
				const line = rawLine.trim();
				if (!line.startsWith("data:")) return undefined;
				const payloadStr = line.slice(5).trim();
				if (!payloadStr || payloadStr === "[DONE]") return undefined;

				let parsed: unknown;
				try {
					parsed = JSON.parse(payloadStr);
				} catch (parseErr) {
					const detail = parseErr instanceof Error ? parseErr.message : String(parseErr);
					throw new Error(`Anthropic stream returned malformed SSE JSON frame: ${detail}`);
				}
				if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
				eventCount++;

				const evt = parsed as Record<string, unknown>;
				const evtType = evt.type;
				if (evtType === "error") {
					throw new Error(extractErrorMessage(evt, "Anthropic stream returned an error event"));
				}
				if (evtType === "message_start" && evt.message && typeof evt.message === "object") {
					const usageObj = (evt.message as Record<string, unknown>).usage as Record<string, unknown> | undefined;
					if (usageObj) {
						const baseInput = typeof usageObj.input_tokens === "number" ? usageObj.input_tokens : 0;
						cacheReadTokens =
							typeof usageObj.cache_read_input_tokens === "number" ? usageObj.cache_read_input_tokens : undefined;
						cacheWriteTokens =
							typeof usageObj.cache_creation_input_tokens === "number" ? usageObj.cache_creation_input_tokens : 0;
						inputTokens = baseInput + (cacheReadTokens ?? 0) + cacheWriteTokens;
						if (typeof usageObj.output_tokens === "number") {
							outputTokens = usageObj.output_tokens;
						}
						latestUsage = normalizeUsage({ inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens });
						return { type: "usage", usage: latestUsage };
					}
				} else if (evtType === "content_block_delta" && evt.delta && typeof evt.delta === "object") {
					const delta = evt.delta as Record<string, unknown>;
					if (delta.type === "text_delta" && typeof delta.text === "string" && delta.text) {
						content += delta.text;
						return { type: "text_delta", text: delta.text };
					}
					if (delta.type === "thinking_delta" && typeof delta.thinking === "string" && delta.thinking) {
						reasoning += delta.thinking;
						return { type: "reasoning_delta", text: delta.thinking };
					}
				} else if (evtType === "message_delta") {
					const delta = evt.delta as Record<string, unknown> | undefined;
					if (delta && typeof delta.stop_reason === "string" && delta.stop_reason.length > 0) {
						finishReason = delta.stop_reason;
					}
					const usageObj = evt.usage as Record<string, unknown> | undefined;
					if (usageObj && typeof usageObj.output_tokens === "number") {
						outputTokens = usageObj.output_tokens;
						latestUsage = normalizeUsage({ inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens });
						return { type: "usage", usage: latestUsage };
					}
				} else if (evtType === "message_stop") {
					sawMessageStop = true;
				}
				return undefined;
			};

			try {
				while (true) {
					const { done, value } = await reader.read();
					if (done) {
						buffer += decoder.decode();
						if (buffer.length > 0) {
							for (const rawLine of buffer.split(/\r?\n/)) {
								const streamEvent = processLine(rawLine);
								if (streamEvent) yield streamEvent;
							}
							buffer = "";
						}
						break;
					}
					if (request.signal?.aborted) {
						throw new Error("Generation aborted");
					}
					buffer += decoder.decode(value, { stream: true });
					const lines = buffer.split(/\r?\n/);
					buffer = lines.pop() ?? "";

					for (const rawLine of lines) {
						const streamEvent = processLine(rawLine);
						if (streamEvent) yield streamEvent;
					}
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
			if (!sawMessageStop && finishReason === undefined) {
				throw new Error("Anthropic stream ended prematurely without a terminal message_stop or stop_reason");
			}

			yield {
				type: "done",
				content,
				...(reasoning ? { reasoning } : {}),
				usage: latestUsage,
				...(finishReason ? { finishReason } : {}),
			};
		} catch (err) {
			const error = err instanceof Error ? err : new Error(String(err));
			yield { type: "error", error };
			throw error;
		}
	}

	async complete(request: GenerateRequest): Promise<GenerateResult> {
		return collectStreamCompletion(this.name, request.model, this.stream(request));
	}
}
