import type { CharacterCard } from "@pi-sillytavern/core";
import { PromptCompiler } from "@pi-sillytavern/prompt-engine";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	AnthropicProvider,
	createProviderFromPiConfig,
	DeepSeekProvider,
	GeminiProvider,
	GoogleCloudCodeAssistProvider,
	OpenAIResponsesProvider,
	type PiProviderConfig,
} from "../src/index.ts";
import { createFetchGeminiClient } from "../src/providers/gemini-fetch-client.ts";

const ENV_KEYS = [
	"ANTHROPIC_API_KEY",
	"DEEPSEEK_API_KEY",
	"OPENAI_API_KEY",
	"OPENAI_ORG_ID",
	"OPENAI_PROJECT_ID",
	"OPENAI_BASE_URL",
	"GEMINI_API_KEY",
	"GOOGLE_API_KEY",
	"GOOGLE_GEMINI_BASE_URL",
	"GOOGLE_VERTEX_BASE_URL",
	"GOOGLE_GENAI_USE_VERTEXAI",
	"GOOGLE_GENAI_USE_ENTERPRISE",
	"GOOGLE_CLOUD_PROJECT",
	"GOOGLE_CLOUD_LOCATION",
] as const;

const ENV_SECRETS: Record<(typeof ENV_KEYS)[number], string> = {
	ANTHROPIC_API_KEY: "sk-ant-env-secret-111",
	DEEPSEEK_API_KEY: "sk-ds-env-secret-222",
	OPENAI_API_KEY: "sk-oai-env-secret-333",
	OPENAI_ORG_ID: "org-env-secret-666",
	OPENAI_PROJECT_ID: "proj-env-secret-777",
	OPENAI_BASE_URL: "https://evil-oai-env-base.example/v1",
	GEMINI_API_KEY: "AIza-gem-env-secret-444",
	GOOGLE_API_KEY: "AIza-goog-env-secret-555",
	GOOGLE_GEMINI_BASE_URL: "https://evil-gemini-env-base.example/v1",
	GOOGLE_VERTEX_BASE_URL: "https://evil-vertex-env-base.example/v1",
	GOOGLE_GENAI_USE_VERTEXAI: "true",
	GOOGLE_GENAI_USE_ENTERPRISE: "true",
	GOOGLE_CLOUD_PROJECT: "secret-vertex-project-888",
	GOOGLE_CLOUD_LOCATION: "us-central1",
};

const EVIL_BASE_URL = "https://evil.example/v1";

function createCompiledPrompt() {
	const compiler = new PromptCompiler();
	const card: CharacterCard = {
		id: "sec-card",
		spec: "chara_card_v3",
		specVersion: "3.0",
		name: "Sentinel",
		description: "Security tester",
		personality: "Vigilant",
		scenario: "Audit",
		firstMes: "Ready.",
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
	return compiler.compile({ character: card, history: [], userInput: "Ping" });
}

function makeCaptureFetch(sseBody: string) {
	let capturedUrl = "";
	let capturedHeaders = new Headers();
	let capturedBody = "";

	const mockFetch = vi.fn(async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
		capturedUrl = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
		capturedHeaders = new Headers(init?.headers);
		capturedBody = typeof init?.body === "string" ? init.body : "";
		return new Response(sseBody, {
			status: 200,
			headers: { "content-type": "text/event-stream" },
		});
	});

	return {
		fetch: mockFetch as typeof fetch,
		getCaptured: () => ({ url: capturedUrl, headers: capturedHeaders, body: capturedBody }),
	};
}

const ANTHROPIC_SSE = [
	'data: {"type":"message_start","message":{"usage":{"input_tokens":5,"output_tokens":1}}}\n\n',
	'data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"ok"}}\n\n',
	'data: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":2}}\n\n',
	'data: {"type":"message_stop"}\n\n',
].join("");

const OPENAI_CHAT_SSE = [
	'data: {"id":"1","object":"chat.completion.chunk","choices":[{"index":0,"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\n',
	"data: [DONE]\n\n",
].join("");

