import { getModels, getProviders, type KnownProvider } from "@mariozechner/pi-ai";

export type PiApiType =
	| "openai-completions"
	| "openai-responses"
	| "openai-codex-responses"
	| "anthropic-messages"
	| "google-generative-ai"
	| "google-gemini-cli";

export type PiAuthType = "api_key" | "oauth";
export type PiOAuthStatus = "active" | "refreshable" | "expired";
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
	/** Redact-safe OAuth lifecycle status. */
	oauthStatus?: PiOAuthStatus;
	/** Redact-safe OAuth expiry timestamp (epoch ms). */
	oauthExpiresAt?: number;
	/** Internal OAuth refresh token. NEVER serialize to HTTP/UI/logs. */
	oauthRefreshToken?: string;
	/** Internal Google Cloud / Code Assist project ID (e.g. google-gemini-cli / google-antigravity). */
	oauthProjectId?: string;
	/** Internal OpenAI Codex / ChatGPT account ID extracted from JWT or auth.json. */
	oauthAccountId?: string;
	/** Internal GitHub Enterprise domain for Copilot OAuth refresh. */
	oauthEnterpriseUrl?: string;
	/** Internal raw auth.json OAuth fields preserved on atomic write-back. NEVER serialize. */
	oauthRawEntry?: Record<string, unknown>;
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
	oauthStatus?: PiOAuthStatus;
	oauthExpiresAt?: number;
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

export interface BuiltinPiModelSpec {
	id: string;
	name?: string;
	api?: PiApiType;
	reasoning?: boolean;
	contextWindow?: number;
	maxTokens?: number;
	headers?: Record<string, string>;
	compat?: Record<string, unknown>;
}

export interface BuiltinPiProviderSpec {
	label: string;
	api: PiApiType;
	baseUrl?: string;
	headers?: Record<string, string>;
	envVars: string[];
	defaultModels: string[];
	modelSpecs?: BuiltinPiModelSpec[];
}

export const CLOUD_CODE_ASSIST_DEFAULT_HEADERS: Record<string, string> = {
	"User-Agent": "google-cloud-sdk vscode_cloudshelleditor/0.1",
	"X-Goog-Api-Client": "gl-node/22.17.0",
	"Client-Metadata": '{"ideType":"IDE_UNSPECIFIED","platform":"PLATFORM_UNSPECIFIED","pluginType":"GEMINI"}',
};

export const ANTIGRAVITY_DEFAULT_HEADERS: Record<string, string> = {
	"User-Agent": "antigravity/1.15.8 darwin/arm64",
	"X-Goog-Api-Client": "google-cloud-sdk vscode_cloudshelleditor/0.1",
	"Client-Metadata": '{"ideType":"IDE_UNSPECIFIED","platform":"PLATFORM_UNSPECIFIED","pluginType":"GEMINI"}',
};

export const GITHUB_COPILOT_DEFAULT_HEADERS: Record<string, string> = {
	"User-Agent": "GitHubCopilotChat/0.35.0",
	"Editor-Version": "vscode/1.107.0",
	"Editor-Plugin-Version": "copilot-chat/0.35.0",
	"Copilot-Integration-Id": "vscode-chat",
};

const VALID_PI_API_TYPES = new Set<PiApiType>([
	"openai-completions",
	"openai-responses",
	"openai-codex-responses",
	"anthropic-messages",
	"google-generative-ai",
	"google-gemini-cli",
]);

export function coercePiApiType(raw: unknown, fallback: PiApiType = "openai-completions"): PiApiType {
	if (typeof raw === "string" && VALID_PI_API_TYPES.has(raw as PiApiType)) {
		return raw as PiApiType;
	}
	return fallback;
}

const PROVIDER_LABELS: Record<string, string> = {
	google: "Google Gemini",
	gemini: "Google Gemini",
	"google-ai-ultra": "Google AI Ultra (OAuth)",
	"google-gemini-cli": "Google Gemini CLI (Cloud Code Assist)",
	"google-antigravity": "Google Antigravity (OAuth)",
	"google-vertex": "Google Vertex AI",
	openai: "OpenAI",
	"openai-codex": "OpenAI Codex (ChatGPT OAuth)",
	anthropic: "Anthropic",
	"github-copilot": "GitHub Copilot",
	deepseek: "DeepSeek",
	openrouter: "OpenRouter",
	xai: "xAI",
	groq: "Groq",
	mistral: "Mistral",
	cerebras: "Cerebras",
	fireworks: "Fireworks AI",
	huggingface: "Hugging Face",
	"kimi-coding": "Kimi Coding",
	minimax: "MiniMax",
	"minimax-cn": "MiniMax CN",
	moonshotai: "Moonshot AI",
	"moonshotai-cn": "Moonshot AI CN",
	zai: "Z.AI / GLM",
	zhipu: "Zhipu GLM",
	moonshot: "Moonshot / Kimi",
	kimi: "Kimi / Moonshot",
	dashscope: "DashScope / Qwen",
	qwen: "Qwen / DashScope",
	volcengine: "Volcano Engine / Doubao",
	siliconflow: "SiliconFlow",
	opencode: "OpenCode",
	"opencode-go": "OpenCode Go",
	"vercel-ai-gateway": "Vercel AI Gateway",
	"amazon-bedrock": "Amazon Bedrock",
	"azure-openai-responses": "Azure OpenAI",
	"cloudflare-ai-gateway": "Cloudflare AI Gateway",
	"cloudflare-workers-ai": "Cloudflare Workers AI",
};

