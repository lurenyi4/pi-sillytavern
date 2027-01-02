import { createHash, randomUUID } from "node:crypto";
import {
	AIBridgeClient,
	AnthropicProvider,
	createPiOAuthRetryFetch,
	DeepSeekProvider,
	ensureFreshPiProviderAuth,
	FauxProvider,
	GeminiProvider,
	GoogleCloudCodeAssistProvider,
	type LLMProvider,
	loadPiLocalConfig,
	OpenAIResponsesProvider,
	type PiLocalConfigSnapshot,
	refreshExpiringPiOAuthProviders,
	type UsageMetrics,
} from "@pi-sillytavern/ai-bridge";
import {
	type CharacterCard,
	type ChatMessage,
	type ChatSession,
	type ChatSwipe,
	createScopedVariables,
	EventBus,
	type Lorebook,
	type MessageRole,
	type OriginalTurnRecord,
	type Preset,
	type RegexScript,
	resolveActiveLorebooksForCharacter,
	type ScopedVariables,
	type TriggerScript,
	type TurnSettlement,
	type VariableMap,
} from "@pi-sillytavern/core";
import {
	type ExtractedIframeBlock,
	extractIframeBlocks,
	type GenerateConfig,
	type GenerateRawConfig,
	type IframeContextSnapshot,
	IframeRpcHost,
	type IframeRpcResponse,
	InMemoryTavernHost,
	isEsModuleScript,
	type PreparedRenderContext,
	PromptTemplatePlugin,
	parseJSON,
	type SlashRunnerPromptInjection,
	seedInitialVariables,
	TavernHelper,
	tavern_events,
	wrapIframeHtml,
	wrapTavernHelperScriptHtml,
} from "@pi-sillytavern/plugin-compat";
import {
	type CacheComparisonReport,
	type CacheMissDiagnosis,
	type CompiledPrompt,
	DEFAULT_MAX_DIAGNOSTIC_HISTORY,
	type DynamicInjection,
	PromptCacheAnalyzer,
	type SessionCacheDiagnosticsSummary,
	SessionCacheDiagnosticsTracker,
} from "@pi-sillytavern/prompt-engine";
import {
	applyRegexScripts,
	evaluateCbs,
	extractTavernHelperFromExtensions,
	type LuaAlertRecord,
	normalizeTriggerScripts,
	type TriggerChatMessage,
	TriggerEngine,
	type TriggerLorebookEntry,
	type TriggerRunResult,
	type TriggerRuntimeHost,
} from "@pi-sillytavern/risu-compat";
import {
	applySettlementToMessage,
	buildSettlementCompiledPrompt,
	computeMessageRevision,
	isSameMessageRevision,
	resolveForkVariables,
	resolveValidSessionSettlement,
	stripStaleSettlementMetadata,
	withChatVariablesSnapshot,
} from "./branch-settlement-helpers.ts";
import { getBuiltInPreset, getBuiltInPresets } from "./builtin-presets.ts";
import { createEmptySessionCacheSummary, recordAndBuildTurnDiagnostic } from "./cache-diagnostics-helper.ts";
import { resolveNextCheckpointAnchor, snapshotCheckpointMessages } from "./checkpoint-utils.ts";
import { resolveEffectiveMaxContextTokens } from "./compat-prompt-helpers.ts";
import {
	type CompatPromptSessionContext,
	compileCompatPrompt,
	compileCompatRawPrompt,
} from "./compat-prompt-pipeline.ts";
import { createAssetResolver, seedRisuDefaultVariables, syncTriggerMutations, toCbsVariables } from "./risu-helpers.ts";
import { captureRuntimeSnapshot, persistRuntimeMutations } from "./rpc-persistence.ts";
import {
	type FileDataStore,
	findPiProviderConfig,
	isModuleActiveForContext,
	resolveEffectiveSettings,
	resolveProviderCredential,
	type ServerSettings,
	type StoredModule,
} from "./store.ts";
import {
	createTurnStagingController,
	resolveTurnTargetId,
	syncHostLorebooksAndRegexToContext,
	syncScopedVariablesInPlace,
} from "./turn-staging.ts";
import { createSsrfSafeFetch, validateProviderBaseUrl } from "./url-validator.ts";

export interface RenderedIframeBlock extends ExtractedIframeBlock {
	wrappedHtml: string;
}

export interface RenderedTavernScript {
	id: string;
	name: string;
	scope: string;
	enabled: boolean;
	isEsModule: boolean;
	contentHash: string;
	info?: string;
	wrappedHtml: string;
}

export interface RenderedChatMessage extends ChatMessage {
	displayContent: string;
	iframeBlocks: RenderedIframeBlock[];
}

export interface RenderedChatView extends Omit<ChatSession, "messages"> {
	messages: RenderedChatMessage[];
	backgroundHtml?: string;
	tavernScripts?: RenderedTavernScript[];
}

function extractMessageVariables(message: ChatMessage | undefined): VariableMap {
	if (!message) return {};
	const activeSwipe =
		message.swipes.length > 0 && message.swipeId >= 0 && message.swipeId < message.swipes.length
			? message.swipes[message.swipeId]
			: undefined;
	const rawMsgVars = activeSwipe?.variables ?? message.variables;
	if (rawMsgVars && typeof rawMsgVars === "object") {
		return structuredClone(rawMsgVars);
	}
	return {};
}

function defaultModelForProvider(provider: string, piConfig?: PiLocalConfigSnapshot): string {
	const piProv = findPiProviderConfig(piConfig, provider);
	if (piProv?.models[0]?.id) return piProv.models[0].id;
	if (provider === "gemini" || provider === "google") return "gemini-2.5-flash";
	if (provider === "deepseek") return "deepseek-chat";
	return "faux-demo";
}

function resolveEffectiveModel(
	providerName: string,
	requestedModel: string | undefined,
	settings: ServerSettings,
	piConfig?: PiLocalConfigSnapshot,
): string {
	const explicit = requestedModel?.trim();
	if (explicit) return explicit;
	if (providerName === settings.provider && settings.model?.trim()) {
		return settings.model.trim();
	}
	return defaultModelForProvider(providerName, piConfig);
}

function createAbortError(message = "Operation aborted"): Error {
	const err = new Error(message);
	err.name = "AbortError";
	return err;
}

export class SettlementValidationError extends Error {
	readonly statusCode = 422;
	readonly code = "INVALID_SETTLEMENT_OUTPUT";

	constructor(message: string) {
		super(message);
		this.name = "SettlementValidationError";
	}
}

export interface CacheTurnDiagnostic {
	turn: number;
	timestamp: number;
	provider: string;
	model: string;
	prefixHash: string;
	stablePrefixHash: string;
	tier0Tokens: number;
	tier1Tokens: number;
	tier2Tokens: number;
	totalTokens: number;
	maxContextTokens?: number;
	cacheReadTokens?: number;
	cacheHitRate?: number;
	providerUsageReported: boolean;
	telemetrySimulated?: boolean;
	tier0Preserved: boolean;
	tier1PrefixPreserved: boolean;
	expectedPrefixHitRatio: number;
	warnings: string[];
	diagnosis?: CacheMissDiagnosis;
}

export type GenerateSseEvent =
	| {
			event: "meta";
			data: {
				provider: string;
				model: string;
				tier0Tokens: number;
				tier1Tokens: number;
				tier2Tokens: number;
				totalEstimatedTokens: number;
				maxContextTokens: number;
				prefixHash: string;
				stablePrefixHash: string;
				tier0Preserved?: boolean;
				tier1PrefixPreserved?: boolean;
				expectedPrefixHitRatio?: number;
				warnings: string[];
			};
	  }
	| {
			event: "thinking";
			data: { text: string };
	  }
	| {
			event: "token";
			data: { text: string };
	  }
	| {
			event: "usage";
			data: UsageMetrics;
	  }
	| {
			event: "settlement_complete";
			data: TurnSettlement;
	  }
	| {
			event: "options_updated";
			data: {
				chatId: string;
				turnMessageId: string;
				suggestedOptions: string[];
			};
	  }
	| {
			event: "done";
			data: {
				message?: RenderedChatMessage;
				iframeBlocks: RenderedIframeBlock[];
				usage: UsageMetrics;
				providerUsageReported: boolean;
				cacheReport?: CacheComparisonReport;
				cacheDiagnosis?: CacheMissDiagnosis;
				settlement?: TurnSettlement;
				suggestedOptions?: string[];
				stoppedByTrigger?: boolean;
				warnings?: string[];
				alerts?: LuaAlertRecord[];
			};
	  }
	| {
			event: "error";
			data: { message: string };
	  };

export interface SettleTurnOptions {
	messageId?: string;
	provider?: string;
	model?: string;
	signal?: AbortSignal;
}

export interface GenerateOptions {
	userInput?: string;
	presetId?: string;
	provider?: string;
	model?: string;
	regenerate?: boolean;
	swipeMessageId?: string;
	/** When true, continues the latest (or specified) assistant message in place. */
	continue?: boolean;
	continueMessageId?: string;
	/** Optional per-request sampling overrides. */
	temperature?: number;
	topP?: number;
	maxTokens?: number;
	/** Optional context budget override for diagnostics/compaction. */
	maxContextTokens?: number;
	/** Optional one-shot steering feedback ("带意见重写") injected into Tier 2 on retry/regenerate. */
	steeringInstruction?: string;
	/** Override per-request background MVU settlement & suggested options generation. */
	backgroundSettlement?: boolean;
	/** Optional provider override for background settlement step. */
	settlementProvider?: string;
	/** Optional model override for background settlement step. */
	settlementModel?: string;
	signal?: AbortSignal;
}

export interface ChatOrchestratorOptions {
	store: FileDataStore;
	aiClient?: AIBridgeClient;
	fauxProvider?: FauxProvider;
	userName?: string;
	piAgentDir?: string;
}

interface ChatRuntimeState {
	lastCompiled?: CompiledPrompt;
	checkpointIndex: number;
	checkpointMessageId?: string;
	dynamicInjections: SlashRunnerPromptInjection[];
	diagnostics: CacheTurnDiagnostic[];
	diagnosticTurnCount: number;
	cacheTracker: SessionCacheDiagnosticsTracker;
	triggerEngine: TriggerEngine;
	startTriggered: boolean;
	activeEditRequestDepth: number;
	tavernRuntime?: {
		host: InMemoryTavernHost;
		helper: TavernHelper;
		rpcHost: IframeRpcHost;
	};
}

function createDefaultDemoCharacter(): CharacterCard {
	return {
		id: "demo-aria",
		spec: "chara_card_v3",
		specVersion: "3.0",
		name: "Aria",
		description:
			"Aria is a sharp, thoughtful archivist and systems engineer stationed aboard the Orbital Library of Alexandria. She speaks clearly, keeps meticulous logs of every conversation, and specializes in high-efficiency knowledge retrieval and narrative worldbuilding.",
		personality: "Warm, analytical, witty, concise, and observant.",
		scenario:
			"You are conversing with Aria in the quiet observation deck of the Orbital Library, where starlight filters through crystalline memory cores.",
		firstMes:
			"Welcome to **pi-sillytavern**! I'm Aria, running on the 3-Tier Cache-First Prompt Engine.\n\nSend a couple of messages to watch the **Live Cache Hit-Rate HUD** lock in Tier 0 + Tier 1 prefix stability.",
		mesExample:
			"<START>\n{{user}}: How does the library stay so fast?\n{{char}}: By keeping our immutable archival prefix untouched and appending new memories strictly at the tail.",
		creatorNotes: "Built-in offline demo character for pi-sillytavern.",
		systemPrompt:
			"You are Aria, an engaging roleplay partner and systems archivist. Stay in character, respond naturally, and keep responses vivid yet focused.",
		postHistoryInstructions: "Respond as {{char}} to {{user}}'s latest message.",
		alternateGreetings: [],
		tags: ["demo", "cache-first"],
		creator: "pi-sillytavern",
		characterVersion: "1.0.0",
		extensions: {},
	};
}

/**
 * End-to-end chat runtime orchestrator wiring together `@pi-sillytavern/core`,
 * `@pi-sillytavern/prompt-engine`, `@pi-sillytavern/ai-bridge`,
 * `@pi-sillytavern/risu-compat`, and `@pi-sillytavern/plugin-compat`.
 */
export class ChatOrchestrator {
	readonly store: FileDataStore;
	readonly eventBus = new EventBus();
	readonly aiClient: AIBridgeClient;
	readonly analyzer = new PromptCacheAnalyzer();

	private readonly userName: string;
	private readonly fauxProvider: FauxProvider;
	private readonly chatStates = new Map<string, ChatRuntimeState>();
	private readonly chatLocks = new Map<string, Promise<void>>();
	private readonly chatDisposalEpochs = new Map<string, number>();
	private disposed = false;
	private readonly activeControllers = new Map<string, Set<AbortController>>();
	private readonly injectedProviders: ReadonlySet<string>;
	private readonly providerCache = new Map<string, { cacheKey: string; provider: LLMProvider }>();
	private readonly piAgentDir?: string;
	private piConfig: PiLocalConfigSnapshot;

	constructor(options: ChatOrchestratorOptions) {
		this.store = options.store;
		this.userName = options.userName ?? "User";
		this.piAgentDir = options.piAgentDir;
		this.piConfig = loadPiLocalConfig({ agentDir: this.piAgentDir });
		this.fauxProvider =
			options.fauxProvider ??
			new FauxProvider({
				defaultChunkSize: 18,
				responses: [
					(req, idx) => {
						const isSettlement = req.compiledPrompt.allMessages.some((m) => m.source === "settlement.system");
						if (isSettlement) {
							return {
								content: JSON.stringify({
									mvuUpdates: { last_settled_turn: idx + 1 },
									suggestedOptions: [
										"Continue the scene",
										"Ask Aria a follow-up question",
										"Inspect the memory archive",
									],
								}),
							};
						}
						const lastUser = [...req.compiledPrompt.allMessages].reverse().find((m) => m.role === "user");
						const snippet = (lastUser?.content ?? "").slice(0, 80).replace(/\s+/g, " ").trim();
						const steeringBlock = req.compiledPrompt.tier2.blocks.find((b) => b.source === "retry.steering");
						const steeringNote = steeringBlock ? " (steered)" : "";
						return {
							reasoning: `Analyzing turn ${idx + 1} with Tier 0 prefix ${req.compiledPrompt.tier0.prefixHash.slice(0, 8)} (${req.compiledPrompt.tier0.estimatedTokens} static tokens).`,
							content: `*[Turn ${idx + 1} · Faux Demo${steeringNote}]* I received your message: "${snippet || "hello"}".\n\nPrefix hash \`${req.compiledPrompt.tier0.prefixHash.slice(0, 12)}\` remains locked in Tier 0 for high KV cache reuse.`,
						};
					},
				],
			});

		this.injectedProviders = new Set(options.aiClient ? options.aiClient.listProviders() : []);
		this.aiClient = options.aiClient ?? new AIBridgeClient([this.fauxProvider]);
		if (!this.aiClient.listProviders().includes("faux")) {
			this.aiClient.register(this.fauxProvider);
		}
	}

	private async resolvePreset(presetId?: string): Promise<Preset | null> {
		if (!presetId) return null;
		return (await this.store.getPreset(presetId)) ?? getBuiltInPreset(presetId);
	}

	private async listAllAvailablePresets(): Promise<Preset[]> {
		const userPresets = await this.store.listPresets();
		const userIds = new Set(userPresets.map((p) => p.id));
		const builtIns = getBuiltInPresets().filter((p) => !userIds.has(p.id));
		return [...builtIns, ...userPresets];
	}

	private resolveUserIdentity(settings: ServerSettings): { activeUserName: string; activeUserPersona: string } {
		const configuredName = settings.userName?.trim();
		return {
			activeUserName: configuredName && configuredName !== "User" ? configuredName : this.userName,
			activeUserPersona: settings.userPersona?.trim() || "",
		};
	}

	/**
	 * Acquires a per-chat exclusive async lock and returns a release callback.
	 * Guarantees serial execution of RPCs, message mutations, streaming turns, and settlement per chatId.
	 */
	private async acquireChatLock(chatId: string): Promise<() => void> {
		const prev = this.chatLocks.get(chatId) ?? Promise.resolve();
		let release!: () => void;
		const next = new Promise<void>((resolve) => {
			release = resolve;
		});
		const tail = prev.then(
			() => next,
			() => next,
		);
		this.chatLocks.set(chatId, tail);
		await prev;
		let released = false;
		return () => {
			if (released) return;
			released = true;
			release();
			if (this.chatLocks.get(chatId) === tail) {
				this.chatLocks.delete(chatId);
			}
		};
	}