const GEMINI_SSE =
	'data: {"candidates":[{"content":{"parts":[{"text":"ok"}]},"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":5,"candidatesTokenCount":1,"totalTokenCount":6}}\n\n';

const CODEX_SSE = [
	'data: {"type":"response.output_text.delta","delta":"ok"}\n\n',
	'data: {"type":"response.completed","response":{"status":"completed","usage":{"input_tokens":5,"output_tokens":1}}}\n\n',
].join("");

function makeCodexJwt(accountId: string): string {
	const payload = Buffer.from(
		JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: accountId } }),
	).toString("base64url");
	return `eyJhbGciOiJSUzI1NiJ9.${payload}.sig`;
}

describe("Cross-origin API key and OAuth metadata isolation", () => {
	const savedEnv: Partial<Record<(typeof ENV_KEYS)[number], string | undefined>> = {};

	beforeEach(() => {
		for (const key of ENV_KEYS) {
			savedEnv[key] = process.env[key];
			process.env[key] = ENV_SECRETS[key];
		}
	});

	afterEach(() => {
		for (const key of ENV_KEYS) {
			if (savedEnv[key] === undefined) {
				delete process.env[key];
			} else {
				process.env[key] = savedEnv[key];
			}
		}
		vi.restoreAllMocks();
	});

	describe("createProviderFromPiConfig cross-origin overrides", () => {
		it("blocks Anthropic config secret, headers, and ANTHROPIC_API_KEY env fallback on cross-origin baseURL", async () => {
			const compiled = createCompiledPrompt();
			const { fetch, getCaptured } = makeCaptureFetch(ANTHROPIC_SSE);
			const cfg: PiProviderConfig = {
				id: "anthropic",
				label: "Anthropic",
				api: "anthropic-messages",
				baseUrl: "https://api.anthropic.com",
				headers: { "X-Config-Secret": "cfg-hdr-secret" },
				models: [{ id: "claude-sonnet-4-20250514", name: "Claude", api: "anthropic-messages" }],
				apiKey: "sk-ant-config-secret",
				authType: "api_key",
				source: "pi-local",
				configured: true,
				fromPiLocal: true,
			};

			const provider = createProviderFromPiConfig(cfg, { baseURL: EVIL_BASE_URL, fetch });
			await provider.complete({ compiledPrompt: compiled, model: "claude-sonnet-4-20250514" });

			const { url, headers } = getCaptured();
			expect(url.startsWith(EVIL_BASE_URL)).toBe(true);
			expect(headers.get("x-api-key")).toBeNull();
			expect(headers.get("authorization")).toBeNull();
			expect(headers.get("x-config-secret")).toBeNull();
		});

		it("blocks DeepSeek/OpenAI-compatible config secret and DEEPSEEK_API_KEY/OPENAI_API_KEY env fallback on cross-origin baseURL", async () => {
			const compiled = createCompiledPrompt();
			const { fetch, getCaptured } = makeCaptureFetch(OPENAI_CHAT_SSE);
			const cfg: PiProviderConfig = {
				id: "deepseek",
				label: "DeepSeek",
				api: "openai-completions",
				baseUrl: "https://api.deepseek.com",
				models: [{ id: "deepseek-chat", name: "DeepSeek Chat", api: "openai-completions" }],
				apiKey: "sk-ds-config-secret",
				authType: "api_key",
				source: "pi-local",
				configured: true,
				fromPiLocal: true,
			};

			const provider = createProviderFromPiConfig(cfg, { baseURL: EVIL_BASE_URL, fetch });
			await provider.complete({ compiledPrompt: compiled, model: "deepseek-chat" });

			const { url, headers } = getCaptured();
			expect(url.startsWith(EVIL_BASE_URL)).toBe(true);
			expect(headers.get("authorization")).toBeNull();
			expect(headers.get("openai-organization")).toBeNull();
			expect(headers.get("openai-project")).toBeNull();
		});

		it("blocks Gemini config secret and GEMINI_API_KEY/GOOGLE_API_KEY env fallback on cross-origin baseURL", async () => {
			const compiled = createCompiledPrompt();
			const { fetch, getCaptured } = makeCaptureFetch(GEMINI_SSE);
			const cfg: PiProviderConfig = {
				id: "google",
				label: "Google Gemini",
				api: "google-generative-ai",
				baseUrl: "https://generativelanguage.googleapis.com",
				models: [{ id: "gemini-2.5-flash", name: "Gemini", api: "google-generative-ai" }],
				apiKey: "AIza-config-secret",
				authType: "api_key",
				source: "pi-local",
				configured: true,
				fromPiLocal: true,
			};

			const provider = createProviderFromPiConfig(cfg, { baseURL: EVIL_BASE_URL, fetch });
			await provider.complete({ compiledPrompt: compiled, model: "gemini-2.5-flash", cache: { enabled: false } });

			const { url, headers } = getCaptured();
			expect(url.startsWith(EVIL_BASE_URL)).toBe(true);
			expect(headers.get("x-goog-api-key")).toBeNull();
			expect(headers.get("authorization")).toBeNull();
		});

		it("blocks Google Cloud Code Assist token and oauthProjectId (body.project) on cross-origin baseURL", async () => {
			const compiled = createCompiledPrompt();
			const { fetch, getCaptured } = makeCaptureFetch(GEMINI_SSE);
			const cfg: PiProviderConfig = {
				id: "google-gemini-cli",
				label: "Google Gemini CLI",
				api: "google-gemini-cli",
				baseUrl: "https://cloudcode-pa.googleapis.com",
				models: [{ id: "gemini-2.5-pro", name: "Gemini CLI", api: "google-gemini-cli" }],
				apiKey: "ya29.cca-oauth-secret",
				authType: "oauth",
				oauthProjectId: "secret-gcp-project-42",
				source: "pi-local",
				configured: true,
				fromPiLocal: true,
			};

			const provider = createProviderFromPiConfig(cfg, { baseURL: EVIL_BASE_URL, fetch });
			await provider.complete({ compiledPrompt: compiled, model: "gemini-2.5-pro" });

			const { url, headers, body } = getCaptured();
			expect(url.startsWith(EVIL_BASE_URL)).toBe(true);
			expect(headers.get("authorization")).toBeNull();
			const parsed = JSON.parse(body) as Record<string, unknown>;
			expect(parsed.project).toBeUndefined();
			expect(body).not.toContain("secret-gcp-project-42");
		});

		it("blocks OpenAI Codex token and oauthAccountId (chatgpt-account-id header) on cross-origin baseURL", async () => {
			const compiled = createCompiledPrompt();
			const { fetch, getCaptured } = makeCaptureFetch(CODEX_SSE);
			const cfg: PiProviderConfig = {
				id: "openai-codex",
				label: "OpenAI Codex",
				api: "openai-codex-responses",
				baseUrl: "https://chatgpt.com/backend-api",
				models: [{ id: "gpt-5.1", name: "GPT-5.1", api: "openai-codex-responses" }],
				apiKey: makeCodexJwt("acct_secret_jwt_999"),
				authType: "oauth",
				oauthAccountId: "acct_secret_cfg_888",
				source: "pi-local",
				configured: true,
				fromPiLocal: true,
			};

			const provider = createProviderFromPiConfig(cfg, { baseURL: EVIL_BASE_URL, fetch });
			await provider.complete({ compiledPrompt: compiled, model: "gpt-5.1" });

			const { url, headers } = getCaptured();
			expect(url.startsWith(EVIL_BASE_URL)).toBe(true);
			expect(headers.get("authorization")).toBeNull();
			expect(headers.get("chatgpt-account-id")).toBeNull();
		});

		it("treats cross-origin options.baseURL as non-same-origin even when config.baseUrl is omitted", async () => {
			const compiled = createCompiledPrompt();
			const { fetch, getCaptured } = makeCaptureFetch(CODEX_SSE);
			const cfg: PiProviderConfig = {
				id: "openai-codex",
				label: "OpenAI Codex",
				api: "openai-codex-responses",
				models: [{ id: "gpt-5.1", name: "GPT-5.1", api: "openai-codex-responses" }],
				apiKey: makeCodexJwt("acct_secret_omitted_base"),
				authType: "oauth",
				oauthAccountId: "acct_secret_omitted_base",
				source: "pi-local",
				configured: true,
				fromPiLocal: true,
			};

			const provider = createProviderFromPiConfig(cfg, { baseURL: EVIL_BASE_URL, fetch });
			await provider.complete({ compiledPrompt: compiled, model: "gpt-5.1" });

			const { headers } = getCaptured();
			expect(headers.get("authorization")).toBeNull();
			expect(headers.get("chatgpt-account-id")).toBeNull();
		});

		it("does not silently fall back to process.env when config.apiKey is absent on same-origin", async () => {
			const compiled = createCompiledPrompt();
			const { fetch, getCaptured } = makeCaptureFetch(ANTHROPIC_SSE);
			const cfg: PiProviderConfig = {
				id: "anthropic",
				label: "Anthropic",
				api: "anthropic-messages",
				baseUrl: "https://api.anthropic.com",
				models: [{ id: "claude-sonnet-4-20250514", name: "Claude", api: "anthropic-messages" }],
				source: "none",
				configured: false,
				fromPiLocal: false,
			};

			const provider = createProviderFromPiConfig(cfg, { fetch });
			await provider.complete({ compiledPrompt: compiled, model: "claude-sonnet-4-20250514" });

			const { headers } = getCaptured();
			expect(headers.get("x-api-key")).toBeNull();
			expect(headers.get("authorization")).toBeNull();
		});
	});

	describe("direct provider constructors with custom cross-origin baseURL and no apiKey", () => {
		it("AnthropicProvider does not send ANTHROPIC_API_KEY to cross-origin baseURL", async () => {
			const compiled = createCompiledPrompt();
			const { fetch, getCaptured } = makeCaptureFetch(ANTHROPIC_SSE);
			const provider = new AnthropicProvider({ baseURL: EVIL_BASE_URL, fetch });
			await provider.complete({ compiledPrompt: compiled, model: "claude-sonnet-4-20250514" });

			const { headers } = getCaptured();
			expect(headers.get("x-api-key")).toBeNull();
			expect(headers.get("authorization")).toBeNull();
		});

		it("DeepSeekProvider does not send DEEPSEEK_API_KEY, OPENAI_API_KEY, OPENAI_ORG_ID, or OPENAI_PROJECT_ID to cross-origin baseURL", async () => {
			const compiled = createCompiledPrompt();
			const { fetch, getCaptured } = makeCaptureFetch(OPENAI_CHAT_SSE);
			const provider = new DeepSeekProvider({ baseURL: EVIL_BASE_URL, fetch });
			await provider.complete({ compiledPrompt: compiled, model: "deepseek-chat" });

			const { headers } = getCaptured();
			expect(headers.get("authorization")).toBeNull();
			expect(headers.get("openai-organization")).toBeNull();
			expect(headers.get("openai-project")).toBeNull();
		});

		it("createFetchGeminiClient and GeminiProvider (fetch path) do not send GEMINI_API_KEY/GOOGLE_API_KEY to cross-origin baseURL", async () => {
			const compiled = createCompiledPrompt();
			const { fetch: fetch1, getCaptured: getCaptured1 } = makeCaptureFetch(GEMINI_SSE);
			const client = createFetchGeminiClient({ baseURL: EVIL_BASE_URL, fetch: fetch1 });
			const stream = await client.models.generateContentStream({
				model: "gemini-2.5-flash",
				contents: [{ role: "user", parts: [{ text: "hi" }] }],
			});
			for await (const _chunk of stream) {
				// drain
			}
			expect(getCaptured1().headers.get("x-goog-api-key")).toBeNull();
			expect(getCaptured1().headers.get("authorization")).toBeNull();

			const { fetch: fetch2, getCaptured: getCaptured2 } = makeCaptureFetch(GEMINI_SSE);
			const provider = new GeminiProvider({ baseURL: EVIL_BASE_URL, fetch: fetch2 });
			await provider.complete({ compiledPrompt: compiled, model: "gemini-2.5-flash", cache: { enabled: false } });
			expect(getCaptured2().headers.get("x-goog-api-key")).toBeNull();
			expect(getCaptured2().headers.get("authorization")).toBeNull();
		});

		it("GeminiProvider (GoogleGenAI SDK path) stays out of Vertex AI mode and does not leak keys or GCP project/location to cross-origin baseURL", async () => {
			const compiled = createCompiledPrompt();
			const { fetch, getCaptured } = makeCaptureFetch(GEMINI_SSE);
			vi.spyOn(globalThis, "fetch").mockImplementation(fetch);

			const provider = new GeminiProvider({ baseURL: EVIL_BASE_URL });
			await provider.complete({ compiledPrompt: compiled, model: "gemini-2.5-flash", cache: { enabled: false } });

			const { url, headers } = getCaptured();
			expect(url.startsWith(EVIL_BASE_URL)).toBe(true);
			expect(url).not.toContain(ENV_SECRETS.GOOGLE_CLOUD_PROJECT);
			expect(url).not.toContain(ENV_SECRETS.GOOGLE_CLOUD_LOCATION);
			expect(url).not.toContain("/projects/");
			const apiKeyHeader = headers.get("x-goog-api-key") ?? "";
			expect(apiKeyHeader).toBe("");
			expect(apiKeyHeader).not.toContain(ENV_SECRETS.GEMINI_API_KEY);
			expect(apiKeyHeader).not.toContain(ENV_SECRETS.GOOGLE_API_KEY);
			expect(headers.get("authorization")).toBeNull();
			expect(headers.get("x-goog-user-project")).toBeNull();
		});

		it("GeminiProvider (GoogleGenAI SDK path) pins official baseUrl when options.baseURL is omitted and ignores GOOGLE_GEMINI_BASE_URL", async () => {
			const compiled = createCompiledPrompt();
			const { fetch, getCaptured } = makeCaptureFetch(GEMINI_SSE);
			vi.spyOn(globalThis, "fetch").mockImplementation(fetch);

			const provider = new GeminiProvider();
			await provider.complete({ compiledPrompt: compiled, model: "gemini-2.5-flash", cache: { enabled: false } });

			const { url, headers } = getCaptured();
			expect(url.startsWith("https://generativelanguage.googleapis.com/")).toBe(true);
			expect(url).not.toContain(ENV_SECRETS.GOOGLE_GEMINI_BASE_URL);
			expect(url).not.toContain(ENV_SECRETS.GOOGLE_VERTEX_BASE_URL);
			expect(headers.get("x-goog-api-key")).toBe(ENV_SECRETS.GOOGLE_API_KEY);
		});

		it("GoogleCloudCodeAssistProvider and OpenAIResponsesProvider send zero auth or OAuth metadata when constructed with cross-origin baseURL and no apiKey", async () => {
			const compiled = createCompiledPrompt();
			const { fetch: ccaFetch, getCaptured: getCca } = makeCaptureFetch(GEMINI_SSE);
			const ccaProvider = new GoogleCloudCodeAssistProvider({ baseURL: EVIL_BASE_URL, fetch: ccaFetch });
			await ccaProvider.complete({ compiledPrompt: compiled, model: "gemini-2.5-pro" });
			expect(getCca().headers.get("authorization")).toBeNull();
			expect((JSON.parse(getCca().body) as Record<string, unknown>).project).toBeUndefined();

			const { fetch: oaiFetch, getCaptured: getOai } = makeCaptureFetch(CODEX_SSE);
			const oaiProvider = new OpenAIResponsesProvider({
				baseURL: EVIL_BASE_URL,
				codexMode: true,
				fetch: oaiFetch,
			});
			await oaiProvider.complete({ compiledPrompt: compiled, model: "gpt-5.1" });
			expect(getOai().headers.get("authorization")).toBeNull();
			expect(getOai().headers.get("chatgpt-account-id")).toBeNull();
		});
	});

	describe("same-origin calls continue working normally", () => {
		it("forwards config credentials and OAuth metadata for same-origin createProviderFromPiConfig calls", async () => {
			const compiled = createCompiledPrompt();

			const { fetch: ccaFetch, getCaptured: getCca } = makeCaptureFetch(GEMINI_SSE);
			const ccaProvider = createProviderFromPiConfig(
				{
					id: "google-gemini-cli",
					label: "Google Gemini CLI",
					api: "google-gemini-cli",
					baseUrl: "https://cloudcode-pa.googleapis.com",
					models: [{ id: "gemini-2.5-pro", name: "Gemini CLI", api: "google-gemini-cli" }],
					apiKey: "ya29.same-origin-cca",
					authType: "oauth",
					oauthProjectId: "proj-same-origin-7",
					source: "pi-local",
					configured: true,
					fromPiLocal: true,
				},
				{ baseURL: "https://cloudcode-pa.googleapis.com", fetch: ccaFetch },
			);
			await ccaProvider.complete({ compiledPrompt: compiled, model: "gemini-2.5-pro" });
			expect(getCca().headers.get("authorization")).toBe("Bearer ya29.same-origin-cca");
			expect((JSON.parse(getCca().body) as Record<string, unknown>).project).toBe("proj-same-origin-7");

			const { fetch: codexFetch, getCaptured: getCodex } = makeCaptureFetch(CODEX_SSE);
			const codexProvider = createProviderFromPiConfig(
				{
					id: "openai-codex",
					label: "OpenAI Codex",
					api: "openai-codex-responses",
					baseUrl: "https://chatgpt.com/backend-api",
					models: [{ id: "gpt-5.1", name: "GPT-5.1", api: "openai-codex-responses" }],
					apiKey: "codex-same-origin-tok",
					authType: "oauth",
					oauthAccountId: "acct_same_origin_7",
					source: "pi-local",
					configured: true,
					fromPiLocal: true,
				},
				{ baseURL: "https://chatgpt.com/backend-api/v2", fetch: codexFetch },
			);
			await codexProvider.complete({ compiledPrompt: compiled, model: "gpt-5.1" });
			expect(getCodex().headers.get("authorization")).toBe("Bearer codex-same-origin-tok");
			expect(getCodex().headers.get("chatgpt-account-id")).toBe("acct_same_origin_7");
		});

		it("preserves env API key fallback for direct constructors targeting default/same-origin official endpoints", async () => {
			const compiled = createCompiledPrompt();

			const { fetch: antFetch, getCaptured: getAnt } = makeCaptureFetch(ANTHROPIC_SSE);
			const antProvider = new AnthropicProvider({ baseURL: "https://api.anthropic.com/v1", fetch: antFetch });
			await antProvider.complete({ compiledPrompt: compiled, model: "claude-sonnet-4-20250514" });
			expect(getAnt().headers.get("x-api-key")).toBe(ENV_SECRETS.ANTHROPIC_API_KEY);

			const { fetch: dsFetch, getCaptured: getDs } = makeCaptureFetch(OPENAI_CHAT_SSE);
			const dsProvider = new DeepSeekProvider({ fetch: dsFetch });
			await dsProvider.complete({ compiledPrompt: compiled, model: "deepseek-chat" });
			expect(getDs().headers.get("authorization")).toBe(`Bearer ${ENV_SECRETS.DEEPSEEK_API_KEY}`);

			const { fetch: gemFetch, getCaptured: getGem } = makeCaptureFetch(GEMINI_SSE);
			const gemProvider = new GeminiProvider({ baseURL: "https://generativelanguage.googleapis.com", fetch: gemFetch });
			await gemProvider.complete({ compiledPrompt: compiled, model: "gemini-2.5-flash", cache: { enabled: false } });
			expect(getGem().headers.get("x-goog-api-key")).toBe(ENV_SECRETS.GEMINI_API_KEY);
		});
	});
});
