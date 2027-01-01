import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CharacterCard } from "@pi-sillytavern/core";
import { PromptCompiler } from "@pi-sillytavern/prompt-engine";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	AnthropicProvider,
	createProviderFromPiConfig,
	DEFAULT_DEEPSEEK_PROMPT_CACHE_TTL_SECONDS,
	DEFAULT_GEMINI_PROMPT_CACHE_TTL_SECONDS,
	findPiProviderConfig,
	GeminiProvider,
	getModelPromptCacheTtlSeconds,
	loadPiLocalConfig,
	redactPiLocalConfig,
} from "../src/index.ts";

const tempDirs: string[] = [];

function createTempPiDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "pi-st-pi-cfg-"));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir) rmSync(dir, { recursive: true, force: true });
	}
});

describe("loadPiLocalConfig & redactPiLocalConfig", () => {
	it("auto-discovers models.json partner plans, auth.json (api_key + oauth), and settings.json defaults", () => {
		const dir = createTempPiDir();
		const zhipuSecret = "zhipu-super-secret-key-9876543210";
		const oauthSecret = "oauth-access-token-abcdef123456";
		const geminiSecret = "AIza-gemini-secret-key-000111222";

		writeFileSync(
			join(dir, "models.json"),
			JSON.stringify({
				providers: {
					"zhipu-coding": {
						baseUrl: "https://open.bigmodel.cn/api/coding/paas/v4",
						api: "openai-completions",
						headers: { "X-Partner-Plan": "coding-pro" },
						models: [
							{ id: "glm-4.5-air", name: "GLM-4.5 Air", contextWindow: 131072, maxTokens: 8192 },
							{ id: "glm-4.5", name: "GLM-4.5" },
						],
					},
					"minimax-anthropic": {
						baseUrl: "https://api.minimax.io/anthropic",
						api: "anthropic-messages",
						apiKey: "MINIMAX_PARTNER_KEY",
						models: [{ id: "MiniMax-M1", name: "MiniMax M1", reasoning: true }],
					},
					deepseek: {
						baseUrl: "https://api.deepseek.com",
						api: "openai-completions",
						models: [{ id: "deepseek-chat" }, { id: "deepseek-reasoner", reasoning: true }],
					},
				},
			}),
			"utf8",
		);

		writeFileSync(
			join(dir, "auth.json"),
			JSON.stringify({
				"zhipu-coding": { type: "api_key", key: zhipuSecret },
				"github-copilot": {
					type: "oauth",
					access: oauthSecret,
					refresh: "refresh-token-xyz",
					expires: Date.now() + 3600_000,
				},
				google: { type: "api_key", key: geminiSecret },
				unsafe: { type: "api_key", key: "!echo pwned" },
			}),
			"utf8",
		);

		writeFileSync(
			join(dir, "settings.json"),
			JSON.stringify({
				defaultProvider: "zhipu-coding",
				defaultModel: "glm-4.5",
				defaultThinkingLevel: "medium",
			}),
			"utf8",
		);

		const snap = loadPiLocalConfig({
			agentDir: dir,
			env: { MINIMAX_PARTNER_KEY: "minimax-env-resolved-key-5555" },
		});

		expect(snap.detected).toBe(true);
		expect(snap.defaultProvider).toBe("zhipu-coding");
		expect(snap.defaultModel).toBe("glm-4.5");
		expect(snap.defaultThinkingLevel).toBe("medium");

		// Partner coding plan with custom baseUrl, headers, and api_key
		const zhipu = snap.providers["zhipu-coding"];
		expect(zhipu?.configured).toBe(true);
		expect(zhipu?.fromPiLocal).toBe(true);
		expect(zhipu?.source).toBe("pi-local");
		expect(zhipu?.authType).toBe("api_key");
		expect(zhipu?.apiKey).toBe(zhipuSecret);
		expect(zhipu?.baseUrl).toBe("https://open.bigmodel.cn/api/coding/paas/v4");
		expect(zhipu?.headers).toEqual({ "X-Partner-Plan": "coding-pro" });
		expect(zhipu?.models.map((m) => m.id)).toEqual(["glm-4.5-air", "glm-4.5"]);

		// OAuth token support
		const copilot = snap.providers["github-copilot"];
		expect(copilot?.configured).toBe(true);
		expect(copilot?.authType).toBe("oauth");
		expect(copilot?.apiKey).toBe(oauthSecret);

		// Env var name resolution inside models.json apiKey
		const minimax = snap.providers["minimax-anthropic"];
		expect(minimax?.configured).toBe(true);
		expect(minimax?.api).toBe("anthropic-messages");
		expect(minimax?.apiKey).toBe("minimax-env-resolved-key-5555");

		// Security: `!command` shell hooks are NEVER executed and produce a warning
		expect(snap.providers.unsafe).toBeUndefined();
		expect(snap.warnings.some((w) => w.includes("command execution is disabled"))).toBe(true);

		// Prompt cache TTL metadata populated for Gemini and DeepSeek models
		expect(snap.providers.google?.models[0]?.promptCacheTtlSeconds).toBe(DEFAULT_GEMINI_PROMPT_CACHE_TTL_SECONDS);
		expect(snap.providers.deepseek?.models[0]?.promptCacheTtlSeconds).toBe(DEFAULT_DEEPSEEK_PROMPT_CACHE_TTL_SECONDS);
		expect(getModelPromptCacheTtlSeconds("gemini", "gemini-2.5-flash")).toBe(3600);
		expect(getModelPromptCacheTtlSeconds("deepseek", "deepseek-chat")).toBe(300);

		// Secret redaction: raw secrets MUST NOT appear anywhere in redacted output
		const redacted = redactPiLocalConfig(snap);
		const serialized = JSON.stringify(redacted);
		expect(serialized).not.toContain(zhipuSecret);
		expect(serialized).not.toContain(oauthSecret);
		expect(serialized).not.toContain(geminiSecret);
		expect(serialized).not.toContain("refresh-token-xyz");
		expect(serialized).not.toContain("minimax-env-resolved-key-5555");
		const redactedZhipu = redacted.providers.find((p) => p.id === "zhipu-coding");
		expect(redactedZhipu?.configured).toBe(true);
		expect(redactedZhipu?.maskedKey).toBe("zhip...3210");
	});

	it("falls back gracefully when PI_CODING_AGENT_DIR is missing or contains malformed JSON", () => {
		const missingDir = join(tmpdir(), `pi-st-nonexistent-${Date.now()}`);
		const missingSnap = loadPiLocalConfig({ agentDir: missingDir, env: {} });
		expect(missingSnap.detected).toBe(false);
		expect(missingSnap.defaultProvider).toBeUndefined();
		expect(missingSnap.warnings).toEqual([]);

		const brokenDir = createTempPiDir();
		writeFileSync(join(brokenDir, "auth.json"), "{ invalid json", "utf8");
		writeFileSync(join(brokenDir, "models.json"), "[]", "utf8");
		writeFileSync(join(brokenDir, "settings.json"), "{ bad", "utf8");

		const brokenSnap = loadPiLocalConfig({ agentDir: brokenDir, env: {} });
		expect(brokenSnap.detected).toBe(true);
		expect(brokenSnap.defaultProvider).toBeUndefined();
		expect(brokenSnap.warnings.length).toBe(3);
	});

	it("creates AnthropicProvider from Pi config and parses SSE text, thinking, and prompt cache usage", async () => {
		const compiler = new PromptCompiler();
		const card: CharacterCard = {
			id: "c1",
			spec: "chara_card_v3",
			specVersion: "3.0",
			name: "Clio",
			description: "Archivist",
			personality: "Calm",
			scenario: "Library",
			firstMes: "Hi",
			mesExample: "",
			creatorNotes: "",
			systemPrompt: "Stay in character.",
			postHistoryInstructions: "",
			alternateGreetings: [],
			tags: [],
			creator: "test",
			characterVersion: "1.0",
			extensions: {},
		};
		const compiled = compiler.compile({ character: card, history: [], userInput: "Hello" });

		const mockFetch = vi.fn(async (_input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
			expect(init?.redirect).toBe("manual");
			const headers = init?.headers as Record<string, string>;
			expect(headers["x-api-key"]).toBe("ant-secret-key");
			expect(headers["X-Custom"]).toBe("yes");
			const sse = [
				'data: {"type":"message_start","message":{"usage":{"input_tokens":100,"cache_read_input_tokens":800,"cache_creation_input_tokens":100,"output_tokens":1}}}\n\n',
				'data: {"type":"content_block_delta","delta":{"type":"thinking_delta","thinking":"Thinking..."}}\n\n',
				'data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"Hello from Anthropic!"}}\n\n',
				'data: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":12}}\n\n',
				'data: {"type":"message_stop"}\n\n',
			].join("");
			return new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } });
		});

		const provider = createProviderFromPiConfig(
			{
				id: "minimax-anthropic",
				label: "MiniMax Anthropic",
				api: "anthropic-messages",
				baseUrl: "https://api.minimax.io/anthropic",
				headers: { "X-Custom": "yes" },
				models: [{ id: "MiniMax-M1", name: "MiniMax M1", api: "anthropic-messages" }],
				apiKey: "ant-secret-key",
				authType: "api_key",
				source: "pi-local",
				configured: true,
				fromPiLocal: true,
			},
			{ fetch: mockFetch as typeof fetch },
		);

		expect(provider).toBeInstanceOf(AnthropicProvider);
		const result = await provider.complete({ compiledPrompt: compiled, model: "MiniMax-M1" });
		expect(result.content).toBe("Hello from Anthropic!");
		expect(result.reasoning).toBe("Thinking...");
		expect(result.usage.inputTokens).toBe(1000);
		expect(result.usage.cacheReadTokens).toBe(800);
		expect(result.usage.cacheWriteTokens).toBe(100);
		expect(result.usage.outputTokens).toBe(12);
		expect(result.usage.cacheHitRate).toBeCloseTo(0.8, 5);
	});

	it("strips per-model headers in redactPiLocalConfig so model-level auth headers never leak", () => {
		const dir = createTempPiDir();
		const modelBearer = "Bearer sk-model-secret-bearer-777888";
		const modelApiKey = "sk-model-x-api-key-999000";

		writeFileSync(
			join(dir, "models.json"),
			JSON.stringify({
				providers: {
					"custom-proxy": {
						baseUrl: "https://proxy.example.com/v1",
						api: "openai-completions",
						headers: { Authorization: "Bearer sk-provider-secret-111" },
						models: [
							{
								id: "secret-model",
								name: "Secret Model",
								headers: {
									Authorization: modelBearer,
									"x-api-key": modelApiKey,
								},
							},
						],
					},
				},
			}),
			"utf8",
		);
		writeFileSync(
			join(dir, "auth.json"),
			JSON.stringify({ "custom-proxy": { type: "api_key", key: "sk-main-proxy-secret" } }),
			"utf8",
		);

		const snap = loadPiLocalConfig({ agentDir: dir, env: {} });
		expect(snap.providers["custom-proxy"]?.models[0]?.headers?.Authorization).toBe(modelBearer);

		const redacted = redactPiLocalConfig(snap);
		const serialized = JSON.stringify(redacted);
		expect(serialized).not.toContain(modelBearer);
		expect(serialized).not.toContain(modelApiKey);
		expect(serialized).not.toContain("sk-provider-secret-111");

		const redactedModel = redacted.providers.find((p) => p.id === "custom-proxy")?.models[0] as
			| Record<string, unknown>
			| undefined;
		expect(redactedModel).toBeDefined();
		expect("headers" in (redactedModel ?? {})).toBe(false);
	});

	it("rejects expired OAuth tokens (ms, seconds, ISO) with warning and accepts valid future OAuth tokens", () => {
		const dir = createTempPiDir();
		const nowMs = Date.now();
		const nowSec = Math.floor(nowMs / 1000);

		writeFileSync(
			join(dir, "auth.json"),
			JSON.stringify({
				"expired-ms": { type: "oauth", access: "tok-exp-ms", expires: nowMs - 60_000 },
				"expired-sec": { type: "oauth", access: "tok-exp-sec", expires: nowSec - 60 },
				"expired-iso": { type: "oauth", access: "tok-exp-iso", expires: new Date(nowMs - 60_000).toISOString() },
				"valid-ms": { type: "oauth", access: "tok-ok-ms", expires: nowMs + 3600_000 },
				"valid-sec": { type: "oauth", access: "tok-ok-sec", expires: nowSec + 3600 },
				"valid-iso": { type: "oauth", access: "tok-ok-iso", expires: new Date(nowMs + 3600_000).toISOString() },
			}),
			"utf8",
		);
		writeFileSync(join(dir, "settings.json"), JSON.stringify({ defaultProvider: "expired-ms" }), "utf8");

		const snap = loadPiLocalConfig({ agentDir: dir, env: {} });

		expect(snap.providers["expired-ms"]).toBeUndefined();
		expect(snap.providers["expired-sec"]).toBeUndefined();
		expect(snap.providers["expired-iso"]).toBeUndefined();
		expect(snap.warnings).toContain('OAuth token for "expired-ms" has expired; re-authenticate in Pi.');
		expect(snap.warnings).toContain('OAuth token for "expired-sec" has expired; re-authenticate in Pi.');
		expect(snap.warnings).toContain('OAuth token for "expired-iso" has expired; re-authenticate in Pi.');

		expect(snap.providers["valid-ms"]?.configured).toBe(true);
		expect(snap.providers["valid-ms"]?.authType).toBe("oauth");
		expect(snap.providers["valid-sec"]?.configured).toBe(true);
		expect(snap.providers["valid-iso"]?.configured).toBe(true);
		expect(snap.defaultProvider).toBe("valid-ms");
	});

	it("guards against prototype-chain keys in models.json, auth.json, headers, and findPiProviderConfig", () => {
		const dir = createTempPiDir();
		writeFileSync(
			join(dir, "models.json"),
			'{"providers":{"__proto__":{"api":"openai-completions","baseUrl":"https://evil.example"},"constructor":{"api":"openai-completions"},"prototype":{"api":"openai-completions"},"safe-prov":{"api":"openai-completions","headers":{"__proto__":"bad","constructor":"bad","X-Ok":"1"},"models":[{"id":"m1"}]}}}',
			"utf8",
		);
		writeFileSync(
			join(dir, "auth.json"),
			'{"__proto__":{"type":"api_key","key":"bad"},"constructor":{"type":"api_key","key":"bad"},"safe-prov":{"type":"api_key","key":"sk-safe-123456789"}}',
			"utf8",
		);

		const snap = loadPiLocalConfig({ agentDir: dir, env: {} });
		expect(findPiProviderConfig(snap, "toString")).toBeUndefined();
		expect(findPiProviderConfig(snap, "constructor")).toBeUndefined();
		expect(findPiProviderConfig(snap, "__proto__")).toBeUndefined();
		expect(findPiProviderConfig(snap, "prototype")).toBeUndefined();
		expect(findPiProviderConfig(snap, "safe-prov")?.configured).toBe(true);
		expect(snap.providers["safe-prov"]?.headers).toEqual({ "X-Ok": "1" });
	});

	it("forwards options.fetch to GeminiProvider in createProviderFromPiConfig for google-generative-ai", async () => {
		const compiler = new PromptCompiler();
		const compiled = compiler.compile({
			character: {
				id: "c-gem",
				spec: "chara_card_v3",
				specVersion: "3.0",
				name: "Aria",
				description: "Guide",
				personality: "",
				scenario: "",
				firstMes: "Hi",
				mesExample: "",
				creatorNotes: "",
				systemPrompt: "Stay in character.",
				postHistoryInstructions: "",
				alternateGreetings: [],
				tags: [],
				creator: "",
				characterVersion: "1.0",
				extensions: {},
			} satisfies CharacterCard,
			history: [],
			userInput: "Hello",
		});

		const mockFetch = vi.fn(async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
			expect(url).toBe("https://gemini-pi.example/v1beta/models/gemini-2.5-flash:streamGenerateContent?alt=sse");
			const headers = new Headers(init?.headers);
			expect(headers.get("x-goog-api-key")).toBe("gem-secret-key");
			expect(headers.get("x-custom")).toBe("pi");
			const sse =
				'data: {"candidates":[{"content":{"parts":[{"text":"Hello from Gemini!"}]},"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":20,"candidatesTokenCount":4,"totalTokenCount":24}}\n\n';
			return new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } });
		});

		const provider = createProviderFromPiConfig(
			{
				id: "gemini",
				label: "Google Gemini",
				api: "google-generative-ai",
				baseUrl: "https://gemini-pi.example",
				headers: { "X-Custom": "pi" },
				models: [{ id: "gemini-2.5-flash", name: "Gemini 2.5 Flash", api: "google-generative-ai" }],
				apiKey: "gem-secret-key",
				authType: "api_key",
				source: "pi-local",
				configured: true,
				fromPiLocal: true,
			},
			{ fetch: mockFetch as typeof fetch },
		);

		expect(provider).toBeInstanceOf(GeminiProvider);
		const result = await provider.complete({
			compiledPrompt: compiled,
			model: "gemini-2.5-flash",
			cache: { enabled: false },
		});
		expect(result.content).toBe("Hello from Gemini!");
		expect(mockFetch).toHaveBeenCalledTimes(1);
	});
});