	private async withChatLock<T>(chatId: string, fn: () => Promise<T>): Promise<T> {
		const release = await this.acquireChatLock(chatId);
		try {
			return await fn();
		} finally {
			release();
		}
	}

	private getChatDisposalEpoch(chatId: string): number {
		return this.chatDisposalEpochs.get(chatId) ?? 0;
	}

	private isChatDisposedSince(chatId: string, epoch: number): boolean {
		return this.disposed || this.getChatDisposalEpoch(chatId) !== epoch;
	}

	private createHostDisposedError(): Error & { code: string } {
		const err = new Error("TavernHelper disposed") as Error & { code: string };
		err.code = "HOST_DISPOSED";
		return err;
	}

	private getChatState(chatId: string): ChatRuntimeState {
		let state = this.chatStates.get(chatId);
		if (!state) {
			state = {
				checkpointIndex: 0,
				dynamicInjections: [],
				diagnostics: [],
				diagnosticTurnCount: 0,
				cacheTracker: new SessionCacheDiagnosticsTracker(),
				triggerEngine: new TriggerEngine(),
				startTriggered: false,
				activeEditRequestDepth: 0,
			};
			this.chatStates.set(chatId, state);
		}
		return state;
	}

	private registerChatAbortController(
		chatId: string,
		externalSignal?: AbortSignal,
	): { controller: AbortController; cleanup: () => void } {
		const controller = new AbortController();
		let set = this.activeControllers.get(chatId);
		if (!set) {
			set = new Set();
			this.activeControllers.set(chatId, set);
		}
		set.add(controller);

		const onExternalAbort = () => {
			controller.abort(externalSignal?.reason);
		};
		if (externalSignal) {
			if (externalSignal.aborted) {
				controller.abort(externalSignal.reason);
			} else {
				externalSignal.addEventListener("abort", onExternalAbort, { once: true });
			}
		}

		const cleanup = () => {
			if (externalSignal) {
				externalSignal.removeEventListener("abort", onExternalAbort);
			}
			const current = this.activeControllers.get(chatId);
			if (current) {
				current.delete(controller);
				if (current.size === 0) {
					this.activeControllers.delete(chatId);
				}
			}
		};

		return { controller, cleanup };
	}

	/**
	 * Aborts all in-flight generation and settlement operations for a specific chat.
	 */
	abortChat(chatId: string): void {
		const controllers = this.activeControllers.get(chatId);
		if (!controllers) return;
		this.activeControllers.delete(chatId);
		for (const controller of controllers) {
			controller.abort();
		}
	}

	/**
	 * Disposes any cached Lua VM instances, aborts active operations, and clears runtime state for a specific chat session.
	 */
	disposeChat(chatId: string): void {
		this.chatDisposalEpochs.set(chatId, this.getChatDisposalEpoch(chatId) + 1);
		this.abortChat(chatId);
		const cleanupNow = () => {
			const state = this.chatStates.get(chatId);
			if (state) {
				state.triggerEngine.dispose();
				state.tavernRuntime?.rpcHost.dispose();
				state.tavernRuntime?.helper.dispose();
				this.chatStates.delete(chatId);
			}
		};
		cleanupNow();
		// If a locked operation is currently unwinding, ensure no residual state remains after it releases
		const pendingLock = this.chatLocks.get(chatId);
		if (pendingLock) {
			const cleanupTail = pendingLock.then(
				() => {
					cleanupNow();
				},
				() => {
					cleanupNow();
				},
			);
			this.chatLocks.set(chatId, cleanupTail);
			void cleanupTail.finally(() => {
				if (this.chatLocks.get(chatId) === cleanupTail) {
					this.chatLocks.delete(chatId);
				}
			});
		}
	}

	/**
	 * Disposes all cached Lua VM instances and aborts all active operations across all chats (call on server shutdown).
	 */
	dispose(): void {
		this.disposed = true;
		const allChatIds = new Set([...this.activeControllers.keys(), ...this.chatStates.keys(), ...this.chatLocks.keys()]);
		for (const chatId of allChatIds) {
			this.disposeChat(chatId);
		}
		for (const state of this.chatStates.values()) {
			state.triggerEngine.dispose();
			state.tavernRuntime?.rpcHost.dispose();
			state.tavernRuntime?.helper.dispose();
		}
		this.chatStates.clear();
	}

	/**
	 * Evicts cached dynamic provider instances (e.g. when API keys or endpoints are updated/cleared).
	 * Preserves explicitly pre-injected providers from constructor options.
	 */
	invalidateProviderCache(providerName?: string): void {
		if (providerName) {
			this.providerCache.delete(providerName);
			if (!this.injectedProviders.has(providerName) && providerName !== "faux") {
				this.aiClient.unregister(providerName);
			}
			return;
		}
		for (const name of this.providerCache.keys()) {
			if (!this.injectedProviders.has(name) && name !== "faux") {
				this.aiClient.unregister(name);
			}
		}
		this.providerCache.clear();
	}

	getPiConfig(): PiLocalConfigSnapshot {
		return this.piConfig;
	}

	reloadPiConfig(): PiLocalConfigSnapshot {
		this.piConfig = loadPiLocalConfig({ agentDir: this.piAgentDir });
		this.invalidateProviderCache();
		return this.piConfig;
	}

	async reloadPiConfigWithRefresh(): Promise<PiLocalConfigSnapshot> {
		this.piConfig = loadPiLocalConfig({ agentDir: this.piAgentDir });
		await refreshExpiringPiOAuthProviders(this.piConfig, {
			fetch: createSsrfSafeFetch(),
		});
		this.invalidateProviderCache();
		return this.piConfig;
	}

	async ensureFreshProviderAuth(providerName: string): Promise<void> {
		if (!providerName || providerName === "faux") return;
		const res = await ensureFreshPiProviderAuth(this.piConfig, providerName, {
			fetch: createSsrfSafeFetch(),
		});
		if (res.refreshed) {
			this.invalidateProviderCache(providerName);
		} else if (res.error && !res.apiKey) {
			throw new Error(res.error);
		}
	}

	async getEffectiveSettings(): Promise<{
		settings: ServerSettings;
		activeProviderSource: "manual" | "pi-local" | "builtin";
	}> {
		const raw = await this.store.getSettings();
		return resolveEffectiveSettings(raw, this.piConfig);
	}

	/**
	 * Resolves (and caches by `(provider, normalizedBaseUrl, credentialFingerprint)`) the LLMProvider.
	 * Reuses the exact same instance when credentials/endpoint are unchanged (preserving Gemini explicit prefix caches)
	 * and immediately rejects when a key is cleared or missing for a custom endpoint.
	 */
	resolveProvider(providerName: string, settings: ServerSettings, model?: string): LLMProvider {
		if (providerName === "faux") {
			return this.aiClient.getProvider("faux");
		}
		const baseUrlForProvider = providerName === settings.provider ? settings.baseURL : undefined;
		const cred = resolveProviderCredential(settings, providerName, baseUrlForProvider, undefined, this.piConfig, model);
		if (!cred.apiKey) {
			if (this.injectedProviders.has(providerName) && !cred.isCustomBaseUrl) {
				return this.aiClient.getProvider(providerName);
			}
			this.invalidateProviderCache(providerName);
			if (cred.isCustomBaseUrl) {
				throw new Error(
					`API key is not configured for custom ${providerName} endpoint (${cred.normalizedOrigin}). Configure an API key for this endpoint in Settings.`,
				);
			}
			const envName =
				providerName === "gemini" || providerName === "google"
					? "GEMINI_API_KEY"
					: providerName === "deepseek"
						? "DEEPSEEK_API_KEY"
						: `${providerName.toUpperCase().replace(/[^A-Z0-9]+/g, "_")}_API_KEY`;
			throw new Error(
				`${providerName} API key is not configured. Set ${envName}, configure it in Settings, or authenticate in local Pi.`,
			);
		}

		const fingerprint = createHash("sha256")
			.update(
				JSON.stringify({
					apiKey: cred.apiKey,
					authType: cred.authType ?? null,
					api: cred.api,
					headers: cred.headers ?? null,
					compat: cred.compat ?? null,
					oauthProjectId: cred.oauthProjectId ?? null,
					oauthAccountId: cred.oauthAccountId ?? null,
				}),
			)
			.digest("hex");
		const normalizedBaseUrl = cred.effectiveBaseURL ? cred.effectiveBaseURL.replace(/\/+$/, "") : cred.normalizedOrigin;
		const cacheKey = `${providerName}::${normalizedBaseUrl}::${fingerprint}`;

		const cached = this.providerCache.get(providerName);
		if (cached && cached.cacheKey === cacheKey) {
			return cached.provider;
		}

		const baseFetch = createSsrfSafeFetch();
		const piProv = findPiProviderConfig(this.piConfig, providerName);
		const isPiOAuth = Boolean(cred.authType === "oauth" && piProv?.fromPiLocal && !cred.isCustomBaseUrl);
		const providerFetch = isPiOAuth
			? createPiOAuthRetryFetch(baseFetch, this.piConfig, providerName, {
					onRefreshed: () => this.invalidateProviderCache(providerName),
				})
			: baseFetch;

		let provider: LLMProvider;
		if (cred.api === "google-gemini-cli") {
			provider = new GoogleCloudCodeAssistProvider({
				providerName,
				apiKey: cred.apiKey,
				...(cred.oauthProjectId ? { projectId: cred.oauthProjectId } : {}),
				...(cred.effectiveBaseURL ? { baseURL: cred.effectiveBaseURL } : {}),
				...(cred.headers ? { headers: cred.headers } : {}),
				fetch: providerFetch,
			});
		} else if (cred.api === "google-generative-ai" || providerName === "gemini" || providerName === "google") {
			provider = new GeminiProvider({
				providerName,
				apiKey: cred.apiKey,
				...(cred.authType ? { authType: cred.authType } : {}),
				...(cred.effectiveBaseURL ? { baseURL: cred.effectiveBaseURL } : {}),
				...(cred.headers ? { headers: cred.headers } : {}),
				fetch: providerFetch,
			});
		} else if (cred.api === "anthropic-messages") {
			provider = new AnthropicProvider({
				providerName,
				apiKey: cred.apiKey,
				...(cred.authType ? { authType: cred.authType } : {}),
				...(cred.effectiveBaseURL ? { baseURL: cred.effectiveBaseURL } : {}),
				...(cred.headers ? { headers: cred.headers } : {}),
				fetch: providerFetch,
			});
		} else if (cred.api === "openai-responses" || cred.api === "openai-codex-responses") {
			provider = new OpenAIResponsesProvider({
				providerName,
				apiKey: cred.apiKey,
				codexMode: cred.api === "openai-codex-responses",
				...(cred.oauthAccountId ? { accountId: cred.oauthAccountId } : {}),
				...(cred.effectiveBaseURL ? { baseURL: cred.effectiveBaseURL } : {}),
				...(cred.headers ? { headers: cred.headers } : {}),
				fetch: providerFetch,
			});
		} else {
			provider = new DeepSeekProvider({
				providerName,
				apiKey: cred.apiKey,
				baseURL: cred.effectiveBaseURL,
				...(cred.headers ? { headers: cred.headers } : {}),
				...(cred.compat ? { compat: cred.compat } : {}),
				fetch: providerFetch,
			});
		}
		this.providerCache.set(providerName, { cacheKey, provider });
		this.aiClient.register(provider);
		return provider;
	}

	async ensureDemoCharacter(): Promise<CharacterCard> {
		const existing = await this.store.listCharacters();
		if (existing.length > 0) return existing[0];
		return this.store.saveCharacter(createDefaultDemoCharacter());
	}

	private computeModuleContextFilters(
		modules: readonly StoredModule[],
		context?: { characterId?: string; chatId?: string },
	): {
		disabledModuleIds: Set<string>;
		disabledLorebookIds: Set<string>;
		backgroundHtml: string;
	} {
		const disabledModuleIds = new Set<string>();
		const disabledLorebookIds = new Set<string>();
		const backgroundParts: string[] = [];
		for (const mod of modules) {
			if (!isModuleActiveForContext(mod, context)) {
				disabledModuleIds.add(mod.id);
				if (mod.lorebookId) {
					disabledLorebookIds.add(mod.lorebookId);
				}
			} else if (typeof mod.backgroundEmbedding === "string" && mod.backgroundEmbedding.trim().length > 0) {
				backgroundParts.push(mod.backgroundEmbedding.trim());
			}
		}
		return {
			disabledModuleIds,
			disabledLorebookIds,
			backgroundHtml: backgroundParts.join("\n"),
		};
	}

	private assembleTriggerScripts(
		character: CharacterCard,
		storedCharTriggers: readonly TriggerScript[],
		modules: readonly StoredModule[],
		chatId?: string,
	): TriggerScript[] {
		const scripts: TriggerScript[] = [];
		if (storedCharTriggers.length > 0) {
			scripts.push(...storedCharTriggers);
		} else {
			const risuai = character.extensions?.risuai;
			if (risuai && typeof risuai === "object" && !Array.isArray(risuai)) {
				const rec = risuai as Record<string, unknown>;
				if (Array.isArray(rec.triggerscript)) {
					scripts.push(...normalizeTriggerScripts(rec.triggerscript));
				}
				if (Array.isArray(rec.triggers)) {
					scripts.push(...normalizeTriggerScripts(rec.triggers));
				}
			}
		}

		for (const mod of modules) {
			if (!isModuleActiveForContext(mod, { characterId: character.id, chatId })) continue;
			if (Array.isArray(mod.triggerScripts) && mod.triggerScripts.length > 0) {
				scripts.push(...mod.triggerScripts);
			}
		}

		return scripts;
	}

	private async runTriggersWithSync(
		session: ChatSession,
		context: {
			character: CharacterCard;
			preset?: Preset;
			lorebooks: Lorebook[];
			regexScripts?: RegexScript[];
			triggerScripts: TriggerScript[];
			variables: ScopedVariables;
			activeUserName: string;
			activeUserPersona: string;
		},
		triggerType: "start" | "input" | "output" | "manual",
		options?: {
			triggerName?: string;
			data?: string;
			persistVariables?: boolean;
			disposalEpoch?: number;
			signal?: AbortSignal;
		},
	): Promise<TriggerRunResult> {
		const effectiveEpoch = options?.disposalEpoch ?? this.getChatDisposalEpoch(session.id);
		if (this.isChatDisposedSince(session.id, effectiveEpoch)) {
			return {
				stopped: false,
				promptInjections: [],
				alerts: [],
				logs: [],
				commands: [],
				warnings: [],
			};
		}
		const chatState = this.getChatState(session.id);
		const prevVarsJson = JSON.stringify(context.variables.chat);
		const prevGlobalVars = structuredClone(context.variables.global);
		const prevGlobalJson = JSON.stringify(context.variables.global);
		const prevMessagesList = snapshotCheckpointMessages(session.messages);
		const prevDiskMessages = structuredClone(session.messages);
		const stageMutations = options?.persistVariables === false;
		const host = this.createTriggerHost(session, context, { disposalEpoch: effectiveEpoch, stageMutations });
		const result = await chatState.triggerEngine.runTriggers(triggerType, context.triggerScripts, host, options);
		if (this.isChatDisposedSince(session.id, effectiveEpoch)) {
			return result;
		}
		if (stageMutations) {
			// Stage both variable and message mutations in memory until turn commit (or rollback on failure/abort)
			session.variables = { ...context.variables.chat };
		} else {
			await syncTriggerMutations(
				this.store,
				session.id,
				session,
				context.variables.chat,
				prevVarsJson,
				prevDiskMessages,
				context.variables.global,
				prevGlobalVars,
				prevGlobalJson,
			);
		}
		const nextAnchor = resolveNextCheckpointAnchor(
			prevMessagesList,
			session.messages,
			chatState.checkpointIndex,
			chatState.checkpointMessageId,
		);
		chatState.checkpointIndex = nextAnchor.checkpointIndex;
		chatState.checkpointMessageId = nextAnchor.checkpointMessageId;
		return result;
	}

