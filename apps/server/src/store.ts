import { randomUUID } from "node:crypto";
import { mkdir, readdir, readFile, rename, rm, unlink, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, normalize, relative, resolve } from "node:path";
import {
	findPiModelMetadata,
	findPiProviderConfig,
	maskSecret,
	type PiApiType,
	type PiAuthType,
	type PiLocalConfigSnapshot,
	type PiProviderConfig,
	resolvePiModelApi,
} from "@pi-sillytavern/ai-bridge";
import {
	type CharacterCard,
	type ChatSession,
	type ChatSessionSummary,
	findLorebookByRef,
	JsonlChatStore,
	type Lorebook,
	mapWithConcurrency,
	type Preset,
	type RegexScript,
	type TavernHelperScript,
	type TriggerScript,
	type VariableMap,
} from "@pi-sillytavern/core";
import { extractTavernHelperFromExtensions, normalizeRegexScripts } from "@pi-sillytavern/risu-compat";
import { isReservedBuiltInPresetId } from "./builtin-presets.ts";

export type ModuleScope = "global" | "character" | "chat";

export interface StoredModule {
	id: string;
	name: string;
	description: string;
	enabled?: boolean;
	scope?: ModuleScope;
	characterIds?: string[];
	chatIds?: string[];
	namespace?: string;
	lorebookId?: string;
	regexScripts: RegexScript[];
	triggerScripts?: TriggerScript[];
	backgroundEmbedding?: string;
	assetKeys: string[];
	createdAt: number;
}

export function isModuleActiveForContext(
	mod: StoredModule,
	context?: { characterId?: string; chatId?: string },
): boolean {
	if (mod.enabled === false) return false;
	const scope: ModuleScope = mod.scope ?? "global";
	if (scope === "global") return true;
	if (scope === "character") {
		return Boolean(context?.characterId && mod.characterIds?.includes(context.characterId));
	}
	if (scope === "chat") {
		return Boolean(context?.chatId && mod.chatIds?.includes(context.chatId));
	}
	return true;
}

export type ProviderKeySource = "settings" | "pi-local" | "env" | "none";

export interface ServerSettings {
	provider: string;
	model: string;
	/** True once the user explicitly selects/saves a provider/model override in pi-sillytavern. */
	explicitProviderOverride?: boolean;
	/** Legacy single apiKey field (migrated into `apiKeys` on load and cleared on save). */
	apiKey?: string;
	/** Per-scope API keys keyed by `${provider}::${normalizedEndpointOrigin}`. */
	apiKeys?: Record<string, string>;
	baseURL?: string;
	geminiExplicitCache: boolean;
	/** When true, runs decoupled post-turn MVU settlement & suggested option generation after foreground prose. */
	backgroundSettlement?: boolean;
	/** Custom user display name for chat messages and {{user}} macros. */
	userName?: string;
	/** Custom user persona description injected into prompt compilation. */
	userPersona?: string;
	/** Optional sampling parameter overrides (forwarded to generation). */
	temperature?: number;
	topP?: number;
	maxTokens?: number;
	/** Persisted active preset ID (empty string means Default Preset). */
	activePresetId?: string;
	/** Persisted UI language preference. */
	language?: "en" | "zh-CN";
}

export const DEFAULT_GEMINI_BASE_URL = "https://generativelanguage.googleapis.com";
export const DEFAULT_DEEPSEEK_BASE_URL = "https://api.deepseek.com";

export { findPiProviderConfig };

export function normalizeEndpointOrigin(provider: string, baseURL?: string, piProvider?: PiProviderConfig): string {
	if (provider === "faux") return "default";
	const lower = provider.trim().toLowerCase();
	const defaultUrl =
		piProvider?.baseUrl ??
		(lower === "gemini" || lower === "google" ? DEFAULT_GEMINI_BASE_URL : DEFAULT_DEEPSEEK_BASE_URL);
	const raw = baseURL?.trim() || defaultUrl;
	try {
		return new URL(raw).origin.toLowerCase();
	} catch {
		return raw.replace(/\/+$/, "").toLowerCase();
	}
}

export function buildCredentialScopeKey(provider: string, baseURL?: string, piProvider?: PiProviderConfig): string {
	return `${provider}::${normalizeEndpointOrigin(provider, baseURL, piProvider)}`;
}

export function isCustomEndpoint(provider: string, baseURL?: string, piProvider?: PiProviderConfig): boolean {
	if (provider === "faux") return false;
	const defaultOrigin = normalizeEndpointOrigin(provider, undefined, piProvider);
	return normalizeEndpointOrigin(provider, baseURL, piProvider) !== defaultOrigin;
}

export interface ResolvedProviderCredential {
	apiKey?: string;
	keySource: ProviderKeySource;
	authType?: PiAuthType;
	oauthStatus?: "active" | "refreshable" | "expired";
	oauthProjectId?: string;
	oauthAccountId?: string;
	maskedKey?: string;
	scopeKey: string;
	normalizedOrigin: string;
	effectiveBaseURL?: string;
	isCustomBaseUrl: boolean;
	headers?: Record<string, string>;
	api?: PiApiType;
	compat?: Record<string, unknown>;
}

function stripAuthHeaders(headers: Record<string, string> | undefined): Record<string, string> | undefined {
	if (!headers) return undefined;
	const filtered: Record<string, string> = {};
	for (const [key, value] of Object.entries(headers)) {
		const lower = key.toLowerCase();
		if (lower === "authorization" || lower === "x-api-key" || lower === "x-goog-api-key") {
			continue;
		}
		filtered[key] = value;
	}
	return Object.keys(filtered).length > 0 ? filtered : undefined;
}

