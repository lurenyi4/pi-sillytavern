import { describe, expect, it } from "vitest";
import {
	AnthropicProvider,
	DeepSeekProvider,
	FauxProvider,
	GeminiProvider,
	GoogleCloudCodeAssistProvider,
	OpenAIResponsesProvider,
	resolveBridgeCacheContext,
} from "../src/index.ts";

describe("ai-bridge resolveBridgeCacheContext guardrails", () => {
	it("aligns GeminiProvider explicit vs implicit caching metadata", () => {
		const gemini = new GeminiProvider({ apiKey: "test-key" });

		const explicitCtx = resolveBridgeCacheContext({
			provider: gemini,
			providerName: "gemini",
			model: "gemini-2.5-pro",
			explicitCacheUsed: true,
		});
		expect(explicitCtx.profile.family).toBe("gemini");
		expect(explicitCtx.profile.requiresExplicitBreakpoints).toBe(false);
		expect(explicitCtx.profile.minPrefixTokens).toBe(4096);
		expect(explicitCtx.ttlSeconds).toBe(3600);

		const implicitCtx = resolveBridgeCacheContext({
			provider: gemini,
			providerName: "gemini",
			model: "gemini-2.5-flash",
			explicitCacheUsed: false,
		});
		expect(implicitCtx.profile.family).toBe("gemini");
		expect(implicitCtx.profile.supportsImplicitFallback).toBe(true);
		expect(implicitCtx.profile.minPrefixTokens).toBe(1024);
		expect(implicitCtx.ttlSeconds).toBeUndefined();
	});

	it("marks GoogleCloudCodeAssistProvider as Gemini implicit-only (no explicit TTL)", () => {
		const cca = new GoogleCloudCodeAssistProvider({ apiKey: "oauth-token" });
		const ctx = resolveBridgeCacheContext({
			provider: cca,
			providerName: "google-gemini-cli",
			model: "gemini-2.5-pro",
			explicitCacheUsed: false,
		});
		expect(ctx.profile.family).toBe("gemini");
		expect(ctx.profile.requiresExplicitBreakpoints).toBe(false);
		expect(ctx.ttlSeconds).toBeUndefined();
	});

	it("distinguishes DeepSeek, official OpenAI, and generic OpenAI-compatible endpoints", () => {
		const ds = new DeepSeekProvider({ apiKey: "k", providerName: "deepseek", baseURL: "https://api.deepseek.com" });
		const dsCtx = resolveBridgeCacheContext({
			provider: ds,
			providerName: "deepseek",
			model: "deepseek-chat",
			baseURL: "https://api.deepseek.com",
		});
		expect(dsCtx.profile.family).toBe("deepseek");
		expect(dsCtx.profile.knownThresholds).toBe(true);
		expect(dsCtx.profile.minPrefixTokens).toBe(64);

		const oai = new OpenAIResponsesProvider({ apiKey: "k", providerName: "openai" });
		const oaiCtx = resolveBridgeCacheContext({
			provider: oai,
			providerName: "openai",
			model: "gpt-4o",
			cacheOptions: { enabled: true, cacheRetention: "long" },
		});
		expect(oaiCtx.profile.family).toBe("openai");
		expect(oaiCtx.profile.blockRoundingSlack).toBe(128);
		expect(oaiCtx.ttlSeconds).toBe(86400);

		const custom = new DeepSeekProvider({
			apiKey: "k",
			providerName: "my-proxy",
			baseURL: "https://custom-llm.example.com/v1",
		});
		const customCtx = resolveBridgeCacheContext({
			provider: custom,
			providerName: "my-proxy",
			model: "llama-3-70b",
			baseURL: "https://custom-llm.example.com/v1",
		});
		expect(customCtx.profile.family).toBe("openai-compatible");
		expect(customCtx.profile.knownThresholds).toBe(false);
		expect(customCtx.profile.minPrefixTokens).toBeNull();
		expect(customCtx.ttlSeconds).toBeUndefined();
	});

	it("validates AnthropicProvider explicit breakpoints and FauxProvider profile", () => {
		const anth = new AnthropicProvider({ apiKey: "k" });
		const disabledCtx = resolveBridgeCacheContext({
			provider: anth,
			providerName: "anthropic",
			model: "claude-sonnet-4-5",
			cacheOptions: { enabled: false },
		});
		expect(disabledCtx.profile.prefixOrder).toEqual(["tools", "system", "messages"]);
		expect(disabledCtx.breakpointValid).toBe(false);

		const faux = new FauxProvider();
		const fauxCtx = resolveBridgeCacheContext({
			provider: faux,
			providerName: "faux",
			model: "faux-demo",
		});
		expect(fauxCtx.profile.family).toBe("faux");
		expect(fauxCtx.profile.knownThresholds).toBe(true);
	});

	it("prevents promptCacheTtlSeconds from bypassing provider/mode/host TTL guardrails", () => {
		const gemini = new GeminiProvider({ apiKey: "test-key" });
		const implicitGemini = resolveBridgeCacheContext({
			provider: gemini,
			providerName: "gemini",
			model: "gemini-2.5-flash",
			explicitCacheUsed: false,
			cacheOptions: { enabled: false },
			promptCacheTtlSeconds: 3600,
		});
		expect(implicitGemini.ttlSeconds).toBeUndefined();
		expect(implicitGemini.profile.defaultTtlSeconds).toBeNull();
		expect(implicitGemini.cacheEnabled).toBe(true);

		const cca = new GoogleCloudCodeAssistProvider({ apiKey: "oauth-token" });
		const ccaCtx = resolveBridgeCacheContext({
			provider: cca,
			providerName: "google-gemini-cli",
			model: "gemini-2.5-pro",
			promptCacheTtlSeconds: 3600,
		});
		expect(ccaCtx.ttlSeconds).toBeUndefined();
		expect(ccaCtx.profile.defaultTtlSeconds).toBeNull();

		const oai = new OpenAIResponsesProvider({ apiKey: "k", providerName: "openai" });
		const oaiLongCtx = resolveBridgeCacheContext({
			provider: oai,
			providerName: "openai",
			model: "gpt-4o",
			cacheOptions: { enabled: true, cacheRetention: "long" },
			promptCacheTtlSeconds: 300,
		});
		expect(oaiLongCtx.ttlSeconds).toBe(86400);

		const dsCustomProxy = new DeepSeekProvider({
			apiKey: "k",
			providerName: "deepseek",
			baseURL: "https://openrouter.ai/api/v1",
		});
		const dsCustomCtx = resolveBridgeCacheContext({
			provider: dsCustomProxy,
			providerName: "deepseek",
			model: "deepseek-chat",
			baseURL: "https://openrouter.ai/api/v1",
			promptCacheTtlSeconds: 300,
		});
		expect(dsCustomCtx.profile.family).toBe("openai-compatible");
		expect(dsCustomCtx.profile.knownThresholds).toBe(false);
		expect(dsCustomCtx.ttlSeconds).toBeUndefined();
		expect(dsCustomCtx.profile.defaultTtlSeconds).toBeNull();
	});
});