	private createTriggerHost(
		session: ChatSession,
		context: {
			character: CharacterCard;
			preset?: Preset;
			lorebooks: Lorebook[];
			regexScripts?: RegexScript[];
			triggerScripts?: TriggerScript[];
			variables: ScopedVariables;
			activeUserName: string;
			activeUserPersona: string;
		},
		options: { readOnly?: boolean; stageMutations?: boolean; disposalEpoch?: number } = {},
	): TriggerRuntimeHost {
		const readOnly = options.readOnly ?? false;
		const stageMutations = options.stageMutations ?? false;
		const hostDisposalEpoch = options.disposalEpoch ?? this.getChatDisposalEpoch(session.id);
		const chatVars: VariableMap = readOnly ? structuredClone(context.variables.chat) : context.variables.chat;
		const messages: ChatMessage[] = readOnly ? session.messages.map((m) => ({ ...m })) : session.messages;
		const globalVars: VariableMap = readOnly ? structuredClone(context.variables.global) : context.variables.global;
		const allLorebooks = [...context.lorebooks];
		const localLoreEntries: TriggerLorebookEntry[] = allLorebooks.flatMap((book) =>
			book.entries.map((e) => ({
				key: e.keys.join(", "),
				secondkey: e.secondaryKeys.join(", "),
				comment: e.comment,
				content: e.content,
				insertorder: e.insertionOrder,
				alwaysActive: e.constant,
				selective: e.selective,
				useRegex: e.useRegex,
				enabled: e.enabled,
			})),
		);

		const toRole = (role: string): MessageRole => {
			if (role === "char" || role === "assistant" || role === "model") return "assistant";
			if (role === "system") return "system";
			return "user";
		};

		const toTriggerMsg = (msg: ChatMessage): TriggerChatMessage => ({
			role: msg.role === "assistant" ? "char" : msg.role,
			data: msg.content,
			time: msg.createdAt,
		});

		const resolveIndex = (index: number): number => (index < 0 ? messages.length + index : index);
		let charName = context.character.name;

		return {
			getChatVar: (key: string): string => {
				const v = chatVars[key];
				if (v === undefined || v === null) return "";
				return typeof v === "string" ? v : typeof v === "object" ? JSON.stringify(v) : String(v);
			},
			setChatVar: (key: string, value: string): void => {
				if (readOnly) return;
				chatVars[key] = value;
			},
			getState: (key: string): unknown => {
				const v = chatVars[key];
				if (v === undefined || v === null) return undefined;
				if (typeof v === "string") {
					try {
						return JSON.parse(v) as unknown;
					} catch {
						return v;
					}
				}
				return structuredClone(v);
			},
			setState: (key: string, value: unknown): void => {
				if (readOnly) return;
				chatVars[key] = JSON.stringify(value ?? null);
			},
			getGlobalVar: (key: string): string => {
				const v = globalVars[key];
				return v === undefined || v === null ? "" : String(v);
			},
			setGlobalVar: (key: string, value: string): void => {
				if (readOnly) return;
				globalVars[key] = value;
			},
			getChat: (index: number): TriggerChatMessage | null => {
				const idx = resolveIndex(index);
				if (idx < 0 || idx >= messages.length) return null;
				return toTriggerMsg(messages[idx]);
			},
			setChat: (index: number, data: string): void => {
				if (readOnly) return;
				const idx = resolveIndex(index);
				if (idx >= 0 && idx < messages.length) {
					const target = messages[idx];
					target.content = data;
					target.swipes = target.swipes.map((s, i) => (i === target.swipeId ? { ...s, content: data } : s));
				}
			},
			setChatRole: (index: number, role: string): void => {
				if (readOnly) return;
				const idx = resolveIndex(index);
				if (idx >= 0 && idx < messages.length) {
					messages[idx].role = toRole(role);
				}
			},
			addChat: (role: string, data: string): void => {
				if (readOnly) return;
				const now = Date.now();
				const r = toRole(role);
				messages.push({
					id: randomUUID(),
					role: r,
					name: r === "assistant" ? charName : r === "user" ? context.activeUserName : "System",
					content: data,
					swipes: [{ id: randomUUID(), content: data, createdAt: now }],
					swipeId: 0,
					createdAt: now,
				});
			},
			insertChat: (index: number, role: string, data: string): void => {
				if (readOnly) return;
				const now = Date.now();
				const r = toRole(role);
				const resolved = index < 0 ? Math.max(0, messages.length + index) : Math.min(messages.length, index);
				messages.splice(resolved, 0, {
					id: randomUUID(),
					role: r,
					name: r === "assistant" ? charName : r === "user" ? context.activeUserName : "System",
					content: data,
					swipes: [{ id: randomUUID(), content: data, createdAt: now }],
					swipeId: 0,
					createdAt: now,
				});
			},
			removeChat: (index: number): void => {
				if (readOnly) return;
				const idx = resolveIndex(index);
				if (idx >= 0 && idx < messages.length) {
					messages.splice(idx, 1);
				}
			},
			cutChat: (start: number, end: number): void => {
				if (readOnly) return;
				const s = Math.max(0, start < 0 ? messages.length + start : start);
				const e = Math.min(messages.length, end < 0 ? messages.length + end : end);
				const kept = messages.slice(s, e);
				messages.length = 0;
				messages.push(...kept);
			},
			getChatLength: (): number => messages.length,
			getFullChat: (): TriggerChatMessage[] => messages.map(toTriggerMsg),
			setFullChat: (chat: TriggerChatMessage[]): void => {
				if (readOnly) return;
				const now = Date.now();
				messages.length = 0;
				for (const item of chat) {
					const r = toRole(item.role);
					messages.push({
						id: randomUUID(),
						role: r,
						name: r === "assistant" ? charName : r === "user" ? context.activeUserName : "System",
						content: item.data,
						swipes: [{ id: randomUUID(), content: item.data, createdAt: item.time ?? now }],
						swipeId: 0,
						createdAt: item.time ?? now,
					});
				}
			},
			getName: (): string => charName,
			setName: (name: string): void => {
				if (readOnly) return;
				charName = name;
			},
			getDescription: (): string => context.character.description,
			getPersonaName: (): string => context.activeUserName,
			getPersonaDescription: (): string => context.activeUserPersona,
			getLoreBooks: (search?: string): TriggerLorebookEntry[] => {
				if (!search) return localLoreEntries.map((e) => ({ ...e }));
				const q = search.toLowerCase();
				return localLoreEntries
					.filter(
						(e) =>
							e.comment.toLowerCase().includes(q) ||
							e.key.toLowerCase().includes(q) ||
							e.content.toLowerCase().includes(q),
					)
					.map((e) => ({ ...e }));
			},
			loadLoreBooks: (): Array<{ data: string; role: string }> => {
				const historyText = messages.map((m) => m.content.toLowerCase()).join("\n");
				return localLoreEntries
					.filter((e) => {
						if (e.enabled === false) return false;
						if (e.alwaysActive) return true;
						const keys = e.key
							.split(",")
							.map((k) => k.trim().toLowerCase())
							.filter(Boolean);
						return keys.some((k) => historyText.includes(k));
					})
					.sort((a, b) => a.insertorder - b.insertorder)
					.map((e) => ({ data: e.content, role: "system" }));
			},
			upsertLocalLoreBook: (name, content, opts): void => {
				if (readOnly) return;
				const existing = localLoreEntries.find((e) => e.comment === name);
				if (existing) {
					existing.content = content;
					if (opts?.alwaysActive !== undefined) existing.alwaysActive = opts.alwaysActive;
					if (opts?.insertOrder !== undefined) existing.insertorder = opts.insertOrder;
					if (opts?.key !== undefined) existing.key = opts.key;
					if (opts?.secondKey !== undefined) existing.secondkey = opts.secondKey;
					if (opts?.regex !== undefined) existing.useRegex = opts.regex;
					return;
				}
				localLoreEntries.push({
					comment: name,
					content,
					key: opts?.key ?? name,
					secondkey: opts?.secondKey ?? "",
					insertorder: opts?.insertOrder ?? 100,
					alwaysActive: opts?.alwaysActive ?? false,
					selective: Boolean(opts?.secondKey),
					useRegex: opts?.regex ?? false,
					enabled: true,
				});
			},
			getCbsContext: () => ({
				char: charName,
				user: context.activeUserName,
				variables: toCbsVariables(chatVars),
				globalVariables: toCbsVariables(globalVars),
				resolveAsset: createAssetResolver(context.character),
			}),
			runCommand: async (command: string): Promise<void> => {
				if (readOnly || !command.trim()) return;
				if (this.isChatDisposedSince(session.id, hostDisposalEpoch)) {
					return;
				}
				const allChars = await this.store.listCharacters();
				const allPresets = await this.listAllAvailablePresets();
				if (this.isChatDisposedSince(session.id, hostDisposalEpoch)) {
					return;
				}
				const chatState = this.getChatState(session.id);
				let activeHost: InMemoryTavernHost | undefined;
				const triggerGenContext: CompatPromptSessionContext = {
					character: context.character,
					preset: context.preset,
					lorebooks: context.lorebooks,
					regexScripts: context.regexScripts ?? [],
					triggerScripts: context.triggerScripts ?? [],
					variables: context.variables,
					activeUserName: context.activeUserName,
					activeUserPersona: context.activeUserPersona,
				};
				const runtimeOptions = {
					session,
					character: context.character,
					characters: allChars,
					preset: context.preset,
					presets: allPresets,
					lorebooks: context.lorebooks,
					variables: context.variables,
					regexScripts: context.regexScripts ?? [],
					userName: context.activeUserName,
					generate: this.createTavernGenerateCallback(session, triggerGenContext, {
						getHost: () => activeHost,
						inTriggerContext: true,
						disposalEpoch: hostDisposalEpoch,
					}),
				};
				let host: InMemoryTavernHost;
				let helper: TavernHelper;
				if (chatState.tavernRuntime) {
					host = chatState.tavernRuntime.host;
					helper = chatState.tavernRuntime.helper;
					activeHost = host;
					host.syncContext(runtimeOptions);
				} else {
					host = new InMemoryTavernHost({
						...runtimeOptions,
						eventBus: this.eventBus,
					});
					activeHost = host;
					helper = new TavernHelper(host);
					const rpcHost = new IframeRpcHost(helper);
					chatState.tavernRuntime = { host, helper, rpcHost };
				}
				if (chatState.dynamicInjections.length > 0) {
					host.upsertPromptInjections(chatState.dynamicInjections);
				}
				const snapshot = captureRuntimeSnapshot(
					session,
					host,
					context.character,
					context.lorebooks,
					context.preset?.id,
				);
				await helper.triggerSlash(command);
				if (
					this.isChatDisposedSince(session.id, hostDisposalEpoch) ||
					this.chatStates.get(session.id)?.tavernRuntime?.host !== host
				) {
					return;
				}
				chatState.dynamicInjections = host.getPromptInjections();

				// Sync updated variables across all scopes (including deletions) back into the active trigger context
				syncScopedVariablesInPlace(context.variables, host.getVariables(), session);

				if (stageMutations) {
					syncHostLorebooksAndRegexToContext(host, context);
				} else {
					await persistRuntimeMutations(
						this.store,
						session.id,
						session,
						host,
						context.character,
						context.preset?.id,
						snapshot,
					);
				}
			},
		};
	}

	private async loadContextForSession(
		session: ChatSession,
		presetIdOverride?: string,
	): Promise<{
		character: CharacterCard;
		preset?: Preset;
		lorebooks: Lorebook[];
		regexScripts: RegexScript[];
		triggerScripts: TriggerScript[];
		variables: ScopedVariables;
		backgroundHtml: string;
		settings: ServerSettings;
		activeUserName: string;
		activeUserPersona: string;
	}> {
		const activePresetId = presetIdOverride ?? session.presetId;

		// Phase 1: Parallelize all independent store reads in a single Promise.all
		const [
			loadedCharacter,
			loadedPreset,
			modules,
			allStoredLorebooks,
			globalVars,
			initialCharVars,
			initialPresetVars,
			initialCharTriggers,
			settings,
		] = await Promise.all([
			this.store.getCharacter(session.characterId),
			this.resolvePreset(activePresetId),
			this.store.listModules(),
			this.store.listLorebooks(),
			this.store.getGlobalVariables(),
			this.store.getScopedVariables("character", session.characterId),
			activePresetId ? this.store.getScopedVariables("preset", activePresetId) : Promise.resolve({}),
			this.store.listTriggerScripts(session.characterId),
			this.getEffectiveSettings().then((r) => r.settings),
		]);

		const { activeUserName, activeUserPersona } = this.resolveUserIdentity(settings);

		let character = loadedCharacter;
		let characterVars = initialCharVars;
		let storedCharTriggers = initialCharTriggers;
		if (!character) {
			character = await this.ensureDemoCharacter();
			if (character.id !== session.characterId) {
				[characterVars, storedCharTriggers] = await Promise.all([
					this.store.getScopedVariables("character", character.id),
					this.store.listTriggerScripts(character.id),
				]);
			}
		}

		const preset = loadedPreset ?? undefined;
		const presetVars = preset ? initialPresetVars : {};
		const { disabledModuleIds, disabledLorebookIds, backgroundHtml } = this.computeModuleContextFilters(modules, {
			characterId: character.id,
			chatId: session.id,
		});
		const lorebooks = resolveActiveLorebooksForCharacter(character, allStoredLorebooks, disabledLorebookIds);
		const regexScripts = await this.store.listRegexScriptsForCharacter(character.id, disabledModuleIds, preset?.id);
		const triggerScripts = this.assembleTriggerScripts(character, storedCharTriggers, modules, session.id);

		const latestMsg = session.messages[session.messages.length - 1];
		const activeMessageVars = extractMessageVariables(latestMsg);
		const variables = createScopedVariables({
			global: globalVars,
			preset: presetVars,
			character: characterVars,
			chat: { ...session.variables },
			message: activeMessageVars,
		});

		return {
			character,
			preset,
			lorebooks,
			regexScripts,
			triggerScripts,
			variables,
			backgroundHtml,
			settings,
			activeUserName,
			activeUserPersona,
		};
	}

	private prepareDisplayContext(
		session: ChatSession,
		context: {
			character: CharacterCard;
			preset?: Preset;
			lorebooks: Lorebook[];
			regexScripts: RegexScript[];
			triggerScripts: TriggerScript[];
			variables: ScopedVariables;
			activeUserName: string;
			activeUserPersona: string;
		},
		disposalEpoch?: number,
	): {
		plugin: PromptTemplatePlugin;
		preparedRender: PreparedRenderContext;
		variables: ScopedVariables;
		hasRenderHooks: boolean;
		displayCbsContext: {
			char: string;
			user: string;
			variables: ReturnType<typeof toCbsVariables>;
			globalVariables: ReturnType<typeof toCbsVariables>;
			resolveAsset: ReturnType<typeof createAssetResolver>;
		};
		displayRegexScripts: RegexScript[];
		triggerScripts: TriggerScript[];
		messages: ChatMessage[];
		totalMessages: number;
		contextSnapshot: IframeContextSnapshot;
		chatState?: ChatRuntimeState;
		readOnlyTriggerHost?: TriggerRuntimeHost;
	} {
		const plugin = new PromptTemplatePlugin({
			userName: context.activeUserName,
			eventBus: this.eventBus,
			getCharacter: () => context.character,
			getPreset: () => context.preset,
			getLorebooks: () => context.lorebooks,
		});

		const preparedRender = plugin.prepareRenderContext({
			variables: context.variables,
			character: context.character,
			lorebooks: context.lorebooks,
			preset: context.preset,
			messages: session.messages,
			chatId: session.id,
		});
		const hasRenderHooks =
			preparedRender.renderBeforeHooks.length > 0 ||
			preparedRender.renderAfterHooks.length > 0 ||
			preparedRender.trustMessageTemplates;

		const resolveAsset = createAssetResolver(context.character);
		const displayCbsContext = {
			char: context.character.name,
			user: context.activeUserName,
			variables: toCbsVariables(context.variables.chat),
			globalVariables: toCbsVariables(context.variables.global),
			resolveAsset,
		};

		// Pre-filter regex scripts applicable to editdisplay / markdown stage once per view
		// Upstream SillyTavern: any script with `markdownOnly: true` runs on markdown display (even if `promptOnly` is also true).
		const displayRegexScripts = context.regexScripts.filter((script) => !script.disabled && script.markdownOnly);
		const extWorld =
			context.character.extensions &&
			typeof context.character.extensions === "object" &&
			!Array.isArray(context.character.extensions) &&
			typeof (context.character.extensions as Record<string, unknown>).world === "string"
				? ((context.character.extensions as Record<string, unknown>).world as string).trim() || null
				: null;
		const boundLorebooks = context.lorebooks.filter((lb) => lb.boundCharacterId === context.character.id);
		const primaryWorldbookName =
			(extWorld && context.lorebooks.find((lb) => lb.name === extWorld || lb.id === extWorld)?.name) ??
			boundLorebooks[0]?.name ??
			extWorld ??
			null;
		const additionalWorldbookNames = boundLorebooks
			.map((lb) => lb.name)
			.filter((name) => name !== primaryWorldbookName);
		const worldbookNames = context.lorebooks.map((lb) => lb.name);
		const globalWorldbookNames = context.lorebooks.filter((lb) => !lb.boundCharacterId).map((lb) => lb.name);
		const contextSnapshot: IframeContextSnapshot = {
			chatId: session.id,
			characterId: context.character.id,
			characterName: context.character.name,
			userName: context.activeUserName,
			chatMessages: session.messages.map((m) => ({
				name: m.name ?? (m.role === "user" ? context.activeUserName : context.character.name),
				is_user: m.role === "user",
				mes: m.content,
			})),
			charWorldbooks: {
				primary: primaryWorldbookName,
				additional: additionalWorldbookNames,
			},
			worldbookNames,
			globalWorldbookNames,
		};

		const hasEditDisplayTriggers = context.triggerScripts.length > 0;
		const canUseChatState =
			disposalEpoch !== undefined ? !this.isChatDisposedSince(session.id, disposalEpoch) : !this.disposed;
		const chatState = hasEditDisplayTriggers && canUseChatState ? this.getChatState(session.id) : undefined;
		const readOnlyTriggerHost =
			hasEditDisplayTriggers && chatState
				? this.createTriggerHost(session, context, { readOnly: true, disposalEpoch })
				: undefined;

		return {
			plugin,
			preparedRender,
			variables: context.variables,
			hasRenderHooks,
			displayCbsContext,
			displayRegexScripts,
			triggerScripts: context.triggerScripts,
			messages: session.messages,
			totalMessages: session.messages.length,
			contextSnapshot,
			chatState,
			readOnlyTriggerHost,
		};
	}