export function resolveProviderCredential(
	settings: ServerSettings,
	provider: string,
	baseURL?: string,
	submitted?: { apiKey?: string; clearApiKey?: boolean },
	piConfig?: PiLocalConfigSnapshot,
	model?: string,
): ResolvedProviderCredential {
	const piProvider = findPiProviderConfig(piConfig, provider);
	const lower = provider.trim().toLowerCase();
	const explicitBaseURL = lower === "faux" ? undefined : baseURL?.trim() || piProvider?.baseUrl || undefined;
	const normalizedOrigin = normalizeEndpointOrigin(provider, explicitBaseURL, piProvider);
	const scopeKey = `${provider}::${normalizedOrigin}`;
	const isCustomBaseUrl = isCustomEndpoint(provider, explicitBaseURL, piProvider);
	const effectiveModel = model?.trim() || (provider === settings.provider ? settings.model?.trim() : undefined);
	const fallbackApi: PiApiType =
		lower === "gemini" || lower === "google" ? "google-generative-ai" : "openai-completions";
	const api: PiApiType = resolvePiModelApi(piProvider, effectiveModel, fallbackApi) ?? fallbackApi;
	const modelMeta = findPiModelMetadata(piProvider, effectiveModel);
	const mergedCompat =
		piProvider?.compat || modelMeta?.compat
			? { ...(piProvider?.compat ?? {}), ...(modelMeta?.compat ?? {}) }
			: undefined;
	const originScopedNonAuthHeaders = !isCustomBaseUrl ? stripAuthHeaders(piProvider?.headers) : undefined;

	if (provider === "faux") {
		return {
			apiKey: undefined,
			keySource: "none",
			scopeKey,
			normalizedOrigin,
			effectiveBaseURL: undefined,
			isCustomBaseUrl: false,
		};
	}

	const submittedKey = submitted?.apiKey?.trim();
	if (submittedKey) {
		return {
			apiKey: submittedKey,
			keySource: "settings",
			authType: "api_key",
			maskedKey: maskSecret(submittedKey),
			scopeKey,
			normalizedOrigin,
			effectiveBaseURL: explicitBaseURL,
			isCustomBaseUrl,
			...(originScopedNonAuthHeaders ? { headers: originScopedNonAuthHeaders } : {}),
			api,
			...(mergedCompat ? { compat: mergedCompat } : {}),
		};
	}

	if (!submitted?.clearApiKey) {
		const savedScopedKey = settings.apiKeys?.[scopeKey]?.trim();
		if (savedScopedKey) {
			return {
				apiKey: savedScopedKey,
				keySource: "settings",
				authType: "api_key",
				maskedKey: maskSecret(savedScopedKey),
				scopeKey,
				normalizedOrigin,
				effectiveBaseURL: explicitBaseURL,
				isCustomBaseUrl,
				...(originScopedNonAuthHeaders ? { headers: originScopedNonAuthHeaders } : {}),
				api,
				...(mergedCompat ? { compat: mergedCompat } : {}),
			};
		}
	}

	// Precedence #2: Local Pi config (`auth.json` / `models.json`) for non-custom (or Pi-declared) endpoint
	if (!isCustomBaseUrl && piProvider?.fromPiLocal && piProvider.apiKey) {
		return {
			apiKey: piProvider.apiKey,
			keySource: "pi-local",
			authType: piProvider.authType ?? "api_key",
			...(piProvider.oauthStatus ? { oauthStatus: piProvider.oauthStatus } : {}),
			...(piProvider.oauthProjectId ? { oauthProjectId: piProvider.oauthProjectId } : {}),
			...(piProvider.oauthAccountId ? { oauthAccountId: piProvider.oauthAccountId } : {}),
			maskedKey: maskSecret(piProvider.apiKey),
			scopeKey,
			normalizedOrigin,
			effectiveBaseURL: explicitBaseURL ?? piProvider.baseUrl,
			isCustomBaseUrl: false,
			...(piProvider.headers ? { headers: piProvider.headers } : {}),
			api,
			...(mergedCompat ? { compat: mergedCompat } : {}),
		};
	}

	// Precedence #3: Environment variables for the provider's official default endpoint (never custom baseURLs)
	if (!isCustomBaseUrl) {
		const envKey =
			lower === "gemini" || lower === "google"
				? process.env.GEMINI_API_KEY?.trim() || process.env.GOOGLE_API_KEY?.trim()
				: lower === "deepseek"
					? process.env.DEEPSEEK_API_KEY?.trim()
					: piProvider?.source === "env"
						? piProvider.apiKey
						: undefined;
		if (envKey) {
			return {
				apiKey: envKey,
				keySource: "env",
				authType: "api_key",
				maskedKey: maskSecret(envKey),
				scopeKey,
				normalizedOrigin,
				effectiveBaseURL: explicitBaseURL ?? piProvider?.baseUrl,
				isCustomBaseUrl: false,
				...(originScopedNonAuthHeaders ? { headers: originScopedNonAuthHeaders } : {}),
				api,
				...(mergedCompat ? { compat: mergedCompat } : {}),
			};
		}
	}

	return {
		apiKey: undefined,
		keySource: "none",
		scopeKey,
		normalizedOrigin,
		effectiveBaseURL: explicitBaseURL,
		isCustomBaseUrl,
		...(!isCustomBaseUrl && piProvider?.headers ? { headers: piProvider.headers } : {}),
		api,
		...(mergedCompat ? { compat: mergedCompat } : {}),
	};
}

/**
 * Applies automatic local Pi default provider/model selection when the user has NOT
 * explicitly saved a provider override in `pi-sillytavern` settings.
 */
export function resolveEffectiveSettings(
	settings: ServerSettings,
	piConfig?: PiLocalConfigSnapshot,
): { settings: ServerSettings; activeProviderSource: "manual" | "pi-local" | "builtin" } {
	if (settings.explicitProviderOverride) {
		return { settings, activeProviderSource: "manual" };
	}
	if (piConfig?.defaultProvider) {
		const piProv = findPiProviderConfig(piConfig, piConfig.defaultProvider);
		if (piProv?.configured && piProv.fromPiLocal) {
			return {
				settings: {
					...settings,
					provider: piProv.id,
					model: piConfig.defaultModel || piProv.models[0]?.id || settings.model,
					...(piProv.baseUrl ? { baseURL: piProv.baseUrl } : {}),
				},
				activeProviderSource: "pi-local",
			};
		}
	}
	return { settings, activeProviderSource: "builtin" };
}

const DEFAULT_SETTINGS: ServerSettings = {
	provider: "faux",
	model: "faux-demo",
	apiKeys: {},
	geminiExplicitCache: true,
	backgroundSettlement: false,
	userName: "User",
	userPersona: "",
	activePresetId: "",
};

const SAFE_ID_RE = /^[a-zA-Z0-9._-]+$/;

export function sanitizeId(raw: string, fallbackPrefix = "item"): string {
	const cleaned = raw.replace(/[^a-zA-Z0-9._-]+/g, "_").replace(/^_+|_+$/g, "");
	if (!cleaned || cleaned.includes("..")) {
		return `${fallbackPrefix}-${randomUUID().slice(0, 8)}`;
	}
	return cleaned.slice(0, 96);
}

function assertSafeId(id: string): void {
	if (!id || !SAFE_ID_RE.test(id) || id.includes("..")) {
		throw new Error(`Invalid resource id: "${id}"`);
	}
}

async function atomicWriteJson(filePath: string, data: unknown): Promise<void> {
	await mkdir(dirname(filePath), { recursive: true });
	const tmp = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
	try {
		await writeFile(tmp, `${JSON.stringify(data, null, 2)}\n`, "utf8");
		await rename(tmp, filePath);
	} catch (error) {
		await unlink(tmp).catch(() => {});
		throw error;
	}
}

async function readJsonFile<T>(filePath: string): Promise<T | null> {
	try {
		const raw = await readFile(filePath, "utf8");
		return JSON.parse(raw) as T;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") {
			return null;
		}
		throw error;
	}
}

const MAX_FS_CONCURRENCY = 32;