const PROVIDER_ENV_VARS: Record<string, string[]> = {
	google: ["GEMINI_API_KEY", "GOOGLE_API_KEY"],
	gemini: ["GEMINI_API_KEY", "GOOGLE_API_KEY"],
	deepseek: ["DEEPSEEK_API_KEY"],
	openai: ["OPENAI_API_KEY"],
	anthropic: ["ANTHROPIC_API_KEY"],
	openrouter: ["OPENROUTER_API_KEY"],
	xai: ["XAI_API_KEY"],
	groq: ["GROQ_API_KEY"],
	mistral: ["MISTRAL_API_KEY"],
	cerebras: ["CEREBRAS_API_KEY"],
	fireworks: ["FIREWORKS_API_KEY"],
	huggingface: ["HF_TOKEN", "HUGGINGFACE_API_KEY"],
	"kimi-coding": ["KIMI_API_KEY"],
	minimax: ["MINIMAX_API_KEY"],
	"minimax-cn": ["MINIMAX_CN_API_KEY", "MINIMAX_API_KEY"],
	moonshotai: ["MOONSHOT_API_KEY"],
	"moonshotai-cn": ["MOONSHOT_API_KEY"],
	zai: ["ZAI_API_KEY", "ZHIPU_API_KEY"],
	zhipu: ["ZHIPU_API_KEY", "ZAI_API_KEY"],
	moonshot: ["MOONSHOT_API_KEY", "KIMI_API_KEY"],
	kimi: ["KIMI_API_KEY", "MOONSHOT_API_KEY"],
	dashscope: ["DASHSCOPE_API_KEY", "QWEN_API_KEY"],
	qwen: ["QWEN_API_KEY", "DASHSCOPE_API_KEY"],
	volcengine: ["ARK_API_KEY", "VOLCENGINE_API_KEY"],
	siliconflow: ["SILICONFLOW_API_KEY"],
	"github-copilot": ["GITHUB_COPILOT_TOKEN", "COPILOT_GITHUB_TOKEN"],
	"vercel-ai-gateway": ["AI_GATEWAY_API_KEY"],
	opencode: ["OPENCODE_API_KEY"],
	"opencode-go": ["OPENCODE_API_KEY"],
};

/**
 * Curated priority model IDs for key providers so default model selection (`models[0]`)
 * picks a reliable, widely-available model first while still exposing the full Pi SDK catalog.
 */
const PRIORITY_MODEL_IDS: Record<string, string[]> = {
	google: ["gemini-2.5-flash", "gemini-2.5-pro", "gemini-2.5-flash-lite", "gemini-2.0-flash"],
	gemini: ["gemini-2.5-flash", "gemini-2.5-pro", "gemini-2.5-flash-lite", "gemini-2.0-flash"],
	"google-ai-ultra": ["gemini-2.5-pro", "gemini-2.5-flash", "gemini-2.5-flash-lite", "gemini-2.0-flash"],
	deepseek: ["deepseek-chat", "deepseek-reasoner"],
	openai: ["gpt-4.1", "gpt-4o", "o3-mini"],
	anthropic: ["claude-sonnet-4-20250514", "claude-3-7-sonnet-20250219", "claude-3-5-haiku-20241022"],
	"openai-codex": ["gpt-5.1", "gpt-5.1-codex-max", "gpt-5.1-codex-mini"],
	"github-copilot": ["gpt-4.1", "claude-sonnet-4", "claude-3.7-sonnet"],
};

function sortByPriority(models: BuiltinPiModelSpec[], priorityIds?: string[]): BuiltinPiModelSpec[] {
	if (!priorityIds || priorityIds.length === 0) return models;
	const rank = new Map<string, number>();
	for (let i = 0; i < priorityIds.length; i++) {
		rank.set(priorityIds[i], i);
	}
	return [...models].sort((a, b) => {
		const ra = rank.get(a.id);
		const rb = rank.get(b.id);
		if (ra !== undefined && rb !== undefined) return ra - rb;
		if (ra !== undefined) return -1;
		if (rb !== undefined) return 1;
		return 0;
	});
}