	private async renderMessageWithPreparedContext(
		message: ChatMessage,
		messageIndex: number | undefined,
		prepared: ReturnType<ChatOrchestrator["prepareDisplayContext"]>,
	): Promise<RenderedChatMessage> {
		const messageVariables = extractMessageVariables(message);
		const renderResult = await prepared.plugin.renderPreparedMessage(prepared.preparedRender, message.content, {
			messageIndex,
			swipeId: message.swipeId,
			swipes: message.swipes.map((s) => s.content),
			messageVariables,
		});

		if (prepared.hasRenderHooks) {
			prepared.displayCbsContext.variables = toCbsVariables(prepared.variables.chat);
			prepared.displayCbsContext.globalVariables = toCbsVariables(prepared.variables.global);
		}

		// Upstream SillyTavern `messageFormatting` (`script.js:1947`):
		// hidden/system messages don't count toward depth, and system messages skip display regexes.
		const depth =
			messageIndex !== undefined
				? prepared.messages.slice(messageIndex + 1).filter((m) => !m.isHidden && m.role !== "system").length
				: undefined;
		const placement = message.role === "user" ? "user_input" : "ai_output";

		let displayText =
			message.role !== "system" && prepared.displayRegexScripts.length > 0
				? applyRegexScripts(renderResult.content, prepared.displayRegexScripts, {
						stage: "editdisplay",
						placement,
						characterOverride: message.name ?? prepared.displayCbsContext.char,
						isMarkdown: true,
						depth,
						cbsContext: prepared.displayCbsContext,
					})
				: renderResult.content;

		if (displayText.includes("{{")) {
			displayText = evaluateCbs(displayText, prepared.displayCbsContext).text;
		}

		// Run Lua `editDisplay` hooks in strictly read-only mode (never mutating persisted history or variables)
		if (prepared.triggerScripts.length > 0 && prepared.chatState && prepared.readOnlyTriggerHost) {
			const editRes = await prepared.chatState.triggerEngine.runEditHooks(
				"editDisplay",
				displayText,
				prepared.triggerScripts,
				prepared.readOnlyTriggerHost,
			);
			displayText = editRes.text;
		}

		const extracted = extractIframeBlocks(displayText);
		const iframeBlocks: RenderedIframeBlock[] = extracted.blocks.map((block) => ({
			...block,
			wrappedHtml: wrapIframeHtml(block.html, { contextSnapshot: prepared.contextSnapshot }),
		}));

		return {
			...message,
			displayContent: extracted.textWithPlaceholders,
			iframeBlocks,
		};
	}

	private async renderMessageForDisplay(
		session: ChatSession,
		message: ChatMessage,
		context: {
			character: CharacterCard;
			preset?: Preset;
			lorebooks: Lorebook[];
			regexScripts: RegexScript[];
			triggerScripts: TriggerScript[];
			variables: ScopedVariables;
			activeUserName: string;
			activeUserPersona: string;
		},
		disposalEpoch?: number,
	): Promise<RenderedChatMessage> {
		const prepared = this.prepareDisplayContext(session, context, disposalEpoch);
		const messageIndex = session.messages.findIndex((m) => m.id === message.id);
		return this.renderMessageWithPreparedContext(message, messageIndex >= 0 ? messageIndex : undefined, prepared);
	}

	private async renderSessionView(
		session: ChatSession,
		ctx: {
			character: CharacterCard;
			preset?: Preset;
			lorebooks: Lorebook[];
			regexScripts: RegexScript[];
			triggerScripts: TriggerScript[];
			variables: ScopedVariables;
			backgroundHtml: string;
			activeUserName: string;
			activeUserPersona: string;
		},
		disposalEpoch?: number,
	): Promise<RenderedChatView> {
		const prepared = this.prepareDisplayContext(session, ctx, disposalEpoch);
		const renderedMessages: RenderedChatMessage[] = new Array(session.messages.length);
		for (let i = 0; i < session.messages.length; i++) {
			const perMessagePrepared = prepared.hasRenderHooks
				? this.prepareDisplayContext(
						session,
						{
							...ctx,
							variables: createScopedVariables(structuredClone(ctx.variables)),
						},
						disposalEpoch,
					)
				: prepared;
			renderedMessages[i] = await this.renderMessageWithPreparedContext(session.messages[i], i, perMessagePrepared);
		}
		const storedTavernScripts = await this.store.listTavernScriptsForCharacter(ctx.character.id, ctx.preset?.id);
		const tavernScripts: RenderedTavernScript[] = storedTavernScripts
			.filter((script) => script.enabled && script.content.trim().length > 0)
			.map((script) => ({
				id: script.id,
				name: script.name,
				scope: script.scope ?? `character:${ctx.character.id}`,
				enabled: script.enabled,
				isEsModule: isEsModuleScript(script.content),
				contentHash: createHash("sha256").update(script.content).digest("hex"),
				...(script.info ? { info: script.info } : {}),
				wrappedHtml: wrapTavernHelperScriptHtml(script, {
					contextSnapshot: prepared.contextSnapshot,
				}),
			}));
		const { latestSettlement, suggestedOptions } = resolveValidSessionSettlement(session);
		return {
			...session,
			latestSettlement: latestSettlement ?? undefined,
			suggestedOptions,
			messages: renderedMessages,
			...(ctx.backgroundHtml ? { backgroundHtml: ctx.backgroundHtml } : {}),
			...(tavernScripts.length > 0 ? { tavernScripts } : {}),
		};
	}

	async createChat(input: { characterId?: string; presetId?: string; title?: string }): Promise<RenderedChatView> {
		// Phase 1: Parallelize all independent reads
		const [loadedCharacter, loadedPreset, modules, allStoredLorebooks, globalVars, initialPresetVars, settings] =
			await Promise.all([
				input.characterId ? this.store.getCharacter(input.characterId) : Promise.resolve(null),
				this.resolvePreset(input.presetId),
				this.store.listModules(),
				this.store.listLorebooks(),
				this.store.getGlobalVariables(),
				input.presetId ? this.store.getScopedVariables("preset", input.presetId) : Promise.resolve({}),
				this.store.getSettings(),
			]);

		const { activeUserName, activeUserPersona } = this.resolveUserIdentity(settings);

		const character = loadedCharacter ?? (await this.ensureDemoCharacter());
		const preset = loadedPreset ?? undefined;
		const presetVars = preset ? initialPresetVars : {};

		let resolvedTitle = input.title?.trim();
		if (!resolvedTitle) {
			const existingChats = await this.store.listChats();
			const baseTitle = `${character.name} Chat`;
			const sameCharCount = existingChats.filter((c) => c.characterId === character.id).length;
			resolvedTitle = sameCharCount === 0 ? baseTitle : `${baseTitle} #${sameCharCount + 1}`;
		}

		if (this.disposed) {
			throw this.createHostDisposedError();
		}

		const session = await this.store.chatStore.createSession({
			characterId: character.id,
			presetId: preset?.id,
			title: resolvedTitle,
		});
		const disposalEpoch = this.getChatDisposalEpoch(session.id);

		const { disabledModuleIds, disabledLorebookIds, backgroundHtml } = this.computeModuleContextFilters(modules, {
			characterId: character.id,
			chatId: session.id,
		});
		const lorebooks = resolveActiveLorebooksForCharacter(character, allStoredLorebooks, disabledLorebookIds);

		// Phase 2: Parallelize character-scoped reads
		const [characterVars, storedCharTriggers, regexScripts] = await Promise.all([
			this.store.getScopedVariables("character", character.id),
			this.store.listTriggerScripts(character.id),
			this.store.listRegexScriptsForCharacter(character.id, disabledModuleIds, preset?.id),
		]);
		const triggerScripts = this.assembleTriggerScripts(character, storedCharTriggers, modules, session.id);

		// Seed [InitialVariables] and character.extensions.risuai.defaultVariables on session creation
		const variables = createScopedVariables({
			global: globalVars,
			preset: presetVars,
			character: characterVars,
		});
		const seeded = seedInitialVariables({ lorebooks, promptBlocks: preset?.promptBlocks }, variables);
		const seededRisuDefaults = seedRisuDefaultVariables(character, variables);
		let seededTavernVars = false;
		const thExtracted = extractTavernHelperFromExtensions(character.extensions);
		for (const [k, v] of Object.entries(thExtracted.variables)) {
			if (k && variables.chat[k] === undefined && v !== undefined) {
				variables.chat[k] = v;
				seededTavernVars = true;
			}
		}
		if (
			(seeded.changed || seededRisuDefaults || seededTavernVars) &&
			!this.isChatDisposedSince(session.id, disposalEpoch)
		) {
			const now = Date.now();
			session.variables = { ...variables.chat };
			await this.store.chatStore.replaceVariables(session.id, variables.chat, "chat", now);
			session.updatedAt = Math.max(session.updatedAt, now);
		}

		// Append opening greeting (with alternate_greetings as swipes) if present
		const altGreetings = Array.isArray(character.alternateGreetings)
			? character.alternateGreetings.filter((g): g is string => typeof g === "string" && g.trim().length > 0)
			: [];
		const rawGreetings: string[] = [];
		if (character.firstMes.trim()) {
			rawGreetings.push(character.firstMes, ...altGreetings);
		} else if (altGreetings.length > 0) {
			rawGreetings.push(...altGreetings);
		}
		if (rawGreetings.length > 0 && !this.isChatDisposedSince(session.id, disposalEpoch)) {
			const now = Date.now();
			const cbsCtx = {
				char: character.name,
				user: activeUserName,
				variables: toCbsVariables(variables.chat),
				globalVariables: toCbsVariables(variables.global),
				resolveAsset: createAssetResolver(character),
			};
			const swipes: ChatSwipe[] = rawGreetings.map((greeting) => {
				const cbsText = evaluateCbs(greeting, cbsCtx).text;
				const transformed =
					regexScripts.length > 0
						? applyRegexScripts(cbsText, regexScripts, {
								stage: "editoutput",
								placement: "ai_output",
								isMarkdown: false,
								isPrompt: false,
								depth: 0,
								cbsContext: cbsCtx,
							})
						: cbsText;
				return {
					id: randomUUID(),
					content: transformed,
					createdAt: now,
				};
			});
			const firstMessage: ChatMessage = {
				id: randomUUID(),
				role: "assistant",
				name: character.name,
				content: swipes[0].content,
				swipes,
				swipeId: 0,
				metadata: withChatVariablesSnapshot(undefined, variables.chat),
				createdAt: now,
			};
			await this.store.chatStore.appendMessage(session.id, firstMessage, now);
			session.messages.push(firstMessage);
			session.updatedAt = Math.max(session.updatedAt, now);
		}

		// Execute RisuAI `start` triggers on new chat creation
		if (!this.isChatDisposedSince(session.id, disposalEpoch)) {
			const chatState = this.getChatState(session.id);
			if (triggerScripts.length > 0) {
				await this.runTriggersWithSync(
					session,
					{
						character,
						preset,
						lorebooks,
						regexScripts,
						triggerScripts,
						variables,
						activeUserName,
						activeUserPersona,
					},
					"start",
					{ disposalEpoch },
				);
			}
			if (!this.isChatDisposedSince(session.id, disposalEpoch)) {
				chatState.startTriggered = true;
			}
		}

		return this.renderSessionView(
			session,
			{
				character,
				preset,
				lorebooks,
				regexScripts,
				triggerScripts,
				variables,
				backgroundHtml,
				activeUserName,
				activeUserPersona,
			},
			disposalEpoch,
		);
	}

	async getChatView(chatId: string, disposalEpoch?: number): Promise<RenderedChatView | null> {
		const effectiveEpoch = disposalEpoch ?? this.getChatDisposalEpoch(chatId);
		const session = await this.store.getChat(chatId);
		if (!session || this.isChatDisposedSince(chatId, effectiveEpoch)) return null;
		const ctx = await this.loadContextForSession(session);
		if (this.isChatDisposedSince(chatId, effectiveEpoch)) return null;
		return this.renderSessionView(session, ctx, effectiveEpoch);
	}

	async updateChatMeta(chatId: string, patch: { title?: string; presetId?: string }): Promise<RenderedChatView | null> {
		const disposalEpoch = this.getChatDisposalEpoch(chatId);
		const session = await this.store.getChat(chatId);
		if (!session || this.isChatDisposedSince(chatId, disposalEpoch)) return null;
		const metaPatch: Partial<Pick<ChatSession, "title" | "presetId">> = {};
		if (typeof patch.title === "string") {
			metaPatch.title = patch.title.trim() || session.title;
		}
		if (typeof patch.presetId === "string") {
			metaPatch.presetId = patch.presetId;
		}
		await this.store.chatStore.updateSessionMeta(chatId, metaPatch);
		if (this.isChatDisposedSince(chatId, disposalEpoch)) return null;
		return this.getChatView(chatId, disposalEpoch);
	}

	async forkChat(chatId: string, upToMessageId?: string): Promise<RenderedChatView> {
		return this.withChatLock(chatId, async () => {
			const source = await this.store.getChat(chatId);
			if (!source) {
				throw new Error(`Chat "${chatId}" not found`);
			}
			let cutIndex = source.messages.length;
			if (upToMessageId) {
				const idx = source.messages.findIndex((m) => m.id === upToMessageId);
				if (idx < 0) {
					throw new Error(`Message "${upToMessageId}" not found in chat "${chatId}"`);
				}
				cutIndex = idx + 1;
			}
			if (this.disposed) {
				throw this.createHostDisposedError();
			}
			const baseTitle = source.title || `Chat ${source.id.slice(0, 8)}`;
			const forked = await this.store.chatStore.createSession({
				characterId: source.characterId,
				presetId: source.presetId,
				title: `${baseTitle} (Fork)`,
			});
			const forkedEpoch = this.getChatDisposalEpoch(forked.id);
			if (source.guide?.trim()) {
				if (this.isChatDisposedSince(forked.id, forkedEpoch)) {
					throw this.createHostDisposedError();
				}
				await this.store.chatStore.setGuide(forked.id, source.guide);
			}
			const forkVariables = resolveForkVariables(source, cutIndex);
			if (Object.keys(forkVariables).length > 0) {
				if (this.isChatDisposedSince(forked.id, forkedEpoch)) {
					throw this.createHostDisposedError();
				}
				await this.store.chatStore.replaceVariables(forked.id, forkVariables, "chat");
			}
			for (const msg of source.messages.slice(0, cutIndex)) {
				if (this.isChatDisposedSince(forked.id, forkedEpoch)) {
					throw this.createHostDisposedError();
				}
				const clonedMsg: ChatMessage = {
					...structuredClone(msg),
					id: randomUUID(),
				};
				await this.store.chatStore.appendMessage(forked.id, clonedMsg, msg.createdAt);
			}
			if (this.isChatDisposedSince(forked.id, forkedEpoch)) {
				throw this.createHostDisposedError();
			}
			const view = await this.getChatView(forked.id, forkedEpoch);
			if (this.isChatDisposedSince(forked.id, forkedEpoch)) {
				throw this.createHostDisposedError();
			}
			if (!view) {
				throw new Error("Failed to load forked chat");
			}
			return view;
		});
	}

