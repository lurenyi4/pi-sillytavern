export type PiApiType = "openai-completions" | "openai-responses" | "anthropic-messages" | "google-generative-ai";
export type PiAuthType = "api_key" | "oauth";
export type PiCredentialSource = "pi-local" | "env" | "none";

export interface PiModelMetadata {
	id: string;
	name: string;
	api: PiApiType;
	reasoning?: boolean;
	contextWindow?: number;
	maxTokens?: number;
	headers?: Record<string, string>;
	compat?: Record<string, unknown>;
	/** Estimated provider prompt cache TTL in seconds (e.g. 3600 for Gemini, 300 for DeepSeek/Anthropic/OpenAI). */
	promptCacheTtlSeconds?: number;
}

export interface PiProviderConfig {
	id: string;
	label: string;
	api: PiApiType;
	baseUrl?: string;
	headers?: Record<string, string>;
	compat?: Record<string, unknown>;
	models: PiModelMetadata[];
	/** Internal resolved secret (API key or OAuth access token). NEVER serialize to HTTP/UI/logs. */
	apiKey?: string;
	authType?: PiAuthType;
	source: PiCredentialSource;
	configured: boolean;
	/** True when provider came from local `models.json` or `auth.json` (not just env fallback). */
	fromPiLocal: boolean;
}

export type RedactedPiModelMetadata = Omit<PiModelMetadata, "headers">;

export interface RedactedPiProviderInfo {
	id: string;
	label: string;
	api: PiApiType;
	baseUrl?: string;
	models: RedactedPiModelMetadata[];
	authType?: PiAuthType;
	source: PiCredentialSource;
	configured: boolean;
	fromPiLocal: boolean;
	maskedKey?: string;
}

export interface PiLocalConfigSnapshot {
	agentDir: string;
	detected: boolean;
	hasAuthFile: boolean;
	hasModelsFile: boolean;
	hasSettingsFile: boolean;
	defaultProvider?: string;
	defaultModel?: string;
	defaultThinkingLevel?: string;
	providers: Record<string, PiProviderConfig>;
	warnings: string[];
	loadedAt: number;
}

export interface RedactedPiLocalConfigSnapshot {
	agentDir: string;
	detected: boolean;
	hasAuthFile: boolean;
	hasModelsFile: boolean;
	hasSettingsFile: boolean;
	defaultProvider?: string;
	defaultModel?: string;
	defaultThinkingLevel?: string;
	providers: RedactedPiProviderInfo[];
	warnings: string[];
	loadedAt: number;
}

export interface LoadPiLocalConfigOptions {
	agentDir?: string;
	env?: NodeJS.ProcessEnv;
}

export interface BuiltinPiProviderSpec {
	label: string;
	api: PiApiType;
	baseUrl?: string;
	envVars: string[];
	defaultModels: string[];
}