function buildPiSdkProviderCatalog(): Record<string, BuiltinPiProviderSpec> {
	const catalog: Record<string, BuiltinPiProviderSpec> = {};

	// 1. Load all official providers & models from @mariozechner/pi-ai
	try {
		const sdkProviders = getProviders();
		for (const providerId of sdkProviders) {
			const rawModels = getModels(providerId as KnownProvider);
			if (!Array.isArray(rawModels) || rawModels.length === 0) continue;
			const firstModel = rawModels[0];
			const defaultApi = coercePiApiType(firstModel.api, "openai-completions");
			const baseUrl =
				providerId === "google"
					? "https://generativelanguage.googleapis.com"
					: typeof firstModel.baseUrl === "string" && firstModel.baseUrl.trim()
						? firstModel.baseUrl.trim()
						: undefined;

			const specs: BuiltinPiModelSpec[] = rawModels.map((m) => ({
				id: m.id,
				name: m.name || m.id,
				api: coercePiApiType(m.api, defaultApi),
				...(typeof m.reasoning === "boolean" ? { reasoning: m.reasoning } : {}),
				...(typeof m.contextWindow === "number" && Number.isFinite(m.contextWindow)
					? { contextWindow: m.contextWindow }
					: {}),
				...(typeof m.maxTokens === "number" && Number.isFinite(m.maxTokens) ? { maxTokens: m.maxTokens } : {}),
				...(m.headers && typeof m.headers === "object" ? { headers: { ...m.headers } } : {}),
				...(m.compat && typeof m.compat === "object" ? { compat: { ...(m.compat as Record<string, unknown>) } } : {}),
			}));

			const sorted = sortByPriority(specs, PRIORITY_MODEL_IDS[providerId]);
			const firstHeaders =
				providerId === "github-copilot"
					? { ...GITHUB_COPILOT_DEFAULT_HEADERS }
					: firstModel.headers && typeof firstModel.headers === "object"
						? { ...firstModel.headers }
						: undefined;

			catalog[providerId] = {
				label: PROVIDER_LABELS[providerId] ?? providerId,
				api: defaultApi,
				...(baseUrl ? { baseUrl } : {}),
				...(firstHeaders ? { headers: firstHeaders } : {}),
				envVars: PROVIDER_ENV_VARS[providerId] ?? [],
				defaultModels: sorted.map((m) => m.id),
				modelSpecs: sorted,
			};
		}
	} catch {
		// Defensive fallback if SDK catalog cannot be read
	}

	// 2. Augment with Pi native Google OAuth & Cloud Code Assist providers
	const googleSdkModels = catalog.google?.modelSpecs ?? [
		{
			id: "gemini-2.5-pro",
			name: "Gemini 2.5 Pro",
			api: "google-generative-ai",
			reasoning: true,
			contextWindow: 1048576,
			maxTokens: 65536,
		},
		{
			id: "gemini-2.5-flash",
			name: "Gemini 2.5 Flash",
			api: "google-generative-ai",
			reasoning: true,
			contextWindow: 1048576,
			maxTokens: 65536,
		},
		{
			id: "gemini-2.5-flash-lite",
			name: "Gemini 2.5 Flash Lite",
			api: "google-generative-ai",
			reasoning: true,
			contextWindow: 1048576,
			maxTokens: 65536,
		},
		{
			id: "gemini-2.0-flash",
			name: "Gemini 2.0 Flash",
			api: "google-generative-ai",
			reasoning: false,
			contextWindow: 1048576,
			maxTokens: 8192,
		},
	];

	const googleAiUltraModels = sortByPriority(
		googleSdkModels.map((m) => ({ ...m, api: "google-generative-ai" as PiApiType })),
		PRIORITY_MODEL_IDS["google-ai-ultra"],
	);
	catalog["google-ai-ultra"] = {
		label: PROVIDER_LABELS["google-ai-ultra"],
		api: "google-generative-ai",
		baseUrl: "https://generativelanguage.googleapis.com",
		envVars: [],
		defaultModels: googleAiUltraModels.map((m) => m.id),
		modelSpecs: googleAiUltraModels,
	};

	const geminiCliModels: BuiltinPiModelSpec[] = [
		{
			id: "gemini-2.5-pro",
			name: "Gemini 2.5 Pro (Cloud Code Assist)",
			api: "google-gemini-cli",
			reasoning: true,
			contextWindow: 1048576,
			maxTokens: 65535,
		},
		{
			id: "gemini-2.5-flash",
			name: "Gemini 2.5 Flash (Cloud Code Assist)",
			api: "google-gemini-cli",
			reasoning: true,
			contextWindow: 1048576,
			maxTokens: 65535,
		},
		{
			id: "gemini-2.0-flash",
			name: "Gemini 2.0 Flash (Cloud Code Assist)",
			api: "google-gemini-cli",
			reasoning: false,
			contextWindow: 1048576,
			maxTokens: 8192,
		},
		{
			id: "gemini-3-pro-preview",
			name: "Gemini 3 Pro Preview (Cloud Code Assist)",
			api: "google-gemini-cli",
			reasoning: true,
			contextWindow: 1048576,
			maxTokens: 65535,
		},
		{
			id: "gemini-3-flash-preview",
			name: "Gemini 3 Flash Preview (Cloud Code Assist)",
			api: "google-gemini-cli",
			reasoning: true,
			contextWindow: 1048576,
			maxTokens: 65535,
		},
	];
	catalog["google-gemini-cli"] = {
		label: PROVIDER_LABELS["google-gemini-cli"],
		api: "google-gemini-cli",
		baseUrl: "https://cloudcode-pa.googleapis.com",
		headers: { ...CLOUD_CODE_ASSIST_DEFAULT_HEADERS },
		envVars: [],
		defaultModels: geminiCliModels.map((m) => m.id),
		modelSpecs: geminiCliModels,
	};

	const antigravityModels: BuiltinPiModelSpec[] = [
		{
			id: "gemini-3-pro-high",
			name: "Gemini 3 Pro High (Antigravity)",
			api: "google-gemini-cli",
			reasoning: true,
			contextWindow: 1048576,
			maxTokens: 65535,
		},
		{
			id: "gemini-3-pro-low",
			name: "Gemini 3 Pro Low (Antigravity)",
			api: "google-gemini-cli",
			reasoning: true,
			contextWindow: 1048576,
			maxTokens: 65535,
		},
		{
			id: "gemini-3-flash",
			name: "Gemini 3 Flash (Antigravity)",
			api: "google-gemini-cli",
			reasoning: true,
			contextWindow: 1048576,
			maxTokens: 65535,
		},
		{
			id: "claude-sonnet-4-5",
			name: "Claude Sonnet 4.5 (Antigravity)",
			api: "google-gemini-cli",
			reasoning: true,
			contextWindow: 200000,
			maxTokens: 64000,
		},
		{
			id: "claude-opus-4-6-thinking",
			name: "Claude Opus 4.6 Thinking (Antigravity)",
			api: "google-gemini-cli",
			reasoning: true,
			contextWindow: 200000,
			maxTokens: 128000,
		},
	];
	catalog["google-antigravity"] = {
		label: PROVIDER_LABELS["google-antigravity"],
		api: "google-gemini-cli",
		baseUrl: "https://daily-cloudcode-pa.sandbox.googleapis.com",
		headers: { ...ANTIGRAVITY_DEFAULT_HEADERS },
		envVars: [],
		defaultModels: antigravityModels.map((m) => m.id),
		modelSpecs: antigravityModels,
	};

	// 3. Preserve backward-compatible provider aliases & regional partner defaults
	const aliases: Record<string, BuiltinPiProviderSpec> = {
		gemini: {
			label: "Google Gemini",
			api: "google-generative-ai",
			baseUrl: "https://generativelanguage.googleapis.com",
			envVars: ["GEMINI_API_KEY", "GOOGLE_API_KEY"],
			defaultModels: googleSdkModels.map((m) => m.id),
			modelSpecs: googleSdkModels,
		},
		zhipu: {
			label: "Zhipu GLM",
			api: "openai-completions",
			baseUrl: "https://open.bigmodel.cn/api/paas/v4",
			envVars: ["ZHIPU_API_KEY", "ZAI_API_KEY"],
			defaultModels: ["glm-4.5", "glm-4-plus"],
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
	};

	for (const [id, spec] of Object.entries(aliases)) {
		if (!Object.hasOwn(catalog, id)) {
			catalog[id] = spec;
		}
	}

	return catalog;
}

export const BUILTIN_PI_PROVIDERS: Record<string, BuiltinPiProviderSpec> = buildPiSdkProviderCatalog();

export function getBuiltinPiProviderSpec(providerId: string): BuiltinPiProviderSpec | undefined {
	const lower = providerId.trim().toLowerCase();
	if (!lower) return undefined;
	return Object.hasOwn(BUILTIN_PI_PROVIDERS, lower) ? BUILTIN_PI_PROVIDERS[lower] : undefined;
}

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