	async searchChats(query: string): Promise<
		Array<{
			chatId: string;
			chatTitle: string;
			characterId: string;
			messageId?: string;
			role?: MessageRole;
			messageIndex?: number;
			snippet: string;
		}>
	> {
		const q = query.trim().toLowerCase();
		if (!q) return [];
		const summaries = await this.store.listChats();
		const results: Array<{
			chatId: string;
			chatTitle: string;
			characterId: string;
			messageId?: string;
			role?: MessageRole;
			messageIndex?: number;
			snippet: string;
		}> = [];
		for (const summary of summaries) {
			const session = await this.store.getChat(summary.id);
			if (!session) continue;
			const chatTitle = session.title || `Chat ${session.id.slice(0, 8)}`;
			let matchedInMessages = false;
			for (let i = 0; i < session.messages.length; i++) {
				const msg = session.messages[i];
				const lower = msg.content.toLowerCase();
				const hitIdx = lower.indexOf(q);
				if (hitIdx >= 0) {
					matchedInMessages = true;
					const start = Math.max(0, hitIdx - 40);
					const end = Math.min(msg.content.length, hitIdx + q.length + 80);
					const prefix = start > 0 ? "..." : "";
					const suffix = end < msg.content.length ? "..." : "";
					results.push({
						chatId: session.id,
						chatTitle,
						characterId: session.characterId,
						messageId: msg.id,
						role: msg.role,
						messageIndex: i,
						snippet: `${prefix}${msg.content.slice(start, end).replace(/\s+/g, " ")}${suffix}`,
					});
					if (results.length >= 50) return results;
				}
			}
			if (!matchedInMessages && chatTitle.toLowerCase().includes(q)) {
				results.push({
					chatId: session.id,
					chatTitle,
					characterId: session.characterId,
					snippet: `Title match (${session.messages.length} messages)`,
				});
				if (results.length >= 50) return results;
			}
		}
		return results;
	}

	/**
	 * Executes RisuAI manual triggers (`type === "manual"` or Lua `onButtonClick(triggerId, data)`).
	 */
	async runManualTrigger(
		chatId: string,
		options: { triggerName?: string; data?: string } = {},
	): Promise<{ chat: RenderedChatView; result: TriggerRunResult }> {
		const disposalEpoch = this.getChatDisposalEpoch(chatId);
		return this.withChatLock(chatId, async () => {
			if (this.isChatDisposedSince(chatId, disposalEpoch)) {
				throw this.createHostDisposedError();
			}
			const session = await this.store.getChat(chatId);
			if (!session) {
				throw new Error(`Chat "${chatId}" not found`);
			}
			const ctx = await this.loadContextForSession(session);
			if (this.isChatDisposedSince(chatId, disposalEpoch)) {
				throw this.createHostDisposedError();
			}
			const result = await this.runTriggersWithSync(session, ctx, "manual", { ...options, disposalEpoch });
			if (this.isChatDisposedSince(chatId, disposalEpoch)) {
				throw this.createHostDisposedError();
			}

			const chat = await this.getChatView(chatId, disposalEpoch);
			if (this.isChatDisposedSince(chatId, disposalEpoch)) {
				throw this.createHostDisposedError();
			}
			if (!chat) {
				throw new Error(`Chat "${chatId}" not found`);
			}
			return { chat, result };
		});
	}

	private async createTavernRuntime(
		chatId: string,
		disposalEpoch?: number,
	): Promise<{
		session: ChatSession;
		character: CharacterCard;
		preset?: Preset;
		lorebooks: Lorebook[];
		host: InMemoryTavernHost;
		helper: TavernHelper;
		rpcHost: IframeRpcHost;
	}> {
		const effectiveEpoch = disposalEpoch ?? this.getChatDisposalEpoch(chatId);
		if (this.isChatDisposedSince(chatId, effectiveEpoch)) {
			throw this.createHostDisposedError();
		}
		const session = await this.store.getChat(chatId);
		if (!session) {
			throw new Error(`Chat "${chatId}" not found`);
		}
		const ctx = await this.loadContextForSession(session);
		const allChars = await this.store.listCharacters();
		const allPresets = await this.listAllAvailablePresets();

		if (this.isChatDisposedSince(chatId, effectiveEpoch)) {
			throw this.createHostDisposedError();
		}

		const runtimeLorebooks: Lorebook[] = [...ctx.lorebooks];

		let activeHost: InMemoryTavernHost | undefined;
		const generateCallback = this.createTavernGenerateCallback(
			session,
			{
				character: ctx.character,
				preset: ctx.preset,
				lorebooks: runtimeLorebooks,
				regexScripts: ctx.regexScripts,
				triggerScripts: ctx.triggerScripts,
				variables: ctx.variables,
				activeUserName: ctx.activeUserName,
				activeUserPersona: ctx.activeUserPersona,
			},
			{
				getHost: () => activeHost,
				disposalEpoch: effectiveEpoch,
			},
		);

		const chatState = this.getChatState(chatId);
		const syncOptions = {
			session,
			character: ctx.character,
			characters: allChars,
			preset: ctx.preset,
			presets: allPresets,
			lorebooks: runtimeLorebooks,
			variables: ctx.variables,
			regexScripts: ctx.regexScripts,
			userName: ctx.activeUserName,
			generate: generateCallback,
		};

		let host: InMemoryTavernHost;
		let helper: TavernHelper;
		let rpcHost: IframeRpcHost;
		if (chatState.tavernRuntime) {
			host = chatState.tavernRuntime.host;
			helper = chatState.tavernRuntime.helper;
			rpcHost = chatState.tavernRuntime.rpcHost;
			activeHost = host;
			host.syncContext(syncOptions);
		} else {
			host = new InMemoryTavernHost({
				...syncOptions,
				eventBus: this.eventBus,
			});
			activeHost = host;
			helper = new TavernHelper(host);
			rpcHost = new IframeRpcHost(helper);
			chatState.tavernRuntime = { host, helper, rpcHost };
		}

		if (chatState.dynamicInjections.length > 0) {
			host.upsertPromptInjections(chatState.dynamicInjections);
		}

		return {
			session,
			character: ctx.character,
			preset: ctx.preset,
			lorebooks: runtimeLorebooks,
			host,
			helper,
			rpcHost,
		};
	}

	private createTavernGenerateCallback(
		session: ChatSession,
		context: CompatPromptSessionContext,
		options?: {
			getHost?: () => InMemoryTavernHost | undefined;
			inTriggerContext?: boolean;
			disposalEpoch?: number;
		},
	): (config: GenerateConfig | GenerateRawConfig, mode: "normal" | "raw") => Promise<string> {
		const disposalEpoch = options?.disposalEpoch ?? this.getChatDisposalEpoch(session.id);
		return async (config: GenerateConfig | GenerateRawConfig, mode: "normal" | "raw"): Promise<string> => {
			if (this.isChatDisposedSince(session.id, disposalEpoch)) {
				throw this.createHostDisposedError();
			}
			const { settings } = await this.getEffectiveSettings();
			await this.ensureFreshProviderAuth(settings.provider);
			const model = resolveEffectiveModel(settings.provider, undefined, settings, this.piConfig);
			const cred = resolveProviderCredential(
				settings,
				settings.provider,
				settings.baseURL,
				undefined,
				this.piConfig,
				model,
			);
			if (settings.provider !== "faux" && cred.effectiveBaseURL) {
				await validateProviderBaseUrl(cred.effectiveBaseURL);
			}
			if (this.isChatDisposedSince(session.id, disposalEpoch)) {
				throw this.createHostDisposedError();
			}
			const provider = this.resolveProvider(settings.provider, settings, model);
			const extraInjections: DynamicInjection[] = (config.injects ?? [])
				.filter((inj) => typeof inj.content === "string" && inj.content.trim().length > 0)
				.map((inj, idx) => ({
					role: inj.role ?? "system",
					content: inj.content,
					source: `tavern-helper.generate.inject.${idx}`,
				}));

			const chatState = this.getChatState(session.id);
			const liveHost = options?.getHost?.() ?? chatState.tavernRuntime?.host;
			const liveVariables = liveHost ? liveHost.getVariables() : context.variables;
			const livePersistedInjections = liveHost ? liveHost.getPromptInjections() : chatState.dynamicInjections;
			const liveContext: CompatPromptSessionContext = {
				...context,
				variables: liveVariables,
			};
			const skipEditRequestHooks = Boolean(options?.inTriggerContext || chatState.activeEditRequestDepth > 0);
			const createReadOnlyTriggerHost = () =>
				this.createTriggerHost(session, liveContext, { readOnly: true, disposalEpoch });

			let compiled: CompiledPrompt;
			if (mode === "raw") {
				const rawRes = await compileCompatRawPrompt({
					session,
					context: liveContext,
					rawConfig: config as GenerateRawConfig,
					extraInjections,
					triggerEngine: chatState.triggerEngine,
					createReadOnlyTriggerHost,
					skipEditRequestHooks,
					onEnterEditRequest: () => {
						chatState.activeEditRequestDepth++;
					},
					onExitEditRequest: () => {
						chatState.activeEditRequestDepth = Math.max(0, chatState.activeEditRequestDepth - 1);
					},
				});
				compiled = rawRes.compiled;
			} else {
				const maxContextTokens = resolveEffectiveMaxContextTokens(undefined, context.preset);
				let historyForGen = session.messages;
				const normalCfg = config as GenerateConfig;
				if (typeof normalCfg.max_chat_history === "number" && normalCfg.max_chat_history >= 0) {
					historyForGen = normalCfg.max_chat_history === 0 ? [] : session.messages.slice(-normalCfg.max_chat_history);
				}
				const normalRes = await compileCompatPrompt({
					session,
					context: liveContext,
					history: historyForGen,
					userInput: config.user_input,
					runType: "generate",
					eventBus: this.eventBus,
					persistedDynamicInjections: livePersistedInjections,
					extraDynamicInjections: extraInjections,
					maxContextTokens,
					triggerEngine: chatState.triggerEngine,
					createReadOnlyTriggerHost,
					skipEditRequestHooks,
					onEnterEditRequest: () => {
						chatState.activeEditRequestDepth++;
					},
					onExitEditRequest: () => {
						chatState.activeEditRequestDepth = Math.max(0, chatState.activeEditRequestDepth - 1);
					},
				});
				compiled = normalRes.compiled;
			}

			// Keep session.variables and context.variables synchronized with any template mutations
			syncScopedVariablesInPlace(context.variables, liveVariables, session);

			if (this.isChatDisposedSince(session.id, disposalEpoch)) {
				throw this.createHostDisposedError();
			}
			const completion = await provider.complete({
				compiledPrompt: compiled,
				model,
				temperature: context.preset?.temperature,
				topP: context.preset?.topP,
				topK: context.preset?.topK,
				maxTokens: context.preset?.maxTokens,
				stopSequences: context.preset?.stopSequences,
				cache: {
					enabled: mode === "raw" ? false : provider instanceof GeminiProvider ? settings.geminiExplicitCache : true,
					sessionId: session.id,
				},
			});
			if (this.isChatDisposedSince(session.id, disposalEpoch)) {
				throw this.createHostDisposedError();
			}
			return completion.content;
		};
	}

	async mutateMessage(
		chatId: string,
		body: {
			action: "edit" | "delete" | "swipe" | "slash";
			messageId?: string;
			content?: string;
			direction?: number;
			swipeId?: number;
			command?: string;
		},
	): Promise<{ chat: RenderedChatView; slashResult?: string }> {
		const disposalEpoch = this.getChatDisposalEpoch(chatId);
		return this.withChatLock(chatId, async () => {
			if (this.isChatDisposedSince(chatId, disposalEpoch)) {
				throw this.createHostDisposedError();
			}
			const session = await this.store.getChat(chatId);
			if (!session) {
				throw new Error(`Chat "${chatId}" not found`);
			}
			if (this.isChatDisposedSince(chatId, disposalEpoch)) {
				throw this.createHostDisposedError();
			}

			let slashResult: string | undefined;

			if (body.action === "edit") {
				if (!body.messageId || typeof body.content !== "string") {
					throw new Error("edit action requires messageId and content");
				}
				const existingIdx = session.messages.findIndex((m) => m.id === body.messageId);
				const existing = existingIdx >= 0 ? session.messages[existingIdx] : undefined;
				if (!existing) throw new Error(`Message "${body.messageId}" not found`);
				let nextContent = body.content;
				if (existing.role !== "system") {
					const ctx = await this.loadContextForSession(session);
					if (ctx.regexScripts.length > 0) {
						const editPlacement = existing.role === "user" ? "user_input" : "ai_output";
						const editDepth = session.messages
							.slice(existingIdx + 1)
							.filter((m) => !m.isHidden && m.role !== "system").length;
						nextContent = applyRegexScripts(nextContent, ctx.regexScripts, {
							placement: editPlacement,
							characterOverride: existing.name ?? ctx.character.name,
							isMarkdown: false,
							isPrompt: false,
							isEdit: true,
							depth: editDepth,
							cbsContext: {
								char: ctx.character.name,
								user: ctx.activeUserName,
								variables: toCbsVariables(ctx.variables.chat),
								globalVariables: toCbsVariables(ctx.variables.global),
							},
						});
					}
				}
				const swipes = existing.swipes.map((s, i) =>
					i === existing.swipeId
						? {
								...s,
								content: nextContent,
								...(s.metadata?.settlement ? { metadata: stripStaleSettlementMetadata(s.metadata) } : {}),
							}
						: s,
				);
				await this.store.chatStore.updateMessage(chatId, body.messageId, {
					content: nextContent,
					swipes,
					...(existing.metadata?.settlement ? { metadata: stripStaleSettlementMetadata(existing.metadata) } : {}),
				});
			} else if (body.action === "delete") {
				if (!body.messageId) throw new Error("delete action requires messageId");
				await this.store.chatStore.deleteMessage(chatId, body.messageId);
				const chatState = this.chatStates.get(chatId);
				if (chatState) {
					const remainingMessages = session.messages.filter((m) => m.id !== body.messageId);
					const nextAnchor = resolveNextCheckpointAnchor(
						session.messages,
						remainingMessages,
						chatState.checkpointIndex,
						chatState.checkpointMessageId,
					);
					chatState.checkpointIndex = nextAnchor.checkpointIndex;
					chatState.checkpointMessageId = nextAnchor.checkpointMessageId;
				}
			} else if (body.action === "swipe") {
				if (!body.messageId) throw new Error("swipe action requires messageId");
				const existing = session.messages.find((m) => m.id === body.messageId);
				if (!existing || existing.swipes.length === 0) {
					throw new Error(`Message "${body.messageId}" has no swipes`);
				}
				const targetIndex =
					body.swipeId !== undefined
						? Math.max(0, Math.min(existing.swipes.length - 1, body.swipeId))
						: (existing.swipeId + (body.direction ?? 1) + existing.swipes.length) % existing.swipes.length;
				const activeSwipe = existing.swipes[targetIndex];
				await this.store.chatStore.updateMessage(chatId, body.messageId, {
					swipeId: targetIndex,
					content: activeSwipe.content,
					reasoning: activeSwipe.reasoning,
					variables: activeSwipe.variables ? structuredClone(activeSwipe.variables) : {},
					...(existing.metadata?.settlement ? { metadata: stripStaleSettlementMetadata(existing.metadata) } : {}),
				});
			} else if (body.action === "slash") {
				if (!body.command) throw new Error("slash action requires command");
				const {
					session: runtimeSession,
					character,
					preset,
					lorebooks,
					helper,
					host,
				} = await this.createTavernRuntime(chatId, disposalEpoch);
				const prevRuntimeMessages = snapshotCheckpointMessages(runtimeSession.messages);
				const snapshot = captureRuntimeSnapshot(runtimeSession, host, character, lorebooks, preset?.id);
				slashResult = await helper.triggerSlash(body.command);

				if (
					this.isChatDisposedSince(chatId, disposalEpoch) ||
					this.chatStates.get(chatId)?.tavernRuntime?.host !== host
				) {
					throw this.createHostDisposedError();
				}

				const chatState = this.getChatState(chatId);
				chatState.dynamicInjections = host.getPromptInjections();
				await persistRuntimeMutations(this.store, chatId, runtimeSession, host, character, preset?.id, snapshot);

				const nextAnchor = resolveNextCheckpointAnchor(
					prevRuntimeMessages,
					runtimeSession.messages,
					chatState.checkpointIndex,
					chatState.checkpointMessageId,
				);
				chatState.checkpointIndex = nextAnchor.checkpointIndex;
				chatState.checkpointMessageId = nextAnchor.checkpointMessageId;

				if (slashResult.trim() && !this.isChatDisposedSince(chatId, disposalEpoch)) {
					const now = Date.now();
					await this.store.chatStore.appendMessage(
						chatId,
						{
							id: randomUUID(),
							role: "system",
							name: "Slash",
							content: slashResult,
							swipes: [{ id: randomUUID(), content: slashResult, createdAt: now }],
							swipeId: 0,
							createdAt: now,
						},
						now,
					);
				}
			}

			if (this.isChatDisposedSince(chatId, disposalEpoch)) {
				throw this.createHostDisposedError();
			}

			const chat = await this.getChatView(chatId, disposalEpoch);
			if (this.isChatDisposedSince(chatId, disposalEpoch)) {
				throw this.createHostDisposedError();
			}
			if (!chat) {
				throw new Error(`Chat "${chatId}" not found`);
			}
			return { chat, ...(slashResult !== undefined ? { slashResult } : {}) };
		});
	}

