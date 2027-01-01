import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { registerOAuthProvider, resetOAuthProviders } from "@mariozechner/pi-ai/oauth";
import type { CharacterCard } from "@pi-sillytavern/core";
import { type CompiledPrompt, PromptCompiler } from "@pi-sillytavern/prompt-engine";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	AnthropicProvider,
	createPiOAuthRetryFetch,
	createProviderFromPiConfig,
	DEFAULT_DEEPSEEK_PROMPT_CACHE_TTL_SECONDS,
	DEFAULT_GEMINI_PROMPT_CACHE_TTL_SECONDS,
	DEFAULT_OAUTH_REFRESH_LEEWAY_MS,
	DeepSeekProvider,
	ensureFreshPiProviderAuth,
	findPiProviderConfig,
	GeminiProvider,
	GoogleCloudCodeAssistProvider,
	getModelPromptCacheTtlSeconds,
	loadPiLocalConfig,
	OpenAIResponsesProvider,
	redactPiLocalConfig,
	refreshExpiringPiOAuthProviders,
	resolveSdkOAuthProvider,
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

	it("resolves google-ai-ultra, google-gemini-cli, google-antigravity, and openai-codex from auth.json without models.json", () => {
		const dir = createTempPiDir();
		const jwtPayload = Buffer.from(
			JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "acct_codex_123" } }),
		).toString("base64url");
		const codexJwt = `eyJhbGciOiJSUzI1NiJ9.${jwtPayload}.sig`;

		writeFileSync(
			join(dir, "auth.json"),
			JSON.stringify({
				"google-ai-ultra": {
					type: "oauth",
					access: "ya29.google-ai-ultra-access-secret-111",
					refresh: "1//google-ai-ultra-refresh-secret-222",
					expires: Date.now() + 3600_000,
				},
				"google-gemini-cli": {
					type: "oauth",
					access: "ya29.gemini-cli-access-333",
					refresh: "1//gemini-cli-refresh-444",
					expires: Date.now() + 3600_000,
					projectId: "proj-gemini-cli-99",
				},
				"google-antigravity": {
					type: "oauth",
					access: "ya29.antigravity-access-555",
					refresh: "1//antigravity-refresh-666",
					expires: Date.now() + 3600_000,
					projectId: "proj-antigravity-88",
				},
				"openai-codex": {
					type: "oauth",
					access: codexJwt,
					refresh: "rt_codex_secret_777",
					expires: Date.now() + 3600_000,
				},
			}),
			"utf8",
		);

		const snap = loadPiLocalConfig({ agentDir: dir, env: {} });
		expect(snap.detected).toBe(true);
		expect(snap.warnings).toEqual([]);

		// google-ai-ultra
		const ultra = snap.providers["google-ai-ultra"];
		expect(ultra?.configured).toBe(true);
		expect(ultra?.fromPiLocal).toBe(true);
		expect(ultra?.authType).toBe("oauth");
		expect(ultra?.oauthStatus).toBe("active");
		expect(ultra?.api).toBe("google-generative-ai");
		expect(ultra?.baseUrl).toBe("https://generativelanguage.googleapis.com");
		expect(ultra?.models.length).toBeGreaterThan(0);
		expect(ultra?.models.some((m) => m.id.startsWith("gemini-"))).toBe(true);

		// google-gemini-cli
		const cli = snap.providers["google-gemini-cli"];
		expect(cli?.configured).toBe(true);
		expect(cli?.api).toBe("google-gemini-cli");
		expect(cli?.baseUrl).toBe("https://cloudcode-pa.googleapis.com");
		expect(cli?.oauthProjectId).toBe("proj-gemini-cli-99");
		expect(cli?.headers?.["User-Agent"]).toContain("google-cloud-sdk");
		expect(cli?.models.length).toBeGreaterThan(0);

		// google-antigravity
		const ag = snap.providers["google-antigravity"];
		expect(ag?.configured).toBe(true);
		expect(ag?.api).toBe("google-gemini-cli");
		expect(ag?.baseUrl).toBe("https://daily-cloudcode-pa.sandbox.googleapis.com");
		expect(ag?.headers?.["User-Agent"]).toContain("antigravity/");
		expect(ag?.models.length).toBeGreaterThan(0);

		// openai-codex (from @mariozechner/pi-ai built-in catalog)
		const codex = snap.providers["openai-codex"];
		expect(codex?.configured).toBe(true);
		expect(codex?.api).toBe("openai-codex-responses");
		expect(codex?.baseUrl).toBe("https://chatgpt.com/backend-api");
		expect(codex?.oauthAccountId).toBe("acct_codex_123");
		expect(codex?.models.length).toBeGreaterThan(0);

		// Strict secret redaction
		const redacted = redactPiLocalConfig(snap);
		const serialized = JSON.stringify(redacted);
		expect(serialized).not.toContain("ya29.google-ai-ultra-access-secret-111");
		expect(serialized).not.toContain("1//google-ai-ultra-refresh-secret-222");
		expect(serialized).not.toContain("rt_codex_secret_777");
		expect(serialized).not.toContain(codexJwt);
		const redactedUltra = redacted.providers.find((p) => p.id === "google-ai-ultra");
		expect(redactedUltra?.oauthStatus).toBe("active");
		expect(redactedUltra?.models.length).toBeGreaterThan(0);
	});

	it("auto-refreshes expired OAuth token with refresh token, atomically persists auth.json, and redacts secrets", async () => {
		const dir = createTempPiDir();
		const oldAccess = "ya29.expired-ultra-token-old";
		const oldRefresh = "1//ultra-refresh-token-initial";
		const newAccess = "ya29.fresh-ultra-token-new-999";
		const newRefresh = "1//ultra-refresh-token-rotated-888";

		writeFileSync(
			join(dir, "auth.json"),
			JSON.stringify(
				{
					"google-ai-ultra": {
						type: "oauth",
						access: oldAccess,
						refresh: oldRefresh,
						clientId: "test-google-client-id",
						expires: Date.now() - 120_000,
						email: "user@example.com",
					},
					deepseek: {
						type: "api_key",
						key: "sk-unrelated-deepseek-key",
					},
				},
				null,
				2,
			),
			"utf8",
		);

		const snap = loadPiLocalConfig({ agentDir: dir, env: {} });
		expect(snap.warnings).toEqual([]);
		const ultra = snap.providers["google-ai-ultra"];
		expect(ultra?.configured).toBe(true);
		expect(ultra?.oauthStatus).toBe("refreshable");

		const mockFetch = vi.fn(async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
			expect(url).toBe("https://oauth2.googleapis.com/token");
			expect(init?.method).toBe("POST");
			expect(init?.redirect).toBe("manual");
			const bodyStr = String(init?.body ?? "");
			const form = new URLSearchParams(bodyStr);
			if (!form.get("client_id")) {
				return new Response(JSON.stringify({ error: "invalid_request", error_description: "Missing client_id" }), {
					status: 400,
					headers: { "content-type": "application/json" },
				});
			}
			expect(form.get("client_id")).toBe("test-google-client-id");
			expect(form.get("grant_type")).toBe("refresh_token");
			expect(form.get("refresh_token")).toBe(oldRefresh);
			return new Response(
				JSON.stringify({
					access_token: newAccess,
					refresh_token: newRefresh,
					expires_in: 3600,
					token_type: "Bearer",
				}),
				{ status: 200, headers: { "content-type": "application/json" } },
			);
		});

		const refreshed = await ensureFreshPiProviderAuth(snap, "google-ai-ultra", {
			fetch: mockFetch as typeof fetch,
		});
		expect(refreshed.refreshed).toBe(true);
		expect(refreshed.apiKey).toBe(newAccess);
		expect(snap.providers["google-ai-ultra"]?.apiKey).toBe(newAccess);
		expect(snap.providers["google-ai-ultra"]?.oauthStatus).toBe("active");
		expect(mockFetch).toHaveBeenCalledTimes(1);

		// Verify atomic write-back to auth.json preserves unrelated entries and extra fields
		const onDisk = JSON.parse(readFileSync(join(dir, "auth.json"), "utf8")) as Record<string, Record<string, unknown>>;
		expect(onDisk["google-ai-ultra"]?.access).toBe(newAccess);
		expect(onDisk["google-ai-ultra"]?.refresh).toBe(newRefresh);
		expect(onDisk["google-ai-ultra"]?.email).toBe("user@example.com");
		expect(Number(onDisk["google-ai-ultra"]?.expires)).toBeGreaterThan(Date.now());
		expect(onDisk.deepseek?.key).toBe("sk-unrelated-deepseek-key");

		// Redaction must never leak old or new tokens
		const redactedText = JSON.stringify(redactPiLocalConfig(snap));
		expect(redactedText).not.toContain(oldAccess);
		expect(redactedText).not.toContain(oldRefresh);
		expect(redactedText).not.toContain(newAccess);
		expect(redactedText).not.toContain(newRefresh);
	});

	it("surfaces clear warning for expired OAuth token without refresh token without crashing", () => {
		const dir = createTempPiDir();
		writeFileSync(
			join(dir, "auth.json"),
			JSON.stringify({
				"google-ai-ultra": {
					type: "oauth",
					access: "ya29.dead-no-refresh",
					expires: Date.now() - 60_000,
				},
			}),
			"utf8",
		);

		const snap = loadPiLocalConfig({ agentDir: dir, env: {} });
		expect(snap.warnings.some((w) => w.includes('OAuth token for "google-ai-ultra" has expired'))).toBe(true);
		expect(snap.providers["google-ai-ultra"]).toBeUndefined();
	});

	it("routes OAuth Bearer auth across GeminiProvider (google-ai-ultra), GoogleCloudCodeAssistProvider (google-gemini-cli), and OpenAIResponsesProvider (openai-codex)", async () => {
		const compiler = new PromptCompiler();
		const compiled = compiler.compile({
			character: {
				id: "c-oauth",
				spec: "chara_card_v3",
				specVersion: "3.0",
				name: "Nova",
				description: "Assistant",
				personality: "",
				scenario: "",
				firstMes: "Hello",
				mesExample: "",
				creatorNotes: "",
				systemPrompt: "Be helpful.",
				postHistoryInstructions: "",
				alternateGreetings: [],
				tags: [],
				creator: "",
				characterVersion: "1.0",
				extensions: {},
			} satisfies CharacterCard,
			history: [],
			userInput: "Ping",
		});

		// 1. google-ai-ultra -> GeminiProvider with Authorization: Bearer (not x-goog-api-key)
		const ultraFetch = vi.fn(async (_input: string | URL | Request, init?: RequestInit): Promise<Response> => {
			const headers = new Headers(init?.headers);
			expect(headers.get("authorization")).toBe("Bearer ya29.ultra-bearer-tok");
			expect(headers.get("x-goog-api-key")).toBeNull();
			const sse =
				'data: {"candidates":[{"content":{"parts":[{"text":"Ultra OK"}]},"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":10,"candidatesTokenCount":2,"totalTokenCount":12}}\n\n';
			return new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } });
		});
		const ultraProv = createProviderFromPiConfig(
			{
				id: "google-ai-ultra",
				label: "Google AI Ultra (OAuth)",
				api: "google-generative-ai",
				baseUrl: "https://generativelanguage.googleapis.com",
				models: [{ id: "gemini-2.5-pro", name: "Gemini 2.5 Pro", api: "google-generative-ai" }],
				apiKey: "ya29.ultra-bearer-tok",
				authType: "oauth",
				source: "pi-local",
				configured: true,
				fromPiLocal: true,
			},
			{ fetch: ultraFetch as typeof fetch },
		);
		expect(ultraProv).toBeInstanceOf(GeminiProvider);
		const ultraRes = await ultraProv.complete({
			compiledPrompt: compiled,
			model: "gemini-2.5-pro",
			cache: { enabled: false },
		});
		expect(ultraRes.content).toBe("Ultra OK");

		// 2. google-gemini-cli -> GoogleCloudCodeAssistProvider
		const ccaFetch = vi.fn(async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
			expect(url).toBe("https://cloudcode-pa.googleapis.com/v1internal:streamGenerateContent?alt=sse");
			const headers = new Headers(init?.headers);
			expect(headers.get("authorization")).toBe("Bearer ya29.cca-tok");
			const parsedBody = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
			expect(parsedBody.project).toBe("proj-123");
			expect(parsedBody.model).toBe("gemini-2.5-flash");
			const innerReq = parsedBody.request as {
				systemInstruction?: { parts?: Array<{ text?: unknown }> };
			};
			expect(innerReq.systemInstruction).toBeDefined();
			expect(Array.isArray(innerReq.systemInstruction?.parts)).toBe(true);
			expect(typeof innerReq.systemInstruction?.parts?.[0]?.text).toBe("string");
			expect(innerReq.systemInstruction?.parts?.[0]?.text).toContain("Be helpful.");
			const sse =
				'data: {"response":{"candidates":[{"content":{"parts":[{"text":"CCA OK"}]},"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":8,"candidatesTokenCount":2,"totalTokenCount":10}}}\n\n';
			return new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } });
		});
		const ccaProv = createProviderFromPiConfig(
			{
				id: "google-gemini-cli",
				label: "Google Gemini CLI",
				api: "google-gemini-cli",
				baseUrl: "https://cloudcode-pa.googleapis.com",
				models: [{ id: "gemini-2.5-flash", name: "Gemini 2.5 Flash", api: "google-gemini-cli" }],
				apiKey: "ya29.cca-tok",
				authType: "oauth",
				oauthProjectId: "proj-123",
				source: "pi-local",
				configured: true,
				fromPiLocal: true,
			},
			{ fetch: ccaFetch as typeof fetch },
		);
		expect(ccaProv).toBeInstanceOf(GoogleCloudCodeAssistProvider);
		const ccaRes = await ccaProv.complete({
			compiledPrompt: compiled,
			model: "gemini-2.5-flash",
		});
		expect(ccaRes.content).toBe("CCA OK");

		// 3. openai-codex -> OpenAIResponsesProvider (codexMode)
		const codexFetch = vi.fn(async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
			expect(url).toBe("https://chatgpt.com/backend-api/codex/responses");
			const headers = new Headers(init?.headers);
			expect(headers.get("authorization")).toBe("Bearer codex-access-tok");
			expect(headers.get("chatgpt-account-id")).toBe("acct_999");
			const sse = [
				'data: {"type":"response.output_text.delta","delta":"Codex OK"}',
				'data: {"type":"response.completed","response":{"status":"completed","usage":{"input_tokens":12,"output_tokens":3,"total_tokens":15}}}',
			].join("\n\n");
			return new Response(`${sse}\n\n`, { status: 200, headers: { "content-type": "text/event-stream" } });
		});
		const codexProv = createProviderFromPiConfig(
			{
				id: "openai-codex",
				label: "OpenAI Codex",
				api: "openai-codex-responses",
				baseUrl: "https://chatgpt.com/backend-api",
				models: [{ id: "gpt-5.1", name: "GPT-5.1", api: "openai-codex-responses" }],
				apiKey: "codex-access-tok",
				authType: "oauth",
				oauthAccountId: "acct_999",
				source: "pi-local",
				configured: true,
				fromPiLocal: true,
			},
			{ fetch: codexFetch as typeof fetch },
		);
		expect(codexProv).toBeInstanceOf(OpenAIResponsesProvider);
		const codexRes = await codexProv.complete({
			compiledPrompt: compiled,
			model: "gpt-5.1",
		});
		expect(codexRes.content).toBe("Codex OK");
	});

	it("proactively refreshes near-expiry (<= 5 min) OAuth token and atomically writes auth.json preserving siblings and 0o600 permissions", async () => {
		const dir = createTempPiDir();
		const authPath = join(dir, "auth.json");
		const baseNow = 1_800_000_000_000;
		const nearExpiry = baseNow + DEFAULT_OAUTH_REFRESH_LEEWAY_MS - 30_000; // 4.5 min remaining (within 5-min safety buffer)
		const oldAccess = "ya29.near-expiry-access-111";
		const oldRefresh = "1//near-expiry-refresh-222";
		const newAccess = "ya29.proactive-refreshed-333";
		const newRefresh = "1//proactive-rotated-444";

		writeFileSync(
			authPath,
			JSON.stringify(
				{
					"google-ai-ultra": {
						type: "oauth",
						access: oldAccess,
						refresh: oldRefresh,
						clientId: "test-google-client-id",
						expires: nearExpiry,
						projectId: "proj-ultra-keep",
						customMeta: "preserve-me",
					},
					anthropic: {
						type: "api_key",
						key: "sk-ant-sibling-preserved",
					},
				},
				null,
				2,
			),
			{ encoding: "utf8", mode: 0o600 },
		);
		if (process.platform !== "win32") {
			chmodSync(authPath, 0o600);
		}

		const snap = loadPiLocalConfig({ agentDir: dir, env: {} });
		const mockFetch = vi.fn(async (_input: string | URL | Request, init?: RequestInit): Promise<Response> => {
			const form = new URLSearchParams(String(init?.body ?? ""));
			if (!form.get("client_id")) {
				return new Response(JSON.stringify({ error: "invalid_request", error_description: "Missing client_id" }), {
					status: 400,
					headers: { "content-type": "application/json" },
				});
			}
			return new Response(
				JSON.stringify({
					access_token: newAccess,
					refresh_token: newRefresh,
					expires_in: 3600,
				}),
				{ status: 200, headers: { "content-type": "application/json" } },
			);
		});

		const res = await ensureFreshPiProviderAuth(snap, "google-ai-ultra", {
			fetch: mockFetch as typeof fetch,
			now: () => baseNow,
		});

		expect(res.refreshed).toBe(true);
		expect(res.apiKey).toBe(newAccess);
		expect(mockFetch).toHaveBeenCalledTimes(1);

		// Verify atomic writeback preserved sibling entries, provider-specific fields, and POSIX 0o600 mode
		const persisted = JSON.parse(readFileSync(authPath, "utf8")) as Record<string, Record<string, unknown>>;
		expect(persisted["google-ai-ultra"]?.access).toBe(newAccess);
		expect(persisted["google-ai-ultra"]?.refresh).toBe(newRefresh);
		expect(persisted["google-ai-ultra"]?.projectId).toBe("proj-ultra-keep");
		expect(persisted["google-ai-ultra"]?.customMeta).toBe("preserve-me");
		expect(persisted.anthropic?.key).toBe("sk-ant-sibling-preserved");
		if (process.platform !== "win32") {
			expect(statSync(authPath).mode & 0o777).toBe(0o600);
		}
	});

	it("deduplicates concurrent OAuth refresh calls (single-flight) so only 1 refresh request executes and all callers get the new token", async () => {
		const dir = createTempPiDir();
		const authPath = join(dir, "auth.json");
		const baseNow = 1_800_000_000_000;
		const oldAccess = "ya29.concurrent-expired-111";
		const oldRefresh = "1//concurrent-refresh-222";
		const newAccess = "ya29.concurrent-fresh-333";
		const newRefresh = "1//concurrent-rotated-444";

		writeFileSync(
			authPath,
			JSON.stringify({
				"google-ai-ultra": {
					type: "oauth",
					access: oldAccess,
					refresh: oldRefresh,
					clientId: "test-google-client-id",
					expires: baseNow - 10_000,
				},
			}),
			"utf8",
		);

		const snapA = loadPiLocalConfig({ agentDir: dir, env: {} });
		const snapB = loadPiLocalConfig({ agentDir: dir, env: {} });

		let releaseFetch!: () => void;
		const gate = new Promise<void>((resolve) => {
			releaseFetch = resolve;
		});
		let refreshCalls = 0;

		const mockFetch = vi.fn(async (_input: string | URL | Request, init?: RequestInit): Promise<Response> => {
			refreshCalls++;
			await gate;
			const form = new URLSearchParams(String(init?.body ?? ""));
			if (!form.get("client_id")) {
				return new Response(JSON.stringify({ error: "invalid_request" }), {
					status: 400,
					headers: { "content-type": "application/json" },
				});
			}
			return new Response(
				JSON.stringify({
					access_token: newAccess,
					refresh_token: newRefresh,
					expires_in: 3600,
				}),
				{ status: 200, headers: { "content-type": "application/json" } },
			);
		});

		// Fire 5 concurrent refresh calls across two snapshot instances pointing to the same auth.json
		const promises = [
			ensureFreshPiProviderAuth(snapA, "google-ai-ultra", { fetch: mockFetch as typeof fetch, now: () => baseNow }),
			ensureFreshPiProviderAuth(snapA, "google-ai-ultra", { fetch: mockFetch as typeof fetch, now: () => baseNow }),
			ensureFreshPiProviderAuth(snapB, "google-ai-ultra", { fetch: mockFetch as typeof fetch, now: () => baseNow }),
			ensureFreshPiProviderAuth(snapA, "google-ai-ultra", { fetch: mockFetch as typeof fetch, now: () => baseNow }),
			ensureFreshPiProviderAuth(snapB, "google-ai-ultra", { fetch: mockFetch as typeof fetch, now: () => baseNow }),
		];

		releaseFetch();
		const results = await Promise.all(promises);

		expect(refreshCalls).toBe(1);
		for (const r of results) {
			expect(r.refreshed).toBe(true);
			expect(r.apiKey).toBe(newAccess);
		}
		expect(snapA.providers["google-ai-ultra"]?.apiKey).toBe(newAccess);
		expect(snapB.providers["google-ai-ultra"]?.apiKey).toBe(newAccess);
		// Secondary snapshot MUST also receive rotated refresh token and raw entry metadata
		expect(snapA.providers["google-ai-ultra"]?.oauthRefreshToken).toBe(newRefresh);
		expect(snapB.providers["google-ai-ultra"]?.oauthRefreshToken).toBe(newRefresh);
		expect(snapB.providers["google-ai-ultra"]?.oauthRawEntry?.refresh).toBe(newRefresh);
		expect(snapB.providers["google-ai-ultra"]?.oauthRawEntry?.access).toBe(newAccess);
	});

	it("handles reactive HTTP 401 with 1 forced refresh + 1 retry (and stops after 1 retry if still 401)", async () => {
		const dir = createTempPiDir();
		const authPath = join(dir, "auth.json");
		const baseNow = 1_800_000_000_000;
		const staleAccess = "ya29.revoked-access-111";
		const refreshTok = "1//reactive-refresh-222";
		const freshAccess = "ya29.reactive-fresh-333";

		writeFileSync(
			authPath,
			JSON.stringify({
				"google-ai-ultra": {
					type: "oauth",
					access: staleAccess,
					refresh: refreshTok,
					clientId: "test-google-client-id",
					expires: baseNow + 60 * 60 * 1000, // Still looks valid locally, but revoked upstream
				},
			}),
			"utf8",
		);

		const snap = loadPiLocalConfig({ agentDir: dir, env: {} });
		let upstreamCalls = 0;
		let refreshCalls = 0;
		const seenAuthHeaders: string[] = [];

		const baseFetchSuccess = vi.fn(async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
			if (url.includes("oauth2.googleapis.com/token")) {
				refreshCalls++;
				const form = new URLSearchParams(String(init?.body ?? ""));
				if (!form.get("client_id")) {
					return new Response(JSON.stringify({ error: "invalid_request" }), { status: 400 });
				}
				return new Response(JSON.stringify({ access_token: freshAccess, expires_in: 3600 }), {
					status: 200,
					headers: { "content-type": "application/json" },
				});
			}
			upstreamCalls++;
			const auth = new Headers(init?.headers).get("authorization") ?? "";
			seenAuthHeaders.push(auth);
			if (upstreamCalls === 1) {
				return new Response(JSON.stringify({ error: { message: "Token revoked" } }), { status: 401 });
			}
			return new Response(JSON.stringify({ models: [{ name: "models/gemini-2.5-pro" }] }), {
				status: 200,
				headers: { "content-type": "application/json" },
			});
		});

		const onRefreshed = vi.fn();
		const retryFetch = createPiOAuthRetryFetch(baseFetchSuccess as typeof fetch, snap, "google-ai-ultra", {
			now: () => baseNow,
			onRefreshed,
		});

		const res1 = await retryFetch("https://generativelanguage.googleapis.com/v1beta/models?pageSize=1", {
			method: "GET",
			headers: { Authorization: `Bearer ${staleAccess}` },
		});
		expect(res1.status).toBe(200);
		expect(refreshCalls).toBe(1);
		expect(upstreamCalls).toBe(2);
		expect(seenAuthHeaders).toEqual([`Bearer ${staleAccess}`, `Bearer ${freshAccess}`]);
		expect(onRefreshed).toHaveBeenCalledTimes(1);

		// Second scenario: upstream STILL returns 401 after refresh -> must stop after 1 retry (no infinite loop)
		let loopUpstreamCalls = 0;
		let loopRefreshCalls = 0;
		const baseFetchAlways401 = vi.fn(async (input: string | URL | Request): Promise<Response> => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
			if (url.includes("oauth2.googleapis.com/token")) {
				loopRefreshCalls++;
				return new Response(JSON.stringify({ access_token: "ya29.still-rejected", expires_in: 3600 }), {
					status: 200,
					headers: { "content-type": "application/json" },
				});
			}
			loopUpstreamCalls++;
			return new Response(JSON.stringify({ error: { message: "Still unauthorized" } }), { status: 401 });
		});

		const loopGuardFetch = createPiOAuthRetryFetch(baseFetchAlways401 as typeof fetch, snap, "google-ai-ultra", {
			now: () => baseNow,
		});
		const res2 = await loopGuardFetch("https://generativelanguage.googleapis.com/v1beta/models?pageSize=1", {
			method: "GET",
			headers: { Authorization: `Bearer ${freshAccess}` },
		});
		expect(res2.status).toBe(401);
		expect(loopRefreshCalls).toBe(1);
		expect(loopUpstreamCalls).toBe(2); // Initial attempt + 1 retry only
	});

	it("surfaces actionable redacted error on refresh failure without corrupting auth.json or leaking tokens", async () => {
		const dir = createTempPiDir();
		const authPath = join(dir, "auth.json");
		const baseNow = 1_800_000_000_000;
		const oldAccess = "ya29.secret-expired-access-999";
		const revokedRefresh = "1//secret-revoked-refresh-888";
		const secretClientSecret = "GOCSPX-super-secret-client-777";
		const originalContent = JSON.stringify(
			{
				"google-ai-ultra": {
					type: "oauth",
					access: oldAccess,
					refresh: revokedRefresh,
					clientId: "test-google-client-id",
					clientSecret: secretClientSecret,
					expires: baseNow - 60_000,
				},
				deepseek: {
					type: "api_key",
					key: "sk-deepseek-untouched",
				},
			},
			null,
			2,
		);
		writeFileSync(authPath, originalContent, "utf8");

		const snap = loadPiLocalConfig({ agentDir: dir, env: {} });

		// 1. Invalid/revoked refresh token error echoing raw secrets back
		const revokedFetch = vi.fn(async (): Promise<Response> => {
			return new Response(
				JSON.stringify({
					error: "invalid_grant",
					error_description: `Token ${revokedRefresh} with secret ${secretClientSecret} has been revoked`,
				}),
				{ status: 400, headers: { "content-type": "application/json" } },
			);
		});

		const revokedRes = await ensureFreshPiProviderAuth(snap, "google-ai-ultra", {
			fetch: revokedFetch as typeof fetch,
			now: () => baseNow,
		});
		expect(revokedRes.refreshed).toBe(false);
		expect(revokedRes.apiKey).toBeUndefined();
		expect(revokedRes.error).toContain("invalid_grant");
		expect(revokedRes.error).not.toContain(revokedRefresh);
		expect(revokedRes.error).not.toContain(secretClientSecret);
		expect(revokedRes.error).not.toContain(oldAccess);
		expect(readFileSync(authPath, "utf8")).toBe(originalContent);

		// 2. Network error during reload refresh -> records warning, does not throw or corrupt auth.json
		const networkErrFetch = vi.fn(async (): Promise<Response> => {
			throw new Error(`ECONNREFUSED while sending refresh_token=${revokedRefresh}`);
		});
		const batchRes = await refreshExpiringPiOAuthProviders(snap, {
			fetch: networkErrFetch as typeof fetch,
			now: () => baseNow,
		});
		expect(batchRes.refreshed).toEqual([]);
		expect(batchRes.failed).toHaveLength(1);
		expect(batchRes.failed[0]?.error).toContain("ECONNREFUSED");
		expect(batchRes.failed[0]?.error).not.toContain(revokedRefresh);
		expect(snap.warnings.some((w) => w.includes("google-ai-ultra") && w.includes("ECONNREFUSED"))).toBe(true);
		expect(snap.warnings.join("\n")).not.toContain(revokedRefresh);
		expect(readFileSync(authPath, "utf8")).toBe(originalContent);
	});

	it("delegates google-ai-ultra refresh to @mariozechner/pi-ai/oauth when no env vars or custom clientId are set, scoping options.fetch with redirect:manual", async () => {
		const dir = createTempPiDir();
		const authPath = join(dir, "auth.json");
		const baseNow = 1_800_000_000_000;
		const oldAccess = "ya29.sdk-delegated-old-access-111";
		const oldRefresh = "1//sdk-delegated-old-refresh-222";
		const newAccess = "ya29.sdk-delegated-new-access-333";
		const newRefresh = "1//sdk-delegated-new-refresh-444";

		writeFileSync(
			authPath,
			JSON.stringify(
				{
					"google-ai-ultra": {
						type: "oauth",
						access: oldAccess,
						refresh: oldRefresh,
						expires: baseNow - 60_000,
						projectId: "proj-sdk-ultra",
					},
					deepseek: {
						type: "api_key",
						key: "sk-sibling-preserved-by-sdk-refresh",
					},
				},
				null,
				2,
			),
			{ encoding: "utf8", mode: 0o600 },
		);
		if (process.platform !== "win32") {
			chmodSync(authPath, 0o600);
		}

		const originalGlobalFetch = globalThis.fetch;
		const sdkRefreshSpy = vi.fn(async (creds) => {
			// Verify the SDK provider's own global `fetch` call is routed through options.fetch with redirect: "manual"
			const res = await fetch("https://oauth2.googleapis.com/token", {
				method: "POST",
				headers: { "Content-Type": "application/x-www-form-urlencoded" },
				body: new URLSearchParams({
					client_id: "sdk-managed-google-client-id",
					refresh_token: creds.refresh,
					grant_type: "refresh_token",
				}).toString(),
			});
			const data = (await res.json()) as { access_token: string; refresh_token: string; expires_in: number };
			return {
				...creds,
				access: data.access_token,
				refresh: data.refresh_token,
				expires: baseNow + data.expires_in * 1000,
			};
		});

		registerOAuthProvider({
			id: "google-gemini-cli",
			name: "Google Gemini CLI (Test Registry)",
			login: async () => {
				throw new Error("not used");
			},
			refreshToken: sdkRefreshSpy,
			getApiKey: (creds) => creds.access,
		});

		try {
			expect(resolveSdkOAuthProvider("google-ai-ultra")?.id).toBe("google-gemini-cli");
			expect(resolveSdkOAuthProvider("google-gemini-cli")?.id).toBe("google-gemini-cli");
			expect(resolveSdkOAuthProvider("google-antigravity")?.id).toBe("google-gemini-cli");

			const snap = loadPiLocalConfig({ agentDir: dir, env: {} });
			const seenFetchCalls: Array<{ url: string; redirect?: RequestRedirect; body: string }> = [];
			const mockFetch = vi.fn(async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
				const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
				seenFetchCalls.push({ url, redirect: init?.redirect, body: String(init?.body ?? "") });
				return new Response(
					JSON.stringify({
						access_token: newAccess,
						refresh_token: newRefresh,
						expires_in: 3600,
					}),
					{ status: 200, headers: { "content-type": "application/json" } },
				);
			});

			const res = await ensureFreshPiProviderAuth(snap, "google-ai-ultra", {
				fetch: mockFetch as typeof fetch,
				now: () => baseNow,
			});

			expect(res.refreshed).toBe(true);
			expect(res.apiKey).toBe(newAccess);
			expect(sdkRefreshSpy).toHaveBeenCalledTimes(1);
			expect(mockFetch).toHaveBeenCalledTimes(1);
			expect(seenFetchCalls[0]?.url).toBe("https://oauth2.googleapis.com/token");
			expect(seenFetchCalls[0]?.redirect).toBe("manual");
			expect(seenFetchCalls[0]?.body).toContain("client_id=sdk-managed-google-client-id");
			expect(globalThis.fetch).toBe(originalGlobalFetch);

			const persisted = JSON.parse(readFileSync(authPath, "utf8")) as Record<string, Record<string, unknown>>;
			expect(persisted["google-ai-ultra"]?.access).toBe(newAccess);
			expect(persisted["google-ai-ultra"]?.refresh).toBe(newRefresh);
			expect(persisted["google-ai-ultra"]?.projectId).toBe("proj-sdk-ultra");
			expect(persisted.deepseek?.key).toBe("sk-sibling-preserved-by-sdk-refresh");
			if (process.platform !== "win32") {
				expect(statSync(authPath).mode & 0o777).toBe(0o600);
			}
		} finally {
			resetOAuthProviders();
		}
	});

	it("delegates built-in anthropic, openai-codex, and github-copilot refresh to @mariozechner/pi-ai/oauth and rejects 3xx redirects", async () => {
		expect(resolveSdkOAuthProvider("anthropic")?.id).toBe("anthropic");
		expect(resolveSdkOAuthProvider("openai-codex")?.id).toBe("openai-codex");
		expect(resolveSdkOAuthProvider("github-copilot")?.id).toBe("github-copilot");

		const dir = createTempPiDir();
		const authPath = join(dir, "auth.json");
		const baseNow = 1_800_000_000_000;
		const oldRefresh = "ant-refresh-secret-111";
		const newAccess = "ant-access-fresh-222";
		const newRefresh = "ant-refresh-rotated-333";

		writeFileSync(
			authPath,
			JSON.stringify({
				anthropic: {
					type: "oauth",
					access: "ant-access-expired-000",
					refresh: oldRefresh,
					expires: baseNow - 60_000,
				},
			}),
			"utf8",
		);

		const snap = loadPiLocalConfig({ agentDir: dir, env: {} });

		// 1. Built-in anthropic OAuth provider delegates via @mariozechner/pi-ai/oauth using scoped options.fetch
		let seenUrl = "";
		let seenRedirect: RequestRedirect | undefined;
		let seenBody = "";
		const mockAnthropicFetch = vi.fn(async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
			seenUrl = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
			seenRedirect = init?.redirect;
			seenBody = String(init?.body ?? "");
			return new Response(
				JSON.stringify({
					access_token: newAccess,
					refresh_token: newRefresh,
					expires_in: 3600,
				}),
				{ status: 200, headers: { "content-type": "application/json" } },
			);
		});

		const okRes = await ensureFreshPiProviderAuth(snap, "anthropic", {
			fetch: mockAnthropicFetch as typeof fetch,
			now: () => baseNow,
		});
		expect(okRes.refreshed).toBe(true);
		expect(okRes.apiKey).toBe(newAccess);
		expect(seenUrl).toContain("oauth/token");
		expect(seenRedirect).toBe("manual");
		expect(seenBody).toContain("grant_type");
		expect(seenBody).toContain("client_id");

		// 2. 3xx redirect from token endpoint is explicitly rejected even inside SDK delegation
		const redirectFetch = vi.fn(async (): Promise<Response> => {
			return new Response("", { status: 302, headers: { location: "http://127.0.0.1/ssrf" } });
		});
		const redirectRes = await ensureFreshPiProviderAuth(snap, "anthropic", {
			fetch: redirectFetch as typeof fetch,
			forceRefresh: true,
			now: () => baseNow,
		});
		expect(redirectRes.refreshed).toBe(false);
		expect(redirectRes.error).toContain("302 redirect");
		expect(redirectRes.error).not.toContain(newRefresh);
	});

	it("fails fast without issuing a doomed HTTP POST when Google OAuth has no SDK provider, auth.json clientId, or env client_id", async () => {
		const dir = createTempPiDir();
		writeFileSync(
			join(dir, "auth.json"),
			JSON.stringify({
				"google-ai-ultra": {
					type: "oauth",
					access: "ya29.expired-no-client-111",
					refresh: "1//refresh-no-client-222",
					expires: Date.now() - 60_000,
				},
			}),
			"utf8",
		);
		const snap = loadPiLocalConfig({ agentDir: dir, env: {} });
		const mockFetch = vi.fn(async (): Promise<Response> => {
			throw new Error("Should not issue network request when client_id is missing");
		});
		const res = await ensureFreshPiProviderAuth(snap, "google-ai-ultra", {
			fetch: mockFetch as typeof fetch,
		});
		expect(res.refreshed).toBe(false);
		expect(mockFetch).toHaveBeenCalledTimes(0);
		expect(res.error).toContain("PI_GOOGLE_OAUTH_CLIENT_ID");
		expect(res.error).not.toContain("1//refresh-no-client-222");
	});

	it("does not infinitely recurse in withScopedOAuthFetch when options.fetch delegates to globalThis.fetch", async () => {
		const dir = createTempPiDir();
		const baseNow = 1_800_000_000_000;
		const newAccess = "ant-access-no-recursion-999";
		writeFileSync(
			join(dir, "auth.json"),
			JSON.stringify({
				anthropic: {
					type: "oauth",
					access: "ant-access-expired-111",
					refresh: "ant-refresh-222",
					expires: baseNow - 60_000,
				},
			}),
			"utf8",
		);
		const snap = loadPiLocalConfig({ agentDir: dir, env: {} });
		const originalGlobalFetch = globalThis.fetch;
		let globalFetchCalls = 0;
		globalThis.fetch = (async (): Promise<Response> => {
			globalFetchCalls++;
			return new Response(
				JSON.stringify({ access_token: newAccess, refresh_token: "ant-refresh-rotated", expires_in: 3600 }),
				{ status: 200, headers: { "content-type": "application/json" } },
			);
		}) as typeof fetch;

		try {
			// Wrapper fetch mimicking createSsrfSafeFetch({ allowPrivateUrls: true }) delegating to globalThis.fetch
			const delegatingFetch: typeof fetch = (input, init) => globalThis.fetch(input, init);
			const res = await ensureFreshPiProviderAuth(snap, "anthropic", {
				fetch: delegatingFetch,
				now: () => baseNow,
			});
			expect(res.refreshed).toBe(true);
			expect(res.apiKey).toBe(newAccess);
			expect(globalFetchCalls).toBe(1);
		} finally {
			globalThis.fetch = originalGlobalFetch;
		}
	});

	it("dispatches github-copilot models across OpenAI-completions, OpenAI-responses, and Anthropic APIs", () => {
		const dir = createTempPiDir();
		writeFileSync(
			join(dir, "auth.json"),
			JSON.stringify({
				"github-copilot": {
					type: "oauth",
					access: "tid=abc;proxy-ep=proxy.individual.githubcopilot.com",
					refresh: "ghu_copilot_refresh_123",
					expires: Date.now() + 3600_000,
				},
			}),
			"utf8",
		);
		const snap = loadPiLocalConfig({ agentDir: dir, env: {} });
		const copilot = snap.providers["github-copilot"];
		expect(copilot).toBeDefined();
		// Priority model gpt-4.1 is models[0], so default provider.api must match gpt-4.1 (openai-completions)
		expect(copilot?.models[0]?.id).toBe("gpt-4.1");
		expect(copilot?.api).toBe("openai-completions");

		const gpt41Prov = createProviderFromPiConfig(copilot!, { model: "gpt-4.1" });
		const gpt5Prov = createProviderFromPiConfig(copilot!, { model: "gpt-5" });
		const claudeProv = createProviderFromPiConfig(copilot!, { model: "claude-sonnet-4" });

		expect(gpt41Prov).toBeInstanceOf(DeepSeekProvider);
		expect(gpt5Prov).toBeInstanceOf(OpenAIResponsesProvider);
		expect(claudeProv).toBeInstanceOf(AnthropicProvider);
	});

	it("supports SDK refresh + 401 retry-once for openai-codex (JWT chatgpt-account-id) and github-copilot (proxy-ep origin rotation)", async () => {
		const dir = createTempPiDir();
		const baseNow = 1_800_000_000_000;
		const makeCodexJwt = (accountId: string) => {
			const header = Buffer.from(JSON.stringify({ alg: "RS256" })).toString("base64url");
			const payload = Buffer.from(
				JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: accountId } }),
			).toString("base64url");
			return `${header}.${payload}.sig`;
		};
		const oldCodexJwt = makeCodexJwt("acct_old_111");
		const newCodexJwt = makeCodexJwt("acct_new_222");

		const oldCopilotTok = "tid=old;proxy-ep=proxy.old.githubcopilot.com";
		const newCopilotTok = "tid=new;proxy-ep=proxy.rotated.githubcopilot.com";

		writeFileSync(
			join(dir, "auth.json"),
			JSON.stringify({
				"openai-codex": {
					type: "oauth",
					access: oldCodexJwt,
					refresh: "rt_codex_refresh_111",
					expires: baseNow + 3600_000,
				},
				"github-copilot": {
					type: "oauth",
					access: oldCopilotTok,
					refresh: "ghu_copilot_refresh_222",
					expires: baseNow + 3600_000,
				},
			}),
			"utf8",
		);
		const snap = loadPiLocalConfig({ agentDir: dir, env: {} });
		expect(snap.providers["openai-codex"]?.oauthAccountId).toBe("acct_old_111");
		expect(snap.providers["github-copilot"]?.baseUrl).toBe("https://api.old.githubcopilot.com");

		// 1. openai-codex 401 retry-once refreshes via built-in SDK provider and updates Authorization + chatgpt-account-id
		const codexSeenHeaders: Array<{ auth: string; accountId: string | null }> = [];
		let codexUpstreamCalls = 0;
		const codexBaseFetch = vi.fn(async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
			if (url.includes("auth.openai.com/oauth/token")) {
				return new Response(
					JSON.stringify({
						access_token: newCodexJwt,
						refresh_token: "rt_codex_rotated_333",
						expires_in: 3600,
					}),
					{ status: 200, headers: { "content-type": "application/json" } },
				);
			}
			codexUpstreamCalls++;
			const h = new Headers(init?.headers);
			codexSeenHeaders.push({ auth: h.get("authorization") ?? "", accountId: h.get("chatgpt-account-id") });
			if (codexUpstreamCalls === 1) {
				return new Response(JSON.stringify({ error: "unauthorized" }), { status: 401 });
			}
			return new Response(JSON.stringify({ ok: true }), { status: 200 });
		});

		const codexRetry = createPiOAuthRetryFetch(codexBaseFetch as typeof fetch, snap, "openai-codex", {
			now: () => baseNow,
		});
		const codexRes = await codexRetry("https://chatgpt.com/backend-api/codex/responses", {
			method: "POST",
			headers: { Authorization: `Bearer ${oldCodexJwt}`, "chatgpt-account-id": "acct_old_111" },
			body: JSON.stringify({ model: "gpt-5.1" }),
		});
		expect(codexRes.status).toBe(200);
		expect(codexSeenHeaders).toEqual([
			{ auth: `Bearer ${oldCodexJwt}`, accountId: "acct_old_111" },
			{ auth: `Bearer ${newCodexJwt}`, accountId: "acct_new_222" },
		]);
		expect(snap.providers["openai-codex"]?.oauthAccountId).toBe("acct_new_222");

		// 2. github-copilot 401 retry-once refreshes via built-in SDK provider and rebases URL origin when proxy-ep rotates
		const copilotSeenUrls: string[] = [];
		let copilotUpstreamCalls = 0;
		const copilotBaseFetch = vi.fn(async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
			if (url.includes("copilot_internal/v2/token")) {
				return new Response(
					JSON.stringify({
						token: newCopilotTok,
						expires_at: Math.floor(baseNow / 1000) + 1800,
					}),
					{ status: 200, headers: { "content-type": "application/json" } },
				);
			}
			copilotUpstreamCalls++;
			copilotSeenUrls.push(url);
			const auth = new Headers(init?.headers).get("authorization") ?? "";
			if (copilotUpstreamCalls === 1) {
				expect(auth).toBe(`Bearer ${oldCopilotTok}`);
				return new Response(JSON.stringify({ error: "unauthorized" }), { status: 401 });
			}
			expect(auth).toBe(`Bearer ${newCopilotTok}`);
			return new Response(JSON.stringify({ ok: true }), { status: 200 });
		});

		const copilotRetry = createPiOAuthRetryFetch(copilotBaseFetch as typeof fetch, snap, "github-copilot", {
			now: () => baseNow,
		});
		const copilotRes = await copilotRetry("https://api.old.githubcopilot.com/chat/completions?foo=1", {
			method: "POST",
			headers: { Authorization: `Bearer ${oldCopilotTok}` },
			body: JSON.stringify({ model: "gpt-4.1" }),
		});
		expect(copilotRes.status).toBe(200);
		expect(copilotSeenUrls).toEqual([
			"https://api.old.githubcopilot.com/chat/completions?foo=1",
			"https://api.rotated.githubcopilot.com/chat/completions?foo=1",
		]);
		expect(snap.providers["github-copilot"]?.baseUrl).toBe("https://api.rotated.githubcopilot.com");

		// 3. Request with non-null body is NOT replayed (avoids consumed Request body TypeError)
		let reqBodyRefreshCalls = 0;
		const reqBodyFetch = vi.fn(async (input: string | URL | Request): Promise<Response> => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
			if (url.includes("copilot_internal/v2/token")) {
				reqBodyRefreshCalls++;
				return new Response(JSON.stringify({ token: newCopilotTok, expires_at: Math.floor(baseNow / 1000) + 1800 }), {
					status: 200,
				});
			}
			return new Response("Unauthorized", { status: 401 });
		});
		const reqRetry = createPiOAuthRetryFetch(reqBodyFetch as typeof fetch, snap, "github-copilot", {
			now: () => baseNow,
		});
		const reqWithBody = new Request("https://api.rotated.githubcopilot.com/chat/completions", {
			method: "POST",
			body: JSON.stringify({ hello: "world" }),
		});
		const nonReplayRes = await reqRetry(reqWithBody);
		expect(nonReplayRes.status).toBe(401);
		expect(reqBodyRefreshCalls).toBe(0);
	});

	it("succeeds in-memory when auth.json persistence fails (read-only agentDir) and redacts JSON-quoted secrets in errors", async () => {
		const dir = createTempPiDir();
		const baseNow = 1_800_000_000_000;
		writeFileSync(
			join(dir, "auth.json"),
			JSON.stringify({
				anthropic: {
					type: "oauth",
					access: "ant-old-111",
					refresh: "ant-refresh-222",
					expires: baseNow - 60_000,
				},
			}),
			"utf8",
		);
		const snap = loadPiLocalConfig({ agentDir: dir, env: {} });
		// Point agentDir to a path where writing auth.json fails (file-as-directory)
		const fileAsDir = join(dir, "not-a-dir");
		writeFileSync(fileAsDir, "blocker", "utf8");
		snap.agentDir = join(fileAsDir, "nested");

		const okFetch = vi.fn(async (): Promise<Response> => {
			return new Response(
				JSON.stringify({ access_token: "ant-fresh-mem-only", refresh_token: "ant-refresh-333", expires_in: 3600 }),
				{ status: 200, headers: { "content-type": "application/json" } },
			);
		});
		const memRes = await ensureFreshPiProviderAuth(snap, "anthropic", {
			fetch: okFetch as typeof fetch,
			now: () => baseNow,
		});
		expect(memRes.refreshed).toBe(true);
		expect(memRes.apiKey).toBe("ant-fresh-mem-only");

		// JSON-quoted secrets in error body are redacted
		const errFetch = vi.fn(async (): Promise<Response> => {
			return new Response(
				'{"error":"invalid_grant","refresh_token": "leaked-json-refresh-999","access_token":"leaked-json-access-888"}',
				{ status: 400, headers: { "content-type": "application/json" } },
			);
		});
		const errRes = await ensureFreshPiProviderAuth(snap, "anthropic", {
			fetch: errFetch as typeof fetch,
			forceRefresh: true,
			now: () => baseNow,
		});
		expect(errRes.refreshed).toBe(false);
		expect(errRes.error).not.toContain("leaked-json-refresh-999");
		expect(errRes.error).not.toContain("leaked-json-access-888");
	});

	it("fails closed on empty/comment-only SSE streams and cancels reader on mid-stream abort in GoogleCloudCodeAssistProvider & OpenAIResponsesProvider", async () => {
		const compiler = new PromptCompiler();
		const compiled = compiler.compile({
			character: {
				id: "c-stream-guard",
				spec: "chara_card_v3",
				specVersion: "3.0",
				name: "Guard",
				description: "Stream guard test",
				personality: "",
				scenario: "",
				firstMes: "Hi",
				mesExample: "",
				creatorNotes: "",
				systemPrompt: "Verify stream guards.",
				postHistoryInstructions: "",
				alternateGreetings: [],
				tags: [],
				creator: "",
				characterVersion: "1.0",
				extensions: {},
			} satisfies CharacterCard,
			history: [],
			userInput: "Test",
		});

		// 1. Empty / comment-only 200 SSE stream must fail closed (not yield empty done)
		const emptySseFetch = vi.fn(async (): Promise<Response> => {
			return new Response(": keepalive\n\ndata: [DONE]\n\n", {
				status: 200,
				headers: { "content-type": "text/event-stream" },
			});
		});

		const ccaEmpty = new GoogleCloudCodeAssistProvider({
			apiKey: "tok",
			projectId: "proj-1",
			fetch: emptySseFetch as typeof fetch,
		});
		await expect(ccaEmpty.complete({ compiledPrompt: compiled, model: "gemini-2.5-flash" })).rejects.toThrow(
			/empty stream response/i,
		);

		const oaiEmpty = new OpenAIResponsesProvider({
			apiKey: "tok",
			fetch: emptySseFetch as typeof fetch,
		});
		await expect(oaiEmpty.complete({ compiledPrompt: compiled, model: "gpt-5.1" })).rejects.toThrow(
			/empty stream response/i,
		);

		// 2. Mid-stream AbortSignal aborts generation AND cancels underlying ReadableStream reader
		const encoder = new TextEncoder();
		const makeAbortableStream = (
			firstChunk: string,
			controller: AbortController,
			onCancel: () => void,
		): ReadableStream<Uint8Array> => {
			let step = 0;
			return new ReadableStream<Uint8Array>({
				pull(ctrl) {
					step++;
					if (step === 1) {
						ctrl.enqueue(encoder.encode(firstChunk));
						controller.abort();
					} else {
						ctrl.enqueue(encoder.encode(firstChunk));
					}
				},
				cancel() {
					onCancel();
				},
			});
		};

		const ccaAbort = new AbortController();
		const ccaCancelSpy = vi.fn();
		const ccaAbortProvider = new GoogleCloudCodeAssistProvider({
			apiKey: "tok",
			projectId: "proj-1",
			fetch: vi.fn(
				async () =>
					new Response(
						makeAbortableStream(
							'data: {"response":{"candidates":[{"content":{"parts":[{"text":"part1"}]}}]}}\n\n',
							ccaAbort,
							ccaCancelSpy,
						),
						{ status: 200, headers: { "content-type": "text/event-stream" } },
					),
			) as typeof fetch,
		});
		await expect(
			ccaAbortProvider.complete({
				compiledPrompt: compiled,
				model: "gemini-2.5-flash",
				signal: ccaAbort.signal,
			}),
		).rejects.toThrow(/Generation aborted/i);
		expect(ccaCancelSpy).toHaveBeenCalledTimes(1);

		const oaiAbort = new AbortController();
		const oaiCancelSpy = vi.fn();
		const oaiAbortProvider = new OpenAIResponsesProvider({
			apiKey: "tok",
			fetch: vi.fn(
				async () =>
					new Response(
						makeAbortableStream(
							'data: {"type":"response.output_text.delta","delta":"part1"}\n\n',
							oaiAbort,
							oaiCancelSpy,
						),
						{ status: 200, headers: { "content-type": "text/event-stream" } },
					),
			) as typeof fetch,
		});
		await expect(
			oaiAbortProvider.complete({
				compiledPrompt: compiled,
				model: "gpt-5.1",
				signal: oaiAbort.signal,
			}),
		).rejects.toThrow(/Generation aborted/i);
		expect(oaiCancelSpy).toHaveBeenCalledTimes(1);
	});

	it("OpenAIResponsesProvider lifts only Tier 0 system prompt into instructions, preserves Tier 2 & depth-spliced system blocks inline in wire order, and keeps instructions KV-cache-invariant", async () => {
		const compiler = new PromptCompiler();
		const baseCharacter: CharacterCard = {
			id: "c-resp-cache",
			spec: "chara_card_v3",
			specVersion: "3.0",
			name: "Lyra",
			description: "A careful chronicler.",
			personality: "Calm and observant.",
			scenario: "At the library.",
			firstMes: "Welcome to the archive.",
			mesExample: "",
			creatorNotes: "",
			systemPrompt: "STATIC_TIER0_SYSTEM_PROMPT",
			postHistoryInstructions: "VOLATILE_POST_HISTORY_RULE",
			alternateGreetings: [],
			tags: [],
			creator: "",
			characterVersion: "1.0",
			extensions: {
				depth_prompt: {
					prompt: "DEPTH_SPLICED_SYSTEM_NOTE",
					depth: 1,
					role: "system",
				},
			},
		};

		const compiledTurn1 = compiler.compile({
			character: baseCharacter,
			history: [
				{ id: "h1", role: "user", content: "Turn 1 question", createdAt: 1, swipes: [], swipeId: 0 },
				{
					id: "h2",
					role: "assistant",
					content: "<think>hidden thought</think>Turn 1 answer",
					createdAt: 2,
					swipes: [],
					swipeId: 0,
				},
				{ id: "h3", role: "user", content: "Turn 2 question", createdAt: 3, swipes: [], swipeId: 0 },
			],
			userInput: "Turn 3 question",
			authorsNote: "VOLATILE_AUTHORS_NOTE_V1",
		});

		const compiledTurn2 = compiler.compile({
			character: baseCharacter,
			history: [
				{ id: "h1", role: "user", content: "Turn 1 question", createdAt: 1, swipes: [], swipeId: 0 },
				{
					id: "h2",
					role: "assistant",
					content: "<think>hidden thought</think>Turn 1 answer",
					createdAt: 2,
					swipes: [],
					swipeId: 0,
				},
				{ id: "h3", role: "user", content: "Turn 2 question", createdAt: 3, swipes: [], swipeId: 0 },
			],
			userInput: "Turn 3 question",
			authorsNote: "VOLATILE_AUTHORS_NOTE_V2_MUTATED",
		});

		const capturedBodies: Array<Record<string, unknown>> = [];
		const mockFetch = vi.fn(async (_input: string | URL | Request, init?: RequestInit): Promise<Response> => {
			capturedBodies.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
			const sse = [
				'data: {"type":"response.output_text.delta","delta":"OK"}',
				'data: {"type":"response.completed","response":{"status":"completed","usage":{"input_tokens":20,"output_tokens":2,"total_tokens":22}}}',
			].join("\n\n");
			return new Response(`${sse}\n\n`, { status: 200, headers: { "content-type": "text/event-stream" } });
		});

		const provider = new OpenAIResponsesProvider({
			apiKey: "codex-tok",
			codexMode: true,
			accountId: "acct_test",
			fetch: mockFetch as typeof fetch,
		});

		await provider.complete({ compiledPrompt: compiledTurn1, model: "gpt-5.1" });
		await provider.complete({ compiledPrompt: compiledTurn2, model: "gpt-5.1" });

		expect(capturedBodies).toHaveLength(2);
		const body1 = capturedBodies[0];
		const body2 = capturedBodies[1];

		// 1. Tier 0 system prompt goes into body.instructions and is byte-identical across volatile Tier 2 mutations.
		expect(typeof body1.instructions).toBe("string");
		expect(body1.instructions).toContain("STATIC_TIER0_SYSTEM_PROMPT");
		expect(body1.instructions).toBe(body2.instructions);

		// 2. Volatile Tier 2 / depth-spliced system blocks MUST NOT be hoisted into body.instructions.
		expect(body1.instructions).not.toContain("DEPTH_SPLICED_SYSTEM_NOTE");
		expect(body1.instructions).not.toContain("VOLATILE_AUTHORS_NOTE_V1");
		expect(body1.instructions).not.toContain("VOLATILE_POST_HISTORY_RULE");

		// 3. Tier 2 / depth-spliced system blocks remain inline in body.input at their exact wire position
		//    using Codex-safe `user` role (never `system`/`developer` in input).
		const input1 = body1.input as Array<{ role: string; content: string }>;
		expect(Array.isArray(input1)).toBe(true);
		expect(input1.every((item) => item.role === "user" || item.role === "assistant")).toBe(true);

		const idxH1 = input1.findIndex((item) => item.role === "user" && item.content.includes("Turn 1 question"));
		const idxH2 = input1.findIndex((item) => item.role === "assistant" && item.content.includes("Turn 1 answer"));
		const idxDepth = input1.findIndex((item) => item.content.includes("DEPTH_SPLICED_SYSTEM_NOTE"));
		const idxH3 = input1.findIndex((item) => item.role === "user" && item.content.includes("Turn 2 question"));
		const idxUserInput = input1.findIndex((item) => item.role === "user" && item.content.includes("Turn 3 question"));
		const idxAuthorsNote = input1.findIndex((item) => item.content.includes("VOLATILE_AUTHORS_NOTE_V1"));
		const idxPostHistory = input1.findIndex((item) => item.content.includes("VOLATILE_POST_HISTORY_RULE"));

		expect(idxH1).toBeGreaterThanOrEqual(0);
		expect(idxH2).toBeGreaterThan(idxH1);
		// Assistant `<think>` tags must be stripped in history.
		expect(input1[idxH2].content).toBe("Turn 1 answer");
		// Depth-spliced system note at depth 1 sits between Turn 1 answer and Turn 2 question (or before latest user input).
		expect(idxDepth).toBeGreaterThan(idxH2);
		expect(idxDepth).toBeLessThan(idxUserInput);
		expect(idxH3).toBeGreaterThan(idxH2);
		expect(idxAuthorsNote).toBeGreaterThan(idxH2);
		expect(idxPostHistory).toBeGreaterThan(idxH2);
	});

	it("OpenAIResponsesProvider populates non-empty fallback instructions in codexMode when no Tier 0 system prompt exists", async () => {
		const bareCompiled: CompiledPrompt = {
			tier0: { blocks: [], canonicalText: "", estimatedTokens: 0, prefixHash: "empty-t0" },
			tier1: {
				messages: [],
				canonicalText: "",
				historyHash: "empty-h",
				combinedPrefixHash: "empty-prefix",
				checkpointIndex: 0,
				compacted: false,
				estimatedTokens: 0,
			},
			tier2: {
				blocks: [{ role: "user", content: "Just a user message", tier: 2, source: "user_input" }],
				triggeredLorebookIds: [],
				estimatedTokens: 5,
			},
			allMessages: [{ role: "user", content: "Just a user message", tier: 2, source: "user_input" }],
			stablePrefixEndIndex: 0,
			stablePrefixCanonical: "",
			stablePrefixHash: "empty-prefix",
			fullCanonical: "Just a user message",
			cacheablePrefixTokens: 0,
			totalEstimatedTokens: 5,
			warnings: [],
		};

		let codexBody: Record<string, unknown> | undefined;
		const codexProvider = new OpenAIResponsesProvider({
			apiKey: "codex-tok",
			codexMode: true,
			accountId: "acct_codex",
			fetch: vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
				codexBody = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
				return new Response(
					'data: {"type":"response.output_text.delta","delta":"Hi"}\n\ndata: {"type":"response.completed","response":{"status":"completed"}}\n\n',
					{ status: 200, headers: { "content-type": "text/event-stream" } },
				);
			}) as typeof fetch,
		});
		await codexProvider.complete({ compiledPrompt: bareCompiled, model: "gpt-5.1" });
		expect(codexBody?.instructions).toBe("You are a helpful assistant.");

		let standardBody: Record<string, unknown> | undefined;
		const standardProvider = new OpenAIResponsesProvider({
			apiKey: "sk-openai",
			codexMode: false,
			fetch: vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
				standardBody = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
				return new Response(
					'data: {"type":"response.output_text.delta","delta":"Hi"}\n\ndata: {"type":"response.completed","response":{"status":"completed"}}\n\n',
					{ status: 200, headers: { "content-type": "text/event-stream" } },
				);
			}) as typeof fetch,
		});
		await standardProvider.complete({ compiledPrompt: bareCompiled, model: "gpt-5.1" });
		expect(standardBody?.instructions).toBeUndefined();
	});

	it("OpenAIResponsesProvider handles Codex response.done terminal SSE event with usage and finishReason", async () => {
		const bareCompiled: CompiledPrompt = {
			tier0: {
				blocks: [{ role: "system", content: "System.", tier: 0, source: "system_prompt" }],
				canonicalText: "System.",
				estimatedTokens: 2,
				prefixHash: "t0",
			},
			tier1: {
				messages: [],
				canonicalText: "",
				historyHash: "empty-h",
				combinedPrefixHash: "prefix-1",
				checkpointIndex: 0,
				compacted: false,
				estimatedTokens: 0,
			},
			tier2: {
				blocks: [{ role: "user", content: "Ping", tier: 2, source: "user_input" }],
				triggeredLorebookIds: [],
				estimatedTokens: 2,
			},
			allMessages: [
				{ role: "system", content: "System.", tier: 0, source: "system_prompt" },
				{ role: "user", content: "Ping", tier: 2, source: "user_input" },
			],
			stablePrefixEndIndex: 1,
			stablePrefixCanonical: "System.",
			stablePrefixHash: "prefix-1",
			fullCanonical: "System.\nPing",
			cacheablePrefixTokens: 2,
			totalEstimatedTokens: 4,
			warnings: [],
		};

		const provider = new OpenAIResponsesProvider({
			apiKey: "codex-tok",
			codexMode: true,
			accountId: "acct_done",
			fetch: vi.fn(async () => {
				const sse = [
					'data: {"type":"response.output_text.delta","delta":"Pong"}',
					'data: {"type":"response.done","response":{"status":"completed","usage":{"input_tokens":100,"output_tokens":25,"total_tokens":125,"input_tokens_details":{"cached_tokens":60},"output_tokens_details":{"reasoning_tokens":10}}}}',
				].join("\n\n");
				return new Response(`${sse}\n\n`, { status: 200, headers: { "content-type": "text/event-stream" } });
			}) as typeof fetch,
		});

		const events: Array<{ type: string; [key: string]: unknown }> = [];
		for await (const ev of provider.stream({ compiledPrompt: bareCompiled, model: "gpt-5.1" })) {
			events.push(ev as unknown as { type: string; [key: string]: unknown });
		}

		const usageEvent = events.find((e) => e.type === "usage");
		expect(usageEvent).toBeDefined();
		expect(usageEvent?.usage).toMatchObject({
			inputTokens: 100,
			outputTokens: 25,
			cacheReadTokens: 60,
			reasoningTokens: 10,
			totalTokens: 125,
		});

		const doneEvent = events.find((e) => e.type === "done");
		expect(doneEvent).toBeDefined();
		expect(doneEvent?.content).toBe("Pong");
		expect(doneEvent?.finishReason).toBe("completed");
		expect(doneEvent?.usage).toMatchObject({
			inputTokens: 100,
			outputTokens: 25,
			cacheReadTokens: 60,
			reasoningTokens: 10,
			totalTokens: 125,
		});
	});

	it("AnthropicProvider sends Claude Code identity system block & headers for Anthropic OAuth (including sk-ant-oat auto-detection) without clobbering overrides", async () => {
		const compiled: CompiledPrompt = {
			tier0: {
				blocks: [{ role: "system", content: "You are an archivist.", tier: 0, source: "system_prompt" }],
				canonicalText: "You are an archivist.",
				estimatedTokens: 5,
				prefixHash: "t0-ant",
			},
			tier1: {
				messages: [],
				canonicalText: "",
				historyHash: "h-ant",
				combinedPrefixHash: "p-ant",
				checkpointIndex: 0,
				compacted: false,
				estimatedTokens: 0,
			},
			tier2: {
				blocks: [{ role: "user", content: "Hello Claude", tier: 2, source: "user_input" }],
				triggeredLorebookIds: [],
				estimatedTokens: 3,
			},
			allMessages: [
				{ role: "system", content: "You are an archivist.", tier: 0, source: "system_prompt" },
				{ role: "user", content: "Hello Claude", tier: 2, source: "user_input" },
			],
			stablePrefixEndIndex: 1,
			stablePrefixCanonical: "You are an archivist.",
			stablePrefixHash: "p-ant",
			fullCanonical: "You are an archivist.\nHello Claude",
			cacheablePrefixTokens: 5,
			totalEstimatedTokens: 8,
			warnings: [],
		};

		const makeSseResponse = () =>
			new Response(
				[
					'data: {"type":"message_start","message":{"usage":{"input_tokens":10,"output_tokens":1}}}',
					'data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"Hi"}}',
					'data: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":2}}',
				].join("\n\n") + "\n\n",
				{ status: 200, headers: { "content-type": "text/event-stream" } },
			);

		// Case 1: sk-ant-oat* token even when authType is NOT explicitly set to "oauth"
		let capturedHeaders: Record<string, string> = {};
		let capturedBody: Record<string, unknown> = {};
		const autoOAuthProvider = new AnthropicProvider({
			providerName: "anthropic",
			apiKey: "sk-ant-oat01-secret-token",
			fetch: vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
				capturedHeaders = (init?.headers ?? {}) as Record<string, string>;
				capturedBody = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
				return makeSseResponse();
			}) as typeof fetch,
		});

		const res1 = await autoOAuthProvider.complete({ compiledPrompt: compiled, model: "claude-sonnet-4-20250514" });
		expect(res1.content).toBe("Hi");
		expect(capturedHeaders.Authorization).toBe("Bearer sk-ant-oat01-secret-token");
		expect(capturedHeaders["x-api-key"]).toBeUndefined();
		expect(capturedHeaders["anthropic-beta"]).toContain("claude-code-20250219");
		expect(capturedHeaders["anthropic-beta"]).toContain("oauth-2025-04-20");
		expect(capturedHeaders["user-agent"]).toBe("claude-cli/2.1.75");
		expect(capturedHeaders["x-app"]).toBe("cli");
		expect(capturedBody.system).toEqual([
			{
				type: "text",
				text: "You are Claude Code, Anthropic's official CLI for Claude.",
				cache_control: { type: "ephemeral" },
			},
			{
				type: "text",
				text: "You are an archivist.",
				cache_control: { type: "ephemeral" },
			},
		]);

		// Case 2: Explicit header overrides (user-agent, x-app, anthropic-beta) are preserved
		let overrideHeaders: Record<string, string> = {};
		const overrideProvider = new AnthropicProvider({
			providerName: "anthropic",
			authType: "oauth",
			apiKey: "sk-ant-oat01-override",
			headers: {
				"User-Agent": "custom-agent/9.9",
				"X-App": "custom-app",
				"anthropic-beta": "interleaved-thinking-2025-05-14",
			},
			fetch: vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
				overrideHeaders = (init?.headers ?? {}) as Record<string, string>;
				return makeSseResponse();
			}) as typeof fetch,
		});
		await overrideProvider.complete({ compiledPrompt: compiled, model: "claude-sonnet-4-20250514" });
		expect(overrideHeaders["User-Agent"]).toBe("custom-agent/9.9");
		expect(overrideHeaders["user-agent"]).toBeUndefined();
		expect(overrideHeaders["X-App"]).toBe("custom-app");
		expect(overrideHeaders["x-app"]).toBeUndefined();
		expect(overrideHeaders["anthropic-beta"]).toBe(
			"interleaved-thinking-2025-05-14,claude-code-20250219,oauth-2025-04-20",
		);
	});

	it("AnthropicProvider for github-copilot omits oauth-2025-04-20 and Claude Code identity, and sets Copilot X-Initiator & Openai-Intent headers", async () => {
		const makeCompiled = (lastRole: "user" | "assistant"): CompiledPrompt => ({
			tier0: {
				blocks: [{ role: "system", content: "Character card prompt.", tier: 0, source: "system_prompt" }],
				canonicalText: "Character card prompt.",
				estimatedTokens: 4,
				prefixHash: "t0-cop",
			},
			tier1: {
				messages: [],
				canonicalText: "",
				historyHash: "h-cop",
				combinedPrefixHash: "p-cop",
				checkpointIndex: 0,
				compacted: false,
				estimatedTokens: 0,
			},
			tier2: {
				blocks:
					lastRole === "user"
						? [{ role: "user", content: "Hi", tier: 2, source: "user_input" }]
						: [
								{ role: "user", content: "Hi", tier: 2, source: "user_input" },
								{ role: "assistant", content: "Continuing...", tier: 2, source: "history" },
							],
				triggeredLorebookIds: [],
				estimatedTokens: 4,
			},
			allMessages:
				lastRole === "user"
					? [
							{ role: "system", content: "Character card prompt.", tier: 0, source: "system_prompt" },
							{ role: "user", content: "Hi", tier: 2, source: "user_input" },
						]
					: [
							{ role: "system", content: "Character card prompt.", tier: 0, source: "system_prompt" },
							{ role: "user", content: "Hi", tier: 2, source: "user_input" },
							{ role: "assistant", content: "Continuing...", tier: 2, source: "history" },
						],
			stablePrefixEndIndex: 1,
			stablePrefixCanonical: "Character card prompt.",
			stablePrefixHash: "p-cop",
			fullCanonical: "Character card prompt.\nHi",
			cacheablePrefixTokens: 4,
			totalEstimatedTokens: 8,
			warnings: [],
		});

		const seen: Array<{ headers: Record<string, string>; body: Record<string, unknown> }> = [];
		const copilotAnthropic = new AnthropicProvider({
			providerName: "github-copilot",
			authType: "oauth",
			apiKey: "tid=copilot-oauth-token",
			baseURL: "https://api.individual.githubcopilot.com",
			fetch: vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
				seen.push({
					headers: (init?.headers ?? {}) as Record<string, string>,
					body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>,
				});
				return new Response(
					'data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"OK"}}\n\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":1}}\n\n',
					{ status: 200, headers: { "content-type": "text/event-stream" } },
				);
			}) as typeof fetch,
		});

		await copilotAnthropic.complete({ compiledPrompt: makeCompiled("user"), model: "claude-sonnet-4" });
		await copilotAnthropic.complete({ compiledPrompt: makeCompiled("assistant"), model: "claude-sonnet-4" });

		expect(seen).toHaveLength(2);
		for (const call of seen) {
			expect(call.headers.Authorization).toBe("Bearer tid=copilot-oauth-token");
			expect(call.headers["anthropic-beta"]).toBeUndefined();
			expect(call.headers["user-agent"]).toBeUndefined();
			expect(call.headers["x-app"]).toBeUndefined();
			expect(call.headers["Openai-Intent"]).toBe("conversation-edits");
			expect(call.body.system).toEqual([
				{
					type: "text",
					text: "Character card prompt.",
					cache_control: { type: "ephemeral" },
				},
			]);
		}
		expect(seen[0]?.headers["X-Initiator"]).toBe("user");
		expect(seen[1]?.headers["X-Initiator"]).toBe("agent");
	});

	it("DeepSeekProvider honors compat.maxTokensField, compat.supportsUsageInStreaming, compat.supportsStore, and github-copilot dynamic headers", async () => {
		const compiled: CompiledPrompt = {
			tier0: {
				blocks: [{ role: "system", content: "System.", tier: 0, source: "system_prompt" }],
				canonicalText: "System.",
				estimatedTokens: 2,
				prefixHash: "t0-ds",
			},
			tier1: {
				messages: [],
				canonicalText: "",
				historyHash: "h-ds",
				combinedPrefixHash: "p-ds",
				checkpointIndex: 0,
				compacted: false,
				estimatedTokens: 0,
			},
			tier2: {
				blocks: [{ role: "user", content: "Hello", tier: 2, source: "user_input" }],
				triggeredLorebookIds: [],
				estimatedTokens: 2,
			},
			allMessages: [
				{ role: "system", content: "System.", tier: 0, source: "system_prompt" },
				{ role: "user", content: "Hello", tier: 2, source: "user_input" },
			],
			stablePrefixEndIndex: 1,
			stablePrefixCanonical: "System.",
			stablePrefixHash: "p-ds",
			fullCanonical: "System.\nHello",
			cacheablePrefixTokens: 2,
			totalEstimatedTokens: 4,
			warnings: [],
		};

		const makeClient = () => {
			const calls: Array<{ params: Record<string, unknown>; options?: Record<string, unknown> }> = [];
			const client = {
				chat: {
					completions: {
						create: vi.fn(async (params: Record<string, unknown>, options?: Record<string, unknown>) => {
							calls.push({ params, options });
							return (async function* () {
								yield { choices: [{ delta: { content: "ok" }, finish_reason: "stop" }] };
							})();
						}),
					},
				},
			};
			return { client, calls };
		};

		// 1. compat.maxTokensField === "max_completion_tokens", supportsUsageInStreaming === false, supportsStore === true
		const mock1 = makeClient();
		const providerCompat = new DeepSeekProvider({
			providerName: "openai",
			apiKey: "sk-test",
			compat: {
				maxTokensField: "max_completion_tokens",
				supportsUsageInStreaming: false,
				supportsStore: true,
			},
			client: mock1.client,
		});
		await providerCompat.complete({ compiledPrompt: compiled, model: "o3-mini", maxTokens: 2048 });
		expect(mock1.calls).toHaveLength(1);
		expect(mock1.calls[0]?.params.max_completion_tokens).toBe(2048);
		expect(mock1.calls[0]?.params.max_tokens).toBeUndefined();
		expect(mock1.calls[0]?.params.stream_options).toBeUndefined();
		expect(mock1.calls[0]?.params.store).toBe(false);

		// 2. Default (no compat): emits max_tokens and stream_options.include_usage
		const mock2 = makeClient();
		const providerDefault = new DeepSeekProvider({
			providerName: "deepseek",
			apiKey: "sk-ds",
			client: mock2.client,
		});
		await providerDefault.complete({ compiledPrompt: compiled, model: "deepseek-chat", maxTokens: 1024 });
		expect(mock2.calls[0]?.params.max_tokens).toBe(1024);
		expect(mock2.calls[0]?.params.max_completion_tokens).toBeUndefined();
		expect(mock2.calls[0]?.params.stream_options).toEqual({ include_usage: true });
		expect(mock2.calls[0]?.params.store).toBeUndefined();

		// 3. github-copilot on openai-completions passes X-Initiator & Openai-Intent via request options.headers
		const mock3 = makeClient();
		const providerCopilot = new DeepSeekProvider({
			providerName: "github-copilot",
			apiKey: "tid=copilot-tok",
			client: mock3.client,
		});
		await providerCopilot.complete({ compiledPrompt: compiled, model: "gpt-4.1", maxTokens: 512 });
		expect(mock3.calls[0]?.options?.headers).toMatchObject({
			"X-Initiator": "user",
			"Openai-Intent": "conversation-edits",
		});
	});
});