async function listJsonCollection<T>(dir: string): Promise<T[]> {
	try {
		const entries = (await readdir(dir)).filter((name) => name.endsWith(".json")).sort();
		if (entries.length === 0) return [];
		const parsedList = await mapWithConcurrency(entries, MAX_FS_CONCURRENCY, (name) =>
			readJsonFile<T>(join(dir, name)),
		);
		const results: T[] = [];
		for (const parsed of parsedList) {
			if (parsed !== null) results.push(parsed);
		}
		return results;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") {
			return [];
		}
		throw error;
	}
}

/**
 * File-backed Data Store persisting characters, presets, lorebooks, modules,
 * regex scripts, binary assets, settings, and append-only JSONL chats under `dataDir`.
 */
export class FileDataStore {
	readonly dataDir: string;
	readonly chatStore: JsonlChatStore;

	private readonly charactersDir: string;
	private readonly presetsDir: string;
	private readonly lorebooksDir: string;
	private readonly modulesDir: string;
	private readonly regexDir: string;
	private readonly tavernScriptsDir: string;
	private readonly triggersDir: string;
	private readonly assetsDir: string;
	private readonly variablesDir: string;
	private readonly settingsPath: string;
	private legacyAdoptPromise: Promise<void> | null = null;
	private legacyExtAdoptPromise: Promise<void> | null = null;

	constructor(dataDir = "./data") {
		this.dataDir = resolve(dataDir);
		this.charactersDir = join(this.dataDir, "characters");
		this.presetsDir = join(this.dataDir, "presets");
		this.lorebooksDir = join(this.dataDir, "lorebooks");
		this.modulesDir = join(this.dataDir, "modules");
		this.regexDir = join(this.dataDir, "regex");
		this.tavernScriptsDir = join(this.dataDir, "tavern-scripts");
		this.triggersDir = join(this.dataDir, "triggers");
		this.assetsDir = join(this.dataDir, "assets");
		this.variablesDir = join(this.dataDir, "variables");
		this.settingsPath = join(this.dataDir, "settings.json");
		this.chatStore = new JsonlChatStore({ directory: join(this.dataDir, "chats") });
	}

	async init(): Promise<void> {
		await Promise.all([
			mkdir(this.charactersDir, { recursive: true }),
			mkdir(this.presetsDir, { recursive: true }),
			mkdir(this.lorebooksDir, { recursive: true }),
			mkdir(this.modulesDir, { recursive: true }),
			mkdir(this.regexDir, { recursive: true }),
			mkdir(this.tavernScriptsDir, { recursive: true }),
			mkdir(this.triggersDir, { recursive: true }),
			mkdir(this.assetsDir, { recursive: true }),
			mkdir(this.variablesDir, { recursive: true }),
			mkdir(this.chatStore.directory, { recursive: true }),
		]);
		await Promise.all([this.adoptLegacyCharacterBooks(), this.adoptLegacyCharacterExtensions()]);
	}

	/**
	 * Idempotently adopts any legacy pre-PR stored character that has an embedded `characterBook`
	 * with either no explicit `extensions.world` key or a non-empty `extensions.world` whose target
	 * is not yet present in `lorebooks/`, writing it into `lorebooks/` (scope: "character",
	 * boundCharacterId: char.id) and linking `extensions.world = adopted.id`, keeping `characterBook`
	 * in sync. Characters with explicitly unbound `extensions.world` (`""` or `null`) are skipped.
	 */
	async adoptLegacyCharacterBooks(): Promise<void> {
		if (this.legacyAdoptPromise) {
			return this.legacyAdoptPromise;
		}
		const run = (async () => {
			const characters = await listJsonCollection<CharacterCard>(this.charactersDir);
			const potentialCandidates = characters.filter((char) => {
				if (!char.characterBook || typeof char.characterBook !== "object") return false;
				const ext =
					char.extensions && typeof char.extensions === "object" && !Array.isArray(char.extensions)
						? (char.extensions as Record<string, unknown>)
						: undefined;
				if (!ext || !Object.hasOwn(ext, "world") || ext.world === undefined) {
					return true;
				}
				return typeof ext.world === "string" && ext.world.trim().length > 0;
			});
			if (potentialCandidates.length === 0) return;

			const existingLorebooks = await listJsonCollection<Lorebook>(this.lorebooksDir);
			const candidates = potentialCandidates.filter((char) => {
				const ext =
					char.extensions && typeof char.extensions === "object" && !Array.isArray(char.extensions)
						? (char.extensions as Record<string, unknown>)
						: undefined;
				if (!ext || !Object.hasOwn(ext, "world") || ext.world === undefined) {
					return true;
				}
				const worldRef = typeof ext.world === "string" ? ext.world.trim() : "";
				if (!worldRef) return false;
				return !findLorebookByRef(worldRef, existingLorebooks);
			});
			if (candidates.length === 0) return;

			const usedIds = new Set<string>(existingLorebooks.map((b) => b.id));
			const byId = new Map<string, Lorebook>(existingLorebooks.map((b) => [b.id, b]));

			for (const char of candidates) {
				const embedded = char.characterBook;
				if (!embedded) continue;
				const ext =
					char.extensions && typeof char.extensions === "object" && !Array.isArray(char.extensions)
						? (char.extensions as Record<string, unknown>)
						: undefined;
				const extWorldRef = typeof ext?.world === "string" ? ext.world.trim() : "";

				// Check if a stored lorebook already exists for this character
				let adopted: Lorebook | undefined;
				if (embedded.id && byId.has(embedded.id)) {
					const matched = byId.get(embedded.id);
					if (matched && (!matched.boundCharacterId || matched.boundCharacterId === char.id)) {
						adopted = matched;
					}
				}
				if (!adopted && !extWorldRef) {
					adopted = existingLorebooks.find((b) => b.boundCharacterId === char.id);
				}

				if (!adopted) {
					const baseId = sanitizeId(embedded.id || `${char.id}-book`, "lore");
					let candidateId = baseId;
					let suffix = 2;
					while (usedIds.has(candidateId)) {
						candidateId = sanitizeId(`${baseId}-${suffix}`, "lore");
						suffix++;
					}
					usedIds.add(candidateId);
					adopted = {
						...embedded,
						id: candidateId,
						name: embedded.name?.trim() ? embedded.name : extWorldRef || `${char.name} Lorebook`,
						enabled: embedded.enabled ?? true,
						scope: "character",
						boundCharacterId: char.id,
						entries: Array.isArray(embedded.entries) ? embedded.entries : [],
					};
					await atomicWriteJson(join(this.lorebooksDir, `${adopted.id}.json`), adopted);
					existingLorebooks.push(adopted);
					byId.set(adopted.id, adopted);
				}

				const updatedChar: CharacterCard = {
					...char,
					characterBook: adopted,
					extensions: {
						...(ext ?? {}),
						world: adopted.id,
					},
				};
				await atomicWriteJson(join(this.charactersDir, `${char.id}.json`), updatedChar);
			}
		})();

		this.legacyAdoptPromise = run;
		try {
			await run;
		} finally {
			if (this.legacyAdoptPromise === run) {
				this.legacyAdoptPromise = null;
			}
		}
	}