	async executeRpc(chatId: string, rpcPayload: unknown): Promise<IframeRpcResponse> {
		const disposalEpoch = this.getChatDisposalEpoch(chatId);
		const reqId =
			rpcPayload && typeof rpcPayload === "object" && "id" in rpcPayload && typeof rpcPayload.id === "string"
				? rpcPayload.id
				: "unknown";
		return this.withChatLock(chatId, async () => {
			if (this.isChatDisposedSince(chatId, disposalEpoch)) {
				return {
					__piStRpc: true,
					kind: "response",
					id: reqId,
					error: { message: "TavernHelper disposed", code: "HOST_DISPOSED" },
				};
			}
			let runtime: Awaited<ReturnType<ChatOrchestrator["createTavernRuntime"]>>;
			try {
				runtime = await this.createTavernRuntime(chatId, disposalEpoch);
			} catch (err) {
				if (err && typeof err === "object" && "code" in err && (err as { code?: unknown }).code === "HOST_DISPOSED") {
					return {
						__piStRpc: true,
						kind: "response",
						id: reqId,
						error: { message: "TavernHelper disposed", code: "HOST_DISPOSED" },
					};
				}
				throw err;
			}
			const { session, character, preset, lorebooks, host, helper, rpcHost } = runtime;
			const prevRpcMessages = snapshotCheckpointMessages(session.messages);
			const snapshot = captureRuntimeSnapshot(session, host, character, lorebooks, preset?.id);

			let rpcContextMessageId: string | undefined;
			let rpcContextIframeName: string | undefined;
			if (rpcPayload && typeof rpcPayload === "object" && "context" in rpcPayload) {
				const rawCtx = (rpcPayload as { context?: unknown }).context;
				if (rawCtx && typeof rawCtx === "object" && !Array.isArray(rawCtx)) {
					const ctxObj = rawCtx as { messageId?: unknown; iframeName?: unknown };
					if (typeof ctxObj.messageId === "string" && ctxObj.messageId.trim()) {
						rpcContextMessageId = ctxObj.messageId.trim();
					}
					if (typeof ctxObj.iframeName === "string" && ctxObj.iframeName.trim()) {
						rpcContextIframeName = ctxObj.iframeName.trim();
					}
				}
			}

			let resolvedContextMessageIndex: number | undefined;
			if (rpcContextMessageId) {
				const resolvedIndex = session.messages.findIndex((m) => m.id === rpcContextMessageId);
				if (resolvedIndex < 0) {
					const reqId =
						rpcPayload && typeof rpcPayload === "object" && "id" in rpcPayload && typeof rpcPayload.id === "string"
							? rpcPayload.id
							: "unknown";
					return {
						__piStRpc: true,
						kind: "response",
						id: reqId,
						error: {
							code: "STALE_MESSAGE_CONTEXT",
							message: `Message "${rpcContextMessageId}" no longer exists`,
						},
					};
				}
				resolvedContextMessageIndex = resolvedIndex;
			}

			// Capture server-originated mutation events to propagate cleanly back to the browser frontend
			const propagatedEvents: Array<{ event: string; args: unknown[] }> = [];
			const unsubVars = helper.eventOn(tavern_events.VARIABLES_UPDATED, (...args: unknown[]) => {
				propagatedEvents.push({ event: tavern_events.VARIABLES_UPDATED, args });
			});
			const unsubWorldInfo = helper.eventOn(tavern_events.WORLDINFO_UPDATED, (...args: unknown[]) => {
				propagatedEvents.push({ event: tavern_events.WORLDINFO_UPDATED, args });
			});

			let captured: IframeRpcResponse | null = null;
			let response: IframeRpcResponse | null = null;
			try {
				if (resolvedContextMessageIndex !== undefined) {
					helper.setCurrentMessageId(resolvedContextMessageIndex);
				}
				if (rpcContextIframeName) {
					host.iframeName = rpcContextIframeName;
				}
				response = await rpcHost.handleMessage(
					rpcPayload,
					{
						postMessage(msg: unknown) {
							captured = msg as IframeRpcResponse;
						},
					},
					{ allowSubscriptions: false },
				);
			} catch (err) {
				const code =
					err && typeof err === "object" && "code" in err && typeof (err as { code?: unknown }).code === "string"
						? (err as { code: string }).code
						: "EXECUTION_ERROR";
				const reqId =
					rpcPayload && typeof rpcPayload === "object" && "id" in rpcPayload && typeof rpcPayload.id === "string"
						? rpcPayload.id
						: "unknown";
				const message =
					code === "HOST_DISPOSED" ? "TavernHelper disposed" : err instanceof Error ? err.message : String(err);
				response = {
					__piStRpc: true,
					kind: "response",
					id: reqId,
					error: { message, code },
				};
			} finally {
				helper.setCurrentMessageId(undefined);
				host.iframeName = undefined;
				unsubVars();
				unsubWorldInfo();
			}

			const finalResponse = response ?? captured;
			if (!finalResponse) {
				return {
					__piStRpc: true,
					kind: "response",
					id: "unknown",
					error: { message: "Invalid RPC request payload", code: "INVALID_REQUEST" },
				};
			}

			// Guard against disposeChat() or dispose() racing during an in-flight RPC call
			if (
				this.isChatDisposedSince(chatId, disposalEpoch) ||
				this.chatStates.get(chatId)?.tavernRuntime?.host !== host
			) {
				return finalResponse;
			}

			// Persist ALL mutations triggered by the iframe RPC (messages, lorebooks, variables, regexes, prompt injections)
			const chatState = this.getChatState(chatId);
			chatState.dynamicInjections = host.getPromptInjections();
			await persistRuntimeMutations(this.store, chatId, session, host, character, preset?.id, snapshot);

			const nextAnchor = resolveNextCheckpointAnchor(
				prevRpcMessages,
				session.messages,
				chatState.checkpointIndex,
				chatState.checkpointMessageId,
			);
			chatState.checkpointIndex = nextAnchor.checkpointIndex;
			chatState.checkpointMessageId = nextAnchor.checkpointMessageId;

			if (propagatedEvents.length > 0 && !finalResponse.error) {
				return { ...finalResponse, events: propagatedEvents };
			}
			return finalResponse;
		});
	}

	getCacheDiagnostics(chatId: string): {
		chatId: string;
		turns: CacheTurnDiagnostic[];
		latest?: CacheTurnDiagnostic;
		summary: SessionCacheDiagnosticsSummary;
	} {
		const state = this.chatStates.get(chatId);
		return {
			chatId,
			turns: state ? [...state.diagnostics] : [],
			latest: state ? state.diagnostics[state.diagnostics.length - 1] : undefined,
			summary: state ? state.cacheTracker.getSummary() : createEmptySessionCacheSummary(),
		};
	}

	/**
	 * Persists the session's persistent steering `guide` string via a `session_guide` JSONL record.
	 */
	async setSessionGuide(chatId: string, guide: string): Promise<{ chatId: string; guide: string }> {
		const disposalEpoch = this.getChatDisposalEpoch(chatId);
		const session = await this.store.getChat(chatId);
		if (this.isChatDisposedSince(chatId, disposalEpoch)) {
			throw this.createHostDisposedError();
		}
		if (!session) {
			throw new Error(`Chat "${chatId}" not found`);
		}
		await this.store.chatStore.setGuide(chatId, guide);
		return { chatId, guide };
	}

	/**
	 * Returns the latest suggested follow-up options and settlement metadata for a chat session.
	 */
	async getSessionOptions(chatId: string): Promise<{
		chatId: string;
		suggestedOptions: string[];
		latestSettlement: TurnSettlement | null;
	}> {
		const session = await this.store.getChat(chatId);
		if (!session) {
			throw new Error(`Chat "${chatId}" not found`);
		}
		const { latestSettlement, suggestedOptions } = resolveValidSessionSettlement(session);
		return {
			chatId,
			suggestedOptions,
			latestSettlement,
		};
	}

	private formatOriginalTurn(msg: ChatMessage, index: number): OriginalTurnRecord {
		const activeSwipe =
			msg.swipes.length > 0 && msg.swipeId >= 0 && msg.swipeId < msg.swipes.length
				? structuredClone(msg.swipes[msg.swipeId])
				: undefined;
		return {
			index,
			turnNumber: index + 1,
			messageId: msg.id,
			role: msg.role,
			...(msg.name ? { name: msg.name } : {}),
			content: activeSwipe ? activeSwipe.content : msg.content,
			timestamp: msg.createdAt,
			swipeId: msg.swipeId,
			swipeCount: msg.swipes.length,
			...(activeSwipe ? { activeSwipe } : {}),
			...(msg.isHidden ? { isHidden: true } : {}),
		};
	}

	/**
	 * On-demand verbatim original-turn lookup by 0-based index (supports negative indices),
	 * backed directly by durable JSONL history so compacted earlier turns remain verbatim-accessible.
	 */
	async getOriginalTurn(
		chatId: string,
		index: number,
	): Promise<{ chatId: string; totalTurns: number; turn: OriginalTurnRecord | null }> {
		const session = await this.store.getChat(chatId);
		if (!session) {
			throw new Error(`Chat "${chatId}" not found`);
		}
		const totalTurns = session.messages.length;
		if (!Number.isInteger(index) || totalTurns === 0) {
			return { chatId, totalTurns, turn: null };
		}
		const resolved = index < 0 ? totalTurns + index : index;
		if (resolved < 0 || resolved >= totalTurns) {
			return { chatId, totalTurns, turn: null };
		}
		return {
			chatId,
			totalTurns,
			turn: this.formatOriginalTurn(session.messages[resolved], resolved),
		};
	}

	/**
	 * On-demand verbatim original-turn range and substring search across full JSONL history.
	 */
	async lookupOriginalTurns(
		chatId: string,
		query: { from?: number; to?: number; q?: string } = {},
	): Promise<{ chatId: string; totalTurns: number; turns: OriginalTurnRecord[] }> {
		const session = await this.store.getChat(chatId);
		if (!session) {
			throw new Error(`Chat "${chatId}" not found`);
		}
		const totalTurns = session.messages.length;
		if (totalTurns === 0) {
			return { chatId, totalTurns: 0, turns: [] };
		}
		const start =
			query.from !== undefined && Number.isInteger(query.from)
				? Math.max(0, query.from < 0 ? totalTurns + query.from : query.from)
				: 0;
		const end =
			query.to !== undefined && Number.isInteger(query.to)
				? Math.min(totalTurns - 1, query.to < 0 ? totalTurns + query.to : query.to)
				: totalTurns - 1;
		if (start > end) {
			return { chatId, totalTurns, turns: [] };
		}
		const needle = query.q?.trim().toLowerCase() ?? "";
		const turns: OriginalTurnRecord[] = [];
		for (let i = start; i <= end; i++) {
			const record = this.formatOriginalTurn(session.messages[i], i);
			if (needle && !record.content.toLowerCase().includes(needle)) continue;
			turns.push(record);
		}
		return { chatId, totalTurns, turns };
	}

	/**
	 * Clean-room decoupled background MVU settlement & suggested follow-up option generator.
	 * Uses a lightweight independent prompt (never appended to Tier 1 history), computes structured
	 * variable deltas (`mvuUpdates`) and `suggestedOptions`, persists them to the session/turn, and
	 * returns the `TurnSettlement` record.
	 */
	async settleTurn(chatId: string, options: SettleTurnOptions = {}): Promise<TurnSettlement> {
		const disposalEpoch = this.getChatDisposalEpoch(chatId);
		return this.withChatLock(chatId, () => this.settleTurnUnlocked(chatId, options, disposalEpoch));
	}

	private async settleTurnUnlocked(
		chatId: string,
		options: SettleTurnOptions = {},
		disposalEpoch?: number,
	): Promise<TurnSettlement> {
		const effectiveEpoch = disposalEpoch ?? this.getChatDisposalEpoch(chatId);
		const { controller, cleanup } = this.registerChatAbortController(chatId, options.signal);
		try {
			if (controller.signal.aborted || this.isChatDisposedSince(chatId, effectiveEpoch)) {
				throw createAbortError("Settlement aborted");
			}
			const session = await this.store.getChat(chatId);
			if (controller.signal.aborted || this.isChatDisposedSince(chatId, effectiveEpoch)) {
				throw createAbortError("Settlement aborted");
			}
			if (!session) {
				throw new Error(`Chat "${chatId}" not found`);
			}

			const targetMsg = options.messageId
				? session.messages.find((m) => m.id === options.messageId)
				: ([...session.messages].reverse().find((m) => m.role === "assistant") ??
					session.messages[session.messages.length - 1]);
			if (!targetMsg) {
				throw new Error(`Chat "${chatId}" has no messages to settle`);
			}

			const { settings } = await this.getEffectiveSettings();
			const providerName = options.provider ?? settings.provider;
			await this.ensureFreshProviderAuth(providerName);
			const model = resolveEffectiveModel(providerName, options.model, settings, this.piConfig);

			const settleCred = resolveProviderCredential(
				settings,
				providerName,
				providerName === settings.provider ? settings.baseURL : undefined,
				undefined,
				this.piConfig,
				model,
			);
			if (providerName !== "faux" && settleCred.effectiveBaseURL) {
				await validateProviderBaseUrl(settleCred.effectiveBaseURL);
			}
			if (controller.signal.aborted || this.isChatDisposedSince(chatId, effectiveEpoch)) {
				throw createAbortError("Settlement aborted");
			}
			const provider = this.resolveProvider(providerName, settings, model);

			const targetRevision = computeMessageRevision(targetMsg);
			const targetIdx = session.messages.findIndex((m) => m.id === targetMsg.id);
			const compiledSettlement = buildSettlementCompiledPrompt(session, targetIdx);

			const completion = await provider.complete({
				compiledPrompt: compiledSettlement,
				model,
				temperature: 0.2,
				maxTokens: 512,
				signal: controller.signal,
				cache: { enabled: false },
			});

			if (controller.signal.aborted || this.isChatDisposedSince(chatId, effectiveEpoch)) {
				throw createAbortError("Settlement aborted");
			}

			if (!completion.content || completion.content.trim().length === 0) {
				throw new SettlementValidationError("Settlement model returned empty output");
			}

			const parsed = parseJSON<unknown>(completion.content, undefined);
			if (parsed === undefined || parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
				throw new SettlementValidationError("Settlement model output is not a valid JSON object");
			}

			const parsedObj = parsed as Record<string, unknown>;
			const hasMvuKey = Object.hasOwn(parsedObj, "mvuUpdates");
			const hasOptionsKey = Object.hasOwn(parsedObj, "suggestedOptions");
			if (!hasMvuKey && !hasOptionsKey) {
				throw new SettlementValidationError(
					'Settlement JSON object must include at least "mvuUpdates" or "suggestedOptions"',
				);
			}

			const mvuUpdates: VariableMap = {};
			if (hasMvuKey) {
				const rawMvu = parsedObj.mvuUpdates;
				if (!rawMvu || typeof rawMvu !== "object" || Array.isArray(rawMvu)) {
					throw new SettlementValidationError('Settlement field "mvuUpdates" must be a JSON object');
				}
				for (const [k, v] of Object.entries(rawMvu as Record<string, unknown>)) {
					if (k === "__proto__" || k === "constructor" || k === "prototype") continue;
					mvuUpdates[k] = v;
				}
			}

			let suggestedOptions: string[];
			if (hasOptionsKey) {
				const rawOptions = parsedObj.suggestedOptions;
				if (!Array.isArray(rawOptions) || !rawOptions.every((item) => typeof item === "string")) {
					throw new SettlementValidationError('Settlement field "suggestedOptions" must be an array of strings');
				}
				if (rawOptions.some((item) => item.trim().length === 0)) {
					throw new SettlementValidationError(
						'Settlement field "suggestedOptions" must not contain empty or whitespace-only entries',
					);
				}
				suggestedOptions = rawOptions.map((item) => item.trim());
			} else {
				suggestedOptions = resolveValidSessionSettlement(session).suggestedOptions;
			}

			const settledAt = Date.now();
			const settlement: TurnSettlement = {
				turnMessageId: targetMsg.id,
				settledAt,
				mvuUpdates,
				suggestedOptions,
				rawOutput: completion.content,
				provider: providerName,
				model,
				swipeId: targetRevision.swipeId,
				...(targetRevision.swipeUid ? { swipeUid: targetRevision.swipeUid } : {}),
				contentHash: targetRevision.contentHash,
			};

			if (controller.signal.aborted || this.isChatDisposedSince(chatId, effectiveEpoch)) {
				throw createAbortError("Settlement aborted");
			}

			const latestSession = await this.store.getChat(chatId);
			const latestIdx = latestSession ? latestSession.messages.findIndex((m) => m.id === targetMsg.id) : -1;
			const latestTarget = latestSession && latestIdx >= 0 ? latestSession.messages[latestIdx] : undefined;
			if (
				!latestSession ||
				!latestTarget ||
				!isSameMessageRevision(targetRevision, computeMessageRevision(latestTarget))
			) {
				throw new SettlementValidationError(
					"Target message revision changed during settlement; discarding stale patch",
				);
			}

			const isLatestTurn = latestIdx === latestSession.messages.length - 1;
			const nextVariables = isLatestTurn ? { ...latestSession.variables, ...mvuUpdates } : undefined;
			if (isLatestTurn && Object.keys(mvuUpdates).length > 0) {
				await this.store.chatStore.patchVariables(chatId, mvuUpdates, "chat", settledAt);
			}
			const { metadata: nextMeta, swipes: nextSwipes } = applySettlementToMessage(
				latestTarget,
				settlement,
				nextVariables,
			);
			await this.store.chatStore.updateMessage(
				chatId,
				targetMsg.id,
				{ metadata: nextMeta, swipes: nextSwipes },
				settledAt,
			);
			if (isLatestTurn) {
				await this.store.chatStore.recordSettlement(chatId, settlement, settledAt);
			}

			return settlement;
		} finally {
			cleanup();
		}
	}

