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
});