	/**
	 * Idempotently backfills embedded `extensions.regex_scripts` / `extensions.risuai.customScripts`
	 * and `extensions.tavern_helper` scripts for already-imported characters on disk whose
	 * `regex/<charId>.json` or `tavern-scripts/<charId>.json` files have not been persisted yet.
	 */
	async adoptLegacyCharacterExtensions(targetCharacterId?: string): Promise<void> {
		if (!targetCharacterId && this.legacyExtAdoptPromise) {
			return this.legacyExtAdoptPromise;
		}
		const run = (async () => {
			const characters = targetCharacterId
				? (() => {
						assertSafeId(targetCharacterId);
						return readJsonFile<CharacterCard>(join(this.charactersDir, `${targetCharacterId}.json`)).then((c) =>
							c ? [c] : [],
						);
					})()
				: listJsonCollection<CharacterCard>(this.charactersDir);

			for (const char of await characters) {
				const ext =
					char.extensions && typeof char.extensions === "object" && !Array.isArray(char.extensions)
						? (char.extensions as Record<string, unknown>)
						: undefined;
				if (!ext) continue;

				// 1. Backfill embedded regex_scripts / risuai.customScripts if regex/<char.id>.json does not exist
				const existingRegex = await readJsonFile<RegexScript[]>(join(this.regexDir, `${char.id}.json`));
				if (existingRegex === null) {
					const rawRegex: unknown[] = [];
					const risuai =
						ext.risuai && typeof ext.risuai === "object" && !Array.isArray(ext.risuai)
							? (ext.risuai as Record<string, unknown>)
							: undefined;
					if (risuai && Array.isArray(risuai.customScripts)) {
						rawRegex.push(...risuai.customScripts);
					}
					if (Array.isArray(ext.regex_scripts)) {
						rawRegex.push(...ext.regex_scripts);
					}
					if (rawRegex.length > 0) {
						const normalized = normalizeRegexScripts(rawRegex).map((script) => ({
							...script,
							scope: `character:${char.id}` as const,
						}));
						if (normalized.length > 0) {
							await atomicWriteJson(join(this.regexDir, `${char.id}.json`), normalized);
						}
					}
				}

				// 2. Backfill embedded tavern_helper scripts if tavern-scripts/<char.id>.json does not exist
				const existingTavernScripts = await readJsonFile<TavernHelperScript[]>(
					join(this.tavernScriptsDir, `${char.id}.json`),
				);
				if (existingTavernScripts === null) {
					const extracted = extractTavernHelperFromExtensions(ext);
					if (extracted.scripts.length > 0) {
						const scoped = extracted.scripts.map((script) => ({
							...script,
							scope: `character:${char.id}` as const,
						}));
						await atomicWriteJson(join(this.tavernScriptsDir, `${char.id}.json`), scoped);
					}
				}
			}
		})();

		if (!targetCharacterId) {
			this.legacyExtAdoptPromise = run;
		}
		try {
			await run;
		} finally {
			if (!targetCharacterId && this.legacyExtAdoptPromise === run) {
				this.legacyExtAdoptPromise = null;
			}
		}
	}

	async allocateUniqueLorebookId(preferredId: string): Promise<string> {
		const base = sanitizeId(preferredId, "lore");
		let candidate = base;
		let suffix = 2;
		while (await this.getLorebook(candidate)) {
			candidate = sanitizeId(`${base}-${suffix}`, "lore");
			suffix++;
		}
		return candidate;
	}

	// ---- Settings ----

	async getSettings(): Promise<ServerSettings> {
		const saved = await readJsonFile<Partial<ServerSettings>>(this.settingsPath);
		const provider: string =
			typeof saved?.provider === "string" && saved.provider.trim().length > 0
				? saved.provider.trim()
				: DEFAULT_SETTINGS.provider;
		const explicitProviderOverride =
			typeof saved?.explicitProviderOverride === "boolean"
				? saved.explicitProviderOverride
				: Boolean(saved && typeof saved.provider === "string" && saved.provider.trim().length > 0);
		const baseURL = typeof saved?.baseURL === "string" && saved.baseURL.trim() ? saved.baseURL.trim() : undefined;
		const apiKeys: Record<string, string> = {};
		if (saved?.apiKeys && typeof saved.apiKeys === "object") {
			for (const [scope, key] of Object.entries(saved.apiKeys)) {
				if (typeof key === "string" && key.trim().length > 0) {
					apiKeys[scope] = key.trim();
				}
			}
		}
		// Migrate legacy single `apiKey` strictly into the saved provider/endpoint scope it belonged to
		if (typeof saved?.apiKey === "string" && saved.apiKey.trim().length > 0 && provider !== "faux") {
			const legacyScope = buildCredentialScopeKey(provider, baseURL);
			if (!apiKeys[legacyScope]) {
				apiKeys[legacyScope] = saved.apiKey.trim();
			}
		}
		return {
			provider,
			model: typeof saved?.model === "string" && saved.model.trim() ? saved.model.trim() : DEFAULT_SETTINGS.model,
			...(explicitProviderOverride ? { explicitProviderOverride: true } : {}),
			...(baseURL ? { baseURL } : {}),
			apiKeys,
			geminiExplicitCache:
				typeof saved?.geminiExplicitCache === "boolean"
					? saved.geminiExplicitCache
					: DEFAULT_SETTINGS.geminiExplicitCache,
			backgroundSettlement:
				typeof saved?.backgroundSettlement === "boolean"
					? saved.backgroundSettlement
					: DEFAULT_SETTINGS.backgroundSettlement,
			userName: typeof saved?.userName === "string" && saved.userName.trim() ? saved.userName.trim() : "User",
			userPersona: typeof saved?.userPersona === "string" ? saved.userPersona : "",
			...(typeof saved?.temperature === "number" && Number.isFinite(saved.temperature)
				? { temperature: saved.temperature }
				: {}),
			...(typeof saved?.topP === "number" && Number.isFinite(saved.topP) ? { topP: saved.topP } : {}),
			...(typeof saved?.maxTokens === "number" && Number.isFinite(saved.maxTokens)
				? { maxTokens: saved.maxTokens }
				: {}),
			activePresetId: typeof saved?.activePresetId === "string" ? saved.activePresetId : "",
			...(saved?.language === "en" || saved?.language === "zh-CN" ? { language: saved.language } : {}),
		};
	}