	/**
	 * Pre-validates stream generation target parameters (chat existence & assistant role on /retry and /continue)
	 * so HTTP endpoints can return proper 400/404 status codes before opening an SSE stream.
	 */
	async validateGenerationTarget(
		chatId: string,
		options: GenerateOptions = {},
	): Promise<{ status: number; message: string } | null> {
		const session = await this.store.getChat(chatId);
		if (!session) {
			return { status: 404, message: `Chat "${chatId}" not found` };
		}
		const isContinue = Boolean(options.continue || options.continueMessageId);
		const isRegenerate = !isContinue && Boolean(options.regenerate || options.swipeMessageId);
		if (isContinue && options.continueMessageId) {
			const msg = session.messages.find((m) => m.id === options.continueMessageId);
			if (!msg) {
				return { status: 404, message: `Message "${options.continueMessageId}" not found` };
			}
			if (msg.role !== "assistant") {
				return {
					status: 400,
					message: `Cannot continue non-assistant message "${options.continueMessageId}" (role: ${msg.role})`,
				};
			}
		} else if (isRegenerate && options.swipeMessageId) {
			const msg = session.messages.find((m) => m.id === options.swipeMessageId);
			if (!msg) {
				return { status: 404, message: `Message "${options.swipeMessageId}" not found` };
			}
			if (msg.role !== "assistant") {
				return {
					status: 400,
					message: `Cannot retry/regenerate non-assistant message "${options.swipeMessageId}" (role: ${msg.role})`,
				};
			}
		}
		return null;
	}