export const BUILTIN_PI_PROVIDERS: Record<string, BuiltinPiProviderSpec> = {
	google: {
		label: "Google Gemini",
		api: "google-generative-ai",
		baseUrl: "https://generativelanguage.googleapis.com",
		envVars: ["GEMINI_API_KEY", "GOOGLE_API_KEY"],
		defaultModels: ["gemini-2.5-flash", "gemini-2.5-pro", "gemini-2.0-flash"],
	},
	gemini: {
		label: "Google Gemini",
		api: "google-generative-ai",
		baseUrl: "https://generativelanguage.googleapis.com",
		envVars: ["GEMINI_API_KEY", "GOOGLE_API_KEY"],
		defaultModels: ["gemini-2.5-flash", "gemini-2.5-pro", "gemini-2.0-flash"],
	},
	deepseek: {
		label: "DeepSeek",
		api: "openai-completions",
		baseUrl: "https://api.deepseek.com",
		envVars: ["DEEPSEEK_API_KEY"],
		defaultModels: ["deepseek-chat", "deepseek-reasoner"],
	},
	openai: {
		label: "OpenAI",
		api: "openai-completions",
		baseUrl: "https://api.openai.com/v1",
		envVars: ["OPENAI_API_KEY"],
		defaultModels: ["gpt-4.1", "gpt-4o", "o3-mini"],
	},
	anthropic: {
		label: "Anthropic",
		api: "anthropic-messages",
		baseUrl: "https://api.anthropic.com",
		envVars: ["ANTHROPIC_API_KEY"],
		defaultModels: ["claude-sonnet-4-20250514", "claude-3-7-sonnet-20250219", "claude-3-5-haiku-20241022"],
	},
	openrouter: {
		label: "OpenRouter",
		api: "openai-completions",
		baseUrl: "https://openrouter.ai/api/v1",
		envVars: ["OPENROUTER_API_KEY"],
		defaultModels: ["anthropic/claude-sonnet-4", "deepseek/deepseek-chat-v3-0324", "google/gemini-2.5-flash"],
	},
	xai: {
		label: "xAI",
		api: "openai-completions",
		baseUrl: "https://api.x.ai/v1",
		envVars: ["XAI_API_KEY"],
		defaultModels: ["grok-3", "grok-3-mini"],
	},
	groq: {
		label: "Groq",
		api: "openai-completions",
		baseUrl: "https://api.groq.com/openai/v1",
		envVars: ["GROQ_API_KEY"],
		defaultModels: ["llama-3.3-70b-versatile"],
	},
	zhipu: {
		label: "Zhipu GLM",
		api: "openai-completions",
		baseUrl: "https://open.bigmodel.cn/api/paas/v4",
		envVars: ["ZHIPU_API_KEY", "ZAI_API_KEY"],
		defaultModels: ["glm-4.5", "glm-4-plus"],
	},
	zai: {
		label: "Z.AI / GLM",
		api: "openai-completions",
		baseUrl: "https://api.z.ai/api/paas/v4",
		envVars: ["ZAI_API_KEY", "ZHIPU_API_KEY"],
		defaultModels: ["glm-4.5"],
	},
	minimax: {
		label: "MiniMax",
		api: "openai-completions",
		baseUrl: "https://api.minimax.chat/v1",
		envVars: ["MINIMAX_API_KEY"],
		defaultModels: ["MiniMax-M1", "MiniMax-Text-01"],
	},
	moonshot: {
		label: "Moonshot / Kimi",
		api: "openai-completions",
		baseUrl: "https://api.moonshot.cn/v1",
		envVars: ["MOONSHOT_API_KEY", "KIMI_API_KEY"],
		defaultModels: ["kimi-k2-0711-preview", "moonshot-v1-128k"],
	},
	kimi: {
		label: "Kimi / Moonshot",
		api: "openai-completions",
		baseUrl: "https://api.moonshot.cn/v1",
		envVars: ["KIMI_API_KEY", "MOONSHOT_API_KEY"],
		defaultModels: ["kimi-k2-0711-preview"],
	},
	dashscope: {
		label: "DashScope / Qwen",
		api: "openai-completions",
		baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1",
		envVars: ["DASHSCOPE_API_KEY", "QWEN_API_KEY"],
		defaultModels: ["qwen3-coder-plus", "qwen-max"],
	},
	qwen: {
		label: "Qwen / DashScope",
		api: "openai-completions",
		baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1",
		envVars: ["QWEN_API_KEY", "DASHSCOPE_API_KEY"],
		defaultModels: ["qwen3-coder-plus", "qwen-max"],
	},
	volcengine: {
		label: "Volcano Engine / Doubao",
		api: "openai-completions",
		baseUrl: "https://ark.cn-beijing.volces.com/api/v3",
		envVars: ["ARK_API_KEY", "VOLCENGINE_API_KEY"],
		defaultModels: ["doubao-1-5-pro-32k"],
	},
	siliconflow: {
		label: "SiliconFlow",
		api: "openai-completions",
		baseUrl: "https://api.siliconflow.cn/v1",
		envVars: ["SILICONFLOW_API_KEY"],
		defaultModels: ["deepseek-ai/DeepSeek-V3"],
	},
	"github-copilot": {
		label: "GitHub Copilot",
		api: "openai-completions",
		baseUrl: "https://api.githubcopilot.com",
		envVars: ["GITHUB_COPILOT_TOKEN"],
		defaultModels: ["gpt-4.1", "claude-3.7-sonnet"],
	},
};

const FORBIDDEN_OBJECT_KEYS = new Set(["__proto__", "constructor", "prototype"]);

export function isSafeObjectKey(key: string): boolean {
	return key.length > 0 && !FORBIDDEN_OBJECT_KEYS.has(key);
}

export function findPiProviderConfig(
	piConfig: PiLocalConfigSnapshot | undefined,
	providerId: string | undefined,
): PiProviderConfig | undefined {
	if (!piConfig || !providerId) return undefined;
	const trimmed = providerId.trim();
	if (!isSafeObjectKey(trimmed)) return undefined;
	const providers = piConfig.providers;
	if (!providers || typeof providers !== "object") return undefined;
	if (Object.hasOwn(providers, trimmed)) return providers[trimmed];
	const lower = trimmed.toLowerCase();
	if (!isSafeObjectKey(lower)) return undefined;
	if (Object.hasOwn(providers, lower)) return providers[lower];
	if (lower === "gemini" && Object.hasOwn(providers, "google")) return providers.google;
	if (lower === "google" && Object.hasOwn(providers, "gemini")) return providers.gemini;
	for (const [key, val] of Object.entries(providers)) {
		if (key.toLowerCase() === lower) return val;
	}
	return undefined;
}

export function isSameOriginUrl(urlA: string | undefined, urlB: string | undefined): boolean {
	if (!urlA || !urlB) return true;
	try {
		return new URL(urlA).origin.toLowerCase() === new URL(urlB).origin.toLowerCase();
	} catch {
		return urlA.trim().replace(/\/+$/, "").toLowerCase() === urlB.trim().replace(/\/+$/, "").toLowerCase();
	}
}

export function parseExpiryMs(raw: unknown): number | undefined {
	if (typeof raw === "number" && Number.isFinite(raw)) {
		return raw > 0 && raw < 1e12 ? raw * 1000 : raw;
	}
	if (typeof raw === "string") {
		const trimmed = raw.trim();
		if (!trimmed) return undefined;
		if (/^-?\d+(?:\.\d+)?$/.test(trimmed)) {
			const num = Number(trimmed);
			if (Number.isFinite(num)) return num > 0 && num < 1e12 ? num * 1000 : num;
		}
		const parsed = Date.parse(trimmed);
		return Number.isFinite(parsed) ? parsed : undefined;
	}
	return undefined;
}