	async saveSettings(
		patch: Partial<ServerSettings> & { clearApiKey?: boolean; clearKeyOnly?: boolean },
		piConfig?: PiLocalConfigSnapshot,
	): Promise<ServerSettings> {
		const current = await this.getSettings();
		const { clearApiKey, clearKeyOnly, apiKey, apiKeys: patchApiKeys, ...rest } = patch;
		const keyTargetProvider: string =
			typeof rest.provider === "string" && rest.provider.trim().length > 0 ? rest.provider.trim() : current.provider;

		// When clearing a saved API key for a specific (possibly non-active) provider without changing
		// the active model/settings, preserve the active provider/model/baseURL pairing.
		const preserveActiveProvider =
			Boolean(clearApiKey) &&
			(clearKeyOnly === true ||
				(rest.model === undefined &&
					rest.geminiExplicitCache === undefined &&
					rest.provider !== undefined &&
					rest.provider !== current.provider));

		const targetProvider: string = preserveActiveProvider ? current.provider : keyTargetProvider;
		const piProviderForKey = findPiProviderConfig(piConfig, keyTargetProvider);

		const keyTargetBaseURL =
			rest.baseURL !== undefined
				? rest.baseURL.trim() || undefined
				: keyTargetProvider === current.provider
					? current.baseURL
					: piProviderForKey?.baseUrl;

		let nextBaseURL: string | undefined;
		if (preserveActiveProvider) {
			nextBaseURL = current.baseURL;
		} else if (rest.baseURL !== undefined) {
			nextBaseURL = rest.baseURL.trim() || undefined;
		} else if (targetProvider === current.provider) {
			nextBaseURL = current.baseURL;
		} else {
			nextBaseURL = findPiProviderConfig(piConfig, targetProvider)?.baseUrl;
		}

		const nextApiKeys: Record<string, string> = { ...(current.apiKeys ?? {}) };
		if (patchApiKeys && typeof patchApiKeys === "object") {
			for (const [scope, key] of Object.entries(patchApiKeys)) {
				if (typeof key === "string" && key.trim().length > 0) {
					nextApiKeys[scope] = key.trim();
				} else {
					delete nextApiKeys[scope];
				}
			}
		}

		const scopeKey = buildCredentialScopeKey(keyTargetProvider, keyTargetBaseURL, piProviderForKey);
		if (clearApiKey) {
			delete nextApiKeys[scopeKey];
		} else if (typeof apiKey === "string" && apiKey.trim().length > 0 && keyTargetProvider !== "faux") {
			nextApiKeys[scopeKey] = apiKey.trim();
		}

		const explicitOverrideUpdated =
			!preserveActiveProvider &&
			(rest.provider !== undefined ||
				rest.model !== undefined ||
				rest.baseURL !== undefined ||
				rest.explicitProviderOverride !== undefined);
		const nextExplicitOverride =
			typeof rest.explicitProviderOverride === "boolean"
				? rest.explicitProviderOverride
				: explicitOverrideUpdated
					? true
					: Boolean(current.explicitProviderOverride);

		const resolveOptionalNumber = (
			incoming: unknown,
			existing: number | undefined,
			min: number,
			max: number,
		): number | undefined => {
			if (incoming === null || incoming === "") return undefined;
			if (typeof incoming === "number" && Number.isFinite(incoming)) {
				return Math.min(max, Math.max(min, incoming));
			}
			return existing;
		};

		const nextTemperature = resolveOptionalNumber(
			(rest as Record<string, unknown>).temperature,
			current.temperature,
			0,
			2,
		);
		const nextTopP = resolveOptionalNumber((rest as Record<string, unknown>).topP, current.topP, 0, 1);
		const nextMaxTokens = resolveOptionalNumber(
			(rest as Record<string, unknown>).maxTokens,
			current.maxTokens,
			1,
			131072,
		);

		const next: ServerSettings = {
			provider: targetProvider,
			model: typeof rest.model === "string" && rest.model.trim() ? rest.model.trim() : current.model,
			explicitProviderOverride: Boolean(nextExplicitOverride),
			...(nextBaseURL ? { baseURL: nextBaseURL } : {}),
			apiKeys: nextApiKeys,
			geminiExplicitCache:
				typeof rest.geminiExplicitCache === "boolean" ? rest.geminiExplicitCache : current.geminiExplicitCache,
			backgroundSettlement:
				typeof rest.backgroundSettlement === "boolean" ? rest.backgroundSettlement : current.backgroundSettlement,
			userName: typeof rest.userName === "string" ? rest.userName.trim() || "User" : (current.userName ?? "User"),
			userPersona: typeof rest.userPersona === "string" ? rest.userPersona : (current.userPersona ?? ""),
			...(nextTemperature !== undefined ? { temperature: nextTemperature } : {}),
			...(nextTopP !== undefined ? { topP: nextTopP } : {}),
			...(nextMaxTokens !== undefined ? { maxTokens: Math.floor(nextMaxTokens) } : {}),
			activePresetId: typeof rest.activePresetId === "string" ? rest.activePresetId : (current.activePresetId ?? ""),
			...(rest.language === "en" || rest.language === "zh-CN"
				? { language: rest.language }
				: rest.language === "" || rest.language === null
					? {}
					: current.language === "en" || current.language === "zh-CN"
						? { language: current.language }
						: {}),
		};
		await atomicWriteJson(this.settingsPath, next);
		return next;
	}

	// ---- Characters ----

	async listCharacters(): Promise<CharacterCard[]> {
		await Promise.all([this.adoptLegacyCharacterBooks(), this.adoptLegacyCharacterExtensions()]);
		return listJsonCollection<CharacterCard>(this.charactersDir);
	}

	async getCharacter(id: string): Promise<CharacterCard | null> {
		assertSafeId(id);
		const char = await readJsonFile<CharacterCard>(join(this.charactersDir, `${id}.json`));
		if (char) {
			await this.adoptLegacyCharacterExtensions(id);
		}
		if (char?.characterBook && typeof char.characterBook === "object") {
			const ext =
				char.extensions && typeof char.extensions === "object" && !Array.isArray(char.extensions)
					? (char.extensions as Record<string, unknown>)
					: undefined;
			const hasNoWorldKey = !ext || !Object.hasOwn(ext, "world") || ext.world === undefined;
			const worldRef = typeof ext?.world === "string" ? ext.world.trim() : "";
			let needsAdopt = hasNoWorldKey;
			if (!needsAdopt && worldRef) {
				const directMatch =
					SAFE_ID_RE.test(worldRef) && !worldRef.includes("..")
						? await readJsonFile<Lorebook>(join(this.lorebooksDir, `${worldRef}.json`))
						: null;
				if (!directMatch || directMatch.id !== worldRef) {
					const existingLorebooks = await listJsonCollection<Lorebook>(this.lorebooksDir);
					needsAdopt = !findLorebookByRef(worldRef, existingLorebooks);
				}
			}
			if (needsAdopt) {
				await this.adoptLegacyCharacterBooks();
				return readJsonFile<CharacterCard>(join(this.charactersDir, `${id}.json`));
			}
		}
		return char;
	}

	async saveCharacter(card: CharacterCard): Promise<CharacterCard> {
		const id = sanitizeId(card.id || card.name || "character", "char");
		const normalized: CharacterCard = { ...card, id };
		await atomicWriteJson(join(this.charactersDir, `${id}.json`), normalized);
		return normalized;
	}