	async *generateStream(
		chatId: string,
		options: GenerateOptions = {},
	): AsyncGenerator<GenerateSseEvent, void, unknown> {
		const { controller, cleanup } = this.registerChatAbortController(chatId, options.signal);
		const disposalEpoch = this.getChatDisposalEpoch(chatId);
		const releaseLock = await this.acquireChatLock(chatId);
		let committed = false;
		let rollbackPending: (() => Promise<void>) | undefined;
		try {
			if (controller.signal.aborted || this.isChatDisposedSince(chatId, disposalEpoch)) {
				yield { event: "error", data: { message: "Generation aborted" } };
				return;
			}
			const session = await this.store.getChat(chatId);
			if (!session) {
				yield { event: "error", data: { message: `Chat "${chatId}" not found` } };
				return;
			}

			const ctx = await this.loadContextForSession(session, options.presetId);
			if (controller.signal.aborted || this.isChatDisposedSince(chatId, disposalEpoch)) {
				yield { event: "error", data: { message: "Generation aborted" } };
				return;
			}
			const { settings, activeUserName } = ctx;
			const providerName = options.provider ?? settings.provider;
			const model = resolveEffectiveModel(providerName, options.model, settings, this.piConfig);
			const chatState = this.getChatState(chatId);
			const triggerWarnings: string[] = [];
			const triggerDynamicInjections: DynamicInjection[] = [];
			const emptyUsage: UsageMetrics = {
				inputTokens: 0,
				outputTokens: 0,
				cacheWriteTokens: 0,
				totalTokens: 0,
			};

			// Resolve regenerate / continue target before mutating anything
			const isContinue = Boolean(options.continue || options.continueMessageId);
			const isRegenerate = !isContinue && Boolean(options.regenerate || options.swipeMessageId);
			let regenerateTargetMessageId: string | undefined;
			let continueTargetMessageId: string | undefined;
			if (isContinue) {
				const resolved = resolveTurnTargetId(session.messages, options.continueMessageId, "continue");
				if (resolved.error || !resolved.targetId) {
					yield { event: "error", data: { message: resolved.error ?? "No assistant message available to continue" } };
					return;
				}
				continueTargetMessageId = resolved.targetId;
			} else if (isRegenerate) {
				const resolved = resolveTurnTargetId(session.messages, options.swipeMessageId, "regenerate");
				if (resolved.error || !resolved.targetId) {
					yield { event: "error", data: { message: resolved.error ?? "No assistant message available to regenerate" } };
					return;
				}
				regenerateTargetMessageId = resolved.targetId;
				// A regenerated swipe starts with clean message-scoped variables rather than inheriting the previous swipe's variables
				ctx.variables.message = {};
			}

			// Validate and resolve AI provider BEFORE mutating chat history or persisting user messages
			let provider: LLMProvider;
			try {
				await this.ensureFreshProviderAuth(providerName);
				const genCred = resolveProviderCredential(
					settings,
					providerName,
					providerName === settings.provider ? settings.baseURL : undefined,
					undefined,
					this.piConfig,
					model,
				);
				if (providerName !== "faux" && genCred.effectiveBaseURL) {
					await validateProviderBaseUrl(genCred.effectiveBaseURL);
				}
				provider = this.resolveProvider(providerName, settings, model);
			} catch (error) {
				yield { event: "error", data: { message: (error as Error).message } };
				return;
			}

			if (controller.signal.aborted || this.isChatDisposedSince(chatId, disposalEpoch)) {
				yield { event: "error", data: { message: "Generation aborted" } };
				return;
			}

			// 0. Ensure start triggers / Lua scripts are initialized for this chat session
			if (ctx.triggerScripts.length > 0 && !chatState.startTriggered) {
				if (session.messages.length <= 1) {
					const startRes = await this.runTriggersWithSync(session, ctx, "start", {
						disposalEpoch,
						signal: controller.signal,
					});
					if (controller.signal.aborted || this.isChatDisposedSince(chatId, disposalEpoch)) {
						yield { event: "error", data: { message: "Generation aborted" } };
						return;
					}
					triggerWarnings.push(...startRes.warnings);
					for (const inj of startRes.promptInjections) {
						triggerDynamicInjections.push({ role: inj.role, content: inj.content, source: inj.source });
					}
					chatState.startTriggered = true;
					if (startRes.stopped) {
						yield {
							event: "done",
							data: {
								stoppedByTrigger: true,
								warnings: triggerWarnings,
								alerts: startRes.alerts,
								iframeBlocks: [],
								usage: emptyUsage,
								providerUsageReported: false,
							},
						};
						return;
					}
				} else {
					const startHost = this.createTriggerHost(session, ctx, { disposalEpoch });
					await chatState.triggerEngine.ensureLuaScriptsLoaded(ctx.triggerScripts, startHost);
					if (controller.signal.aborted || this.isChatDisposedSince(chatId, disposalEpoch)) {
						yield { event: "error", data: { message: "Generation aborted" } };
						return;
					}
					chatState.startTriggered = true;
				}
			}

			const cbsVars = toCbsVariables(ctx.variables.chat);

			// Snapshot pre-turn messages, all 4 variable scopes, and checkpoint index BEFORE Lua `editInput` hooks run
			// so staged message & variable edits are atomically committed on turn success and rolled back on failure/abort.
			const turnStaging = createTurnStagingController({
				store: this.store,
				chatId,
				session,
				character: ctx.character,
				presetId: ctx.preset?.id,
				lorebooks: ctx.lorebooks,
				regexScripts: ctx.regexScripts,
				variables: ctx.variables,
				chatState,
			});
			const commitStagedTurnState = () => turnStaging.commit();
			const rollbackAppendedUserMessage = async () => {
				rollbackPending = undefined;
				await turnStaging.rollback();
			};
			rollbackPending = rollbackAppendedUserMessage;

			// 1. Apply editinput regex + Lua editInput hooks, then append user message if provided (skipped on regenerate/continue)
			let processedUserInput = isRegenerate || isContinue ? "" : (options.userInput?.trim() ?? "");
			let appendedUserMessageId: string | undefined;
			if (processedUserInput) {
				processedUserInput = applyRegexScripts(processedUserInput, ctx.regexScripts, {
					stage: "editinput",
					cbsContext: {
						char: ctx.character.name,
						user: activeUserName,
						variables: cbsVars,
					},
				});

				if (ctx.triggerScripts.length > 0) {
					const editInputHost = this.createTriggerHost(session, ctx, { disposalEpoch, stageMutations: true });
					const editInputRes = await chatState.triggerEngine.runEditHooks(
						"editInput",
						processedUserInput,
						ctx.triggerScripts,
						editInputHost,
					);
					processedUserInput = editInputRes.text;
					triggerWarnings.push(...editInputRes.warnings);
				}

				if (controller.signal.aborted || this.isChatDisposedSince(chatId, disposalEpoch)) {
					await rollbackAppendedUserMessage();
					yield { event: "error", data: { message: "Generation aborted" } };
					return;
				}

				const now = Date.now();
				const userMsg: ChatMessage = {
					id: randomUUID(),
					role: "user",
					name: activeUserName,
					content: processedUserInput,
					swipes: [{ id: randomUUID(), content: processedUserInput, createdAt: now }],
					swipeId: 0,
					metadata: withChatVariablesSnapshot(undefined, ctx.variables.chat),
					createdAt: now,
				};
				appendedUserMessageId = userMsg.id;
				await this.store.chatStore.appendMessage(chatId, userMsg, now);
				session.messages.push(userMsg);
				turnStaging.recordDiskAppend(userMsg);
			}

			// 1b. Run RisuAI `input` triggers (V1 + V2/Lua onInput), staging message & variable mutations until turn commit
			if (ctx.triggerScripts.length > 0 && !isRegenerate && !isContinue) {
				const inputRes = await this.runTriggersWithSync(session, ctx, "input", {
					persistVariables: false,
					disposalEpoch,
					signal: controller.signal,
				});
				if (controller.signal.aborted || this.isChatDisposedSince(chatId, disposalEpoch)) {
					await rollbackAppendedUserMessage();
					yield { event: "error", data: { message: "Generation aborted" } };
					return;
				}
				triggerWarnings.push(...inputRes.warnings);
				for (const inj of inputRes.promptInjections) {
					triggerDynamicInjections.push({
						role: inj.role,
						content: inj.content,
						source: inj.source,
					});
				}
				if (inputRes.stopped) {
					await commitStagedTurnState();
					committed = true;
					yield {
						event: "done",
						data: {
							stoppedByTrigger: true,
							warnings: triggerWarnings,
							alerts: inputRes.alerts,
							iframeBlocks: [],
							usage: emptyUsage,
							providerUsageReported: false,
						},
					};
					return;
				}
			}

			const continueIdx = continueTargetMessageId
				? session.messages.findIndex((m) => m.id === continueTargetMessageId)
				: -1;
			const regenIdx = regenerateTargetMessageId
				? session.messages.findIndex((m) => m.id === regenerateTargetMessageId)
				: -1;
			if (isContinue && (continueIdx < 0 || session.messages[continueIdx].role !== "assistant")) {
				await rollbackAppendedUserMessage();
				yield { event: "error", data: { message: "Continue target message was deleted or altered before generation" } };
				return;
			}
			if (isRegenerate && (regenIdx < 0 || session.messages[regenIdx].role !== "assistant")) {
				await rollbackAppendedUserMessage();
				yield {
					event: "error",
					data: { message: "Regenerate target message was deleted or altered before generation" },
				};
				return;
			}
			let historyForCompile: ChatMessage[];
			let effectiveUserInput: string | undefined = processedUserInput || undefined;
			if (isContinue) {
				historyForCompile = session.messages.slice(0, continueIdx + 1);
				effectiveUserInput = undefined;
			} else if (isRegenerate) {
				if (regenIdx > 0 && session.messages[regenIdx - 1]?.role === "user") {
					historyForCompile = session.messages.slice(0, regenIdx - 1);
					effectiveUserInput = session.messages[regenIdx - 1].content;
				} else {
					historyForCompile = session.messages.slice(0, regenIdx);
					effectiveUserInput = undefined;
				}
			} else if (appendedUserMessageId) {
				const currentUserMsg = session.messages.find((m) => m.id === appendedUserMessageId);
				historyForCompile = session.messages.filter((m) => m.id !== appendedUserMessageId);
				effectiveUserInput = currentUserMsg ? currentUserMsg.content || undefined : undefined;
			} else {
				historyForCompile = session.messages;
			}

			const isMidHistoryTurn =
				(isContinue && continueIdx < session.messages.length - 1) ||
				(isRegenerate && regenIdx < session.messages.length - 1);
			const checkpointAfterHistoryPrefix = Boolean(
				chatState.checkpointMessageId &&
					!historyForCompile.some((m) => m.id === chatState.checkpointMessageId) &&
					session.messages.some((m) => m.id === chatState.checkpointMessageId),
			);
			const visibleHistoryCount = historyForCompile.filter((m) => !m.isHidden).length;
			const effectivePreviousCheckpointIndex =
				!chatState.checkpointMessageId && visibleHistoryCount < chatState.checkpointIndex
					? 0
					: chatState.checkpointIndex;
			if (!isMidHistoryTurn && !chatState.checkpointMessageId && visibleHistoryCount < chatState.checkpointIndex) {
				chatState.checkpointIndex = 0;
			}

			const extraTurnInjections: DynamicInjection[] = [...triggerDynamicInjections];
			if (isContinue) {
				extraTurnInjections.push({
					role: "system",
					content:
						"Continue the previous assistant message seamlessly from where it left off without repeating earlier text.",
					source: "continue.instruction",
				});
			}

			const effectiveMaxContextTokens = resolveEffectiveMaxContextTokens(options.maxContextTokens, ctx.preset);
			const steeringInstruction = isRegenerate ? options.steeringInstruction?.trim() || undefined : undefined;

			// 2–4. Seed variables, evaluate Tier 0 CBS, compile 3-tier prompt via PromptTemplatePlugin,
			// and apply editprocess regex + Lua editRequest hooks to Tier 2 blocks only
			const compatResult = await compileCompatPrompt({
				session,
				context: ctx,
				history: historyForCompile,
				userInput: effectiveUserInput,
				runType: isRegenerate ? "regenerate" : isContinue ? "continue" : "generate",
				eventBus: this.eventBus,
				persistedDynamicInjections: chatState.dynamicInjections,
				extraDynamicInjections: extraTurnInjections,
				steeringInstruction,
				previousCheckpointIndex: effectivePreviousCheckpointIndex,
				previousCheckpointMessageId: chatState.checkpointMessageId,
				maxContextTokens: effectiveMaxContextTokens,
				triggerEngine: chatState.triggerEngine,
				createReadOnlyTriggerHost: () => this.createTriggerHost(session, ctx, { readOnly: true, disposalEpoch }),
				skipEditRequestHooks: chatState.activeEditRequestDepth > 0,
				onEnterEditRequest: () => {
					chatState.activeEditRequestDepth++;
				},
				onExitEditRequest: () => {
					chatState.activeEditRequestDepth = Math.max(0, chatState.activeEditRequestDepth - 1);
				},
			});

			if (controller.signal.aborted || this.isChatDisposedSince(chatId, disposalEpoch)) {
				await rollbackAppendedUserMessage();
				yield { event: "error", data: { message: "Generation aborted" } };
				return;
			}

			const { compiled, cbsCharacter, cbsWarnings } = compatResult;
			triggerWarnings.push(...compatResult.triggerWarnings);
			if (!isMidHistoryTurn && !checkpointAfterHistoryPrefix) {
				chatState.checkpointIndex = compiled.tier1.checkpointIndex;
				chatState.checkpointMessageId = compiled.tier1.checkpointMessageId;
			}
			session.variables = { ...ctx.variables.chat };
			compiled.warnings.push(...cbsWarnings, ...triggerWarnings);

			// 5. Run PromptCacheAnalyzer against previous turn
			const cacheReport = chatState.lastCompiled ? this.analyzer.compare(chatState.lastCompiled, compiled) : undefined;
			const combinedWarnings = cacheReport ? [...cacheReport.warnings] : [...compiled.warnings];

			yield {
				event: "meta",
				data: {
					provider: providerName,
					model,
					tier0Tokens: compiled.tier0.estimatedTokens,
					tier1Tokens: compiled.tier1.estimatedTokens,
					tier2Tokens: compiled.tier2.estimatedTokens,
					totalEstimatedTokens: compiled.totalEstimatedTokens,
					maxContextTokens: effectiveMaxContextTokens,
					prefixHash: compiled.tier0.prefixHash,
					stablePrefixHash: compiled.stablePrefixHash,
					...(cacheReport
						? {
								tier0Preserved: cacheReport.tier0Preserved,
								tier1PrefixPreserved: cacheReport.tier1PrefixPreserved,
								expectedPrefixHitRatio: cacheReport.expectedPrefixHitRatio,
							}
						: {}),
					warnings: combinedWarnings,
				},
			};

			// 6. Stream from AIBridgeClient (provider was validated before persisting user message)
			let rawContent = "";
			let rawReasoning = "";
			let providerUsageReported = false;
			let explicitCacheUsed: boolean | undefined;
			let sawDone = false;
			let finalUsage: UsageMetrics = {
				inputTokens: compiled.totalEstimatedTokens,
				outputTokens: 0,
				cacheWriteTokens: 0,
				totalTokens: compiled.totalEstimatedTokens,
			};

			const requestSentAtMs = Date.now();
			const effectiveTemperature = options.temperature ?? settings.temperature ?? ctx.preset?.temperature;
			const effectiveTopP = options.topP ?? settings.topP ?? ctx.preset?.topP;
			const effectiveMaxTokens = options.maxTokens ?? settings.maxTokens ?? ctx.preset?.maxTokens;
			try {
				for await (const evt of provider.stream({
					compiledPrompt: compiled,
					model,
					temperature: effectiveTemperature,
					topP: effectiveTopP,
					topK: ctx.preset?.topK,
					maxTokens: effectiveMaxTokens,
					stopSequences: ctx.preset?.stopSequences,
					signal: controller.signal,
					cache: {
						enabled: provider instanceof GeminiProvider ? settings.geminiExplicitCache : true,
						sessionId: session.id,
					},
				})) {
					if (controller.signal.aborted || this.isChatDisposedSince(chatId, disposalEpoch)) {
						await rollbackAppendedUserMessage();
						yield { event: "error", data: { message: "Generation aborted" } };
						return;
					}
					if (evt.type === "start") {
						explicitCacheUsed = evt.explicitCacheUsed;
					} else if (evt.type === "reasoning_delta") {
						rawReasoning += evt.text;
						yield { event: "thinking", data: { text: evt.text } };
					} else if (evt.type === "text_delta") {
						rawContent += evt.text;
						yield { event: "token", data: { text: evt.text } };
					} else if (evt.type === "usage") {
						providerUsageReported = true;
						finalUsage = evt.usage;
						yield { event: "usage", data: evt.usage };
					} else if (evt.type === "done") {
						sawDone = true;
						rawContent = evt.content || rawContent;
						rawReasoning = evt.reasoning ?? rawReasoning;
						if (evt.usage) {
							const hasNonZeroUsage =
								evt.usage.inputTokens > 0 ||
								evt.usage.outputTokens > 0 ||
								evt.usage.totalTokens > 0 ||
								(evt.usage.cacheReadTokens ?? 0) > 0;
							if (providerUsageReported || hasNonZeroUsage) {
								providerUsageReported = true;
								finalUsage = evt.usage;
							}
						}
					} else if (evt.type === "error") {
						await rollbackAppendedUserMessage();
						yield { event: "error", data: { message: evt.error.message } };
						return;
					}
				}
			} catch (error) {
				await rollbackAppendedUserMessage();
				if (controller.signal.aborted) {
					yield { event: "error", data: { message: "Generation aborted" } };
					return;
				}
				yield { event: "error", data: { message: (error as Error).message } };
				return;
			}

			if (controller.signal.aborted || this.isChatDisposedSince(chatId, disposalEpoch)) {
				await rollbackAppendedUserMessage();
				yield { event: "error", data: { message: "Generation aborted" } };
				return;
			}

			if (!sawDone) {
				await rollbackAppendedUserMessage();
				yield { event: "error", data: { message: "Provider stream ended without a terminal done event" } };
				return;
			}

			// 7. Apply editoutput regex + Lua editOutput hooks, persist assistant message, and run `output` triggers
			let outputContent = applyRegexScripts(rawContent, ctx.regexScripts, {
				stage: "editoutput",
				cbsContext: {
					char: cbsCharacter.name,
					user: activeUserName,
					variables: toCbsVariables(ctx.variables.chat),
				},
			});

			if (ctx.triggerScripts.length > 0) {
				const editOutHost = this.createTriggerHost(session, ctx, { disposalEpoch, stageMutations: true });
				const editOutRes = await chatState.triggerEngine.runEditHooks(
					"editOutput",
					outputContent,
					ctx.triggerScripts,
					editOutHost,
				);
				outputContent = editOutRes.text;
			}

			if (controller.signal.aborted || this.isChatDisposedSince(chatId, disposalEpoch)) {
				await rollbackAppendedUserMessage();
				yield { event: "error", data: { message: "Generation aborted" } };
				return;
			}

			const now = Date.now();
			const swipeVariables =
				Object.keys(ctx.variables.message).length > 0 ? structuredClone(ctx.variables.message) : undefined;
			const swipeMetadata = steeringInstruction ? { steeringInstruction } : undefined;
			const newSwipe: ChatSwipe = {
				id: randomUUID(),
				content: outputContent,
				...(rawReasoning ? { reasoning: rawReasoning } : {}),
				...(swipeVariables ? { variables: structuredClone(swipeVariables) } : {}),
				...(swipeMetadata ? { metadata: swipeMetadata } : {}),
				createdAt: now,
			};

			let assistantMsg: ChatMessage;
			if (isContinue) {
				const targetMsg = session.messages.find((m) => m.id === continueTargetMessageId);
				if (targetMsg?.role !== "assistant") {
					await rollbackAppendedUserMessage();
					yield {
						event: "error",
						data: { message: "Continue target message was deleted or altered during editOutput" },
					};
					return;
				}
				const separator =
					targetMsg.content.length > 0 && !/\s$/.test(targetMsg.content) && !/^\s/.test(outputContent) ? "\n\n" : "";
				const continuedContent = `${targetMsg.content}${separator}${outputContent}`;
				const updatedSwipes: ChatSwipe[] =
					targetMsg.swipes.length > 0
						? targetMsg.swipes.map((sw, idx) =>
								idx === targetMsg.swipeId
									? {
											...sw,
											content: continuedContent,
											...(rawReasoning ? { reasoning: [sw.reasoning, rawReasoning].filter(Boolean).join("\n") } : {}),
											...(sw.metadata?.settlement ? { metadata: stripStaleSettlementMetadata(sw.metadata) } : {}),
										}
									: sw,
							)
						: [
								{
									id: randomUUID(),
									content: continuedContent,
									...(rawReasoning ? { reasoning: rawReasoning } : {}),
									createdAt: now,
								},
							];
				targetMsg.content = continuedContent;
				if (rawReasoning) {
					targetMsg.reasoning = [targetMsg.reasoning, rawReasoning].filter(Boolean).join("\n");
				}
				targetMsg.swipes = updatedSwipes;
				targetMsg.updatedAt = now;
				if (targetMsg.metadata?.settlement) {
					targetMsg.metadata = stripStaleSettlementMetadata(targetMsg.metadata);
				}

				await this.store.chatStore.updateMessage(
					chatId,
					targetMsg.id,
					{
						content: continuedContent,
						...(targetMsg.reasoning ? { reasoning: targetMsg.reasoning } : {}),
						swipes: updatedSwipes,
						swipeId: targetMsg.swipeId,
						...(targetMsg.metadata !== undefined ? { metadata: targetMsg.metadata } : { metadata: undefined }),
					},
					now,
				);
				turnStaging.recordDiskUpdate(targetMsg);
				assistantMsg = targetMsg;
			} else if (isRegenerate) {
				const targetMsg = session.messages.find((m) => m.id === regenerateTargetMessageId);
				if (targetMsg?.role !== "assistant") {
					await rollbackAppendedUserMessage();
					yield {
						event: "error",
						data: { message: "Regenerate target message was deleted or altered during editOutput" },
					};
					return;
				}
				const existingSwipes: ChatSwipe[] =
					targetMsg.swipes.length > 0
						? [...targetMsg.swipes]
						: [
								{
									id: randomUUID(),
									content: targetMsg.content,
									...(targetMsg.reasoning ? { reasoning: targetMsg.reasoning } : {}),
									...(targetMsg.variables ? { variables: structuredClone(targetMsg.variables) } : {}),
									createdAt: targetMsg.createdAt,
								},
							];
				const updatedSwipes = [...existingSwipes, newSwipe];
				const nextSwipeId = updatedSwipes.length - 1;
				targetMsg.content = outputContent;
				targetMsg.reasoning = rawReasoning || undefined;
				targetMsg.variables = swipeVariables ? structuredClone(swipeVariables) : {};
				targetMsg.swipes = updatedSwipes;
				targetMsg.swipeId = nextSwipeId;
				targetMsg.updatedAt = now;
				if (targetMsg.metadata?.settlement) {
					targetMsg.metadata = stripStaleSettlementMetadata(targetMsg.metadata);
				}

				await this.store.chatStore.updateMessage(
					chatId,
					targetMsg.id,
					{
						content: outputContent,
						...(rawReasoning ? { reasoning: rawReasoning } : { reasoning: undefined }),
						variables: swipeVariables ? structuredClone(swipeVariables) : {},
						swipes: updatedSwipes,
						swipeId: nextSwipeId,
						...(targetMsg.metadata !== undefined ? { metadata: targetMsg.metadata } : { metadata: undefined }),
					},
					now,
				);
				turnStaging.recordDiskUpdate(targetMsg);
				assistantMsg = targetMsg;
			} else {
				assistantMsg = {
					id: randomUUID(),
					role: "assistant",
					name: cbsCharacter.name,
					content: outputContent,
					...(rawReasoning ? { reasoning: rawReasoning } : {}),
					...(swipeVariables ? { variables: structuredClone(swipeVariables) } : {}),
					swipes: [newSwipe],
					swipeId: 0,
					createdAt: now,
				};

				await this.store.chatStore.appendMessage(chatId, assistantMsg, now);
				session.messages.push(assistantMsg);
				turnStaging.recordDiskAppend(assistantMsg);
			}

			// Atomically commit all staged pre-stream message & variable mutations across all 4 scopes
			await commitStagedTurnState();
			committed = true;

			// Run RisuAI `output` triggers (V1 + V2/Lua onOutput) and persist variable/state/chat mutations
			if (
				ctx.triggerScripts.length > 0 &&
				!controller.signal.aborted &&
				!this.isChatDisposedSince(chatId, disposalEpoch)
			) {
				await this.runTriggersWithSync(session, ctx, "output", {
					disposalEpoch,
					signal: controller.signal,
				});
			}

			// Record fork-point chat variable snapshot onto the committed assistant message & active swipe
			if (!controller.signal.aborted && !this.isChatDisposedSince(chatId, disposalEpoch)) {
				const liveAssistant = session.messages.find((m) => m.id === assistantMsg.id);
				if (liveAssistant) {
					liveAssistant.metadata = withChatVariablesSnapshot(liveAssistant.metadata, ctx.variables.chat);
					liveAssistant.swipes = liveAssistant.swipes.map((sw, idx) =>
						idx === liveAssistant.swipeId
							? { ...sw, metadata: withChatVariablesSnapshot(sw.metadata, ctx.variables.chat) }
							: sw,
					);
					await this.store.chatStore.updateMessage(
						chatId,
						liveAssistant.id,
						{ metadata: liveAssistant.metadata, swipes: liveAssistant.swipes },
						Date.now(),
					);
				}
			}

			// 8. Record cache diagnostics for this turn (never overwrite real provider readback with theoretical estimate)
			chatState.lastCompiled = compiled;
			const { diagnosis: cacheDiagnosis, record: diagnosticRecord } = recordAndBuildTurnDiagnostic({
				tracker: chatState.cacheTracker,
				provider,
				providerName,
				model,
				settings,
				piConfig: this.piConfig,
				compiled,
				sessionId: session.id,
				requestSentAtMs,
				explicitCacheUsed,
				providerUsageReported,
				finalUsage,
				temperature: effectiveTemperature,
				topP: effectiveTopP,
				topK: ctx.preset?.topK,
				maxTokens: effectiveMaxTokens,
				turn: ++chatState.diagnosticTurnCount,
				timestamp: now,
				maxContextTokens: effectiveMaxContextTokens,
				tier0Preserved: cacheReport?.tier0Preserved ?? true,
				tier1PrefixPreserved: cacheReport?.tier1PrefixPreserved ?? true,
				expectedPrefixHitRatio: cacheReport?.expectedPrefixHitRatio ?? 0,
				warnings: combinedWarnings,
			});
			chatState.diagnostics.push(diagnosticRecord);
			if (chatState.diagnostics.length > DEFAULT_MAX_DIAGNOSTIC_HISTORY) {
				chatState.diagnostics.splice(0, chatState.diagnostics.length - DEFAULT_MAX_DIAGNOSTIC_HISTORY);
			}

			// 9. Render message for UI (hooks + editdisplay + Lua editDisplay + iframe extraction)
			const rendered = await this.renderMessageForDisplay(
				session,
				assistantMsg,
				{
					...ctx,
					character: cbsCharacter,
				},
				disposalEpoch,
			);

			// 10. Optional decoupled background MVU settlement & suggested option generation
			let settlement: TurnSettlement | undefined;
			const runBackgroundSettlement = options.backgroundSettlement ?? settings.backgroundSettlement ?? false;
			if (runBackgroundSettlement && !controller.signal.aborted && !this.isChatDisposedSince(chatId, disposalEpoch)) {
				try {
					const settlementProvider = options.settlementProvider ?? providerName;
					const settlementModel = options.settlementModel ?? (settlementProvider === providerName ? model : undefined);
					settlement = await this.settleTurnUnlocked(
						chatId,
						{
							messageId: assistantMsg.id,
							provider: settlementProvider,
							model: settlementModel,
							signal: controller.signal,
						},
						disposalEpoch,
					);
					yield { event: "settlement_complete", data: settlement };
					yield {
						event: "options_updated",
						data: {
							chatId,
							turnMessageId: settlement.turnMessageId,
							suggestedOptions: settlement.suggestedOptions,
						},
					};
				} catch (err) {
					if (!controller.signal.aborted && !this.isChatDisposedSince(chatId, disposalEpoch)) {
						combinedWarnings.push(`Background settlement failed: ${(err as Error).message}`);
					}
				}
			}

			yield {
				event: "done",
				data: {
					message: rendered,
					iframeBlocks: rendered.iframeBlocks,
					usage: finalUsage,
					providerUsageReported,
					...(cacheReport ? { cacheReport } : {}),
					cacheDiagnosis,
					...(settlement ? { settlement, suggestedOptions: settlement.suggestedOptions } : {}),
					...(combinedWarnings.length > 0 ? { warnings: combinedWarnings } : {}),
				},
			};
		} finally {
			try {
				if (!committed && rollbackPending) {
					await rollbackPending();
				}
			} finally {
				releaseLock();
				cleanup();
			}
		}
	}
}