	async updateCharacter(
		id: string,
		patch: Partial<
			Pick<
				CharacterCard,
				| "name"
				| "nickname"
				| "description"
				| "personality"
				| "scenario"
				| "firstMes"
				| "mesExample"
				| "creatorNotes"
				| "systemPrompt"
				| "postHistoryInstructions"
				| "alternateGreetings"
				| "tags"
				| "extensions"
				| "characterBook"
			>
		>,
	): Promise<CharacterCard | null> {
		assertSafeId(id);
		const existing = await this.getCharacter(id);
		if (!existing) return null;
		const updated: CharacterCard = {
			...existing,
			...patch,
			id: existing.id,
			modificationDate: Math.floor(Date.now() / 1000),
		};
		await atomicWriteJson(join(this.charactersDir, `${id}.json`), updated);
		return updated;
	}

	async deleteCharacter(id: string): Promise<boolean> {
		assertSafeId(id);
		let deleted = false;
		try {
			await unlink(join(this.charactersDir, `${id}.json`));
			deleted = true;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		}
		if (deleted) {
			await Promise.all([
				this.deleteRegexScripts(id),
				this.deleteTavernScripts(id),
				this.deleteTriggerScripts(id),
				this.deleteScopedVariables("character", id),
				this.deleteAssets(id),
				this.pruneModuleReferences("characterIds", id),
			]);
		}
		return deleted;
	}

	private async pruneModuleReferences(field: "characterIds" | "chatIds", targetId: string): Promise<void> {
		const modules = await this.listModules();
		const updates: Promise<StoredModule>[] = [];
		for (const mod of modules) {
			const ids = mod[field];
			if (!Array.isArray(ids) || !ids.includes(targetId)) continue;
			const filtered = ids.filter((entry) => entry !== targetId);
			updates.push(
				this.saveModule({
					...mod,
					[field]: filtered,
				}),
			);
		}
		if (updates.length > 0) {
			await Promise.all(updates);
		}
	}

	// ---- Presets ----

	async listPresets(): Promise<Preset[]> {
		return listJsonCollection<Preset>(this.presetsDir);
	}

	async getPreset(id: string): Promise<Preset | null> {
		assertSafeId(id);
		return readJsonFile<Preset>(join(this.presetsDir, `${id}.json`));
	}

	async savePreset(preset: Preset): Promise<Preset> {
		const id = sanitizeId(preset.id || preset.name || "preset", "preset");
		if ((typeof preset.id === "string" && isReservedBuiltInPresetId(preset.id)) || isReservedBuiltInPresetId(id)) {
			throw new Error(`Preset ID "${preset.id || id}" is reserved for built-in presets`);
		}
		const normalized: Preset = { ...preset, id };
		await atomicWriteJson(join(this.presetsDir, `${id}.json`), normalized);
		return normalized;
	}

	async deletePreset(id: string): Promise<boolean> {
		assertSafeId(id);
		try {
			await unlink(join(this.presetsDir, `${id}.json`));
			await this.deleteScopedVariables("preset", id);
			return true;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
			throw error;
		}
	}

	// ---- Lorebooks ----

	async listLorebooks(): Promise<Lorebook[]> {
		await this.adoptLegacyCharacterBooks();
		return listJsonCollection<Lorebook>(this.lorebooksDir);
	}

	async getLorebook(id: string): Promise<Lorebook | null> {
		assertSafeId(id);
		return readJsonFile<Lorebook>(join(this.lorebooksDir, `${id}.json`));
	}

	async saveLorebook(lorebook: Lorebook): Promise<Lorebook> {
		const id = sanitizeId(lorebook.id || lorebook.name || "lorebook", "lore");
		const normalized: Lorebook = {
			...lorebook,
			id,
			enabled: lorebook.enabled ?? true,
			scope: lorebook.scope ?? "global",
		};
		await atomicWriteJson(join(this.lorebooksDir, `${id}.json`), normalized);
		return normalized;
	}

	async updateLorebook(
		id: string,
		patch: Partial<Pick<Lorebook, "enabled" | "name" | "description" | "entries" | "scope" | "boundCharacterId">>,
	): Promise<Lorebook | null> {
		assertSafeId(id);
		const existing = await this.getLorebook(id);
		if (!existing) return null;
		const updated: Lorebook = {
			...existing,
			...patch,
			id: existing.id,
		};
		if (Object.hasOwn(patch, "boundCharacterId") && patch.boundCharacterId === undefined) {
			delete updated.boundCharacterId;
		}
		await atomicWriteJson(join(this.lorebooksDir, `${id}.json`), updated);
		return updated;
	}

	async deleteLorebook(id: string): Promise<boolean> {
		assertSafeId(id);
		const existing = await this.getLorebook(id);
		try {
			await unlink(join(this.lorebooksDir, `${id}.json`));
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
			throw error;
		}
		await this.pruneLorebookReferences(id, existing?.name);
		return true;
	}

	private async pruneLorebookReferences(lorebookId: string, lorebookName?: string): Promise<void> {
		const targetId = lorebookId.trim();
		const targetNameLower = typeof lorebookName === "string" ? lorebookName.trim().toLowerCase() : "";
		const matchesRef = (rawRef: unknown): boolean => {
			const str =
				typeof rawRef === "string"
					? rawRef.trim()
					: rawRef &&
							typeof rawRef === "object" &&
							!Array.isArray(rawRef) &&
							typeof (rawRef as Record<string, unknown>).name === "string"
						? ((rawRef as Record<string, unknown>).name as string).trim()
						: "";
			if (!str) return false;
			if (str === targetId) return true;
			if (targetNameLower && str.toLowerCase() === targetNameLower) return true;
			return false;
		};

		const auxKeys = ["extraWorldbooks", "extra_worldbooks", "charLore", "worldbooks"] as const;
		const characters = await listJsonCollection<CharacterCard>(this.charactersDir);
		const updates: Promise<void>[] = [];

		for (const char of characters) {
			const ext: Record<string, unknown> =
				char.extensions && typeof char.extensions === "object" && !Array.isArray(char.extensions)
					? { ...char.extensions }
					: {};
			let changed = false;
			let clearCharBook = false;

			const matchesCharBook = char.characterBook?.id === targetId;
			const matchesWorld = typeof ext.world === "string" && matchesRef(ext.world);
			if (matchesCharBook || matchesWorld) {
				if (char.characterBook !== undefined) {
					clearCharBook = true;
					changed = true;
				}
				if (ext.world !== "") {
					ext.world = "";
					changed = true;
				}
			}

			for (const key of auxKeys) {
				const arr = ext[key];
				if (!Array.isArray(arr)) continue;
				const filtered = arr.filter((item) => !matchesRef(item));
				if (filtered.length !== arr.length) {
					ext[key] = filtered;
					changed = true;
				}
			}

			if (changed) {
				const updated: CharacterCard = {
					...char,
					extensions: ext,
					modificationDate: Math.floor(Date.now() / 1000),
				};
				if (clearCharBook) {
					delete updated.characterBook;
				}
				updates.push(atomicWriteJson(join(this.charactersDir, `${char.id}.json`), updated));
			}
		}

		if (updates.length > 0) {
			await Promise.all(updates);
		}
	}

	// ---- Modules ----

	async listModules(): Promise<StoredModule[]> {
		const modules = await listJsonCollection<StoredModule>(this.modulesDir);
		return modules.map((mod) => ({ ...mod, enabled: mod.enabled !== false, scope: mod.scope ?? "global" }));
	}

	async getModule(id: string): Promise<StoredModule | null> {
		assertSafeId(id);
		const mod = await readJsonFile<StoredModule>(join(this.modulesDir, `${id}.json`));
		return mod ? { ...mod, enabled: mod.enabled !== false, scope: mod.scope ?? "global" } : null;
	}

	async saveModule(mod: StoredModule): Promise<StoredModule> {
		const id = sanitizeId(mod.id || mod.name || "module", "mod");
		const normalized: StoredModule = {
			...mod,
			id,
			enabled: mod.enabled ?? true,
			scope: mod.scope ?? "global",
		};
		await atomicWriteJson(join(this.modulesDir, `${id}.json`), normalized);
		return normalized;
	}

	async updateModule(
		id: string,
		patch: Partial<Pick<StoredModule, "enabled" | "name" | "description" | "scope" | "characterIds" | "chatIds">>,
	): Promise<StoredModule | null> {
		assertSafeId(id);
		const existing = await this.getModule(id);
		if (!existing) return null;
		const updated: StoredModule = {
			...existing,
			...patch,
			id: existing.id,
		};
		await atomicWriteJson(join(this.modulesDir, `${id}.json`), updated);
		return updated;
	}

	async deleteModule(id: string): Promise<boolean> {
		assertSafeId(id);
		const existing = await this.getModule(id);
		if (!existing) return false;
		try {
			await unlink(join(this.modulesDir, `${id}.json`));
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		}
		await this.deleteRegexScripts(id);
		await this.deleteTriggerScripts(id);
		await this.deleteAssets(id);
		if (existing.lorebookId) {
			await this.deleteLorebook(existing.lorebookId).catch(() => {});
		}
		return true;
	}

	// ---- Regex Scripts ----

	private async resolveRegexOwnerScope(
		ownerId: string,
		characterIds?: ReadonlySet<string>,
		moduleIds?: ReadonlySet<string>,
	): Promise<"global" | `module:${string}` | `character:${string}`> {
		if (ownerId === "global") return "global";
		if (characterIds?.has(ownerId)) return `character:${ownerId}`;
		if (moduleIds?.has(ownerId)) return `module:${ownerId}`;
		const [char, mod] = await Promise.all([this.getCharacter(ownerId), this.getModule(ownerId)]);
		if (char) return `character:${ownerId}`;
		if (mod) return `module:${ownerId}`;
		return "global";
	}

	/**
	 * Lists regex scripts applicable to a specific character:
	 * global regex scripts + enabled module regex scripts + the active character's own regex scripts.
	 * Strictly excludes regex scripts owned by other characters or disabled modules.
	 * Each returned script is tagged with its owning `scope` (`global`, `module:<id>`, or `character:<id>`).
	 */
	async listRegexScriptsForCharacter(
		characterId: string,
		disabledModuleIds?: ReadonlySet<string>,
	): Promise<RegexScript[]> {
		assertSafeId(characterId);
		await this.adoptLegacyCharacterExtensions(characterId);
		const excludeOwnerIds = new Set<string>(disabledModuleIds ?? []);
		const characterIds = new Set<string>([characterId]);
		try {
			const charFiles = await readdir(this.charactersDir);
			for (const name of charFiles) {
				if (!name.endsWith(".json")) continue;
				const otherId = name.slice(0, -".json".length);
				characterIds.add(otherId);
				if (otherId !== characterId) {
					excludeOwnerIds.add(otherId);
				}
			}
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		}
		const moduleIds = new Set<string>();
		try {
			const modFiles = await readdir(this.modulesDir);
			for (const name of modFiles) {
				if (name.endsWith(".json")) {
					moduleIds.add(name.slice(0, -".json".length));
				}
			}
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		}
		return this.listRegexScripts(undefined, excludeOwnerIds, { characterIds, moduleIds });
	}

	async listRegexScripts(
		ownerId?: string,
		excludeOwnerIds?: ReadonlySet<string>,
		knownOwners?: { characterIds?: ReadonlySet<string>; moduleIds?: ReadonlySet<string> },
	): Promise<RegexScript[]> {
		if (ownerId) {
			assertSafeId(ownerId);
			if (excludeOwnerIds?.has(ownerId)) return [];
			const saved = await readJsonFile<RegexScript[]>(join(this.regexDir, `${ownerId}.json`));
			if (!saved) return [];
			const scope = await this.resolveRegexOwnerScope(ownerId, knownOwners?.characterIds, knownOwners?.moduleIds);
			return saved.map((script) => ({ ...script, scope }));
		}
		try {
			const entries = (await readdir(this.regexDir))
				.filter((name) => name.endsWith(".json") && !excludeOwnerIds?.has(name.slice(0, -".json".length)))
				.sort();
			if (entries.length === 0) return [];
			const lists = await mapWithConcurrency(entries, MAX_FS_CONCURRENCY, async (name) => {
				const fileOwnerId = name.slice(0, -".json".length);
				const parsed = await readJsonFile<RegexScript[]>(join(this.regexDir, name));
				if (!parsed) return { priority: 99, fileOwnerId, scripts: [] as RegexScript[] };
				const scope = await this.resolveRegexOwnerScope(fileOwnerId, knownOwners?.characterIds, knownOwners?.moduleIds);
				// Upstream SillyTavern `SCRIPT_TYPES` order (`engine.js:11-16`): GLOBAL -> PRESET -> SCOPED (character)
				const priority = scope === "global" ? 0 : scope.startsWith("preset:") ? 1 : scope.startsWith("module:") ? 2 : 3;
				return {
					priority,
					fileOwnerId,
					scripts: parsed.map((script) => ({ ...script, scope })),
				};
			});
			lists.sort((a, b) => a.priority - b.priority || a.fileOwnerId.localeCompare(b.fileOwnerId));
			const results: RegexScript[] = [];
			for (const entry of lists) {
				results.push(...entry.scripts);
			}
			return results;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
			throw error;
		}
	}

	async saveRegexScripts(ownerId: string, scripts: RegexScript[]): Promise<void> {
		const safeOwner = sanitizeId(ownerId, "regex");
		await atomicWriteJson(join(this.regexDir, `${safeOwner}.json`), scripts);
	}

	async deleteRegexScripts(ownerId: string): Promise<boolean> {
		assertSafeId(ownerId);
		try {
			await unlink(join(this.regexDir, `${ownerId}.json`));
			return true;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
			throw error;
		}
	}

	// ---- Tavern Helper Scripts ----

	async listTavernScriptsForCharacter(characterId: string): Promise<TavernHelperScript[]> {
		assertSafeId(characterId);
		await this.adoptLegacyCharacterExtensions(characterId);
		const [globalScripts, charScripts] = await Promise.all([
			this.listTavernScripts("global"),
			this.listTavernScripts(characterId),
		]);
		return [...globalScripts, ...charScripts];
	}

	async listTavernScripts(ownerId?: string): Promise<TavernHelperScript[]> {
		if (ownerId) {
			assertSafeId(ownerId);
			const saved = await readJsonFile<TavernHelperScript[]>(join(this.tavernScriptsDir, `${ownerId}.json`));
			if (!saved) return [];
			const scope = ownerId === "global" ? ("global" as const) : (`character:${ownerId}` as const);
			return saved.map((script) => ({ ...script, scope }));
		}
		try {
			const entries = (await readdir(this.tavernScriptsDir)).filter((name) => name.endsWith(".json")).sort();
			if (entries.length === 0) return [];
			const lists = await mapWithConcurrency(entries, MAX_FS_CONCURRENCY, async (name) => {
				const fileOwnerId = name.slice(0, -".json".length);
				const parsed = await readJsonFile<TavernHelperScript[]>(join(this.tavernScriptsDir, name));
				if (!parsed) return [];
				const scope = fileOwnerId === "global" ? ("global" as const) : (`character:${fileOwnerId}` as const);
				return parsed.map((script) => ({ ...script, scope }));
			});
			return lists.flat();
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
			throw error;
		}
	}

	async saveTavernScripts(ownerId: string, scripts: TavernHelperScript[]): Promise<void> {
		const safeOwner = sanitizeId(ownerId, "tavern");
		const scope = safeOwner === "global" ? ("global" as const) : (`character:${safeOwner}` as const);
		const tagged = scripts.map((script) => ({ ...script, scope }));
		await atomicWriteJson(join(this.tavernScriptsDir, `${safeOwner}.json`), tagged);
	}

	async deleteTavernScripts(ownerId: string): Promise<boolean> {
		assertSafeId(ownerId);
		try {
			await unlink(join(this.tavernScriptsDir, `${ownerId}.json`));
			return true;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
			throw error;
		}
	}

	// ---- Trigger Scripts ----

	async listTriggerScripts(ownerId?: string): Promise<TriggerScript[]> {
		if (ownerId) {
			assertSafeId(ownerId);
			const saved = await readJsonFile<TriggerScript[]>(join(this.triggersDir, `${ownerId}.json`));
			return saved ?? [];
		}
		const allLists = await listJsonCollection<TriggerScript[]>(this.triggersDir);
		return allLists.flat();
	}

	async saveTriggerScripts(ownerId: string, scripts: TriggerScript[]): Promise<void> {
		const safeOwner = sanitizeId(ownerId, "trigger");
		await atomicWriteJson(join(this.triggersDir, `${safeOwner}.json`), scripts);
	}

	async deleteTriggerScripts(ownerId: string): Promise<boolean> {
		assertSafeId(ownerId);
		try {
			await unlink(join(this.triggersDir, `${ownerId}.json`));
			return true;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
			throw error;
		}
	}

	// ---- Binary Assets (.charx / .risum / avatar) ----

	private resolveAssetPath(ownerId: string, assetPath: string): string {
		assertSafeId(ownerId);
		const ownerRoot = resolve(this.assetsDir, ownerId);
		const normalizedAsset = normalize(assetPath).replace(/^(\.\.(\/|\\|$))+/, "");
		const fullPath = resolve(ownerRoot, normalizedAsset);
		const rel = relative(ownerRoot, fullPath);
		if (rel.startsWith("..") || isAbsolute(rel)) {
			throw new Error(`Invalid asset path: "${assetPath}"`);
		}
		return fullPath;
	}

	async saveAsset(ownerId: string, assetPath: string, bytes: Uint8Array): Promise<void> {
		const safeOwner = sanitizeId(ownerId, "asset");
		const target = this.resolveAssetPath(safeOwner, assetPath);
		await mkdir(dirname(target), { recursive: true });
		await writeFile(target, bytes);
	}

	async readAsset(ownerId: string, assetPath: string): Promise<Uint8Array | null> {
		const target = this.resolveAssetPath(ownerId, assetPath);
		try {
			const buf = await readFile(target);
			return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
			throw error;
		}
	}

	async listAssets(ownerId: string): Promise<string[]> {
		assertSafeId(ownerId);
		const ownerRoot = resolve(this.assetsDir, ownerId);
		const results: string[] = [];
		const walk = async (dir: string, prefix: string): Promise<void> => {
			try {
				const entries = await readdir(dir, { withFileTypes: true });
				for (const entry of entries) {
					const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
					if (entry.isDirectory()) {
						await walk(join(dir, entry.name), rel);
					} else if (entry.isFile()) {
						results.push(rel);
					}
				}
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
				throw error;
			}
		};
		await walk(ownerRoot, "");
		return results.sort();
	}

	async deleteAssets(ownerId: string): Promise<void> {
		assertSafeId(ownerId);
		const assetsRoot = resolve(this.assetsDir);
		const ownerRoot = resolve(assetsRoot, ownerId);
		const rel = relative(assetsRoot, ownerRoot);
		if (!rel || rel.startsWith("..") || isAbsolute(rel)) {
			throw new Error(`Invalid asset owner id: "${ownerId}"`);
		}
		await rm(ownerRoot, { recursive: true, force: true });
	}

	// ---- Scoped Variables (global / character / preset) ----

	async getGlobalVariables(): Promise<VariableMap> {
		const saved = await readJsonFile<VariableMap>(join(this.variablesDir, "global.json"));
		return saved ?? {};
	}

	async saveGlobalVariables(variables: VariableMap): Promise<void> {
		await atomicWriteJson(join(this.variablesDir, "global.json"), variables);
	}

	async getScopedVariables(scope: "character" | "preset", ownerId: string): Promise<VariableMap> {
		assertSafeId(ownerId);
		const saved = await readJsonFile<VariableMap>(join(this.variablesDir, `${scope}-${ownerId}.json`));
		return saved ?? {};
	}

	async saveScopedVariables(scope: "character" | "preset", ownerId: string, variables: VariableMap): Promise<void> {
		const safeOwner = sanitizeId(ownerId, scope);
		await atomicWriteJson(join(this.variablesDir, `${scope}-${safeOwner}.json`), variables);
	}

	async deleteScopedVariables(scope: "character" | "preset", ownerId: string): Promise<boolean> {
		assertSafeId(ownerId);
		try {
			await unlink(join(this.variablesDir, `${scope}-${ownerId}.json`));
			return true;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
			throw error;
		}
	}

	// ---- Chats (via JsonlChatStore) ----

	async listChats(): Promise<ChatSessionSummary[]> {
		return this.chatStore.listSessionSummaries();
	}

	async getChat(id: string): Promise<ChatSession | null> {
		try {
			return await this.chatStore.loadSession(id);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
			throw error;
		}
	}

	async deleteChat(id: string): Promise<void> {
		await this.chatStore.deleteSession(id);
		await this.pruneModuleReferences("chatIds", id);
	}
}
