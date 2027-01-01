import { wrapBackgroundHtmlWithCsp } from "./background-csp.js";
import {
	getLocale,
	getStoredLocale,
	getUrlLocaleOverride,
	initLocale,
	type Locale,
	onLocaleChange,
	resolveInitialLocale,
	setLocale,
	type TranslationKey,
	t,
} from "./i18n.js";
import { isImeComposing } from "./ime.js";
import { escapeHtml, renderRichMarkdown, renderStreamingMarkdown } from "./markdown.js";
import { ModalFocusManager } from "./modal.js";
import { SlashAutocompleteController } from "./slash-commands.js";
import { VirtualMessageList } from "./virtual-list.js";

interface CharacterSummary {
	id: string;
	name: string;
	spec?: string;
	description?: string;
	personality?: string;
	scenario?: string;
	systemPrompt?: string;
	postHistoryInstructions?: string;
	firstMes?: string;
	alternateGreetings?: string[];
	creatorNotes?: string;
	tags?: string[];
	extensions?: Record<string, unknown>;
	characterBook?: LorebookSummary;
	avatarUrl?: string;
	assetPaths?: string[];
}

interface PresetSummary {
	id: string;
	name: string;
	builtIn?: boolean;
	description?: string;
}

interface BuiltInExtensionSummary {
	id: string;
	name: string;
	displayName: string;
	displayNameZh: string;
	version: string;
	type: "system";
	enabled: boolean;
	builtIn: boolean;
	description: string;
	descriptionZh: string;
	aliases: string[];
}

interface LorebookEntryData {
	uid: string;
	keys: string[];
	secondaryKeys?: string[];
	comment?: string;
	content: string;
	constant: boolean;
	selective?: boolean;
	selectiveLogic?: "AND_ANY" | "AND_ALL" | "NOT_ALL" | "NOT_ANY";
	insertionOrder: number;
	enabled: boolean;
	position?: "before_char" | "after_char" | "before_an" | "after_an" | "at_depth";
	depth?: number;
	role?: "system" | "user" | "assistant";
	probability?: number;
	caseSensitive?: boolean;
	matchWholeWords?: boolean;
	useRegex?: boolean;
	extensions?: Record<string, unknown>;
}

interface LorebookSummary {
	id: string;
	name: string;
	description?: string;
	enabled?: boolean;
	scope?: "global" | "character";
	boundCharacterId?: string;
	entryCount?: number;
	entries?: LorebookEntryData[];
}

interface ModuleSummary {
	id: string;
	name: string;
	description?: string;
	enabled?: boolean;
	scope?: "global" | "character" | "chat";
	characterIds?: string[];
	chatIds?: string[];
	lorebookId?: string;
	regexCount?: number;
	triggerCount?: number;
}

interface ChatSummary {
	id: string;
	characterId: string;
	presetId?: string;
	title?: string;
	updatedAt: number;
	messageCount?: number;
}

interface IframeBlockPayload {
	id: string;
	source: string;
	html: string;
	wrappedHtml: string;
	iframeOptions?: string;
}

interface RenderedMessage {
	id: string;
	role: "system" | "user" | "assistant";
	name?: string;
	content: string;
	displayContent?: string;
	reasoning?: string;
	swipes: Array<{ id: string; content: string; reasoning?: string }>;
	swipeId: number;
	iframeBlocks?: IframeBlockPayload[];
}

interface RenderedTavernScriptPayload {
	id: string;
	name: string;
	scope: string;
	enabled: boolean;
	isEsModule: boolean;
	contentHash?: string;
	wrappedHtml: string;
}

interface TavernScriptSummary {
	id: string;
	name: string;
	scope: string;
	enabled: boolean;
	content?: string;
	info?: string;
	characterId?: string;
	isEsModule?: boolean;
}

interface RegexScriptSummary {
	id: string;
	scriptName: string;
	findRegex: string;
	replaceString: string;
	disabled: boolean;
	scope: string;
	placement: string[];
	markdownOnly?: boolean;
	promptOnly?: boolean;
	runOnEdit?: boolean;
}

interface TavernScriptRuntimeStatus {
	status: "loading" | "loaded" | "error";
	error?: string;
	isEsModule?: boolean;
	hasUi?: boolean;
}

interface ChatDetail {
	id: string;
	characterId: string;
	presetId?: string;
	title?: string;
	guide?: string;
	suggestedOptions?: string[];
	messages: RenderedMessage[];
	backgroundHtml?: string;
	tavernScripts?: RenderedTavernScriptPayload[];
}

interface CacheMetaPayload {
	provider: string;
	model: string;
	tier0Tokens: number;
	tier1Tokens: number;
	tier2Tokens: number;
	totalEstimatedTokens: number;
	maxContextTokens?: number;
	prefixHash: string;
	stablePrefixHash: string;
	tier0Preserved?: boolean;
	tier1PrefixPreserved?: boolean;
	expectedPrefixHitRatio?: number;
	warnings: string[];
}

interface UsagePayload {
	inputTokens: number;
	outputTokens: number;
	cacheReadTokens: number;
	cacheWriteTokens: number;
	totalTokens: number;
	reasoningTokens?: number;
	cacheHitRate: number;
}

type ProviderKind = string;
type KeySource = "settings" | "pi-local" | "env" | "none";
type SidebarTab = "chats" | "characters" | "assets";

interface PiLocalModelPayload {
	id: string;
	name: string;
	api: string;
	promptCacheTtlSeconds?: number;
}

interface PiLocalProviderPayload {
	id: string;
	label: string;
	api: string;
	baseUrl?: string;
	models: PiLocalModelPayload[];
	authType?: "api_key" | "oauth";
	oauthStatus?: "active" | "refreshable" | "expired";
	oauthExpiresAt?: number;
	source: "pi-local" | "env" | "none";
	configured: boolean;
	fromPiLocal: boolean;
	maskedKey?: string;
}

interface PiLocalConfigPayload {
	agentDir: string;
	detected: boolean;
	defaultProvider?: string;
	defaultModel?: string;
	providers: PiLocalProviderPayload[];
	warnings: string[];
	loadedAt: number;
}

interface ProviderSettings {
	provider: ProviderKind;
	model: string;
	baseURL?: string;
	geminiExplicitCache: boolean;
	backgroundSettlement?: boolean;
	language?: Locale;
	userName?: string;
	userPersona?: string;
	temperature?: number;
	topP?: number;
	maxTokens?: number;
	activePresetId?: string;
	activeProviderSource?: "manual" | "pi-local" | "builtin";
	hasApiKey?: boolean;
	keySource?: KeySource;
	authType?: "api_key" | "oauth";
	maskedKey?: string;
	savedScopes?: string[];
	envProviders?: {
		gemini: boolean;
		deepseek: boolean;
	};
	piConfig?: PiLocalConfigPayload;
}

interface OriginalTurnItem {
	index: number;
	turnNumber: number;
	messageId: string;
	role: string;
	name?: string;
	content: string;
	timestamp: number;
	swipeId: number;
	swipeCount: number;
}

interface GlobalSearchResult {
	chatId: string;
	chatTitle: string;
	characterId: string;
	messageId?: string;
	role?: string;
	messageIndex?: number;
	snippet: string;
}

const DEFAULT_GEMINI_BASE_URL = "https://generativelanguage.googleapis.com";
const DEFAULT_DEEPSEEK_BASE_URL = "https://api.deepseek.com";
const DEFAULT_MAX_CONTEXT_TOKENS = 8192;

function findClientPiProvider(provider: ProviderKind): PiLocalProviderPayload | undefined {
	const list = state.settings.piConfig?.providers ?? [];
	const lower = provider.trim().toLowerCase();
	const exact = list.find((p) => p.id === provider || p.id.toLowerCase() === lower);
	if (exact) return exact;
	if (lower === "gemini") return list.find((p) => p.id.toLowerCase() === "google");
	if (lower === "google") return list.find((p) => p.id.toLowerCase() === "gemini");
	return undefined;
}

function getModelsForProvider(provider: ProviderKind): string[] {
	const models: string[] = [];
	const seen = new Set<string>();
	const piProv = findClientPiProvider(provider);
	if (piProv) {
		for (const m of piProv.models) {
			if (m.id && !seen.has(m.id)) {
				seen.add(m.id);
				models.push(m.id);
			}
		}
	}
	const builtin = PROVIDER_MODELS[provider];
	if (builtin) {
		for (const m of builtin) {
			if (!seen.has(m)) {
				seen.add(m);
				models.push(m);
			}
		}
	}
	return models;
}

function normalizeClientEndpointOrigin(provider: ProviderKind, baseURL?: string): string {
	if (provider === "faux") return "default";
	const piProv = findClientPiProvider(provider);
	const lower = provider.trim().toLowerCase();
	const defaultUrl =
		piProv?.baseUrl ?? (lower === "gemini" || lower === "google" ? DEFAULT_GEMINI_BASE_URL : DEFAULT_DEEPSEEK_BASE_URL);
	const raw = baseURL?.trim() || defaultUrl;
	try {
		return new URL(raw).origin.toLowerCase();
	} catch {
		return raw.replace(/\/+$/, "").toLowerCase();
	}
}

function isCustomClientEndpoint(provider: ProviderKind, baseURL?: string): boolean {
	if (provider === "faux") return false;
	return normalizeClientEndpointOrigin(provider, baseURL) !== normalizeClientEndpointOrigin(provider, undefined);
}

function resolveClientKeySource(provider: ProviderKind, baseURL?: string): KeySource {
	if (provider === "faux") return "none";
	const scopeKey = `${provider}::${normalizeClientEndpointOrigin(provider, baseURL)}`;
	if (state.settings.savedScopes?.includes(scopeKey)) {
		return "settings";
	}
	const custom = isCustomClientEndpoint(provider, baseURL);
	const piProv = findClientPiProvider(provider);
	if (!custom && piProv?.fromPiLocal && piProv.configured) {
		return "pi-local";
	}
	if (!custom) {
		if (provider === "gemini" && state.settings.envProviders?.gemini) return "env";
		if (provider === "deepseek" && state.settings.envProviders?.deepseek) return "env";
		if (piProv?.source === "env" && piProv.configured) return "env";
	}
	if (
		!state.settings.savedScopes &&
		provider === state.settings.provider &&
		normalizeClientEndpointOrigin(provider, baseURL) ===
			normalizeClientEndpointOrigin(state.settings.provider, state.settings.baseURL)
	) {
		return state.settings.keySource ?? (state.settings.hasApiKey ? "settings" : "none");
	}
	return "none";
}

interface SettingsTestResponse {
	ok: boolean;
	provider: ProviderKind;
	model: string;
	message: string;
}

interface CacheDiagnosticsResponse {
	turns: Array<{
		turn: number;
		provider: string;
		model: string;
		prefixHash: string;
		tier0Tokens: number;
		tier1Tokens: number;
		tier2Tokens: number;
		totalTokens: number;
		maxContextTokens?: number;
		cacheReadTokens: number;
		cacheHitRate: number;
		providerUsageReported?: boolean;
		expectedPrefixHitRatio?: number;
		tier0Preserved: boolean;
		warnings: string[];
	}>;
}

const PROVIDER_MODELS: Record<ProviderKind, string[]> = {
	faux: ["faux-demo"],
	gemini: ["gemini-2.5-flash", "gemini-2.5-pro", "gemini-2.0-flash"],
	deepseek: ["deepseek-chat", "deepseek-reasoner"],
};

const state: {
	characters: CharacterSummary[];
	presets: PresetSummary[];
	builtInPresets: PresetSummary[];
	extensions: BuiltInExtensionSummary[];
	tavernScripts: TavernScriptSummary[];
	regexScripts: RegexScriptSummary[];
	tavernScriptStatuses: Record<string, TavernScriptRuntimeStatus>;
	lorebooks: LorebookSummary[];
	modules: ModuleSummary[];
	chats: ChatSummary[];
	activeCharacterId: string | null;
	activePresetId: string;
	activeChat: ChatDetail | null;
	activeTab: SidebarTab;
	searchQuery: string;
	settings: ProviderSettings;
	abortController: AbortController | null;
	streamingChatId: string | null;
	sendingPrompt: boolean;
	creatingChat: boolean;
	forkingChat: boolean;
	importingFiles: boolean;
	navigationSeq: number;
	editingMessageId: string | null;
	steeringMessageId: string | null;
	autoScrollPaused: boolean;
	retryAction: (() => Promise<void>) | null;
	editingCharacterId: string | null;
	editingCharacterExtensions: Record<string, unknown>;
	editingCharacterAltGreetings: string[];
	editingLorebookId: string | null;
	editingLorebookMode: "edit" | "create";
	editingLorebookEntries: LorebookEntryData[];
} = {
	characters: [],
	presets: [],
	builtInPresets: [],
	extensions: [],
	tavernScripts: [],
	regexScripts: [],
	tavernScriptStatuses: {},
	lorebooks: [],
	modules: [],
	chats: [],
	activeCharacterId: null,
	activePresetId: "",
	activeChat: null,
	activeTab: "chats",
	searchQuery: "",
	settings: {
		provider: "faux",
		model: "faux-demo",
		geminiExplicitCache: true,
		backgroundSettlement: false,
		userName: "User",
		userPersona: "",
		activePresetId: "",
		hasApiKey: false,
		keySource: "none",
	},
	abortController: null,
	streamingChatId: null,
	sendingPrompt: false,
	creatingChat: false,
	forkingChat: false,
	importingFiles: false,
	navigationSeq: 0,
	editingMessageId: null,
	steeringMessageId: null,
	autoScrollPaused: false,
	retryAction: null,
	editingCharacterId: null,
	editingCharacterExtensions: {},
	editingCharacterAltGreetings: [],
	editingLorebookId: null,
	editingLorebookMode: "edit",
	editingLorebookEntries: [],
};

function findLorebookByRef(ref: string | undefined): LorebookSummary | undefined {
	if (!ref) return undefined;
	const trimmed = ref.trim();
	if (!trimmed) return undefined;
	const byId = state.lorebooks.find((b) => b.id === trimmed);
	if (byId) return byId;
	const lower = trimmed.toLowerCase();
	return state.lorebooks.find((b) => b.name.trim().toLowerCase() === lower);
}

function getCharacterExtraLorebookRefs(char: CharacterSummary): string[] {
	const ext = char.extensions ?? {};
	const sources = [ext.extraWorldbooks, ext.extra_worldbooks, ext.charLore, ext.worldbooks];
	const out: string[] = [];
	const seen = new Set<string>();
	for (const raw of sources) {
		if (!Array.isArray(raw)) continue;
		for (const item of raw) {
			let ref = "";
			if (typeof item === "string" && item.trim()) {
				ref = item.trim();
			} else if (item && typeof item === "object" && typeof (item as Record<string, unknown>).name === "string") {
				ref = ((item as Record<string, unknown>).name as string).trim();
			}
			if (!ref) continue;
			const key = ref.toLowerCase();
			if (seen.has(key)) continue;
			seen.add(key);
			out.push(ref);
		}
	}
	return out;
}

function getCharacterPrimaryLorebook(char: CharacterSummary): LorebookSummary | undefined {
	const ext = char.extensions ?? {};
	const hasExplicitWorld = Object.hasOwn(ext, "world");
	if (hasExplicitWorld) {
		const worldVal = typeof ext.world === "string" ? ext.world.trim() : "";
		if (!worldVal) return undefined;
		return findLorebookByRef(worldVal);
	}
	if (char.characterBook?.id) {
		const byBookId = findLorebookByRef(char.characterBook.id);
		if (byBookId) return byBookId;
	}
	if (char.characterBook?.name) {
		const byBookName = findLorebookByRef(char.characterBook.name);
		if (byBookName) return byBookName;
	}
	return state.lorebooks.find((b) => b.boundCharacterId === char.id);
}

function isLorebookBoundToCharacter(book: LorebookSummary, char: CharacterSummary | undefined): boolean {
	if (!char) return false;
	if (book.boundCharacterId === char.id) return true;
	const primary = getCharacterPrimaryLorebook(char);
	if (primary?.id === book.id) return true;
	const extras = getCharacterExtraLorebookRefs(char);
	return extras.some((ref) => findLorebookByRef(ref)?.id === book.id);
}

function findPresetById(id: string | undefined): PresetSummary | undefined {
	if (!id) return undefined;
	return state.presets.find((p) => p.id === id) ?? state.builtInPresets.find((p) => p.id === id);
}

const modalManager = new ModalFocusManager();
let virtualList: VirtualMessageList<RenderedMessage> | null = null;
let slashAutocomplete: SlashAutocompleteController | null = null;

function el<T extends HTMLElement>(id: string): T {
	const found = document.getElementById(id);
	if (!found) {
		throw new Error(`Missing required element #${id}`);
	}
	return found as T;
}

function isMobileViewport(): boolean {
	return window.matchMedia("(max-width: 960px)").matches;
}

function isTypingTarget(target: EventTarget | null): boolean {
	if (!(target instanceof HTMLElement)) return false;
	const tag = target.tagName;
	return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || target.isContentEditable;
}

async function copyTextToClipboard(text: string): Promise<boolean> {
	try {
		if (navigator.clipboard?.writeText) {
			await navigator.clipboard.writeText(text);
			return true;
		}
	} catch {
		// Fall through to execCommand fallback
	}
	try {
		const ta = document.createElement("textarea");
		ta.value = text;
		ta.style.position = "fixed";
		ta.style.opacity = "0";
		document.body.appendChild(ta);
		ta.select();
		const ok = document.execCommand("copy");
		ta.remove();
		return ok;
	} catch {
		return false;
	}
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function extractErrorMessage(res: Response): Promise<string> {
	const text = await res.text();
	if (text) {
		try {
			const parsed: unknown = JSON.parse(text);
			if (isRecord(parsed)) {
				if (typeof parsed.error === "string" && parsed.error.trim()) {
					return parsed.error.trim();
				}
				if (typeof parsed.message === "string" && parsed.message.trim()) {
					return parsed.message.trim();
				}
			}
		} catch {
			return text.trim();
		}
	}
	return res.statusText ? `HTTP ${res.status} (${res.statusText})` : `HTTP ${res.status}`;
}

async function apiJson<T>(url: string, init?: RequestInit, validate?: (raw: unknown) => T): Promise<T> {
	const res = await fetch(url, {
		...init,
		headers: {
			"Content-Type": "application/json",
			...(init?.headers ?? {}),
		},
	});
	if (!res.ok) {
		throw new Error(await extractErrorMessage(res));
	}
	let raw: unknown;
	try {
		raw = await res.json();
	} catch {
		throw new Error(`Invalid JSON response from ${url}`);
	}
	if (validate) {
		return validate(raw);
	}
	if (raw === null || typeof raw !== "object") {
		throw new Error(`Unexpected JSON response payload from ${url}: expected an object or array`);
	}
	return raw as T;
}

function showToast(message: string, variant: "info" | "success" | "error" = "info"): void {
	const region = el<HTMLDivElement>("toast-region");
	const toast = document.createElement("div");
	toast.className = `toast toast-${variant}`;
	toast.setAttribute("data-testid", "toast-item");

	const span = document.createElement("span");
	span.textContent = message;
	toast.appendChild(span);

	region.appendChild(toast);
	window.setTimeout(() => {
		toast.remove();
	}, 4000);
}

function isAuthOrProviderError(message: string): boolean {
	const lower = message.toLowerCase();
	return (
		lower.includes("api key") ||
		lower.includes("not configured") ||
		lower.includes("unauthorized") ||
		lower.includes("401") ||
		lower.includes("403") ||
		lower.includes("gemini") ||
		lower.includes("deepseek") ||
		lower.includes("provider") ||
		lower.includes("quota")
	);
}

function showErrorBanner(options: { message: string; retryAction?: () => Promise<void> }): void {
	const banner = el<HTMLDivElement>("error-banner");
	const msgEl = el<HTMLSpanElement>("error-banner-message");
	const retryBtn = el<HTMLButtonElement>("error-retry-btn");
	const settingsBtn = el<HTMLButtonElement>("error-settings-btn");

	msgEl.textContent = options.message;
	state.retryAction = options.retryAction ?? null;

	retryBtn.classList.toggle("hidden", !options.retryAction);
	settingsBtn.classList.toggle("hidden", !isAuthOrProviderError(options.message));
	banner.classList.remove("hidden");
}

function clearErrorBanner(): void {
	state.retryAction = null;
	el("error-banner").classList.add("hidden");
	el("error-banner-message").textContent = "";
}

function announceStreamStatus(text: string): void {
	el("stream-status").textContent = text;
}

function announceHudStatus(text: string): void {
	el("hud-live-region").textContent = text;
}

// ---- Avatars & Character Identity ----

function getInitials(name: string): string {
	const parts = name.trim().split(/\s+/).filter(Boolean);
	if (parts.length === 0) return "?";
	if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
	return `${parts[0][0]}${parts[1][0]}`.toUpperCase();
}

function createAvatarElement(name: string, avatarUrl?: string, size: "sm" | "md" | "lg" = "md"): HTMLSpanElement {
	const wrap = document.createElement("span");
	wrap.className = `avatar${size === "sm" ? " avatar-sm" : size === "lg" ? " avatar-lg" : ""}`;
	wrap.setAttribute("aria-hidden", "true");
	if (avatarUrl) {
		const img = document.createElement("img");
		img.src = avatarUrl;
		img.alt = "";
		img.addEventListener("error", () => {
			img.remove();
			wrap.textContent = getInitials(name);
		});
		wrap.appendChild(img);
	} else {
		wrap.textContent = getInitials(name);
	}
	return wrap;
}

function findActiveCharacter(): CharacterSummary | undefined {
	if (!state.activeChat) return undefined;
	return state.characters.find((c) => c.id === state.activeChat?.characterId);
}

// ---- Accessible Confirmation Modal ----

let pendingConfirmResolve: ((confirmed: boolean) => void) | null = null;

function confirmAction(options: { title: string; description: string; confirmLabel?: string }): Promise<boolean> {
	if (pendingConfirmResolve) {
		const prev = pendingConfirmResolve;
		pendingConfirmResolve = null;
		prev(false);
	}
	const modal = el<HTMLDivElement>("confirm-modal");
	const titleEl = el<HTMLHeadingElement>("confirm-title");
	const descEl = el<HTMLParagraphElement>("confirm-description");
	const confirmBtn = el<HTMLButtonElement>("confirm-modal-confirm");
	const cancelBtn = el<HTMLButtonElement>("confirm-modal-cancel");

	titleEl.textContent = options.title;
	descEl.textContent = options.description;
	confirmBtn.textContent = options.confirmLabel ?? t("confirm.delete");

	modalManager.open(modal, {
		initialFocus: cancelBtn,
		onClose: () => resolveConfirmModal(false),
	});

	return new Promise<boolean>((resolve) => {
		pendingConfirmResolve = resolve;
	});
}

function confirmDeleteAsset(titleKey: TranslationKey, descKey: TranslationKey, name: string): Promise<boolean> {
	return confirmAction({ title: t(titleKey), description: t(descKey, { name }), confirmLabel: t(titleKey) });
}

function resolveConfirmModal(confirmed: boolean): void {
	const modal = el<HTMLDivElement>("confirm-modal");
	modalManager.close(modal);
	const resolver = pendingConfirmResolve;
	pendingConfirmResolve = null;
	resolver?.(confirmed);
}

// ---- Responsive Drawer Management ----

function syncDrawerBackdrop(): void {
	const sidebarOpen = !el("sidebar").classList.contains("collapsed");
	const hudOpen = !el("cache-hud").classList.contains("collapsed");
	const mobile = isMobileViewport();

	el("toggle-sidebar-btn").setAttribute("aria-expanded", String(sidebarOpen));
	el("toggle-hud-btn").setAttribute("aria-expanded", String(hudOpen));

	const backdrop = el("drawer-backdrop");
	if (mobile && (sidebarOpen || hudOpen)) {
		backdrop.classList.remove("hidden");
	} else {
		backdrop.classList.add("hidden");
	}
}

function closeAllMobileDrawers(): void {
	if (!isMobileViewport()) return;
	el("sidebar").classList.add("collapsed");
	el("cache-hud").classList.add("collapsed");
	syncDrawerBackdrop();
}

function initResponsiveDrawers(): void {
	if (isMobileViewport()) {
		el("sidebar").classList.add("collapsed");
		el("cache-hud").classList.add("collapsed");
	}
	syncDrawerBackdrop();

	const mq = window.matchMedia("(max-width: 960px)");
	mq.addEventListener("change", (ev) => {
		if (ev.matches) {
			el("sidebar").classList.add("collapsed");
			el("cache-hud").classList.add("collapsed");
		}
		syncDrawerBackdrop();
	});
}

// ---- Plugin Iframe RPC Allowlist (1:1 with IFRAME_RPC_ALLOWED_METHODS) ----

const MESSAGE_MUTATING_RPC_METHODS = new Set([
	"setChatMessages",
	"createChatMessages",
	"deleteChatMessages",
	"rotateChatMessages",
]);

const PLUGIN_IFRAME_ALLOWED_METHODS: ReadonlySet<string> = new Set([
	// Chat messages
	"getChatMessages",
	"setChatMessages",
	"createChatMessages",
	"deleteChatMessages",
	"rotateChatMessages",
	"getLastMessageId",
	"getCurrentMessageId",
	"getOriginalTurn",
	"lookupOriginalTurns",
	"formatAsTavernRegexedString",
	// Regexes & Script buttons
	"getTavernRegexes",
	"replaceTavernRegexes",
	"isCharacterTavernRegexesEnabled",
	"getScriptButtons",
	"replaceScriptButtons",
	"appendInexistentScriptButtons",
	"getScriptName",
	"getScriptId",
	"getIframeName",
	"getButtonEvent",
	// Variables
	"getVariables",
	"getAllVariables",
	"getLastValidVariable",
	"replaceVariables",
	"insertOrAssignVariables",
	"insertVariables",
	"setVariable",
	"deleteVariable",
	// Worldbook / Lorebook
	"getWorldbookNames",
	"getWorldbook",
	"createWorldbook",
	"deleteWorldbook",
	"replaceWorldbook",
	"createOrReplaceWorldbook",
	"createWorldbookEntries",
	"deleteWorldbookEntries",
	"getLorebookEntries",
	"setLorebookEntries",
	"createLorebookEntries",
	"deleteLorebookEntries",
	"getCharWorldbookNames",
	"getGlobalWorldbookNames",
	// Character & Preset
	"getCharacter",
	"getPreset",
	"getPresetNames",
	// Prompt injection
	"injectPrompts",
	"uninjectPrompts",
	"getInjectedPrompts",
	// Events
	"eventEmit",
	"__subscribeEvent",
	"__unsubscribeEvent",
	// Macros, EJS & Slash commands
	"substitudeMacros",
	"substituteMacros",
	"registerMacroLike",
	"unregisterMacroLike",
	"triggerSlash",
	"triggerSlashWithResult",
	"__evalEjsTemplate",
	// Audio
	"playAudio",
	"pauseAudio",
	"stopAudio",
	"getAudioList",
	"insertAudioList",
	"replaceAudioList",
	"getAudioSettings",
	"setAudioSettings",
	// Web Worker
	"createWorker",
	"postWorkerMessage",
	"terminateWorker",
	// Cross-plugin
	"getExtensionType",
	"isInstalledExtension",
	"getTavernHelperVersion",
	"importRawCharacter",
	"reloadIframe",
	// Generation
	"generate",
	"generateRaw",
]);

interface PluginIframeBinding {
	chatId: string;
	messageId: string;
	blockId: string;
	iframe: HTMLIFrameElement;
	allowedMethods: ReadonlySet<string>;
	ready: boolean;
	readyPromise: Promise<void>;
	resolveReady: () => void;
	isScriptRunner?: boolean;
}

const iframeBindings = new Map<Window, PluginIframeBinding>();
const iframeEventSubscriptions = new Map<Window, Set<string>>();

interface BrowserAudioTrack {
	url: string;
	name?: string;
}

interface BrowserAudioSettings {
	enabled: boolean;
	mode: "repeat" | "random" | "single" | "stop";
	volume: number;
}

interface BrowserAudioChannelState {
	element: HTMLAudioElement;
	list: BrowserAudioTrack[];
	settings: BrowserAudioSettings;
	current?: BrowserAudioTrack;
}

function createAudioChannelState(channel: "bgm" | "ambient"): BrowserAudioChannelState {
	const element = document.createElement("audio");
	element.preload = "none";
	element.dataset.audioChannel = channel;
	element.style.display = "none";
	document.body.appendChild(element);
	return {
		element,
		list: [],
		settings: { enabled: true, mode: "repeat", volume: 1 },
	};
}

let browserAudioChannels: Record<"bgm" | "ambient", BrowserAudioChannelState> | null = null;

function getBrowserAudioChannel(type: unknown): {
	channel: "bgm" | "ambient";
	state: BrowserAudioChannelState;
} {
	if (!browserAudioChannels) {
		browserAudioChannels = {
			bgm: createAudioChannelState("bgm"),
			ambient: createAudioChannelState("ambient"),
		};
	}
	const channel: "bgm" | "ambient" = type === "ambient" ? "ambient" : "bgm";
	return { channel, state: browserAudioChannels[channel] };
}

const BROWSER_OWNED_RPC_METHODS = new Set([
	"__subscribeEvent",
	"__unsubscribeEvent",
	"playAudio",
	"pauseAudio",
	"stopAudio",
	"getAudioList",
	"insertAudioList",
	"replaceAudioList",
	"getAudioSettings",
	"setAudioSettings",
	"createWorker",
	"postWorkerMessage",
	"terminateWorker",
	"reloadIframe",
]);

const SCRIPT_STORAGE_PREFIX = "pi-st:script-storage:";
const MAX_STORAGE_KEY_LENGTH = 256;
const MAX_STORAGE_VALUE_LENGTH = 65_536;
const MAX_STORAGE_KEYS_PER_NAMESPACE = 128;
const STORAGE_BOOTSTRAP_TAG_RE =
	/<script\s+data-pi-st-storage-bootstrap><\/script>|<script\s+data-pi-st-storage-bootstrap>[\s\S]*?<\/script>/i;

interface RegisteredIframeGlobal {
	ownerWin: Window;
	methods: string[];
	snapshot: Record<string, unknown>;
}

const registeredIframeGlobals = new Map<string, RegisteredIframeGlobal>();
const pendingGlobalCalls = new Map<
	string,
	{ callerWin: Window; ownerWin: Window; originalId: string; globalName: string }
>();
const pendingGlobalWaiters = new Map<string, Set<Window>>();
let lastOpenedChatId: string | null = null;

function hasBootingScriptRunners(): boolean {
	for (const [win, binding] of iframeBindings.entries()) {
		if (!binding.isScriptRunner) continue;
		if (!binding.iframe.isConnected || binding.iframe.contentWindow !== win) continue;
		const scriptId = binding.iframe.dataset.scriptId;
		if (!scriptId) continue;
		const status = state.tavernScriptStatuses[scriptId]?.status;
		if (status !== "loaded" && status !== "error") {
			return true;
		}
	}
	return false;
}

function flushPendingGlobalWaitersIfSettled(): void {
	if (hasBootingScriptRunners() || pendingGlobalWaiters.size === 0) return;
	for (const [name, waiters] of Array.from(pendingGlobalWaiters.entries())) {
		pendingGlobalWaiters.delete(name);
		if (registeredIframeGlobals.has(name)) continue;
		for (const waiterWin of waiters) {
			const binding = iframeBindings.get(waiterWin);
			if (!binding?.iframe.isConnected || binding.iframe.contentWindow !== waiterWin) continue;
			try {
				waiterWin.postMessage({ __piStRpc: true, kind: "global_not_found", name }, "*");
			} catch {
				// Ignore detached postMessage errors
			}
		}
	}
}

function cleanupGlobalsForWindow(win: Window): void {
	for (const [name, rec] of Array.from(registeredIframeGlobals.entries())) {
		if (rec.ownerWin === win) {
			registeredIframeGlobals.delete(name);
		}
	}
	for (const [callId, rec] of Array.from(pendingGlobalCalls.entries())) {
		if (rec.callerWin === win) {
			pendingGlobalCalls.delete(callId);
		} else if (rec.ownerWin === win) {
			pendingGlobalCalls.delete(callId);
			const callerBinding = iframeBindings.get(rec.callerWin);
			if (callerBinding?.iframe.isConnected && callerBinding.iframe.contentWindow === rec.callerWin) {
				try {
					rec.callerWin.postMessage(
						{
							__piStRpc: true,
							kind: "global_call_result",
							id: rec.originalId,
							error: { message: `Global "${rec.globalName}" owner window was torn down` },
						},
						"*",
					);
				} catch {
					// Ignore detached postMessage errors
				}
			}
		}
	}
	for (const [name, waiters] of Array.from(pendingGlobalWaiters.entries())) {
		waiters.delete(win);
		if (waiters.size === 0) {
			pendingGlobalWaiters.delete(name);
		}
	}
	flushPendingGlobalWaitersIfSettled();
}

function getStorageNamespaceForBinding(binding: PluginIframeBinding): string {
	const charId = state.activeChat?.characterId || state.activeCharacterId || "global";
	const scriptId = binding.iframe.dataset.scriptId || binding.blockId || "iframe";
	return `${charId}:${scriptId}`;
}

function readHostStorageEntries(storage: Storage, prefix: string): Record<string, string> {
	const entries: Record<string, string> = {};
	let count = 0;
	for (let i = 0; i < storage.length && count < MAX_STORAGE_KEYS_PER_NAMESPACE; i++) {
		const fullKey = storage.key(i);
		if (fullKey?.startsWith(prefix)) {
			const val = storage.getItem(fullKey);
			if (val !== null && val.length <= MAX_STORAGE_VALUE_LENGTH) {
				entries[fullKey.slice(prefix.length)] = val;
				count++;
			}
		}
	}
	return entries;
}

function safeJsonForInlineScript(value: unknown): string {
	return JSON.stringify(value)
		.replace(/</g, "\\u003c")
		.replace(/>/g, "\\u003e")
		.replace(/\u2028/g, "\\u2028")
		.replace(/\u2029/g, "\\u2029")
		.replace(/<\/(script)/gi, "<\\/$1");
}

function injectIframeStorageBootstrap(html: string, namespace: string): string {
	const origin = window.location.origin && window.location.origin !== "null" ? window.location.origin : "";
	const cleaned = html
		.replace(STORAGE_BOOTSTRAP_TAG_RE, "")
		.replace(
			/<script\s+src="(\/vendor\/[a-zA-Z0-9._-]+\.js)"><\/script>/g,
			(_, p: string) => `<script src="${origin}${p}"></script>`,
		);
	const prefix = `${SCRIPT_STORAGE_PREFIX}${namespace}:`;
	let localEntries: Record<string, string> = {};
	let sessionEntries: Record<string, string> = {};
	try {
		localEntries = readHostStorageEntries(window.localStorage, prefix);
	} catch {
		// Ignore host localStorage access errors
	}
	try {
		sessionEntries = readHostStorageEntries(window.sessionStorage, prefix);
	} catch {
		// Ignore host sessionStorage access errors
	}
	const hasLocal = Object.keys(localEntries).length > 0;
	const hasSession = Object.keys(sessionEntries).length > 0;
	if (!hasLocal && !hasSession) {
		return cleaned;
	}
	const payload = safeJsonForInlineScript({
		...(hasLocal ? { local: localEntries } : {}),
		...(hasSession ? { session: sessionEntries } : {}),
	});
	const bootstrapTag = `<script data-pi-st-storage-bootstrap>window.__piStInitialStorage=${payload};</script>`;
	if (/<head\b[^>]*>/i.test(cleaned)) {
		return cleaned.replace(/<head\b[^>]*>/i, (match) => `${match}\n${bootstrapTag}`);
	}
	if (/<script\b/i.test(cleaned)) {
		return cleaned.replace(/<script\b/i, `${bootstrapTag}\n<script`);
	}
	return `${bootstrapTag}\n${cleaned}`;
}

function hydrateIframeStorage(win: Window, binding: PluginIframeBinding): void {
	try {
		const ns = getStorageNamespaceForBinding(binding);
		const prefix = `${SCRIPT_STORAGE_PREFIX}${ns}:`;
		const localEntries = readHostStorageEntries(window.localStorage, prefix);
		if (Object.keys(localEntries).length > 0) {
			win.postMessage({ __piStRpc: true, kind: "storage_hydrate", scope: "local", entries: localEntries }, "*");
		}
		const sessionEntries = readHostStorageEntries(window.sessionStorage, prefix);
		if (Object.keys(sessionEntries).length > 0) {
			win.postMessage({ __piStRpc: true, kind: "storage_hydrate", scope: "session", entries: sessionEntries }, "*");
		}
	} catch {
		// Ignore host storage access errors
	}
}

function revokeIframeBindings(options: { includeScriptRunners?: boolean } = {}): void {
	const includeScriptRunners = options.includeScriptRunners === true;
	for (const [win, binding] of Array.from(iframeBindings.entries())) {
		if (!includeScriptRunners && binding.isScriptRunner) {
			continue;
		}
		binding.ready = true;
		binding.resolveReady();
		iframeBindings.delete(win);
		iframeEventSubscriptions.delete(win);
		cleanupGlobalsForWindow(win);
	}
}

let activeScriptRunnerSignature = "";

function syncScriptRunnerContexts(chat: ChatDetail): void {
	const activeChar = state.characters.find((c) => c.id === chat.characterId);
	const charName = activeChar?.name || "Character";
	const userName = state.settings.userName || "User";
	const chatMessages = chat.messages.map((m) => ({
		name: m.name ?? (m.role === "user" ? userName : charName),
		is_user: m.role === "user",
		mes: m.content,
	}));
	for (const [win, binding] of iframeBindings.entries()) {
		if (!binding.isScriptRunner || binding.chatId !== chat.id) continue;
		if (!binding.iframe.isConnected || binding.iframe.contentWindow !== win) continue;
		try {
			win.postMessage(
				{
					__piStRpc: true,
					kind: "context_sync",
					chatMessages,
					characterName: charName,
					userName,
				},
				"*",
			);
		} catch {
			// Ignore detached iframe postMessage errors
		}
	}
}

const scriptDockUserCollapsedByChat = new Map<string, boolean>();
let scriptDockOpen = false;

function requestScriptUiRemeasure(): void {
	for (const [win, binding] of iframeBindings.entries()) {
		if (!binding.isScriptRunner || !binding.iframe.isConnected || binding.iframe.contentWindow !== win) continue;
		try {
			win.postMessage({ __piStRpc: true, kind: "script_ui_remeasure" }, "*");
		} catch {
			// Ignore detached iframe postMessage errors
		}
	}
}

function syncScriptUiDockState(): void {
	const dock = document.getElementById("script-ui-dock");
	const body = document.getElementById("script-ui-dock-body");
	const toggleBtn = document.getElementById("script-ui-dock-toggle");
	const badge = document.getElementById("script-ui-dock-badge");
	const host = document.getElementById("tavern-script-runners");
	if (!dock || !body || !toggleBtn || !badge || !host) return;

	const uiSlots = host.querySelectorAll(".tavern-script-runner-slot.has-ui");
	const uiCount = uiSlots.length;
	const chatId = state.activeChat?.id ?? "";

	badge.textContent = String(uiCount);
	if (!state.activeChat || uiCount === 0) {
		scriptDockOpen = false;
		toggleBtn.classList.add("hidden");
		toggleBtn.setAttribute("aria-expanded", "false");
		dock.classList.add("is-empty", "is-collapsed");
		body.setAttribute("aria-hidden", "true");
		body.setAttribute("inert", "");
		return;
	}

	toggleBtn.classList.remove("hidden");
	dock.classList.remove("is-empty");

	const wasOpen = scriptDockOpen;
	if (!wasOpen && !scriptDockUserCollapsedByChat.get(chatId)) {
		scriptDockOpen = true;
	}

	dock.classList.toggle("is-collapsed", !scriptDockOpen);
	toggleBtn.setAttribute("aria-expanded", String(scriptDockOpen));
	if (scriptDockOpen) {
		body.removeAttribute("aria-hidden");
		body.removeAttribute("inert");
		if (!wasOpen) {
			requestAnimationFrame(() => requestScriptUiRemeasure());
		}
	} else {
		body.setAttribute("aria-hidden", "true");
		body.setAttribute("inert", "");
	}
}

function setScriptUiDockExpanded(expanded: boolean, userInitiated: boolean): void {
	const chatId = state.activeChat?.id ?? "";
	if (userInitiated && chatId) {
		scriptDockUserCollapsedByChat.set(chatId, !expanded);
	}
	scriptDockOpen = expanded;
	syncScriptUiDockState();
	if (expanded) {
		requestAnimationFrame(() => requestScriptUiRemeasure());
	}
}

function renderTavernScriptRunners(chat: ChatDetail | null): void {
	const host = document.getElementById("tavern-script-runners");
	if (!host) return;

	const scripts = (chat?.tavernScripts ?? []).filter((s) => s.enabled);
	const nextSignature = chat
		? `${chat.id}::${chat.characterId}::${scripts
				.map((s) => `${s.id}:${s.name}:${s.isEsModule ? 1 : 0}:${s.contentHash ?? ""}:${s.enabled ? 1 : 0}`)
				.join("|")}`
		: "";

	if (nextSignature === activeScriptRunnerSignature) {
		if (chat) {
			syncScriptRunnerContexts(chat);
		}
		syncScriptUiDockState();
		return;
	}
	activeScriptRunnerSignature = nextSignature;
	scriptDockOpen = false;

	// Tear down existing script runner bindings and iframes
	for (const [win, binding] of Array.from(iframeBindings.entries())) {
		if (!binding.isScriptRunner) continue;
		binding.ready = true;
		binding.resolveReady();
		iframeBindings.delete(win);
		iframeEventSubscriptions.delete(win);
		cleanupGlobalsForWindow(win);
	}
	host.innerHTML = "";
	state.tavernScriptStatuses = {};

	if (!chat || scripts.length === 0) {
		syncScriptUiDockState();
		renderTavernScriptsList();
		return;
	}

	for (const script of scripts) {
		state.tavernScriptStatuses[script.id] = {
			status: "loading",
			isEsModule: script.isEsModule,
		};
		const slot = document.createElement("div");
		slot.className = "tavern-script-runner-slot";
		slot.dataset.scriptId = script.id;
		slot.setAttribute("data-testid", `tavern-script-panel-${script.id}`);

		const panelHeader = document.createElement("div");
		panelHeader.className = "tavern-script-panel-header";
		const panelTitle = document.createElement("span");
		panelTitle.textContent = script.name;
		const togglePanelBtn = document.createElement("button");
		togglePanelBtn.type = "button";
		togglePanelBtn.className = "btn btn-xs btn-ghost";
		togglePanelBtn.textContent = t("assets.scriptPanelCollapse");
		togglePanelBtn.addEventListener("click", () => {
			const collapsed = slot.classList.toggle("is-collapsed");
			togglePanelBtn.textContent = collapsed ? t("assets.scriptPanelExpand") : t("assets.scriptPanelCollapse");
		});
		panelHeader.append(panelTitle, togglePanelBtn);

		const iframe = document.createElement("iframe");
		iframe.className = "tavern-script-runner";
		iframe.setAttribute("sandbox", "allow-scripts allow-forms allow-modals allow-popups allow-downloads");
		iframe.dataset.scriptId = script.id;
		iframe.dataset.scriptName = script.name;
		iframe.title = `Tavern Helper Script: ${script.name}`;

		slot.append(panelHeader, iframe);
		host.appendChild(slot);

		const win = iframe.contentWindow;
		if (win) {
			let resolveReady!: () => void;
			const readyPromise = new Promise<void>((resolve) => {
				resolveReady = resolve;
			});
			iframeBindings.set(win, {
				chatId: chat.id,
				messageId: "",
				blockId: `script:${script.id}`,
				iframe,
				allowedMethods: PLUGIN_IFRAME_ALLOWED_METHODS,
				ready: false,
				readyPromise,
				resolveReady,
				isScriptRunner: true,
			});
		}
		const scriptNs = `${chat.characterId || "global"}:${script.id}`;
		iframe.srcdoc = injectIframeStorageBootstrap(script.wrappedHtml, scriptNs);
	}

	syncScriptUiDockState();
	renderTavernScriptsList();
}

async function waitForConnectedIframesReady(timeoutMs = 1000): Promise<void> {
	const pending: Promise<void>[] = [];
	for (const binding of iframeBindings.values()) {
		if (!binding.iframe.isConnected || binding.ready) continue;
		pending.push(binding.readyPromise);
	}
	if (pending.length > 0) {
		await Promise.race([Promise.all(pending), new Promise<void>((resolve) => setTimeout(resolve, timeoutMs))]);
	}
}

function broadcastIframeEvent(eventName: string, args: unknown[] = [], excludeSource?: Window | null): void {
	for (const [win, binding] of iframeBindings.entries()) {
		if (excludeSource && win === excludeSource) continue;
		if (!binding.iframe.isConnected || binding.iframe.contentWindow !== win) {
			binding.ready = true;
			binding.resolveReady();
			iframeBindings.delete(win);
			iframeEventSubscriptions.delete(win);
			continue;
		}
		const subs = iframeEventSubscriptions.get(win);
		if (!subs?.has(eventName)) continue;
		try {
			win.postMessage({ __piStRpc: true, kind: "event", event: eventName, args }, "*");
		} catch {
			// Ignore detached iframe postMessage errors
		}
	}
}

async function handleBrowserOwnedIframeRpc(
	method: string,
	args: unknown[],
	source: Window,
	binding: PluginIframeBinding,
): Promise<{ result?: unknown; error?: { message: string; code: string } }> {
	if (method === "__subscribeEvent") {
		const eventName = String(args[0] ?? "").trim();
		if (!eventName) {
			return { error: { message: "Event name is required", code: "INVALID_REQUEST" } };
		}
		let subs = iframeEventSubscriptions.get(source);
		if (!subs) {
			subs = new Set();
			iframeEventSubscriptions.set(source, subs);
		}
		subs.add(eventName);
		return { result: true };
	}

	if (method === "__unsubscribeEvent") {
		const eventName = String(args[0] ?? "").trim();
		const subs = iframeEventSubscriptions.get(source);
		if (subs) {
			subs.delete(eventName);
			if (subs.size === 0) iframeEventSubscriptions.delete(source);
		}
		return { result: true };
	}

	if (method === "createWorker" || method === "postWorkerMessage" || method === "terminateWorker") {
		return {
			error: {
				message: `RPC method "${method}" is not supported for sandboxed iframes due to origin isolation`,
				code: "NOT_SUPPORTED",
			},
		};
	}

	if (method === "reloadIframe") {
		const requestedName = typeof args[0] === "string" && args[0].trim() ? args[0].trim() : undefined;
		let targetBinding: PluginIframeBinding | undefined = binding;
		if (requestedName) {
			const matchesBinding = (b: PluginIframeBinding): boolean =>
				b.iframe.isConnected &&
				(b.blockId === requestedName || b.iframe.title === requestedName || b.iframe.dataset.blockId === requestedName);
			targetBinding = matchesBinding(binding) ? binding : Array.from(iframeBindings.values()).find(matchesBinding);
		}
		if (!targetBinding?.iframe.isConnected) {
			return {
				error: {
					message: `Target iframe "${requestedName ?? binding.blockId}" not found`,
					code: "NOT_SUPPORTED",
				},
			};
		}
		const targetIframe = targetBinding.iframe;
		const nextCount = Number(targetIframe.dataset.reloadCount || "0") + 1;
		targetIframe.dataset.reloadCount = String(nextCount);
		const targetName = requestedName ?? targetBinding.blockId;
		// Schedule DOM reload right after response delivery so callers receive truthful confirmation
		setTimeout(() => {
			if (targetIframe.isConnected) {
				if (targetIframe.contentWindow) {
					iframeEventSubscriptions.delete(targetIframe.contentWindow);
				}
				const currentSrcdoc = targetIframe.srcdoc;
				const reloadNs = getStorageNamespaceForBinding(targetBinding);
				targetIframe.srcdoc = injectIframeStorageBootstrap(currentSrcdoc, reloadNs);
			}
		}, 0);
		broadcastIframeEvent("iframe_reload_requested", [targetName]);
		return { result: { reloaded: true, iframeName: targetName, reloadCount: nextCount } };
	}

	// Browser-owned HTMLAudioElement capabilities
	const { channel, state: audioState } = getBrowserAudioChannel(args[0]);
	const audioEl = audioState.element;

	if (method === "getAudioList") {
		return { result: audioState.list.map((t) => ({ ...t })) };
	}
	if (method === "insertAudioList") {
		const incoming = Array.isArray(args[1]) ? (args[1] as BrowserAudioTrack[]) : [];
		const existingUrls = new Set(audioState.list.map((t) => t.url));
		for (const item of incoming) {
			if (item && typeof item.url === "string" && !existingUrls.has(item.url)) {
				audioState.list.push({ url: item.url, ...(item.name ? { name: item.name } : {}) });
				existingUrls.add(item.url);
			}
		}
		return { result: audioState.list.map((t) => ({ ...t })) };
	}
	if (method === "replaceAudioList") {
		const incoming = Array.isArray(args[1]) ? (args[1] as BrowserAudioTrack[]) : [];
		audioState.list = incoming
			.filter((item) => item && typeof item.url === "string")
			.map((item) => ({ url: item.url, ...(item.name ? { name: item.name } : {}) }));
		return { result: audioState.list.map((t) => ({ ...t })) };
	}
	if (method === "getAudioSettings") {
		return { result: { ...audioState.settings } };
	}
	if (method === "setAudioSettings") {
		const patch = (args[1] && typeof args[1] === "object" ? args[1] : {}) as Partial<BrowserAudioSettings>;
		if (typeof patch.enabled === "boolean") audioState.settings.enabled = patch.enabled;
		if (patch.mode && ["repeat", "random", "single", "stop"].includes(patch.mode)) {
			audioState.settings.mode = patch.mode;
		}
		if (typeof patch.volume === "number" && Number.isFinite(patch.volume)) {
			audioState.settings.volume = Math.max(0, Math.min(1, patch.volume));
		}
		audioEl.volume = audioState.settings.volume;
		audioEl.muted = !audioState.settings.enabled;
		audioEl.loop = audioState.settings.mode === "single" || audioState.settings.mode === "repeat";
		return { result: { ...audioState.settings } };
	}
	if (method === "playAudio") {
		const trackArg = args[1] as BrowserAudioTrack | undefined;
		const track = trackArg?.url ? trackArg : (audioState.current ?? audioState.list[0]);
		if (!track?.url) {
			return { result: { playing: false, current: undefined } };
		}
		audioState.current = { url: track.url, ...(track.name ? { name: track.name } : {}) };
		if (audioEl.src !== track.url) {
			audioEl.src = track.url;
		}
		audioEl.volume = audioState.settings.volume;
		audioEl.muted = !audioState.settings.enabled;
		audioEl.loop = audioState.settings.mode === "single" || audioState.settings.mode === "repeat";
		try {
			await audioEl.play();
		} catch (err) {
			return {
				error: {
					message: `Audio playback failed: ${err instanceof Error ? err.message : String(err)}`,
					code: "AUDIO_PLAY_FAILED",
				},
			};
		}
		const playing = !audioEl.paused;
		broadcastIframeEvent("audio_play", [{ type: channel, audio: audioState.current }]);
		return { result: { playing, current: { ...audioState.current } } };
	}
	if (method === "pauseAudio") {
		audioEl.pause();
		broadcastIframeEvent("audio_pause", [{ type: channel }]);
		return {
			result: {
				playing: !audioEl.paused,
				current: audioState.current ? { ...audioState.current } : undefined,
			},
		};
	}
	if (method === "stopAudio") {
		audioEl.pause();
		audioEl.currentTime = 0;
		audioEl.removeAttribute("src");
		audioEl.load();
		audioState.current = undefined;
		broadcastIframeEvent("audio_stop", [{ type: channel }]);
		return { result: { playing: false, current: undefined } };
	}

	return { error: { message: `Unsupported browser RPC method "${method}"`, code: "NOT_SUPPORTED" } };
}

function renderBackgroundHtmlLayer(backgroundHtml?: string): void {
	const chatPane = document.querySelector<HTMLElement>(".chat-pane");
	if (!chatPane) return;
	const existing = document.getElementById("risu-background-layer") as HTMLIFrameElement | null;
	const trimmed = backgroundHtml?.trim() ?? "";
	if (!trimmed) {
		existing?.remove();
		return;
	}
	if (existing && existing.dataset.bgHtml === trimmed) {
		return;
	}
	const iframe = existing ?? document.createElement("iframe");
	iframe.id = "risu-background-layer";
	iframe.className = "background-html-layer";
	iframe.setAttribute("sandbox", "allow-scripts");
	iframe.setAttribute("aria-hidden", "true");
	iframe.setAttribute("inert", "");
	iframe.inert = true;
	iframe.tabIndex = -1;
	iframe.dataset.bgHtml = trimmed;
	iframe.srcdoc = wrapBackgroundHtmlWithCsp(trimmed);
	if (!existing) {
		chatPane.prepend(iframe);
	}
}

function registerMessageIframes(card: HTMLElement, chatId: string, messageId: string): void {
	const iframes = card.querySelectorAll<HTMLIFrameElement>("iframe.iframe-widget");
	for (const iframe of iframes) {
		const win = iframe.contentWindow;
		if (!win) continue;
		const blockId = iframe.dataset.blockId ?? iframe.title;
		let resolveReady!: () => void;
		const readyPromise = new Promise<void>((resolve) => {
			resolveReady = resolve;
		});
		iframeBindings.set(win, {
			chatId,
			messageId,
			blockId,
			iframe,
			allowedMethods: PLUGIN_IFRAME_ALLOWED_METHODS,
			ready: false,
			readyPromise,
			resolveReady,
		});
		broadcastIframeEvent("message_iframe_render_started", [blockId]);
	}
}

// ---- Provider Topbar, Inline Model Switcher & HUD Sync ----

function syncHeaderModelSwitcher(): void {
	const select = el<HTMLSelectElement>("header-model-switcher");
	const currentVal = `${state.settings.provider}::${state.settings.model}`;
	select.innerHTML = "";

	const allOptions: Array<{
		provider: ProviderKind;
		model: string;
		piLocal?: boolean;
		configured?: boolean;
		oauthStatus?: "active" | "refreshable" | "expired";
	}> = [];
	const seen = new Set<string>();
	const piBadge = t("settings.piLocalBadge");
	const notConfiguredLabel = t("settings.keyNotConfigured");
	const oauthRefreshableShort = t("settings.oauthRefreshableShort");

	// Include auto-detected local Pi providers & models first so they are immediately selectable
	for (const piProv of state.settings.piConfig?.providers ?? []) {
		if (!piProv.fromPiLocal) continue;
		for (const m of piProv.models) {
			const key = `${piProv.id}::${m.id}`;
			if (seen.has(key)) continue;
			seen.add(key);
			allOptions.push({
				provider: piProv.id,
				model: m.id,
				piLocal: true,
				configured: piProv.configured,
				oauthStatus: piProv.oauthStatus,
			});
		}
	}

	for (const prov of ["faux", "gemini", "deepseek"] as const) {
		const piProv = findClientPiProvider(prov);
		const isPiLocal = Boolean(piProv?.fromPiLocal && piProv.configured);
		for (const m of PROVIDER_MODELS[prov] ?? []) {
			const key = `${prov}::${m}`;
			if (seen.has(key)) continue;
			seen.add(key);
			allOptions.push({
				provider: prov,
				model: m,
				piLocal: isPiLocal,
				configured: true,
				oauthStatus: piProv?.oauthStatus,
			});
		}
	}
	if (!seen.has(currentVal)) {
		const piProv = findClientPiProvider(state.settings.provider);
		allOptions.unshift({
			provider: state.settings.provider,
			model: state.settings.model,
			piLocal: Boolean(piProv?.fromPiLocal),
			configured: piProv ? piProv.configured : true,
			oauthStatus: piProv?.oauthStatus,
		});
	}

	for (const optItem of allOptions) {
		const opt = document.createElement("option");
		opt.value = `${optItem.provider}::${optItem.model}`;
		const badgeSuffix = optItem.piLocal
			? optItem.configured === false
				? ` [${piBadge} · ${notConfiguredLabel}]`
				: optItem.oauthStatus === "refreshable"
					? ` [${piBadge} · ${oauthRefreshableShort}]`
					: ` [${piBadge}]`
			: "";
		opt.textContent = `${optItem.provider} · ${optItem.model}${badgeSuffix}`;
		if (opt.value === currentVal) {
			opt.selected = true;
		}
		select.appendChild(opt);
	}
}

function syncProviderIndicators(): void {
	el("hud-provider").textContent = state.settings.provider;
	el("hud-provider-pill").textContent = state.settings.provider;
	el("topbar-model-name").textContent = state.settings.model;
	el("hud-model").textContent = state.settings.model;
	syncHeaderModelSwitcher();
}

// ---- Suggested Option Chips (Wave 2C) ----

function renderSuggestedOptions(options?: string[]): void {
	const bar = el<HTMLDivElement>("suggested-options");
	bar.innerHTML = "";
	const list = (options ?? []).map((o) => o.trim()).filter(Boolean);
	if (!state.activeChat || list.length === 0) {
		bar.classList.add("hidden");
		return;
	}
	for (const optText of list) {
		const btn = document.createElement("button");
		btn.type = "button";
		btn.className = "option-chip";
		btn.setAttribute("data-testid", "option-chip");
		btn.textContent = optText;
		btn.addEventListener("click", () => {
			void sendPrompt(optText);
		});
		bar.appendChild(btn);
	}
	bar.classList.remove("hidden");
}

async function fetchSessionOptions(chatId: string): Promise<void> {
	try {
		const res = await apiJson<{ chatId: string; suggestedOptions?: string[] }>(
			`/api/chats/${encodeURIComponent(chatId)}/options`,
		);
		if (state.activeChat?.id === chatId) {
			state.activeChat.suggestedOptions = res.suggestedOptions ?? [];
			renderSuggestedOptions(state.activeChat.suggestedOptions);
		}
	} catch {
		// Ignore transient options lookup failures
	}
}

// ---- Tabbed Library Sidebar ----

function setActiveTab(tab: SidebarTab): void {
	state.activeTab = tab;
	const tabs: Array<{ id: SidebarTab; btnId: string; panelId: string }> = [
		{ id: "chats", btnId: "tab-chats", panelId: "panel-chats" },
		{ id: "characters", btnId: "tab-characters", panelId: "panel-characters" },
		{ id: "assets", btnId: "tab-assets", panelId: "panel-assets" },
	];
	for (const entry of tabs) {
		const isSelected = entry.id === tab;
		const btn = el(entry.btnId);
		const panel = el(entry.panelId);
		btn.classList.toggle("active", isSelected);
		btn.setAttribute("aria-selected", String(isSelected));
		panel.classList.toggle("hidden", !isSelected);
	}
}

function matchesFilter(text: string): boolean {
	const q = state.searchQuery.trim().toLowerCase();
	if (!q) return true;
	return text.toLowerCase().includes(q);
}

function createToggleSwitch(
	checked: boolean,
	ariaLabel: string,
	testId: string,
	onChange: (next: boolean) => void,
): HTMLLabelElement {
	const label = document.createElement("label");
	label.className = "toggle-switch";
	const input = document.createElement("input");
	input.type = "checkbox";
	input.checked = checked;
	input.setAttribute("aria-label", ariaLabel);
	input.setAttribute("data-testid", testId);
	input.addEventListener("change", () => onChange(input.checked));

	const track = document.createElement("span");
	track.className = "toggle-track";
	track.setAttribute("aria-hidden", "true");

	label.append(input, track);
	return label;
}

async function persistPresetSelection(presetId: string): Promise<void> {
	const originChatId = state.activeChat?.id ?? null;
	state.activePresetId = presetId;
	renderSidebar();
	try {
		state.settings = await apiJson<ProviderSettings>("/api/settings", {
			method: "PUT",
			body: JSON.stringify({ activePresetId: presetId }),
		});
		if (originChatId) {
			const updated = await apiJson<ChatDetail>(`/api/chats/${encodeURIComponent(originChatId)}`, {
				method: "PATCH",
				body: JSON.stringify({ presetId }),
			});
			const summary = state.chats.find((c) => c.id === updated.id);
			if (summary) summary.presetId = presetId;
			if (state.activeChat?.id === originChatId) {
				state.activeChat = updated;
			}
		}
		const presetName = presetId ? (findPresetById(presetId)?.name ?? presetId) : t("assets.defaultPreset");
		showToast(t("toast.activePreset", { name: presetName }), "info");
	} catch (error) {
		showToast(t("toast.presetPersistFailed", { error: (error as Error).message }), "error");
	}
}

async function exportPresetAsJson(preset: PresetSummary): Promise<void> {
	try {
		const { preset: fullPreset } = await apiJson<{ preset: Record<string, unknown> }>(
			`/api/presets/${encodeURIComponent(preset.id)}`,
		);
		const safeName = preset.name.replace(/[^a-zA-Z0-9._-]+/g, "_") || preset.id;
		downloadFile(`${safeName}.json`, JSON.stringify(fullPreset, null, 2), "application/json;charset=utf-8");
		showToast(t("toast.presetExported", { name: preset.name }), "success");
	} catch (error) {
		showToast(t("toast.presetPersistFailed", { error: (error as Error).message }), "error");
	}
}

function renderBuiltInExtensions(): void {
	const extList = document.getElementById("extensions-list") as HTMLUListElement | null;
	if (!extList) return;
	extList.innerHTML = "";
	const isZh = getLocale() === "zh-CN";
	const filtered = state.extensions.filter((ext) =>
		matchesFilter(`${ext.name} ${ext.displayName} ${ext.displayNameZh} ${ext.description} ${ext.descriptionZh}`),
	);
	for (const ext of filtered) {
		const li = document.createElement("li");
		li.className = "item-row";
		li.setAttribute("data-testid", `extension-item-${ext.id}`);

		const main = document.createElement("div");
		main.className = "item-main";

		const name = document.createElement("span");
		name.className = "item-name";
		name.textContent = isZh ? ext.displayNameZh : ext.displayName;

		const badges = document.createElement("div");
		badges.className = "item-badges";

		const statusBadge = document.createElement("span");
		statusBadge.className = "badge badge-enabled";
		statusBadge.textContent = t("assets.builtInEnabledBadge");
		badges.appendChild(statusBadge);

		if (ext.version) {
			const verBadge = document.createElement("span");
			verBadge.className = "badge";
			verBadge.textContent = `v${ext.version}`;
			badges.appendChild(verBadge);
		}

		const desc = document.createElement("span");
		desc.className = "extension-desc";
		desc.textContent = isZh ? ext.descriptionZh : ext.description;

		main.append(name, badges, desc);
		li.appendChild(main);
		extList.appendChild(li);
	}
}

async function refreshScriptsForCharacter(characterId?: string | null): Promise<void> {
	const query = characterId ? `?characterId=${encodeURIComponent(characterId)}` : "";
	try {
		const [tavernRes, regexRes] = await Promise.all([
			apiJson<{ scripts: TavernScriptSummary[] }>(`/api/tavern-scripts${query}`).catch(() => ({ scripts: [] })),
			apiJson<{ scripts: RegexScriptSummary[] }>(`/api/regex-scripts${query}`).catch(() => ({ scripts: [] })),
		]);
		state.tavernScripts = tavernRes.scripts ?? [];
		state.regexScripts = regexRes.scripts ?? [];
		renderTavernScriptsList();
		renderRegexScriptsList();
	} catch {
		// Non-fatal: keep previous script lists
	}
}

function renderTavernScriptsList(): void {
	const list = document.getElementById("tavern-script-list") as HTMLUListElement | null;
	if (!list) return;
	list.innerHTML = "";

	const filtered = state.tavernScripts.filter((s) => matchesFilter(`${s.name} ${s.info ?? ""}`));
	if (filtered.length === 0) {
		const empty = document.createElement("li");
		empty.className = "item-empty";
		empty.textContent =
			state.tavernScripts.length === 0 ? t("assets.noTavernScripts") : t("assets.noMatchingTavernScripts");
		list.appendChild(empty);
		return;
	}

	for (const script of filtered) {
		const runtime = state.tavernScriptStatuses[script.id];
		const li = document.createElement("li");
		li.className = `item-row${script.enabled ? "" : " disabled-asset"}`;
		li.setAttribute("data-testid", `tavern-script-item-${script.id}`);

		const main = document.createElement("div");
		main.className = "item-main";

		const name = document.createElement("span");
		name.className = "item-name";
		name.textContent = script.name;

		const badges = document.createElement("div");
		badges.className = "item-badges";

		const isCharScope = script.scope === "character" || script.scope.startsWith("character:");
		const scopeBadge = document.createElement("span");
		scopeBadge.className = `badge ${isCharScope ? "badge-scope-character" : "badge-scope-global"}`;
		scopeBadge.textContent = isCharScope ? t("assets.scopeCharacter") : t("assets.scopeGlobal");
		badges.appendChild(scopeBadge);

		if (script.isEsModule || runtime?.isEsModule) {
			const esmBadge = document.createElement("span");
			esmBadge.className = "badge badge-builtin";
			esmBadge.textContent = t("assets.scriptEsmBadge");
			badges.appendChild(esmBadge);
		}

		if (script.enabled && runtime) {
			const statusBadge = document.createElement("span");
			statusBadge.setAttribute("data-testid", `tavern-script-status-${script.id}`);
			if (runtime.status === "loaded") {
				statusBadge.className = "badge badge-enabled";
				statusBadge.textContent = t("assets.scriptLoadedBadge");
			} else if (runtime.status === "error") {
				statusBadge.className = "badge badge-error";
				statusBadge.textContent = t("assets.scriptErrorBadge");
			} else {
				statusBadge.className = "badge";
				statusBadge.textContent = t("assets.scriptLoadingBadge");
			}
			badges.appendChild(statusBadge);
		}

		main.append(name, badges);

		if (runtime?.status === "error" && runtime.error) {
			const errEl = document.createElement("span");
			errEl.className = "script-error-detail";
			errEl.textContent = runtime.error;
			main.appendChild(errEl);
		}

		const controls = document.createElement("div");
		controls.className = "item-actions";

		if (script.enabled && runtime?.hasUi) {
			const openUiBtn = document.createElement("button");
			openUiBtn.type = "button";
			openUiBtn.className = "btn btn-xs btn-secondary";
			openUiBtn.textContent = t("assets.scriptOpenUi");
			openUiBtn.setAttribute("data-testid", `tavern-script-open-ui-${script.id}`);
			openUiBtn.addEventListener("click", () => {
				setScriptUiDockExpanded(true, true);
				const slot = document.querySelector<HTMLElement>(
					`.tavern-script-runner-slot[data-script-id="${CSS.escape(script.id)}"]`,
				);
				if (slot) {
					slot.classList.remove("is-collapsed");
					slot.scrollIntoView({ behavior: "smooth", block: "nearest" });
					const iframe = slot.querySelector<HTMLIFrameElement>("iframe.tavern-script-runner");
					iframe?.focus();
				}
			});
			controls.appendChild(openUiBtn);
		}

		const editBtn = document.createElement("button");
		editBtn.type = "button";
		editBtn.className = "btn btn-xs btn-ghost";
		editBtn.textContent = t("sidebar.edit");
		editBtn.setAttribute("data-testid", `tavern-script-edit-${script.id}`);
		editBtn.addEventListener("click", () => openTavernScriptEditor(script));
		controls.appendChild(editBtn);

		const toggleBtn = document.createElement("button");
		toggleBtn.type = "button";
		toggleBtn.className = `btn btn-xs ${script.enabled ? "btn-primary" : "btn-ghost"}`;
		toggleBtn.textContent = script.enabled ? t("assets.on") : t("assets.off");
		toggleBtn.setAttribute("data-testid", `tavern-script-toggle-${script.id}`);
		toggleBtn.addEventListener("click", async () => {
			const nextEnabled = !script.enabled;
			const charQuery =
				script.scope === "character" && (script.characterId ?? state.activeChat?.characterId ?? state.activeCharacterId)
					? `?characterId=${encodeURIComponent(script.characterId ?? state.activeChat?.characterId ?? state.activeCharacterId ?? "")}`
					: "";
			try {
				await apiJson(
					`/api/tavern-scripts/${encodeURIComponent(script.scope)}/${encodeURIComponent(script.id)}${charQuery}`,
					{
						method: "PATCH",
						body: JSON.stringify({ enabled: nextEnabled }),
					},
				);
				showToast(
					t("toast.scriptToggled", {
						name: script.name,
						state: nextEnabled ? t("toast.enabled") : t("toast.disabled"),
					}),
					"info",
				);
				await refreshScriptsForCharacter(state.activeChat?.characterId ?? state.activeCharacterId);
				if (state.activeChat) {
					await openChat(state.activeChat.id, { preserveScroll: true });
				}
			} catch (error) {
				showToast(t("toast.scriptUpdateFailed", { error: (error as Error).message }), "error");
			}
		});
		controls.appendChild(toggleBtn);

		const delBtn = document.createElement("button");
		delBtn.type = "button";
		delBtn.className = "btn btn-xs btn-ghost danger-text";
		delBtn.textContent = "×";
		delBtn.setAttribute("aria-label", `Delete script ${script.name}`);
		delBtn.setAttribute("data-testid", `tavern-script-delete-${script.id}`);
		delBtn.addEventListener("click", async () => {
			if (!(await confirmDeleteAsset("confirm.deleteScriptTitle", "confirm.deleteScriptDesc", script.name))) return;
			const charQuery =
				script.scope === "character" && (script.characterId ?? state.activeChat?.characterId ?? state.activeCharacterId)
					? `?characterId=${encodeURIComponent(script.characterId ?? state.activeChat?.characterId ?? state.activeCharacterId ?? "")}`
					: "";
			try {
				await apiJson(
					`/api/tavern-scripts/${encodeURIComponent(script.scope)}/${encodeURIComponent(script.id)}${charQuery}`,
					{ method: "DELETE" },
				);
				showToast(t("toast.scriptDeleted", { name: script.name }), "info");
				await refreshScriptsForCharacter(state.activeChat?.characterId ?? state.activeCharacterId);
				if (state.activeChat) {
					await openChat(state.activeChat.id, { preserveScroll: true });
				}
			} catch (error) {
				showToast(t("toast.scriptUpdateFailed", { error: (error as Error).message }), "error");
			}
		});
		controls.appendChild(delBtn);

		li.append(main, controls);
		list.appendChild(li);
	}
}

function renderRegexScriptsList(): void {
	const list = document.getElementById("regex-script-list") as HTMLUListElement | null;
	if (!list) return;
	list.innerHTML = "";

	const filtered = state.regexScripts.filter((s) => matchesFilter(`${s.scriptName} ${s.findRegex}`));
	if (filtered.length === 0) {
		const empty = document.createElement("li");
		empty.className = "item-empty";
		empty.textContent =
			state.regexScripts.length === 0 ? t("assets.noRegexScripts") : t("assets.noMatchingRegexScripts");
		list.appendChild(empty);
		return;
	}

	for (const script of filtered) {
		const enabled = !script.disabled;
		const li = document.createElement("li");
		li.className = `item-row${enabled ? "" : " disabled-asset"}`;
		li.setAttribute("data-testid", `regex-script-item-${script.id}`);

		const main = document.createElement("div");
		main.className = "item-main";

		const name = document.createElement("span");
		name.className = "item-name";
		name.textContent = script.scriptName || script.id;

		const badges = document.createElement("div");
		badges.className = "item-badges";

		const isCharScope = script.scope === "character" || script.scope.startsWith("character:");
		const isModuleScope = script.scope === "module" || script.scope.startsWith("module:");
		const scopeBadge = document.createElement("span");
		scopeBadge.className = `badge ${isCharScope ? "badge-scope-character" : "badge-scope-global"}`;
		scopeBadge.textContent = isCharScope
			? t("assets.scopeCharacter")
			: isModuleScope
				? t("assets.modules")
				: t("assets.scopeGlobal");
		badges.appendChild(scopeBadge);

		main.append(name, badges);

		const controls = document.createElement("div");
		controls.className = "item-actions";

		if (!isModuleScope) {
			const editBtn = document.createElement("button");
			editBtn.type = "button";
			editBtn.className = "btn btn-xs btn-ghost";
			editBtn.textContent = t("sidebar.edit");
			editBtn.setAttribute("data-testid", `regex-script-edit-${script.id}`);
			editBtn.addEventListener("click", () => openRegexScriptEditor(script));
			controls.appendChild(editBtn);

			const toggleBtn = document.createElement("button");
			toggleBtn.type = "button";
			toggleBtn.className = `btn btn-xs ${enabled ? "btn-primary" : "btn-ghost"}`;
			toggleBtn.textContent = enabled ? t("assets.on") : t("assets.off");
			toggleBtn.setAttribute("data-testid", `regex-script-toggle-${script.id}`);
			toggleBtn.addEventListener("click", async () => {
				const nextDisabled = enabled;
				const activeCharId = state.activeChat?.characterId ?? state.activeCharacterId ?? "";
				const charQuery =
					script.scope === "character" && activeCharId ? `?characterId=${encodeURIComponent(activeCharId)}` : "";
				try {
					await apiJson(
						`/api/regex-scripts/${encodeURIComponent(script.scope)}/${encodeURIComponent(script.id)}${charQuery}`,
						{
							method: "PATCH",
							body: JSON.stringify({ disabled: nextDisabled }),
						},
					);
					showToast(
						t("toast.regexToggled", {
							name: script.scriptName || script.id,
							state: !nextDisabled ? t("toast.enabled") : t("toast.disabled"),
						}),
						"info",
					);
					await refreshScriptsForCharacter(activeCharId || null);
					if (state.activeChat) {
						await openChat(state.activeChat.id, { preserveScroll: true });
					}
				} catch (error) {
					showToast(t("toast.regexUpdateFailed", { error: (error as Error).message }), "error");
				}
			});
			controls.appendChild(toggleBtn);

			const delBtn = document.createElement("button");
			delBtn.type = "button";
			delBtn.className = "btn btn-xs btn-ghost danger-text";
			delBtn.textContent = "×";
			delBtn.setAttribute("aria-label", `Delete regex ${script.scriptName || script.id}`);
			delBtn.setAttribute("data-testid", `regex-script-delete-${script.id}`);
			delBtn.addEventListener("click", async () => {
				const displayName = script.scriptName || script.id;
				if (!(await confirmDeleteAsset("confirm.deleteRegexTitle", "confirm.deleteRegexDesc", displayName))) return;
				const activeCharId = state.activeChat?.characterId ?? state.activeCharacterId ?? "";
				const charQuery =
					script.scope === "character" && activeCharId ? `?characterId=${encodeURIComponent(activeCharId)}` : "";
				try {
					await apiJson(
						`/api/regex-scripts/${encodeURIComponent(script.scope)}/${encodeURIComponent(script.id)}${charQuery}`,
						{ method: "DELETE" },
					);
					showToast(t("toast.regexDeleted", { name: script.scriptName || script.id }), "info");
					await refreshScriptsForCharacter(activeCharId || null);
					if (state.activeChat) {
						await openChat(state.activeChat.id, { preserveScroll: true });
					}
				} catch (error) {
					showToast(t("toast.regexUpdateFailed", { error: (error as Error).message }), "error");
				}
			});
			controls.appendChild(delBtn);
		}

		li.append(main, controls);
		list.appendChild(li);
	}
}

function renderSidebar(): void {
	el("tab-count-chats").textContent = String(state.chats.length);
	el("tab-count-characters").textContent = String(state.characters.length);
	el("tab-count-assets").textContent = String(
		state.presets.length + state.builtInPresets.length + state.lorebooks.length + state.modules.length,
	);

	// 1. Chats
	const chatList = el<HTMLUListElement>("chat-list");
	chatList.innerHTML = "";
	const filteredChats = state.chats.filter((c) => matchesFilter(c.title || c.id));
	if (filteredChats.length === 0) {
		const empty = document.createElement("li");
		empty.className = "item-empty";
		empty.textContent = state.chats.length === 0 ? t("sidebar.emptyChats") : t("sidebar.noMatchingChats");
		chatList.appendChild(empty);
	} else {
		for (const chat of filteredChats) {
			const li = document.createElement("li");
			li.className = `item-row clickable${state.activeChat?.id === chat.id ? " active" : ""}`;
			li.setAttribute("data-testid", `chat-item-${chat.id}`);

			const char = state.characters.find((c) => c.id === chat.characterId);
			const identity = document.createElement("div");
			identity.className = "item-row-identity";
			identity.appendChild(createAvatarElement(char?.name ?? chat.title ?? "C", char?.avatarUrl, "sm"));

			const main = document.createElement("div");
			main.className = "item-main";
			const nameBtn = document.createElement("button");
			nameBtn.type = "button";
			nameBtn.className = "item-name-btn";
			nameBtn.textContent = chat.title || `Chat ${chat.id.slice(0, 8)}`;
			const openThisChat = async () => {
				clearErrorBanner();
				await openChat(chat.id);
				closeAllMobileDrawers();
			};
			nameBtn.addEventListener("click", async (ev) => {
				ev.stopPropagation();
				await openThisChat();
			});
			li.addEventListener("click", async (ev) => {
				if ((ev.target as HTMLElement | null)?.closest("button")) return;
				await openThisChat();
			});
			main.appendChild(nameBtn);

			if (typeof chat.messageCount === "number") {
				const badges = document.createElement("div");
				badges.className = "item-badges";
				const countBadge = document.createElement("span");
				countBadge.className = "badge";
				countBadge.textContent = t("sidebar.msgCount", { count: chat.messageCount });
				badges.appendChild(countBadge);
				main.appendChild(badges);
			}

			identity.appendChild(main);

			const delBtn = document.createElement("button");
			delBtn.type = "button";
			delBtn.className = "item-delete";
			delBtn.textContent = "✕";
			delBtn.setAttribute("aria-label", `${t("confirm.deleteChatTitle")} ${chat.title || chat.id}`);
			delBtn.setAttribute("data-testid", `delete-chat-${chat.id}`);
			delBtn.addEventListener("click", async (ev) => {
				ev.stopPropagation();
				const confirmed = await confirmAction({
					title: t("confirm.deleteChatTitle"),
					description: t("confirm.deleteChatDesc", { name: chat.title || chat.id }),
					confirmLabel: t("confirm.deleteChatTitle"),
				});
				if (!confirmed) return;
				if (state.streamingChatId === chat.id && state.abortController) {
					state.navigationSeq++;
					state.abortController.abort();
				}
				try {
					await apiJson(`/api/chats/${encodeURIComponent(chat.id)}`, { method: "DELETE" });
					if (state.activeChat?.id === chat.id) {
						state.activeChat = null;
					}
					showToast(t("toast.chatDeleted"), "info");
					await refreshAll();
				} catch (error) {
					showToast(t("toast.chatDeleteFailed", { error: (error as Error).message }), "error");
				}
			});

			li.append(identity, delBtn);
			chatList.appendChild(li);
		}
	}

	// 2. Characters
	const charList = el<HTMLUListElement>("character-list");
	charList.innerHTML = "";
	const filteredChars = state.characters.filter((c) => matchesFilter(c.name));
	if (filteredChars.length === 0) {
		const empty = document.createElement("li");
		empty.className = "item-empty";
		empty.textContent =
			state.characters.length === 0 ? t("sidebar.emptyCharacters") : t("sidebar.noMatchingCharacters");
		charList.appendChild(empty);
	} else {
		for (const char of filteredChars) {
			const li = document.createElement("li");
			li.className = `item-row clickable${char.id === state.activeCharacterId ? " active" : ""}`;
			li.setAttribute("data-testid", `character-item-${char.id}`);

			const identity = document.createElement("div");
			identity.className = "item-row-identity";
			identity.appendChild(createAvatarElement(char.name, char.avatarUrl, "sm"));

			const main = document.createElement("div");
			main.className = "item-main";
			const nameBtn = document.createElement("button");
			nameBtn.type = "button";
			nameBtn.className = "item-name-btn";
			nameBtn.textContent = char.name;
			nameBtn.addEventListener("click", () => {
				state.activeCharacterId = char.id;
				renderSidebar();
			});
			main.appendChild(nameBtn);
			identity.appendChild(main);

			const controls = document.createElement("div");
			controls.className = "item-controls";

			const boundLorebook = getCharacterPrimaryLorebook(char);
			if (boundLorebook) {
				const loreBtn = document.createElement("button");
				loreBtn.type = "button";
				loreBtn.className = "char-lorebook-btn";
				loreBtn.textContent = "📖";
				loreBtn.title = t("sidebar.openCharLorebookTitle", { name: boundLorebook.name });
				loreBtn.setAttribute(
					"aria-label",
					t("sidebar.openCharLorebookAria", { name: boundLorebook.name, charName: char.name }),
				);
				loreBtn.setAttribute("data-testid", `char-lorebook-btn-${char.id}`);
				loreBtn.addEventListener("click", (ev) => {
					ev.stopPropagation();
					void openLorebookEditor(boundLorebook.id);
				});
				controls.appendChild(loreBtn);
			}

			const editBtn = document.createElement("button");
			editBtn.type = "button";
			editBtn.className = "btn btn-xs btn-ghost";
			editBtn.textContent = t("sidebar.edit");
			editBtn.setAttribute("aria-label", `${t("sidebar.edit")} ${char.name}`);
			editBtn.setAttribute("data-testid", `edit-character-${char.id}`);
			editBtn.addEventListener("click", (ev) => {
				ev.stopPropagation();
				void openCharacterEditor(char.id);
			});

			const startBtn = document.createElement("button");
			startBtn.type = "button";
			startBtn.className = "btn btn-xs btn-secondary";
			startBtn.textContent = t("sidebar.chat");
			startBtn.setAttribute("aria-label", t("sidebar.startChatAria", { name: char.name }));
			startBtn.addEventListener("click", async (ev) => {
				ev.stopPropagation();
				state.activeCharacterId = char.id;
				await createNewChat(char.id);
				closeAllMobileDrawers();
			});

			const delBtn = document.createElement("button");
			delBtn.type = "button";
			delBtn.className = "item-delete";
			delBtn.textContent = "✕";
			delBtn.setAttribute("aria-label", `${t("confirm.deleteCharTitle")} ${char.name}`);
			delBtn.setAttribute("data-testid", `delete-character-${char.id}`);
			delBtn.addEventListener("click", async (ev) => {
				ev.stopPropagation();
				const confirmed = await confirmAction({
					title: t("confirm.deleteCharTitle"),
					description: t("confirm.deleteCharDesc", { name: char.name }),
					confirmLabel: t("confirm.deleteCharTitle"),
				});
				if (!confirmed) return;
				if (state.abortController && state.streamingChatId) {
					const streamingSummary = state.chats.find((c) => c.id === state.streamingChatId);
					if (
						streamingSummary?.characterId === char.id ||
						(state.activeChat?.id === state.streamingChatId && state.activeChat.characterId === char.id)
					) {
						state.navigationSeq++;
						state.abortController.abort();
					}
				}
				try {
					const res = await apiJson<{ deleted: boolean; deletedChatIds?: string[] }>(
						`/api/characters/${encodeURIComponent(char.id)}`,
						{ method: "DELETE" },
					);
					if (state.activeCharacterId === char.id) {
						state.activeCharacterId = null;
					}
					if (
						state.activeChat &&
						(state.activeChat.characterId === char.id || res.deletedChatIds?.includes(state.activeChat.id))
					) {
						state.activeChat = null;
					}
					showToast(t("toast.charDeleted", { name: char.name }), "info");
					await refreshAll();
				} catch (error) {
					showToast(t("toast.charDeleteFailed", { error: (error as Error).message }), "error");
				}
			});

			controls.append(editBtn, startBtn, delBtn);
			li.append(identity, controls);
			charList.appendChild(li);
		}
	}

	// 3. Assets: Presets (User-imported + Built-in Starter Presets)
	const presetSelect = el<HTMLSelectElement>("preset-select");
	if (state.activePresetId && !findPresetById(state.activePresetId)) {
		state.activePresetId = "";
	}
	presetSelect.innerHTML = "";
	const defaultOpt = document.createElement("option");
	defaultOpt.value = "";
	defaultOpt.textContent = t("assets.defaultPreset");
	if (!state.activePresetId) defaultOpt.selected = true;
	presetSelect.appendChild(defaultOpt);

	if (state.builtInPresets.length > 0) {
		const builtInGroup = document.createElement("optgroup");
		builtInGroup.label = t("assets.builtInPresetsGroup");
		for (const preset of state.builtInPresets) {
			const opt = document.createElement("option");
			opt.value = preset.id;
			opt.textContent = preset.name;
			if (preset.id === state.activePresetId) opt.selected = true;
			builtInGroup.appendChild(opt);
		}
		presetSelect.appendChild(builtInGroup);
	}

	if (state.presets.length > 0) {
		const customGroup = document.createElement("optgroup");
		customGroup.label = t("assets.customPresetsGroup");
		for (const preset of state.presets) {
			const opt = document.createElement("option");
			opt.value = preset.id;
			opt.textContent = preset.name;
			if (preset.id === state.activePresetId) opt.selected = true;
			customGroup.appendChild(opt);
		}
		presetSelect.appendChild(customGroup);
	}
	presetSelect.value = state.activePresetId;

	const presetList = el<HTMLUListElement>("preset-list");
	presetList.innerHTML = "";
	const filteredUserPresets = state.presets.filter((p) => matchesFilter(p.name));
	const filteredBuiltInPresets = state.builtInPresets.filter((p) => matchesFilter(p.name));
	const allFilteredPresets: Array<PresetSummary & { builtIn: boolean }> = [
		...filteredUserPresets.map((p) => ({ ...p, builtIn: false })),
		...filteredBuiltInPresets.map((p) => ({ ...p, builtIn: true })),
	];

	if (allFilteredPresets.length === 0) {
		const empty = document.createElement("li");
		empty.className = "item-empty";
		empty.textContent =
			state.presets.length === 0 && state.builtInPresets.length === 0
				? t("assets.noCustomPresets")
				: t("assets.noMatchingPresets");
		presetList.appendChild(empty);
	} else {
		for (const preset of allFilteredPresets) {
			const isActive = preset.id === state.activePresetId;
			const li = document.createElement("li");
			li.className = `item-row${isActive ? " active" : ""}`;
			li.setAttribute("data-testid", `preset-item-${preset.id}`);

			const main = document.createElement("div");
			main.className = "item-main";
			const nameBtn = document.createElement("button");
			nameBtn.type = "button";
			nameBtn.className = "item-name-btn";
			nameBtn.textContent = preset.name;
			nameBtn.addEventListener("click", () => {
				void persistPresetSelection(preset.id);
			});
			main.appendChild(nameBtn);

			if (preset.builtIn || isActive) {
				const badges = document.createElement("div");
				badges.className = "item-badges";
				if (preset.builtIn) {
					const b = document.createElement("span");
					b.className = "badge badge-builtin";
					b.textContent = t("assets.builtInBadge");
					badges.appendChild(b);
				}
				if (isActive) {
					const a = document.createElement("span");
					a.className = "badge badge-active";
					a.textContent = t("assets.activeBadge");
					badges.appendChild(a);
				}
				main.appendChild(badges);
			}

			if (preset.builtIn) {
				const exportBtn = document.createElement("button");
				exportBtn.type = "button";
				exportBtn.className = "btn btn-xs btn-ghost";
				exportBtn.textContent = t("assets.exportJson");
				exportBtn.setAttribute("aria-label", t("assets.exportPresetAria", { name: preset.name }));
				exportBtn.setAttribute("data-testid", `export-preset-${preset.id}`);
				exportBtn.addEventListener("click", () => {
					void exportPresetAsJson(preset);
				});
				li.append(main, exportBtn);
			} else {
				const delBtn = document.createElement("button");
				delBtn.type = "button";
				delBtn.className = "item-delete";
				delBtn.textContent = "✕";
				delBtn.setAttribute("aria-label", `${t("confirm.deletePresetTitle")} ${preset.name}`);
				delBtn.setAttribute("data-testid", `delete-preset-${preset.id}`);
				delBtn.addEventListener("click", async () => {
					if (!(await confirmDeleteAsset("confirm.deletePresetTitle", "confirm.deletePresetDesc", preset.name))) return;
					try {
						await apiJson(`/api/presets/${encodeURIComponent(preset.id)}`, { method: "DELETE" });
						if (state.activePresetId === preset.id) {
							state.activePresetId = "";
						}
						showToast(t("toast.presetDeleted", { name: preset.name }), "info");
						await refreshAll();
					} catch (error) {
						showToast(t("toast.presetDeleteFailed", { error: (error as Error).message }), "error");
					}
				});
				li.append(main, delBtn);
			}

			presetList.appendChild(li);
		}
	}

	// 3b. Assets: Built-in Extensions
	renderBuiltInExtensions();
	renderTavernScriptsList();
	renderRegexScriptsList();

	// 4. Assets: Lorebooks
	const loreList = el<HTMLUListElement>("lorebook-list");
	loreList.innerHTML = "";
	const activeCharId = state.activeChat?.characterId ?? state.activeCharacterId ?? undefined;
	const activeChar = activeCharId ? state.characters.find((c) => c.id === activeCharId) : undefined;
	const filteredLorebooks = state.lorebooks
		.filter((b) => matchesFilter(b.name))
		.sort((a, b) => {
			const aActive = isLorebookBoundToCharacter(a, activeChar) ? 1 : 0;
			const bActive = isLorebookBoundToCharacter(b, activeChar) ? 1 : 0;
			if (aActive !== bActive) return bActive - aActive;
			const aChar = a.scope === "character" ? 1 : 0;
			const bChar = b.scope === "character" ? 1 : 0;
			if (aChar !== bChar) return bChar - aChar;
			return a.name.localeCompare(b.name);
		});
	if (filteredLorebooks.length === 0) {
		const empty = document.createElement("li");
		empty.className = "item-empty";
		empty.textContent = state.lorebooks.length === 0 ? t("assets.noLorebooks") : t("assets.noMatchingLorebooks");
		loreList.appendChild(empty);
	} else {
		for (const book of filteredLorebooks) {
			const enabled = book.enabled !== false;
			const isBoundActive = isLorebookBoundToCharacter(book, activeChar);
			const isCharScope = book.scope === "character";
			const boundChar = book.boundCharacterId
				? state.characters.find((c) => c.id === book.boundCharacterId)
				: undefined;
			const li = document.createElement("li");
			li.className = `item-row${enabled ? "" : " disabled-asset"}${isBoundActive ? " lorebook-bound-active" : ""}`;
			li.setAttribute("data-testid", `lorebook-item-${book.id}`);

			const main = document.createElement("div");
			main.className = "item-main";
			const name = document.createElement("span");
			name.className = "item-name";
			name.textContent = book.name;
			const badges = document.createElement("div");
			badges.className = "item-badges";

			const scopeBtn = document.createElement("button");
			scopeBtn.type = "button";
			scopeBtn.className = `badge-scope-btn ${isCharScope ? "badge-scope-character" : "badge-scope-global"}`;
			scopeBtn.title = t("assets.scopeToggleTitle");
			scopeBtn.setAttribute("data-testid", `lorebook-scope-badge-${book.id}`);
			scopeBtn.textContent = isCharScope
				? boundChar
					? t("assets.scopeBound", { name: boundChar.name })
					: t("assets.scopeCharacter")
				: t("assets.scopeGlobal");
			scopeBtn.addEventListener("click", async () => {
				const nextScope = isCharScope ? "global" : "character";
				const nextBoundCharId = nextScope === "character" ? (book.boundCharacterId ?? activeChar?.id) : undefined;
				try {
					await apiJson(`/api/lorebooks/${encodeURIComponent(book.id)}`, {
						method: "PATCH",
						body: JSON.stringify({
							scope: nextScope,
							...(nextScope === "character" && nextBoundCharId
								? { boundCharacterId: nextBoundCharId }
								: { boundCharacterId: null }),
						}),
					});
					await refreshAll();
					showToast(
						t("toast.lorebookScopeUpdated", {
							name: book.name,
							scope: nextScope === "character" ? t("assets.scopeCharacter") : t("assets.scopeGlobal"),
						}),
						"info",
					);
				} catch (error) {
					showToast(t("toast.lorebookUpdateFailed", { error: (error as Error).message }), "error");
					await refreshAll();
				}
			});

			const countBadge = document.createElement("span");
			countBadge.className = "badge";
			countBadge.textContent = t("assets.entriesCount", { count: book.entryCount ?? 0 });
			const statusBadge = document.createElement("span");
			statusBadge.className = `badge${enabled ? " badge-active" : ""}`;
			statusBadge.textContent = enabled ? t("assets.on") : t("assets.off");
			badges.append(scopeBtn, countBadge, statusBadge);
			main.append(name, badges);

			const controls = document.createElement("div");
			controls.className = "item-controls";

			const editBtn = document.createElement("button");
			editBtn.type = "button";
			editBtn.className = "btn btn-xs btn-ghost";
			editBtn.textContent = t("sidebar.edit");
			editBtn.setAttribute("aria-label", `${t("sidebar.edit")} ${book.name}`);
			editBtn.setAttribute("data-testid", `edit-lorebook-${book.id}`);
			editBtn.addEventListener("click", () => {
				void openLorebookEditor(book.id);
			});

			const toggle = createToggleSwitch(
				enabled,
				`Toggle lorebook ${book.name}`,
				`toggle-lorebook-${book.id}`,
				async (nextEnabled) => {
					try {
						await apiJson(`/api/lorebooks/${encodeURIComponent(book.id)}`, {
							method: "PATCH",
							body: JSON.stringify({ enabled: nextEnabled }),
						});
						book.enabled = nextEnabled;
						renderSidebar();
						showToast(
							t("toast.lorebookToggled", {
								name: book.name,
								state: nextEnabled ? t("toast.enabled") : t("toast.disabled"),
							}),
							"info",
						);
					} catch (error) {
						showToast(t("toast.lorebookUpdateFailed", { error: (error as Error).message }), "error");
						await refreshAll();
					}
				},
			);

			const delBtn = document.createElement("button");
			delBtn.type = "button";
			delBtn.className = "item-delete";
			delBtn.textContent = "✕";
			delBtn.setAttribute("aria-label", `${t("confirm.deleteLorebookTitle")} ${book.name}`);
			delBtn.setAttribute("data-testid", `delete-lorebook-${book.id}`);
			delBtn.addEventListener("click", async () => {
				if (!(await confirmDeleteAsset("confirm.deleteLorebookTitle", "confirm.deleteLorebookDesc", book.name))) return;
				try {
					await apiJson(`/api/lorebooks/${encodeURIComponent(book.id)}`, { method: "DELETE" });
					showToast(t("toast.lorebookDeleted", { name: book.name }), "info");
					await refreshAll();
				} catch (error) {
					showToast(t("toast.lorebookDeleteFailed", { error: (error as Error).message }), "error");
				}
			});

			controls.append(editBtn, toggle, delBtn);
			li.append(main, controls);
			loreList.appendChild(li);
		}
	}

	// 5. Assets: Modules
	const modList = el<HTMLUListElement>("module-list");
	modList.innerHTML = "";
	const filteredModules = state.modules.filter((m) => matchesFilter(m.name));
	if (filteredModules.length === 0) {
		const empty = document.createElement("li");
		empty.className = "item-empty";
		empty.textContent = state.modules.length === 0 ? t("assets.noModules") : t("assets.noMatchingModules");
		modList.appendChild(empty);
	} else {
		for (const mod of filteredModules) {
			const enabled = mod.enabled !== false;
			const li = document.createElement("li");
			li.className = `item-row${enabled ? "" : " disabled-asset"}`;
			li.setAttribute("data-testid", `module-item-${mod.id}`);

			const main = document.createElement("div");
			main.className = "item-main";
			const name = document.createElement("span");
			name.className = "item-name";
			name.textContent = mod.name;
			const badges = document.createElement("div");
			badges.className = "item-badges";
			const statusBadge = document.createElement("span");
			statusBadge.className = `badge${enabled ? " badge-active" : ""}`;
			statusBadge.textContent = enabled ? t("assets.on") : t("assets.off");
			badges.appendChild(statusBadge);
			if ((mod.regexCount ?? 0) > 0) {
				const b = document.createElement("span");
				b.className = "badge";
				b.textContent = t("assets.regexCount", { count: mod.regexCount ?? 0 });
				badges.appendChild(b);
			}
			if ((mod.triggerCount ?? 0) > 0) {
				const b = document.createElement("span");
				b.className = "badge";
				b.textContent = t("assets.triggerCount", { count: mod.triggerCount ?? 0 });
				badges.appendChild(b);
			}
			if (mod.lorebookId) {
				const b = document.createElement("span");
				b.className = "badge";
				b.textContent = t("assets.lorebookBadge");
				badges.appendChild(b);
			}
			main.append(name, badges);

			const controls = document.createElement("div");
			controls.className = "item-controls";

			const toggle = createToggleSwitch(
				enabled,
				`Toggle module ${mod.name}`,
				`toggle-module-${mod.id}`,
				async (nextEnabled) => {
					try {
						await apiJson(`/api/modules/${encodeURIComponent(mod.id)}`, {
							method: "PATCH",
							body: JSON.stringify({ enabled: nextEnabled }),
						});
						mod.enabled = nextEnabled;
						renderSidebar();
						showToast(
							t("toast.moduleToggled", {
								name: mod.name,
								state: nextEnabled ? t("toast.enabled") : t("toast.disabled"),
							}),
							"info",
						);
					} catch (error) {
						showToast(t("toast.moduleUpdateFailed", { error: (error as Error).message }), "error");
						await refreshAll();
					}
				},
			);

			const delBtn = document.createElement("button");
			delBtn.type = "button";
			delBtn.className = "item-delete";
			delBtn.textContent = "✕";
			delBtn.setAttribute("aria-label", `${t("confirm.deleteModuleTitle")} ${mod.name}`);
			delBtn.setAttribute("data-testid", `delete-module-${mod.id}`);
			delBtn.addEventListener("click", async () => {
				if (!(await confirmDeleteAsset("confirm.deleteModuleTitle", "confirm.deleteModuleDesc", mod.name))) return;
				try {
					await apiJson(`/api/modules/${encodeURIComponent(mod.id)}`, { method: "DELETE" });
					showToast(t("toast.moduleDeleted", { name: mod.name }), "info");
					await refreshAll();
				} catch (error) {
					showToast(t("toast.moduleDeleteFailed", { error: (error as Error).message }), "error");
				}
			});

			controls.append(toggle, delBtn);
			li.append(main, controls);
			modList.appendChild(li);
		}
	}
}

// ---- Message Rendering, Steered Retry, Copy, Fork, Continue & Inline Editor ----

function buildMessageElement(
	msg: RenderedMessage,
	options: { isLastAssistant?: boolean; messageIndex?: number } = {},
): HTMLDivElement {
	const card = document.createElement("div");
	card.className = `message role-${msg.role} mes`;
	card.dataset.messageId = msg.id;
	if (typeof options.messageIndex === "number") {
		card.setAttribute("mesid", String(options.messageIndex));
	}
	card.setAttribute("is_user", msg.role === "user" ? "true" : "false");
	card.setAttribute("is_system", msg.role === "system" ? "true" : "false");
	card.setAttribute("data-testid", "message-item");

	const header = document.createElement("div");
	header.className = "message-header";

	const authorWrap = document.createElement("div");
	authorWrap.className = "message-author-wrap";
	const displayAuthor =
		msg.name ||
		(msg.role === "user"
			? state.settings.userName || t("msg.you")
			: msg.role === "assistant"
				? t("msg.assistant")
				: t("msg.system"));
	const activeChar = findActiveCharacter();
	const avatarUrl = msg.role === "assistant" ? activeChar?.avatarUrl : undefined;
	authorWrap.appendChild(createAvatarElement(displayAuthor, avatarUrl, "sm"));

	const author = document.createElement("span");
	author.className = "message-author";
	author.textContent = displayAuthor;
	authorWrap.appendChild(author);
	header.appendChild(authorWrap);

	const actions = document.createElement("div");
	actions.className = "message-actions";

	if (msg.swipes && msg.swipes.length > 1) {
		const prevSwipe = document.createElement("button");
		prevSwipe.type = "button";
		prevSwipe.className = "msg-btn";
		prevSwipe.textContent = "◀";
		prevSwipe.setAttribute("aria-label", t("msg.prevSwipeAria"));
		prevSwipe.setAttribute("data-testid", "msg-swipe-prev-btn");
		prevSwipe.addEventListener(
			"click",
			() => void mutateMessage({ action: "swipe", messageId: msg.id, direction: -1 }),
		);

		const swipeLabel = document.createElement("span");
		swipeLabel.className = "swipe-counter";
		swipeLabel.setAttribute("data-testid", "msg-swipe-count");
		swipeLabel.textContent = `${msg.swipeId + 1}/${msg.swipes.length}`;

		const nextSwipe = document.createElement("button");
		nextSwipe.type = "button";
		nextSwipe.className = "msg-btn";
		nextSwipe.textContent = "▶";
		nextSwipe.setAttribute("aria-label", t("msg.nextSwipeAria"));
		nextSwipe.setAttribute("data-testid", "msg-swipe-next-btn");
		nextSwipe.addEventListener("click", () => void mutateMessage({ action: "swipe", messageId: msg.id, direction: 1 }));

		actions.append(prevSwipe, swipeLabel, nextSwipe);
	}

	if (options.isLastAssistant && !msg.id.startsWith("pending-")) {
		const continueBtn = document.createElement("button");
		continueBtn.type = "button";
		continueBtn.className = "msg-btn";
		continueBtn.textContent = t("msg.continue");
		continueBtn.title = t("msg.continueTitle");
		continueBtn.setAttribute("data-testid", "msg-continue-btn");
		continueBtn.addEventListener("click", () => {
			void continueLastAssistant(msg.id);
		});

		const regenBtn = document.createElement("button");
		regenBtn.type = "button";
		regenBtn.className = "msg-btn regen-btn";
		regenBtn.textContent = t("msg.regenerate");
		regenBtn.title = t("msg.regenerateTitle");
		regenBtn.setAttribute("data-testid", "msg-regen-btn");
		regenBtn.addEventListener("click", () => {
			void regenerateLastAssistant(msg.id);
		});

		actions.append(continueBtn, regenBtn);
	}

	if (msg.role === "assistant" && !msg.id.startsWith("pending-")) {
		const steerBtn = document.createElement("button");
		steerBtn.type = "button";
		steerBtn.className = "msg-btn";
		steerBtn.textContent = t("msg.steer");
		steerBtn.title = t("msg.steerTitle");
		steerBtn.setAttribute("data-testid", "msg-steer-btn");
		steerBtn.addEventListener("click", () => {
			state.steeringMessageId = state.steeringMessageId === msg.id ? null : msg.id;
			virtualList?.invalidateHeight(msg.id);
			renderChat({ preserveScroll: true });
			if (state.steeringMessageId === msg.id) {
				const input = document.querySelector<HTMLInputElement>(
					`.message[data-message-id="${CSS.escape(msg.id)}"] [data-testid="steer-retry-input"]`,
				);
				input?.focus({ preventScroll: true });
			}
		});
		actions.appendChild(steerBtn);
	}

	const isEditing = state.editingMessageId === msg.id;

	if (!isEditing) {
		const copyBtn = document.createElement("button");
		copyBtn.type = "button";
		copyBtn.className = "msg-btn";
		copyBtn.textContent = t("msg.copy");
		copyBtn.setAttribute("aria-label", t("msg.copyAria", { author: displayAuthor }));
		copyBtn.setAttribute("data-testid", "msg-copy-btn");
		copyBtn.addEventListener("click", async () => {
			await copyTextToClipboard(msg.content);
			copyBtn.textContent = t("msg.copied");
			announceStreamStatus(t("status.msgCopied"));
			window.setTimeout(() => {
				if (copyBtn.isConnected) copyBtn.textContent = t("msg.copy");
			}, 1500);
		});
		actions.appendChild(copyBtn);

		if (!msg.id.startsWith("pending-")) {
			const forkBtn = document.createElement("button");
			forkBtn.type = "button";
			forkBtn.className = "msg-btn";
			forkBtn.textContent = t("msg.fork");
			forkBtn.title = t("msg.forkTitle");
			forkBtn.setAttribute("data-testid", "msg-fork-btn");
			forkBtn.addEventListener("click", () => void forkCurrentChat(msg.id));

			const editBtn = document.createElement("button");
			editBtn.type = "button";
			editBtn.className = "msg-btn";
			editBtn.textContent = t("msg.edit");
			editBtn.setAttribute("data-testid", "msg-edit-btn");
			editBtn.addEventListener("click", () => {
				state.editingMessageId = msg.id;
				virtualList?.invalidateHeight(msg.id);
				renderChat({ preserveScroll: true });
				const textarea = document.querySelector<HTMLTextAreaElement>(
					`.message[data-message-id="${CSS.escape(msg.id)}"] [data-testid="msg-edit-textarea"]`,
				);
				textarea?.focus({ preventScroll: true });
			});

			const delBtn = document.createElement("button");
			delBtn.type = "button";
			delBtn.className = "msg-btn msg-btn-danger";
			delBtn.textContent = t("msg.delete");
			delBtn.setAttribute("data-testid", "msg-delete-btn");
			delBtn.addEventListener("click", async () => {
				const confirmed = await confirmAction({
					title: t("confirm.deleteMsgTitle"),
					description: t("confirm.deleteMsgDesc"),
					confirmLabel: t("confirm.deleteMsgTitle"),
				});
				if (!confirmed) return;
				await mutateMessage({ action: "delete", messageId: msg.id });
			});

			actions.append(forkBtn, editBtn, delBtn);
		}
	}

	header.appendChild(actions);
	card.appendChild(header);

	// Steered Retry Popover ("带意见重写")
	if (state.steeringMessageId === msg.id) {
		const steerPanel = document.createElement("form");
		steerPanel.className = "steer-retry-panel";
		steerPanel.setAttribute("data-testid", "steer-retry-panel");

		const row = document.createElement("div");
		row.className = "steer-retry-row";

		const steerInput = document.createElement("input");
		steerInput.type = "text";
		steerInput.className = "text-input";
		steerInput.placeholder = t("msg.steerPlaceholder");
		steerInput.setAttribute("aria-label", t("msg.steerAria"));
		steerInput.setAttribute("data-testid", "steer-retry-input");

		const submitBtn = document.createElement("button");
		submitBtn.type = "submit";
		submitBtn.className = "btn btn-xs btn-primary";
		submitBtn.textContent = t("msg.steerSubmit");
		submitBtn.setAttribute("data-testid", "steer-retry-submit");

		const cancelBtn = document.createElement("button");
		cancelBtn.type = "button";
		cancelBtn.className = "btn btn-xs btn-ghost";
		cancelBtn.textContent = t("toolbar.cancel");
		cancelBtn.addEventListener("click", () => {
			state.steeringMessageId = null;
			virtualList?.invalidateHeight(msg.id);
			renderChat({ preserveScroll: true });
		});

		steerInput.addEventListener("keydown", (ev) => {
			if (isImeComposing(ev)) return;
			if (ev.key === "Escape") {
				ev.preventDefault();
				ev.stopPropagation();
				state.steeringMessageId = null;
				virtualList?.invalidateHeight(msg.id);
				renderChat({ preserveScroll: true });
			}
		});

		steerPanel.addEventListener("submit", (ev) => {
			ev.preventDefault();
			const instruction = steerInput.value.trim();
			if (!instruction) return;
			state.steeringMessageId = null;
			virtualList?.invalidateHeight(msg.id);
			renderChat({ preserveScroll: true });
			void steeredRetryMessage(msg.id, instruction);
		});

		row.append(steerInput, submitBtn, cancelBtn);
		steerPanel.appendChild(row);
		card.appendChild(steerPanel);
	}

	if (msg.reasoning) {
		const details = document.createElement("details");
		details.className = "reasoning-block";
		const summary = document.createElement("summary");
		summary.textContent = t("msg.thoughtProcess");
		const content = document.createElement("div");
		content.className = "reasoning-content";
		content.textContent = msg.reasoning;
		details.append(summary, content);
		card.appendChild(details);
	}

	if (isEditing) {
		const editor = document.createElement("div");
		editor.className = "inline-editor";

		const textarea = document.createElement("textarea");
		textarea.className = "inline-editor-textarea";
		textarea.value = msg.content;
		textarea.setAttribute("aria-label", t("msg.editAria"));
		textarea.setAttribute("data-testid", "msg-edit-textarea");

		const saveEdit = async () => {
			const next = textarea.value;
			state.editingMessageId = null;
			virtualList?.invalidateHeight(msg.id);
			if (next !== msg.content) {
				await mutateMessage({ action: "edit", messageId: msg.id, content: next });
			} else {
				renderChat({ preserveScroll: true });
			}
		};

		const cancelEdit = () => {
			state.editingMessageId = null;
			virtualList?.invalidateHeight(msg.id);
			renderChat({ preserveScroll: true });
		};

		textarea.addEventListener("keydown", (ev) => {
			if (isImeComposing(ev)) return;
			if (ev.key === "Escape") {
				ev.preventDefault();
				ev.stopPropagation();
				cancelEdit();
			} else if (ev.key === "Enter" && (ev.ctrlKey || ev.metaKey)) {
				ev.preventDefault();
				void saveEdit();
			}
		});

		const editorFooter = document.createElement("div");
		editorFooter.className = "inline-editor-actions";

		const hint = document.createElement("span");
		hint.className = "inline-editor-hint";
		hint.textContent = t("msg.editHint");

		const buttons = document.createElement("div");
		buttons.className = "inline-editor-buttons";

		const cancelBtn = document.createElement("button");
		cancelBtn.type = "button";
		cancelBtn.className = "btn btn-xs btn-secondary";
		cancelBtn.textContent = t("toolbar.cancel");
		cancelBtn.setAttribute("data-testid", "msg-edit-cancel-btn");
		cancelBtn.addEventListener("click", cancelEdit);

		const saveBtn = document.createElement("button");
		saveBtn.type = "button";
		saveBtn.className = "btn btn-xs btn-primary";
		saveBtn.textContent = t("toolbar.save");
		saveBtn.setAttribute("data-testid", "msg-edit-save-btn");
		saveBtn.addEventListener("click", () => void saveEdit());

		buttons.append(cancelBtn, saveBtn);
		editorFooter.append(hint, buttons);
		editor.append(textarea, editorFooter);
		card.appendChild(editor);
	} else {
		const body = document.createElement("div");
		body.className = "message-body mes_text";
		const displayText = (msg.displayContent ?? msg.content).replace(/<!--PI_ST_IFRAME:[^>]+-->/g, "").trim();
		body.innerHTML = renderRichMarkdown(displayText);
		card.appendChild(body);
	}

	if (!isEditing && msg.iframeBlocks && msg.iframeBlocks.length > 0) {
		for (const block of msg.iframeBlocks) {
			const scopedBlockId = `${msg.id}::${block.id}`;
			const iframe = document.createElement("iframe");
			iframe.className = "iframe-widget is-loading";
			iframe.setAttribute("sandbox", "allow-scripts allow-forms allow-modals allow-popups allow-downloads");
			iframe.dataset.blockId = scopedBlockId;
			iframe.dataset.messageId = msg.id;
			iframe.addEventListener(
				"load",
				() => {
					iframe.classList.remove("is-loading");
				},
				{ once: true },
			);
			const widgetNs = `${state.activeChat?.characterId || state.activeCharacterId || "global"}:${scopedBlockId}`;
			iframe.srcdoc = injectIframeStorageBootstrap(block.wrappedHtml, widgetNs);
			iframe.title = `Widget ${scopedBlockId}`;
			card.appendChild(iframe);
		}
	}

	return card;
}

function buildWelcomeElement(): HTMLDivElement {
	const wrap = document.createElement("div");
	wrap.className = "welcome-state";
	wrap.setAttribute("data-testid", "welcome-state");

	const header = document.createElement("div");
	header.className = "welcome-header";
	header.innerHTML = `
		<h2>${escapeHtml(t("welcome.title"))}</h2>
		<p>${escapeHtml(t("welcome.subtitle"))}</p>
	`;
	wrap.appendChild(header);

	const actions = document.createElement("div");
	actions.className = "welcome-actions";

	const startBtn = document.createElement("button");
	startBtn.type = "button";
	startBtn.className = "welcome-card-btn primary";
	startBtn.setAttribute("data-testid", "welcome-new-chat-btn");
	startBtn.innerHTML = `
		<span class="welcome-card-title">${escapeHtml(t("welcome.startTitle"))}</span>
		<span class="welcome-card-desc">${escapeHtml(t("welcome.startDesc", { name: state.characters[0]?.name ?? t("welcome.demoChar") }))}</span>
	`;
	startBtn.addEventListener("click", () => void createNewChat());

	const importBtn = document.createElement("button");
	importBtn.type = "button";
	importBtn.className = "welcome-card-btn";
	importBtn.setAttribute("data-testid", "welcome-import-btn");
	importBtn.innerHTML = `
		<span class="welcome-card-title">${escapeHtml(t("welcome.importTitle"))}</span>
		<span class="welcome-card-desc">.png · .charx · .risum · .risup · .json</span>
	`;
	importBtn.addEventListener("click", () => el<HTMLInputElement>("import-file-input").click());

	const settingsBtn = document.createElement("button");
	settingsBtn.type = "button";
	settingsBtn.className = "welcome-card-btn";
	settingsBtn.setAttribute("data-testid", "welcome-settings-btn");
	settingsBtn.innerHTML = `
		<span class="welcome-card-title">${escapeHtml(t("welcome.settingsTitle"))}</span>
		<span class="welcome-card-desc">${escapeHtml(t("welcome.settingsDesc", { provider: state.settings.provider, model: state.settings.model }))}</span>
	`;
	settingsBtn.addEventListener("click", openSettingsModal);

	actions.append(startBtn, importBtn, settingsBtn);
	wrap.appendChild(actions);

	if (state.characters.length > 0) {
		const charsWrap = document.createElement("div");
		charsWrap.className = "welcome-chars";
		const label = document.createElement("div");
		label.className = "welcome-chars-label";
		label.textContent = t("welcome.quickStart");
		const pills = document.createElement("div");
		pills.className = "welcome-char-pills";
		for (const char of state.characters.slice(0, 6)) {
			const pill = document.createElement("button");
			pill.type = "button";
			pill.className = "btn btn-xs btn-secondary";
			pill.textContent = char.name;
			pill.addEventListener("click", () => void createNewChat(char.id));
			pills.appendChild(pill);
		}
		charsWrap.append(label, pills);
		wrap.appendChild(charsWrap);
	}

	return wrap;
}

function initVirtualList(): void {
	const container = el<HTMLDivElement>("messages-container");
	virtualList = new VirtualMessageList<RenderedMessage>({
		container,
		estimatedItemHeight: 118,
		overscan: 6,
		virtualizeThreshold: 30,
		renderItem: (msg, index) => {
			let lastAssistantIndex = -1;
			if (state.activeChat) {
				for (let i = state.activeChat.messages.length - 1; i >= 0; i--) {
					if (state.activeChat.messages[i].role === "assistant") {
						lastAssistantIndex = i;
						break;
					}
				}
			}
			return buildMessageElement(msg, { isLastAssistant: index === lastAssistantIndex, messageIndex: index });
		},
		onItemMounted: (card, msg) => {
			if (state.activeChat) {
				registerMessageIframes(card, state.activeChat.id, msg.id);
			}
		},
		onBeforeUnmount: () => {
			revokeIframeBindings();
		},
		onScrollStateChange: (isAtBottom) => {
			state.autoScrollPaused = !isAtBottom;
			const jumpBtn = el("jump-to-bottom-btn");
			jumpBtn.classList.toggle("hidden", isAtBottom || !state.activeChat);
		},
	});
}

function renderChat(options: { preserveScroll?: boolean } = {}): void {
	const titleEl = el<HTMLSpanElement>("active-chat-title");
	const container = el<HTMLDivElement>("messages-container");
	const toolbar = el("chat-toolbar");
	const guidePanel = el("session-guide-panel");

	if (!state.activeChat) {
		virtualList?.clear();
		revokeIframeBindings({ includeScriptRunners: true });
		renderTavernScriptRunners(null);
		titleEl.textContent = t("topbar.noActiveChat");
		toolbar.classList.add("hidden");
		guidePanel.classList.add("hidden");
		el("session-guide-toggle").setAttribute("aria-expanded", "false");
		el("jump-to-bottom-btn").classList.add("hidden");
		renderSuggestedOptions([]);
		container.innerHTML = "";
		container.appendChild(buildWelcomeElement());
		renderBackgroundHtmlLayer(undefined);
		resetCacheHud();
		return;
	}

	toolbar.classList.remove("hidden");
	el<HTMLTextAreaElement>("session-guide-input").value = state.activeChat.guide ?? "";
	renderBackgroundHtmlLayer(state.activeChat.backgroundHtml);
	renderTavernScriptRunners(state.activeChat);
	titleEl.textContent = state.activeChat.title || `Chat ${state.activeChat.id.slice(0, 8)}`;
	renderSuggestedOptions(state.activeChat.suggestedOptions);

	if (!virtualList) {
		initVirtualList();
	}
	virtualList?.setItems(state.activeChat.messages, {
		preserveScroll: options.preserveScroll,
		scrollToBottom: !options.preserveScroll,
		sessionKey: state.activeChat.id,
	});
}

// ---- Live Cache HUD (with Per-Tier Budget & Red-Strip Overflow) ----

function setHudStreamingState(streaming: boolean): void {
	el("hud-status-dot").className = streaming ? "status-dot status-streaming" : "status-dot status-idle";
	el("hud-status-text").textContent = streaming ? t("hud.streaming") : t("hud.idle");
}

function resetCacheHud(): void {
	syncProviderIndicators();
	setHudStreamingState(false);
	el("hud-hit-rate").textContent = "--%";
	el("hud-hit-badge").textContent = t("topbar.cacheEmpty");
	el("hud-cached-tokens").textContent = t("hud.cachedTokens", { cached: 0, total: 0 });
	const expectedEl = document.getElementById("hud-expected-hit-rate");
	if (expectedEl) {
		expectedEl.textContent = "";
		expectedEl.classList.add("hidden");
	}
	el("hud-prefix-hash").textContent = "--------";
	const stableEl = el("hud-prefix-stable");
	stableEl.textContent = "--";
	stableEl.style.color = "";
	updateTierBudgetBar(0, 0, 0, DEFAULT_MAX_CONTEXT_TOKENS);
	const warnList = el<HTMLUListElement>("hud-warnings");
	warnList.innerHTML = `<li class="warning-ok">${escapeHtml(t("hud.noLeaks"))}</li>`;
	el<HTMLUListElement>("hud-history").innerHTML = "";
}

function updateTierBudgetBar(t0: number, t1: number, t2: number, maxContextTokens: number): void {
	const budget = Math.max(1, maxContextTokens || DEFAULT_MAX_CONTEXT_TOKENS);
	const total = Math.max(0, t0 + t1 + t2);
	const overflow = Math.max(0, total - budget);
	const isOverflow = overflow > 0;
	const scaleBase = Math.max(budget, total, 1);

	const tierBar = el("tier-bar");
	const t0Bar = el<HTMLDivElement>("tier0-bar");
	const t1Bar = el<HTMLDivElement>("tier1-bar");
	const t2Bar = el<HTMLDivElement>("tier2-bar");
	const overflowBar = el<HTMLDivElement>("tier-overflow-bar");
	const overflowBadge = el("tier-overflow-badge");
	const overflowLegend = el("tier-overflow-legend");

	if (isOverflow) {
		const budgetPct = (budget / scaleBase) * 100;
		const tSum = Math.max(1, total);
		t0Bar.style.width = `${(t0 / tSum) * budgetPct}%`;
		t1Bar.style.width = `${(t1 / tSum) * budgetPct}%`;
		t2Bar.style.width = `${(t2 / tSum) * budgetPct}%`;
		overflowBar.style.width = `${(overflow / scaleBase) * 100}%`;
		overflowBar.classList.remove("hidden");
		tierBar.classList.add("is-overflow");
		overflowBadge.classList.remove("hidden");
		overflowLegend.classList.remove("hidden");
		el("tier-overflow-tokens").textContent = `+${overflow.toLocaleString()}`;
	} else {
		t0Bar.style.width = `${(t0 / scaleBase) * 100}%`;
		t1Bar.style.width = `${(t1 / scaleBase) * 100}%`;
		t2Bar.style.width = `${(t2 / scaleBase) * 100}%`;
		overflowBar.style.width = "0%";
		overflowBar.classList.add("hidden");
		tierBar.classList.remove("is-overflow");
		overflowBadge.classList.add("hidden");
		overflowLegend.classList.add("hidden");
		el("tier-overflow-tokens").textContent = "0";
	}

	el("tier0-tokens").textContent = String(t0);
	el("tier1-tokens").textContent = String(t1);
	el("tier2-tokens").textContent = String(t2);

	const pct = Math.round((total / budget) * 100);
	const summaryText = isOverflow
		? t("hud.tierSummaryOverflow", {
				total: total.toLocaleString(),
				budget: budget.toLocaleString(),
				pct,
				overflow: overflow.toLocaleString(),
			})
		: t("hud.tierSummary", {
				total: total.toLocaleString(),
				budget: budget.toLocaleString(),
				pct,
			});
	el("tier-budget-summary").textContent = summaryText;

	tierBar.setAttribute("aria-valuemax", String(budget));
	tierBar.setAttribute("aria-valuenow", String(total));
	tierBar.setAttribute(
		"aria-valuetext",
		`Tier 0 static ${t0}, Tier 1 history ${t1}, Tier 2 volatile ${t2}. ${summaryText}`,
	);
}

function updateHudFromMeta(meta: CacheMetaPayload, usage?: UsagePayload & { providerUsageReported?: boolean }): void {
	el("hud-provider").textContent = meta.provider;
	el("hud-provider-pill").textContent = meta.provider;
	el("topbar-model-name").textContent = meta.model;
	el("hud-model").textContent = meta.model;
	el("hud-prefix-hash").textContent = meta.prefixHash.slice(0, 12);

	const stableEl = el("hud-prefix-stable");
	if (meta.tier0Preserved === undefined) {
		stableEl.textContent = t("hud.turn1");
		stableEl.style.color = "var(--accent)";
	} else if (meta.tier0Preserved) {
		stableEl.textContent = t("hud.stable");
		stableEl.style.color = "var(--tier0)";
	} else {
		stableEl.textContent = t("hud.broken");
		stableEl.style.color = "var(--danger)";
	}

	const maxCtx = meta.maxContextTokens ?? DEFAULT_MAX_CONTEXT_TOKENS;
	updateTierBudgetBar(meta.tier0Tokens, meta.tier1Tokens, meta.tier2Tokens, maxCtx);

	const warnList = el<HTMLUListElement>("hud-warnings");
	warnList.innerHTML = "";
	if (!meta.warnings || meta.warnings.length === 0) {
		const li = document.createElement("li");
		li.className = "warning-ok";
		li.textContent = t("hud.noLeaks");
		warnList.appendChild(li);
	} else {
		for (const warning of meta.warnings) {
			const li = document.createElement("li");
			li.className = "warning-item";
			li.textContent = `⚠ ${warning}`;
			warnList.appendChild(li);
		}
	}

	const expectedEl = document.getElementById("hud-expected-hit-rate");
	if (expectedEl) {
		if (meta.expectedPrefixHitRatio !== undefined && meta.tier0Preserved !== undefined) {
			const estPct = Math.round(meta.expectedPrefixHitRatio * 100);
			expectedEl.textContent = t("hud.estPrefixMatch", { pct: estPct });
			expectedEl.classList.remove("hidden");
		} else {
			expectedEl.textContent = "";
			expectedEl.classList.add("hidden");
		}
	}

	if (usage) {
		updateHudUsage(usage, {
			providerUsageReported: usage.providerUsageReported,
		});
	}

	const total = meta.tier0Tokens + meta.tier1Tokens + meta.tier2Tokens;
	if (total > maxCtx) {
		announceHudStatus(t("status.overflowAnnounce", { total, budget: maxCtx }));
	}
}

function updateHudUsage(
	usage: UsagePayload & { providerUsageReported?: boolean },
	options: { providerUsageReported?: boolean } = {},
): void {
	const reported = options.providerUsageReported ?? usage.providerUsageReported ?? true;
	if (!reported) {
		el("hud-hit-rate").textContent = "--%";
		el("hud-hit-badge").textContent = t("topbar.cacheEmpty");
		el("hud-cached-tokens").textContent = t("hud.providerUsageUnavailable");
		announceHudStatus(t("status.cacheUnavailable"));
		return;
	}
	const pct = Math.round(usage.cacheHitRate * 100);
	el("hud-hit-rate").textContent = `${pct}%`;
	el("hud-hit-badge").textContent = t("topbar.cacheRate", { pct });
	el("hud-cached-tokens").textContent = t("hud.cachedTokens", {
		cached: usage.cacheReadTokens,
		total: usage.inputTokens,
	});
	announceHudStatus(t("status.cacheUpdated", { pct }));
}

async function refreshDiagnostics(chatId: string): Promise<void> {
	try {
		const diag = await apiJson<CacheDiagnosticsResponse>(`/api/chats/${encodeURIComponent(chatId)}/cache-diagnostics`);
		if (state.activeChat?.id !== chatId) return;
		const histList = el<HTMLUListElement>("hud-history");
		histList.innerHTML = "";
		for (const turn of diag.turns.slice(-8).reverse()) {
			const li = document.createElement("li");
			li.className = "history-item";
			const reported = turn.providerUsageReported ?? true;
			const providerLabel = reported ? `${Math.round(turn.cacheHitRate * 100)}%` : "--";
			const estSuffix =
				turn.expectedPrefixHitRatio !== undefined && turn.turn > 1
					? t("hud.turnEstSuffix", { pct: Math.round(turn.expectedPrefixHitRatio * 100) })
					: "";
			li.title = t("hud.turnTooltip", { turn: turn.turn, rate: providerLabel, est: estSuffix });
			li.innerHTML = `<span>T${turn.turn} · ${escapeHtml(turn.prefixHash.slice(0, 8))}</span><span>${providerLabel}</span>`;
			histList.appendChild(li);
		}
		const latest = diag.turns[diag.turns.length - 1];
		if (latest) {
			updateHudFromMeta(
				{
					provider: latest.provider,
					model: latest.model,
					tier0Tokens: latest.tier0Tokens,
					tier1Tokens: latest.tier1Tokens,
					tier2Tokens: latest.tier2Tokens,
					totalEstimatedTokens: latest.totalTokens,
					maxContextTokens: latest.maxContextTokens ?? DEFAULT_MAX_CONTEXT_TOKENS,
					prefixHash: latest.prefixHash,
					stablePrefixHash: latest.prefixHash,
					tier0Preserved: diag.turns.length > 1 ? latest.tier0Preserved : undefined,
					expectedPrefixHitRatio: latest.expectedPrefixHitRatio,
					warnings: latest.warnings,
				},
				{
					inputTokens: latest.totalTokens,
					outputTokens: 0,
					cacheReadTokens: latest.cacheReadTokens,
					cacheWriteTokens: 0,
					totalTokens: latest.totalTokens,
					cacheHitRate: latest.cacheHitRate,
					providerUsageReported: latest.providerUsageReported,
				},
			);
		} else {
			resetCacheHud();
		}
	} catch {
		resetCacheHud();
	}
}

// ---- Data Loading & Chat Operations ----

function syncActiveChatSummary(): void {
	if (!state.activeChat) return;
	const existing = state.chats.find((c) => c.id === state.activeChat?.id);
	if (existing) {
		existing.title = state.activeChat.title;
		existing.messageCount = state.activeChat.messages.length;
		existing.updatedAt = Date.now();
		renderSidebar();
	}
}

async function refreshChatsList(): Promise<void> {
	try {
		const chats = await apiJson<{ chats: ChatSummary[] }>("/api/chats");
		state.chats = chats.chats;
		renderSidebar();
	} catch {
		// Keep local state if refresh fails transiently
	}
}

async function openChat(
	chatId: string,
	options: { highlightMessageId?: string; preserveScroll?: boolean } = {},
): Promise<void> {
	// Product Excellence: switching chats during an active stream cleanly aborts the old stream
	if (state.abortController && state.streamingChatId && state.streamingChatId !== chatId) {
		state.abortController.abort();
	}
	const navToken = ++state.navigationSeq;
	try {
		const detail = await apiJson<ChatDetail>(`/api/chats/${encodeURIComponent(chatId)}`);
		if (navToken !== state.navigationSeq) return;
		state.activeChat = detail;
		state.activeCharacterId = detail.characterId;
		state.editingMessageId = null;
		state.steeringMessageId = null;
		if (!options.preserveScroll) {
			state.autoScrollPaused = false;
		}
		if (detail.presetId !== undefined) {
			state.activePresetId = findPresetById(detail.presetId) ? detail.presetId : "";
		}
		const summary = state.chats.find((c) => c.id === detail.id);
		if (summary) {
			summary.messageCount = detail.messages.length;
			summary.title = detail.title;
		}
		renderSidebar();
		renderChat({ preserveScroll: options.preserveScroll });
		if (options.highlightMessageId) {
			virtualList?.scrollToMessage(options.highlightMessageId);
		}
		const switchedChat = lastOpenedChatId !== chatId;
		lastOpenedChatId = chatId;
		broadcastIframeEvent("chat_id_changed", [chatId]);
		if (switchedChat) {
			broadcastIframeEvent("chat_changed", [chatId]);
			if (detail.messages.length > 0) {
				const lastIdx = detail.messages.length - 1;
				const lastMsg = detail.messages[lastIdx];
				broadcastIframeEvent(lastMsg.role === "user" ? "user_message_rendered" : "character_message_rendered", [
					lastIdx,
				]);
			}
		}
		await Promise.all([
			refreshDiagnostics(chatId),
			fetchSessionOptions(chatId),
			refreshScriptsForCharacter(detail.characterId),
		]);
	} catch (error) {
		if (navToken === state.navigationSeq) {
			showErrorBanner({ message: t("toast.loadChatFailed", { error: (error as Error).message }) });
		}
	}
}

async function refreshAll(): Promise<void> {
	const activeEl = document.activeElement instanceof HTMLElement ? document.activeElement : null;
	const focusId = activeEl?.id || null;
	const focusTestId = activeEl?.getAttribute("data-testid") || null;

	try {
		const [chars, presets, lorebooks, modules, chats, settings, extRes] = await Promise.all([
			apiJson<{ characters: CharacterSummary[] }>("/api/characters"),
			apiJson<{ presets: PresetSummary[]; builtInPresets?: PresetSummary[] }>("/api/presets"),
			apiJson<{ lorebooks: LorebookSummary[] }>("/api/lorebooks"),
			apiJson<{ modules: ModuleSummary[] }>("/api/modules"),
			apiJson<{ chats: ChatSummary[] }>("/api/chats"),
			apiJson<ProviderSettings>("/api/settings"),
			apiJson<{ extensions: BuiltInExtensionSummary[] }>("/api/extensions").catch(() => ({ extensions: [] })),
		]);
		state.characters = chars.characters;
		state.presets = presets.presets;
		state.builtInPresets = presets.builtInPresets ?? [];
		state.extensions = extRes.extensions ?? [];
		state.lorebooks = lorebooks.lorebooks;
		state.modules = modules.modules;
		state.chats = chats.chats;
		state.settings = settings;

		// Apply server-persisted language only when user has no URL or localStorage override
		if (!getUrlLocaleOverride() && !getStoredLocale() && settings.language) {
			const resolved = resolveInitialLocale(settings.language);
			if (resolved !== getLocale()) {
				setLocale(resolved, { persist: false });
			}
		}

		if (settings.activePresetId !== undefined) {
			state.activePresetId = findPresetById(settings.activePresetId) ? settings.activePresetId : "";
		}

		if (!state.activeCharacterId || !state.characters.some((c) => c.id === state.activeCharacterId)) {
			state.activeCharacterId = state.characters[0]?.id ?? null;
		}

		syncProviderIndicators();
		renderSidebar();
		await refreshScriptsForCharacter(state.activeChat?.characterId ?? state.activeCharacterId);

		if (state.activeChat) {
			const exists = state.chats.some((c) => c.id === state.activeChat?.id);
			if (exists) {
				await openChat(state.activeChat.id);
			} else {
				state.activeChat = null;
				renderChat();
			}
		} else {
			renderChat();
		}

		if (!modalManager.hasOpenModal && (!document.activeElement || document.activeElement === document.body)) {
			const restoreTarget = focusId
				? document.getElementById(focusId)
				: focusTestId
					? document.querySelector<HTMLElement>(`[data-testid="${CSS.escape(focusTestId)}"]`)
					: null;
			if (restoreTarget?.isConnected && restoreTarget.offsetParent !== null) {
				restoreTarget.focus();
			}
		}
	} catch (error) {
		showErrorBanner({ message: t("toast.loadWorkspaceFailed", { error: (error as Error).message }) });
	}
}

async function createNewChat(characterIdOverride?: string): Promise<void> {
	if (state.creatingChat) return;
	state.creatingChat = true;
	try {
		clearErrorBanner();
		if (state.abortController) {
			state.abortController.abort();
		}
		const res = await apiJson<ChatDetail>("/api/chats", {
			method: "POST",
			body: JSON.stringify({
				characterId: characterIdOverride ?? state.activeCharacterId ?? undefined,
				presetId: state.activePresetId || undefined,
			}),
		});
		state.activeChat = res;
		await refreshAll();
		await openChat(res.id);
		el<HTMLTextAreaElement>("composer-input").focus();
	} catch (error) {
		showErrorBanner({ message: t("toast.createChatFailed", { error: (error as Error).message }) });
	} finally {
		state.creatingChat = false;
	}
}

async function forkCurrentChat(upToMessageId?: string): Promise<void> {
	if (!state.activeChat || state.forkingChat) return;
	state.forkingChat = true;
	try {
		const forked = await apiJson<ChatDetail>(`/api/chats/${encodeURIComponent(state.activeChat.id)}/fork`, {
			method: "POST",
			body: JSON.stringify(upToMessageId ? { messageId: upToMessageId } : {}),
		});
		showToast(t("toast.forkedChat", { title: forked.title ?? forked.id }), "success");
		await refreshChatsList();
		await openChat(forked.id);
	} catch (error) {
		showErrorBanner({ message: t("toast.forkFailed", { error: (error as Error).message }) });
	} finally {
		state.forkingChat = false;
	}
}

function downloadFile(filename: string, content: string, mimeType: string): void {
	const blob = new Blob([content], { type: mimeType });
	const url = URL.createObjectURL(blob);
	const a = document.createElement("a");
	a.href = url;
	a.download = filename;
	document.body.appendChild(a);
	a.click();
	a.remove();
	window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function exportActiveChat(format: "json" | "md"): void {
	if (!state.activeChat) return;
	const safeName = (state.activeChat.title || state.activeChat.id).replace(/[^a-zA-Z0-9._-]+/g, "_");
	if (format === "json") {
		const payload = JSON.stringify(state.activeChat, null, 2);
		downloadFile(`${safeName}.json`, payload, "application/json;charset=utf-8");
		showToast(t("toast.exportedJson"), "success");
	} else {
		const lines: string[] = [`# ${state.activeChat.title || state.activeChat.id}`, ""];
		if (state.activeChat.guide?.trim()) {
			lines.push(`> **Session Guide:** ${state.activeChat.guide.trim()}`, "");
		}
		for (const msg of state.activeChat.messages) {
			const speaker = msg.name || msg.role;
			lines.push(`### ${speaker}`, "", msg.content, "");
		}
		downloadFile(`${safeName}.md`, lines.join("\n"), "text/markdown;charset=utf-8");
		showToast(t("toast.exportedMd"), "success");
	}
}

async function mutateMessage(payload: Record<string, unknown>): Promise<void> {
	if (!state.activeChat) return;
	const chatId = state.activeChat.id;
	const prevIndex =
		typeof payload.messageId === "string" ? state.activeChat.messages.findIndex((m) => m.id === payload.messageId) : -1;
	try {
		const updated = await apiJson<ChatDetail & { slashResult?: string }>(
			`/api/chats/${encodeURIComponent(chatId)}/messages`,
			{
				method: "POST",
				body: JSON.stringify(payload),
			},
		);
		if (state.activeChat?.id !== chatId) return;
		if (typeof payload.messageId === "string") {
			virtualList?.invalidateHeight(payload.messageId);
		}
		state.activeChat = updated;
		syncActiveChatSummary();
		renderChat({ preserveScroll: true });
		const resolvedIndex =
			typeof payload.messageId === "string" ? updated.messages.findIndex((m) => m.id === payload.messageId) : prevIndex;
		const eventIndex = resolvedIndex >= 0 ? resolvedIndex : prevIndex;
		if (payload.action === "edit" && eventIndex >= 0) {
			broadcastIframeEvent("message_edited", [eventIndex]);
			const editedMsg = updated.messages[eventIndex];
			if (editedMsg) {
				broadcastIframeEvent(editedMsg.role === "user" ? "user_message_rendered" : "character_message_rendered", [
					eventIndex,
				]);
			}
		} else if (payload.action === "delete" && prevIndex >= 0) {
			broadcastIframeEvent("message_deleted", [prevIndex]);
		} else if (payload.action === "swipe" && eventIndex >= 0) {
			broadcastIframeEvent("message_swiped", [eventIndex]);
			const swipedMsg = updated.messages[eventIndex];
			if (swipedMsg) {
				broadcastIframeEvent(swipedMsg.role === "user" ? "user_message_rendered" : "character_message_rendered", [
					eventIndex,
				]);
			}
		}
	} catch (error) {
		showErrorBanner({ message: t("toast.msgActionFailed", { error: (error as Error).message }) });
	}
}

async function runManualTrigger(triggerData: string, buttonEl?: HTMLButtonElement): Promise<void> {
	if (!state.activeChat) return;
	const chatId = state.activeChat.id;
	if (buttonEl) {
		buttonEl.disabled = true;
	}
	try {
		const res = await apiJson<{ chat: ChatDetail }>(`/api/chats/${encodeURIComponent(chatId)}/trigger`, {
			method: "POST",
			body: JSON.stringify({
				mode: "manual",
				data: triggerData,
				triggerData,
			}),
		});
		if (state.activeChat?.id !== chatId) return;
		state.activeChat = res.chat;
		syncActiveChatSummary();
		renderChat();
		await refreshDiagnostics(chatId);
	} catch (error) {
		showErrorBanner({ message: t("toast.triggerFailed", { error: (error as Error).message }) });
	} finally {
		if (buttonEl) {
			buttonEl.disabled = false;
		}
	}
}

// ---- Streaming & Error Resilience (with Navigation Safety & Auto-Scroll Pause) ----

async function streamGeneration(
	chatId: string,
	endpoint: string,
	payload: Record<string, unknown>,
	targetMessageId: string,
	options: {
		onAccepted?: () => void;
		draftToRestore?: string;
		retryAction?: () => Promise<void>;
		initialContent?: string;
		followBottom?: boolean;
	} = {},
): Promise<boolean> {
	const container = el<HTMLDivElement>("messages-container");
	const followBottom = options.followBottom ?? true;

	const abortController = new AbortController();
	const streamNavSeq = state.navigationSeq;
	state.abortController = abortController;
	state.streamingChatId = chatId;
	el("stop-btn").classList.remove("hidden");
	el("send-btn").setAttribute("disabled", "true");
	setHudStreamingState(true);
	announceStreamStatus(t("status.generating"));

	let streamedText = options.initialContent ?? "";
	let streamedReasoning = "";
	let hadError = false;
	let errorMessage = "";
	let sawDone = false;
	let wasAborted = false;
	let wasAbortedByNav = false;

	const syncLiveMessage = (text: string, reasoning: string): void => {
		if (state.activeChat?.id !== chatId) return;
		const msg = state.activeChat.messages.find((m) => m.id === targetMessageId);
		if (msg) {
			msg.content = text;
			msg.displayContent = text;
			msg.reasoning = reasoning || undefined;
		}
		const liveCard = virtualList?.getMountedElement(targetMessageId);
		if (!liveCard) return;

		let reasoningDetails = liveCard.querySelector<HTMLDetailsElement>(".reasoning-block");
		if (reasoning) {
			if (!reasoningDetails) {
				reasoningDetails = document.createElement("details");
				reasoningDetails.className = "reasoning-block";
				reasoningDetails.innerHTML = `<summary>${escapeHtml(t("msg.thoughtProcess"))}</summary><div class="reasoning-content"></div>`;
				const bodyEl = liveCard.querySelector(".message-body");
				if (bodyEl) {
					liveCard.insertBefore(reasoningDetails, bodyEl);
				} else {
					liveCard.appendChild(reasoningDetails);
				}
			}
			reasoningDetails.classList.remove("hidden");
			const reasoningBody = reasoningDetails.querySelector<HTMLDivElement>(".reasoning-content");
			if (reasoningBody) {
				reasoningBody.textContent = reasoning;
			}
		} else if (reasoningDetails) {
			reasoningDetails.classList.add("hidden");
			const reasoningBody = reasoningDetails.querySelector<HTMLDivElement>(".reasoning-content");
			if (reasoningBody) {
				reasoningBody.textContent = "";
			}
		}

		const textBody = liveCard.querySelector<HTMLDivElement>(".message-body");
		if (textBody) {
			textBody.innerHTML = text ? renderStreamingMarkdown(text, t("msg.renderingInteractiveView")) : "";
		}
		virtualList?.remeasureItem(targetMessageId);
	};

	syncLiveMessage(streamedText, "");
	broadcastIframeEvent("generation_started", [chatId]);

	const maybeScrollToBottom = () => {
		if (followBottom && !state.autoScrollPaused && state.activeChat?.id === chatId) {
			container.scrollTop = container.scrollHeight;
		}
	};

	try {
		const response = await fetch(endpoint, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify(payload),
			signal: abortController.signal,
		});

		if (!response.ok || !response.body) {
			throw new Error(await extractErrorMessage(response));
		}

		options.onAccepted?.();

		const reader = response.body.getReader();
		const decoder = new TextDecoder();
		let buffer = "";

		while (true) {
			const { value, done } = await reader.read();
			if (done) break;
			if (state.navigationSeq !== streamNavSeq || state.activeChat?.id !== chatId) {
				wasAborted = true;
				wasAbortedByNav = true;
				abortController.abort();
				break;
			}
			buffer += decoder.decode(value, { stream: true });

			let sepIdx = buffer.indexOf("\n\n");
			while (sepIdx !== -1) {
				const frame = buffer.slice(0, sepIdx);
				buffer = buffer.slice(sepIdx + 2);
				sepIdx = buffer.indexOf("\n\n");

				let eventType = "message";
				const dataLines: string[] = [];
				for (const line of frame.split("\n")) {
					if (line.startsWith("event:")) {
						eventType = line.slice(6).trim();
					} else if (line.startsWith("data:")) {
						dataLines.push(line.slice(5).trim());
					}
				}
				if (dataLines.length === 0) continue;
				const parsed = JSON.parse(dataLines.join("\n")) as Record<string, any>;

				if (eventType === "meta") {
					if (state.activeChat?.id === chatId) {
						updateHudFromMeta(parsed as CacheMetaPayload);
					}
				} else if (eventType === "thinking") {
					streamedReasoning += String(parsed.text ?? "");
					syncLiveMessage(streamedText, streamedReasoning);
					maybeScrollToBottom();
				} else if (eventType === "token") {
					const delta = String(parsed.text ?? "");
					streamedText += delta;
					syncLiveMessage(streamedText, streamedReasoning);
					maybeScrollToBottom();
					broadcastIframeEvent("js_stream_token_received_incrementally", [delta, streamedText]);
				} else if (eventType === "usage") {
					if (state.activeChat?.id === chatId) {
						updateHudUsage(parsed as UsagePayload);
					}
				} else if (eventType === "settlement_complete" || eventType === "options_updated") {
					if (state.activeChat?.id === chatId && Array.isArray(parsed.suggestedOptions)) {
						state.activeChat.suggestedOptions = parsed.suggestedOptions as string[];
						renderSuggestedOptions(state.activeChat.suggestedOptions);
					}
				} else if (eventType === "done") {
					sawDone = true;
					if (
						state.activeChat?.id === chatId &&
						!parsed.stoppedByTrigger &&
						parsed.usage &&
						typeof parsed.usage === "object"
					) {
						updateHudUsage(parsed.usage as UsagePayload, {
							providerUsageReported:
								typeof parsed.providerUsageReported === "boolean" ? parsed.providerUsageReported : undefined,
						});
					}
				} else if (eventType === "error") {
					hadError = true;
					errorMessage = String(parsed.message ?? "Generation failed");
				}
			}
		}

		if (abortController.signal.aborted) {
			wasAborted = true;
		} else if (!sawDone && !hadError && !wasAborted) {
			hadError = true;
			errorMessage = t("status.connectionClosed");
		}
	} catch (error) {
		const err = error as Error;
		if (err.name === "AbortError" || abortController.signal.aborted) {
			wasAborted = true;
			if (state.navigationSeq !== streamNavSeq || state.activeChat?.id !== chatId) {
				wasAbortedByNav = true;
			} else {
				showToast(t("toast.genStopped"), "info");
			}
		} else {
			hadError = true;
			errorMessage = err.message || t("status.networkError");
		}
	} finally {
		if (state.abortController === abortController) {
			state.abortController = null;
			state.streamingChatId = null;
			el("stop-btn").classList.add("hidden");
			if (!state.sendingPrompt) {
				el("send-btn").removeAttribute("disabled");
			}
			setHudStreamingState(false);
		}
		const completedSuccessfully = sawDone && !hadError && !wasAborted;
		if (hadError) {
			announceStreamStatus(t("status.genFailed"));
		} else if (wasAborted) {
			if (!wasAbortedByNav) {
				announceStreamStatus(t("status.genStopped"));
			}
		} else if (completedSuccessfully) {
			announceStreamStatus(t("status.genComplete"));
		}

		// Product Excellence: never hijack navigation if user switched chats during streaming!
		const stillOnOriginChat =
			!wasAbortedByNav && state.navigationSeq === streamNavSeq && state.activeChat?.id === chatId;
		if (stillOnOriginChat) {
			await openChat(chatId, { preserveScroll: !followBottom || state.autoScrollPaused });
		}
		await refreshChatsList();
		if (stillOnOriginChat) {
			await waitForConnectedIframesReady();
		}
		if (completedSuccessfully && !wasAbortedByNav) {
			const messages = state.activeChat?.messages ?? [];
			const targetIdx = messages.findIndex((m) => m.id === targetMessageId);
			const receivedIndex = targetIdx >= 0 ? targetIdx : Math.max(0, messages.length - 1);
			broadcastIframeEvent("js_stream_token_received_fully", [streamedText]);
			broadcastIframeEvent("message_received", [receivedIndex]);
			broadcastIframeEvent("character_message_rendered", [receivedIndex]);
		}
		broadcastIframeEvent("generation_ended", [chatId]);

		if (hadError && stillOnOriginChat) {
			const composerInput = el<HTMLTextAreaElement>("composer-input");
			if (options.draftToRestore && !composerInput.value.trim()) {
				composerInput.value = options.draftToRestore;
			}
			showErrorBanner({
				message: errorMessage,
				retryAction: options.retryAction,
			});
		}
	}

	return sawDone && !hadError && !wasAborted;
}

async function regenerateLastAssistant(messageId: string): Promise<void> {
	if (!state.activeChat || state.abortController || state.sendingPrompt) return;
	clearErrorBanner();
	const chatId = state.activeChat.id;
	const isLastMessage = state.activeChat.messages[state.activeChat.messages.length - 1]?.id === messageId;
	await streamGeneration(
		chatId,
		`/api/chats/${encodeURIComponent(chatId)}/generate`,
		{
			regenerate: true,
			swipeMessageId: messageId,
			presetId: state.activePresetId || undefined,
		},
		messageId,
		{
			followBottom: isLastMessage,
			retryAction: () => regenerateLastAssistant(messageId),
		},
	);
}

async function steeredRetryMessage(messageId: string, steeringInstruction: string): Promise<void> {
	if (!state.activeChat || state.abortController || state.sendingPrompt) return;
	clearErrorBanner();
	const chatId = state.activeChat.id;
	const isLastMessage = state.activeChat.messages[state.activeChat.messages.length - 1]?.id === messageId;
	await streamGeneration(
		chatId,
		`/api/chats/${encodeURIComponent(chatId)}/messages/${encodeURIComponent(messageId)}/retry`,
		{
			steeringInstruction,
			presetId: state.activePresetId || undefined,
		},
		messageId,
		{
			followBottom: isLastMessage,
			retryAction: () => steeredRetryMessage(messageId, steeringInstruction),
		},
	);
}

async function continueLastAssistant(messageId: string): Promise<void> {
	if (!state.activeChat || state.abortController || state.sendingPrompt) return;
	clearErrorBanner();
	const chatId = state.activeChat.id;
	const existing = state.activeChat.messages.find((m) => m.id === messageId);
	const isLastMessage = state.activeChat.messages[state.activeChat.messages.length - 1]?.id === messageId;
	const initialContent = existing ? `${existing.content}\n\n` : "";
	await streamGeneration(
		chatId,
		`/api/chats/${encodeURIComponent(chatId)}/continue`,
		{
			continue: true,
			continueMessageId: messageId,
			presetId: state.activePresetId || undefined,
		},
		messageId,
		{
			initialContent,
			followBottom: isLastMessage,
			retryAction: () => continueLastAssistant(messageId),
		},
	);
}

async function sendPrompt(inputText: string): Promise<void> {
	const trimmed = inputText.trim();
	if (!trimmed || state.abortController || state.sendingPrompt || state.creatingChat) return;

	state.sendingPrompt = true;
	el("send-btn").setAttribute("disabled", "true");
	try {
		const composerInput = el<HTMLTextAreaElement>("composer-input");
		slashAutocomplete?.hide();
		clearErrorBanner();

		if (!state.activeChat) {
			await createNewChat();
		}
		if (!state.activeChat) return;

		// Slash command path
		if (trimmed.startsWith("/")) {
			const originChatId = state.activeChat.id;
			try {
				const updated = await apiJson<ChatDetail & { slashResult?: string }>(
					`/api/chats/${encodeURIComponent(originChatId)}/messages`,
					{
						method: "POST",
						body: JSON.stringify({ action: "slash", command: trimmed }),
					},
				);
				if (state.activeChat?.id !== originChatId) return;
				composerInput.value = "";
				state.activeChat = updated;
				syncActiveChatSummary();
				renderChat();
			} catch (error) {
				if (state.activeChat?.id !== originChatId) return;
				showErrorBanner({
					message: t("toast.slashFailed", { error: (error as Error).message }),
					retryAction: () => sendPrompt(trimmed),
				});
			}
			return;
		}

		const chatId = state.activeChat.id;
		state.autoScrollPaused = false;
		el("jump-to-bottom-btn").classList.add("hidden");

		const now = Date.now();
		const optimisticUser: RenderedMessage = {
			id: `pending-user-${now}`,
			role: "user",
			name: state.settings.userName || t("msg.you"),
			content: trimmed,
			displayContent: trimmed,
			swipes: [],
			swipeId: 0,
		};
		const activeChar = findActiveCharacter();
		const pendingAssistant: RenderedMessage = {
			id: `pending-assistant-${now}`,
			role: "assistant",
			name: activeChar?.name ?? t("msg.assistant"),
			content: "",
			displayContent: "",
			swipes: [{ id: `pending-swipe-${now}`, content: "" }],
			swipeId: 0,
		};

		const userMessageIndex = state.activeChat.messages.length;
		state.activeChat.messages.push(optimisticUser, pendingAssistant);
		if (!virtualList) {
			initVirtualList();
		}
		virtualList?.setItems(state.activeChat.messages, {
			scrollToBottom: true,
			sessionKey: chatId,
		});
		broadcastIframeEvent("message_sent", [userMessageIndex]);
		broadcastIframeEvent("user_message_rendered", [userMessageIndex]);

		await streamGeneration(
			chatId,
			`/api/chats/${encodeURIComponent(chatId)}/generate`,
			{
				userInput: trimmed,
				presetId: state.activePresetId || undefined,
			},
			pendingAssistant.id,
			{
				followBottom: true,
				onAccepted: () => {
					if (composerInput.value.trim() === trimmed) {
						composerInput.value = "";
					}
				},
				draftToRestore: trimmed,
				retryAction: () => sendPrompt(trimmed),
			},
		);
	} finally {
		state.sendingPrompt = false;
		if (!state.abortController) {
			el("send-btn").removeAttribute("disabled");
		}
	}
}

// ---- Unified File Importer ----

async function importFiles(files: FileList | File[], options: { autoSelectPreset?: boolean } = {}): Promise<void> {
	if (state.importingFiles) return;
	const fileList = Array.from(files);
	if (fileList.length === 0) return;

	state.importingFiles = true;
	const imported: string[] = [];
	const importedPresetIds: string[] = [];
	try {
		for (const file of fileList) {
			const buf = await file.arrayBuffer();
			const res = await fetch("/api/import", {
				method: "POST",
				headers: {
					"Content-Type": "application/octet-stream",
					"X-Filename": encodeURIComponent(file.name),
				},
				body: buf,
			});
			if (!res.ok) {
				throw new Error(await extractErrorMessage(res));
			}
			let raw: unknown;
			try {
				raw = await res.json();
			} catch {
				throw new Error(`Invalid JSON response from /api/import for "${file.name}"`);
			}
			if (!isRecord(raw) || typeof raw.kind !== "string" || !raw.kind.trim()) {
				throw new Error(`Unexpected import response payload for "${file.name}"`);
			}
			const importedName = typeof raw.name === "string" && raw.name.trim() ? raw.name : file.name;
			const baseItem = `${raw.kind}: ${importedName}`;
			if (isRecord(raw.adoptedLorebook) && typeof raw.adoptedLorebook.name === "string") {
				const entryCount =
					typeof raw.adoptedLorebook.entryCount === "number"
						? raw.adoptedLorebook.entryCount
						: Array.isArray(raw.adoptedLorebook.entries)
							? raw.adoptedLorebook.entries.length
							: 0;
				imported.push(
					t("toast.importedWithLorebook", {
						item: baseItem,
						lorebook: raw.adoptedLorebook.name,
						count: entryCount,
					}),
				);
			} else {
				imported.push(baseItem);
			}
			if (raw.kind === "preset" && typeof raw.id === "string" && raw.id.trim()) {
				importedPresetIds.push(raw.id);
			}
		}
		showToast(t("toast.imported", { items: imported.join(", ") }), "success");
		await refreshAll();
		if (options.autoSelectPreset && importedPresetIds.length === 1) {
			await persistPresetSelection(importedPresetIds[0]);
		}
	} catch (error) {
		showToast(t("toast.importFailed", { error: (error as Error).message }), "error");
	} finally {
		state.importingFiles = false;
	}
}

// ---- Settings Modal Logic ----

function renderPiLocalBanner(): void {
	const banner = el<HTMLDivElement>("pi-local-banner");
	const statusEl = el<HTMLSpanElement>("pi-local-status");
	const warningsEl = el<HTMLDivElement>("pi-local-warnings");
	const piConfig = state.settings.piConfig;
	const readyProviders = (piConfig?.providers ?? []).filter((p) => p.fromPiLocal && p.configured);
	const warnings = piConfig?.warnings ?? [];
	const detected = Boolean(piConfig?.detected);
	const hasReady = detected && readyProviders.length > 0;

	banner.classList.toggle("detected", hasReady);
	banner.classList.toggle("has-warnings", warnings.length > 0);

	if (hasReady) {
		statusEl.textContent = t("settings.piLocalDetected", { count: readyProviders.length });
	} else if (detected && warnings.length > 0) {
		statusEl.textContent = t("settings.piLocalDetectedWithWarnings", { count: warnings.length });
	} else if (detected) {
		statusEl.textContent = t("settings.piLocalDetectedUnconfigured");
	} else {
		statusEl.textContent = t("settings.piLocalNotDetected");
	}

	if (warnings.length > 0) {
		warningsEl.textContent = warnings.join("\n");
		warningsEl.classList.remove("hidden");
	} else {
		warningsEl.textContent = "";
		warningsEl.classList.add("hidden");
	}
}

function renderProviderSelectOptions(selectedProvider: ProviderKind): void {
	const select = el<HTMLSelectElement>("setting-provider");
	select.innerHTML = "";
	const piBadge = t("settings.piLocalBadge");
	const added = new Set<string>();

	const appendOption = (value: string, label: string) => {
		if (added.has(value)) return;
		added.add(value);
		const opt = document.createElement("option");
		opt.value = value;
		opt.textContent = label;
		select.appendChild(opt);
	};

	const builtIns: Array<{ id: string; label: string }> = [
		{ id: "faux", label: t("settings.providerFaux") },
		{ id: "gemini", label: t("settings.providerGemini") },
		{ id: "deepseek", label: t("settings.providerDeepseek") },
	];

	for (const b of builtIns) {
		const piProv = b.id !== "faux" ? findClientPiProvider(b.id) : undefined;
		const suffix = piProv?.fromPiLocal && piProv.configured ? ` (${piBadge})` : "";
		appendOption(b.id, `${b.label}${suffix}`);
	}

	const notConfiguredLabel = t("settings.keyNotConfigured");
	const oauthRefreshableShort = t("settings.oauthRefreshableShort");
	for (const piProv of state.settings.piConfig?.providers ?? []) {
		if (!piProv.fromPiLocal) continue;
		const tag = !piProv.configured
			? `${piBadge} · ${notConfiguredLabel}`
			: piProv.oauthStatus === "refreshable"
				? `${piBadge} · ${oauthRefreshableShort}`
				: piBadge;
		appendOption(piProv.id, `${piProv.label} [${tag}]`);
	}

	if (selectedProvider && !added.has(selectedProvider)) {
		appendOption(selectedProvider, selectedProvider);
	}
	select.value = selectedProvider;
}

function renderModelPresets(provider: ProviderKind, currentModel: string): void {
	const container = el<HTMLDivElement>("model-presets");
	const modelInput = el<HTMLInputElement>("setting-model");
	container.innerHTML = "";
	for (const presetModel of getModelsForProvider(provider)) {
		const chip = document.createElement("button");
		chip.type = "button";
		chip.className = `preset-chip${presetModel === currentModel ? " active" : ""}`;
		chip.textContent = presetModel;
		chip.addEventListener("click", () => {
			modelInput.value = presetModel;
			renderModelPresets(provider, presetModel);
		});
		container.appendChild(chip);
	}
}

function updateSettingsFieldVisibility(provider: ProviderKind): void {
	const apiKeyField = el("field-api-key");
	const baseUrlField = el("field-base-url");
	const geminiExplicitField = el("field-gemini-explicit");
	const apiKeyInput = el<HTMLInputElement>("setting-api-key");
	const baseUrlInput = el<HTMLInputElement>("setting-base-url");

	const piProv = findClientPiProvider(provider);
	const isGeminiLike = provider === "gemini" || provider === "google" || piProv?.api === "google-generative-ai";

	apiKeyField.classList.toggle("hidden", provider === "faux");
	baseUrlField.classList.toggle("hidden", provider === "faux" || (provider === "gemini" && !piProv?.baseUrl));
	geminiExplicitField.classList.toggle("hidden", !isGeminiLike);

	const keyStatus = el("setting-key-status");
	const clearKeyBtn = el("settings-clear-key-btn");
	const currentBaseUrl = provider !== "faux" ? baseUrlInput.value.trim() : "";
	const keySource = resolveClientKeySource(provider, currentBaseUrl);
	const customEndpoint = isCustomClientEndpoint(provider, currentBaseUrl);

	apiKeyInput.placeholder = customEndpoint ? t("settings.apiKeyCustomPlaceholder") : t("settings.apiKeyPlaceholder");

	if (keySource === "settings") {
		keyStatus.textContent = t("settings.keySaved");
		keyStatus.className = "key-status-badge configured";
		clearKeyBtn.classList.remove("hidden");
	} else if (keySource === "pi-local") {
		const isOauth = piProv?.authType === "oauth";
		keyStatus.textContent = isOauth
			? piProv?.oauthStatus === "refreshable"
				? t("settings.keyPiLocalOauthRefreshable")
				: t("settings.keyPiLocalOauth")
			: t("settings.keyPiLocal");
		keyStatus.className = "key-status-badge configured";
		clearKeyBtn.classList.add("hidden");
	} else if (keySource === "env") {
		keyStatus.textContent = t("settings.keyEnv");
		keyStatus.className = "key-status-badge configured";
		clearKeyBtn.classList.add("hidden");
	} else {
		keyStatus.textContent =
			!customEndpoint && piProv?.fromPiLocal && piProv.authType === "oauth" && piProv.oauthStatus === "expired"
				? t("settings.keyPiLocalOauthExpired")
				: t("settings.keyNotConfigured");
		keyStatus.className = "key-status-badge";
		clearKeyBtn.classList.add("hidden");
	}
}

function showTestResult(result: { ok: boolean; message: string } | null): void {
	const box = el<HTMLDivElement>("settings-test-result");
	if (!result) {
		box.className = "test-result hidden";
		box.textContent = "";
		return;
	}
	box.className = `test-result ${result.ok ? "ok" : "error"}`;
	box.textContent = result.message;
}

function openSettingsModal(): void {
	const providerSelect = el<HTMLSelectElement>("setting-provider");
	const modelInput = el<HTMLInputElement>("setting-model");
	const langSelect = el<HTMLSelectElement>("setting-language");

	langSelect.value = getLocale();
	renderPiLocalBanner();
	renderProviderSelectOptions(state.settings.provider);
	modelInput.value = state.settings.model;
	el<HTMLInputElement>("setting-api-key").value = "";
	el<HTMLInputElement>("setting-base-url").value = state.settings.baseURL ?? "";
	el<HTMLInputElement>("setting-gemini-explicit").checked = state.settings.geminiExplicitCache;
	el<HTMLInputElement>("setting-background-settlement").checked = Boolean(state.settings.backgroundSettlement);
	el<HTMLInputElement>("setting-temperature").value =
		state.settings.temperature !== undefined ? String(state.settings.temperature) : "";
	el<HTMLInputElement>("setting-top-p").value = state.settings.topP !== undefined ? String(state.settings.topP) : "";
	el<HTMLInputElement>("setting-max-tokens").value =
		state.settings.maxTokens !== undefined ? String(state.settings.maxTokens) : "";
	el<HTMLInputElement>("setting-user-name").value = state.settings.userName ?? "User";
	el<HTMLTextAreaElement>("setting-user-persona").value = state.settings.userPersona ?? "";

	renderModelPresets(state.settings.provider, state.settings.model);
	updateSettingsFieldVisibility(state.settings.provider);
	showTestResult(null);

	modalManager.open(el("settings-modal"), {
		initialFocus: providerSelect,
		onClose: closeSettingsModal,
	});
}

function closeSettingsModal(): void {
	modalManager.close(el("settings-modal"));
}

// ---- Modals: Shortcuts, Global Search, Original Turns, Character Editor, Lorebook Editor ----

function openShortcutsModal(): void {
	modalManager.open(el("shortcuts-modal"), {
		initialFocus: el("shortcuts-done-btn"),
	});
}

function openGlobalSearchModal(): void {
	const input = el<HTMLInputElement>("global-search-input");
	el("global-search-status").textContent = t("search.initialStatus");
	el("global-search-results").innerHTML = "";
	modalManager.open(el("global-search-modal"), { initialFocus: input });
}

async function runGlobalSearch(query: string): Promise<void> {
	const status = el("global-search-status");
	const list = el<HTMLUListElement>("global-search-results");
	const q = query.trim();
	if (!q) {
		status.textContent = t("search.emptyQuery");
		list.innerHTML = "";
		return;
	}
	status.textContent = t("search.searching");
	try {
		const res = await apiJson<{ results: GlobalSearchResult[] }>(`/api/chats/search?q=${encodeURIComponent(q)}`);
		list.innerHTML = "";
		status.textContent = t("search.matchesFound", {
			count: res.results.length,
			plural: res.results.length === 1 ? "" : "es",
		});
		if (res.results.length === 0) {
			const empty = document.createElement("li");
			empty.className = "item-empty";
			empty.textContent = t("search.noMatches", { query: q });
			list.appendChild(empty);
			return;
		}
		for (const item of res.results) {
			const li = document.createElement("li");
			const btn = document.createElement("button");
			btn.type = "button";
			btn.className = "search-result-btn";
			btn.setAttribute("data-testid", "global-search-result-item");

			const title = document.createElement("span");
			title.className = "search-result-title";
			title.textContent = `${item.chatTitle}${item.role ? ` · ${item.role}` : ""}`;

			const snippet = document.createElement("span");
			snippet.className = "search-result-snippet";
			snippet.textContent = item.snippet;

			btn.append(title, snippet);
			btn.addEventListener("click", async () => {
				modalManager.close(el("global-search-modal"));
				await openChat(item.chatId, { highlightMessageId: item.messageId });
			});
			li.appendChild(btn);
			list.appendChild(li);
		}
	} catch (error) {
		status.textContent = t("search.failed", { error: (error as Error).message });
	}
}

async function openOriginalTurnsModal(): Promise<void> {
	if (!state.activeChat) return;
	el<HTMLInputElement>("turns-query-input").value = "";
	el<HTMLInputElement>("turns-from-input").value = "";
	el<HTMLInputElement>("turns-to-input").value = "";
	el("turn-detail").innerHTML = `<div class="item-empty">${escapeHtml(t("turns.selectPrompt"))}</div>`;
	modalManager.open(el("original-turns-modal"), {
		initialFocus: el("turns-query-input"),
	});
	await queryOriginalTurns();
}

async function queryOriginalTurns(): Promise<void> {
	if (!state.activeChat) return;
	const chatId = state.activeChat.id;
	const q = el<HTMLInputElement>("turns-query-input").value.trim();
	const fromVal = el<HTMLInputElement>("turns-from-input").value.trim();
	const toVal = el<HTMLInputElement>("turns-to-input").value.trim();

	const params = new URLSearchParams();
	if (q) params.set("q", q);
	if (fromVal) params.set("from", fromVal);
	if (toVal) params.set("to", toVal);

	const summaryEl = el("turns-summary");
	const list = el<HTMLUListElement>("turns-list");
	summaryEl.textContent = t("turns.loading");
	try {
		const res = await apiJson<{ totalTurns: number; turns: OriginalTurnItem[] }>(
			`/api/chats/${encodeURIComponent(chatId)}/turns${params.toString() ? `?${params.toString()}` : ""}`,
		);
		if (state.activeChat?.id !== chatId) return;
		summaryEl.textContent = t("turns.showing", { shown: res.turns.length, total: res.totalTurns });
		list.innerHTML = "";
		if (res.turns.length === 0) {
			const empty = document.createElement("li");
			empty.className = "item-empty";
			empty.textContent = t("turns.noMatching");
			list.appendChild(empty);
			return;
		}
		for (const turn of res.turns) {
			const li = document.createElement("li");
			const btn = document.createElement("button");
			btn.type = "button";
			btn.className = "turn-list-btn";
			btn.setAttribute("data-testid", `turn-item-${turn.index}`);
			btn.innerHTML = `<strong>#${turn.turnNumber} (${escapeHtml(turn.role)})</strong><span>${escapeHtml(turn.content.slice(0, 56))}</span>`;
			btn.addEventListener("click", () => {
				for (const other of list.querySelectorAll(".turn-list-btn.active")) {
					other.classList.remove("active");
				}
				btn.classList.add("active");
				void inspectSingleOriginalTurn(chatId, turn.index);
			});
			li.appendChild(btn);
			list.appendChild(li);
		}
	} catch (error) {
		summaryEl.textContent = t("turns.loadFailed", { error: (error as Error).message });
	}
}

async function inspectSingleOriginalTurn(chatId: string, index: number): Promise<void> {
	const detail = el("turn-detail");
	detail.textContent = t("turns.loadingSingle");
	try {
		const res = await apiJson<{ turn: OriginalTurnItem; totalTurns: number }>(
			`/api/chats/${encodeURIComponent(chatId)}/turns/${index}`,
		);
		if (state.activeChat?.id !== chatId) return;
		const turn = res.turn;
		const metaText = t("turns.detailMeta", {
			turnNumber: turn.turnNumber,
			index: turn.index,
			role: turn.role,
			name: turn.name ? ` · ${turn.name}` : "",
			swipe: turn.swipeId + 1,
			count: turn.swipeCount,
		});
		detail.innerHTML = `
			<div class="turn-detail-meta">${escapeHtml(metaText)}</div>
			<div class="turn-detail-content">${escapeHtml(turn.content)}</div>
		`;
	} catch (error) {
		detail.textContent = t("turns.inspectFailed", { error: (error as Error).message });
	}
}

function renderCharacterAltGreetings(): void {
	const container = el("char-edit-alt-greetings");
	container.innerHTML = "";
	if (state.editingCharacterAltGreetings.length === 0) {
		container.innerHTML = `<div class="search-status">${escapeHtml(t("charEdit.noAltGreetings"))}</div>`;
		return;
	}
	state.editingCharacterAltGreetings.forEach((greeting, idx) => {
		const row = document.createElement("div");
		row.className = "alt-greeting-row";

		const textarea = document.createElement("textarea");
		textarea.className = "text-input";
		textarea.rows = 2;
		textarea.value = greeting;
		textarea.placeholder = t("charEdit.altGreetingPlaceholder", { num: idx + 1 });
		textarea.setAttribute("data-testid", `char-edit-alt-greeting-${idx}`);
		textarea.addEventListener("input", () => {
			state.editingCharacterAltGreetings[idx] = textarea.value;
		});

		const removeBtn = document.createElement("button");
		removeBtn.type = "button";
		removeBtn.className = "btn btn-xs btn-ghost";
		removeBtn.textContent = t("loreEdit.remove");
		removeBtn.addEventListener("click", () => {
			state.editingCharacterAltGreetings.splice(idx, 1);
			renderCharacterAltGreetings();
		});

		row.append(textarea, removeBtn);
		container.appendChild(row);
	});
}

function updateCharacterEditLorebookButton(): void {
	const primarySelect = el<HTMLSelectElement>("char-edit-primary-lorebook");
	const openBtn = el<HTMLButtonElement>("char-edit-open-lorebook-btn");
	openBtn.disabled = !primarySelect.value;
}

async function openCharacterEditor(charId: string): Promise<void> {
	try {
		const [{ character }, assetsRes] = await Promise.all([
			apiJson<{ character: CharacterSummary }>(`/api/characters/${encodeURIComponent(charId)}`),
			apiJson<{ assets: Array<{ path: string; url: string }> }>(`/api/characters/${encodeURIComponent(charId)}/assets`),
		]);
		state.editingCharacterId = character.id;
		state.editingCharacterExtensions = { ...(character.extensions ?? {}) };
		state.editingCharacterAltGreetings = [...(character.alternateGreetings ?? [])];

		const identity = el("char-editor-identity");
		identity.innerHTML = "";
		identity.appendChild(createAvatarElement(character.name, character.avatarUrl, "lg"));
		const metaDiv = document.createElement("div");
		metaDiv.innerHTML = `<strong>${escapeHtml(character.name)}</strong><div class="search-status">${escapeHtml(character.spec ?? "chara_card_v3")} · ID: ${escapeHtml(character.id)}</div>`;
		identity.appendChild(metaDiv);

		el<HTMLInputElement>("char-edit-name").value = character.name ?? "";
		el<HTMLTextAreaElement>("char-edit-description").value = character.description ?? "";
		el<HTMLTextAreaElement>("char-edit-personality").value = character.personality ?? "";
		el<HTMLTextAreaElement>("char-edit-scenario").value = character.scenario ?? "";
		el<HTMLTextAreaElement>("char-edit-system-prompt").value = character.systemPrompt ?? "";
		el<HTMLTextAreaElement>("char-edit-post-history").value = character.postHistoryInstructions ?? "";
		el<HTMLTextAreaElement>("char-edit-first-mes").value = character.firstMes ?? "";
		el<HTMLTextAreaElement>("char-edit-creator-notes").value = character.creatorNotes ?? "";

		renderCharacterAltGreetings();

		// Populate Primary Lorebook dropdown
		const primarySelect = el<HTMLSelectElement>("char-edit-primary-lorebook");
		primarySelect.innerHTML = "";
		const noneOpt = document.createElement("option");
		noneOpt.value = "";
		noneOpt.textContent = t("charEdit.noLorebook");
		primarySelect.appendChild(noneOpt);

		const currentPrimary = getCharacterPrimaryLorebook(character);
		for (const book of state.lorebooks) {
			const opt = document.createElement("option");
			opt.value = book.id;
			const scopeTag = book.scope === "character" ? t("assets.scopeCharacter") : t("assets.scopeGlobal");
			opt.textContent = `${book.name} (${scopeTag})`;
			if (currentPrimary?.id === book.id) {
				opt.selected = true;
			}
			primarySelect.appendChild(opt);
		}
		primarySelect.value = currentPrimary?.id ?? "";
		updateCharacterEditLorebookButton();

		// Populate Auxiliary Lorebooks checkboxes
		const extraContainer = el("char-edit-extra-lorebooks");
		extraContainer.innerHTML = "";
		const currentExtraIds = new Set(
			getCharacterExtraLorebookRefs(character)
				.map((ref) => findLorebookByRef(ref)?.id)
				.filter((id): id is string => Boolean(id)),
		);
		if (state.lorebooks.length === 0) {
			extraContainer.innerHTML = `<div class="search-status">${escapeHtml(t("charEdit.noExtraLorebooks"))}</div>`;
		} else {
			for (const book of state.lorebooks) {
				const lbl = document.createElement("label");
				lbl.className = "extra-lorebook-option";
				const cb = document.createElement("input");
				cb.type = "checkbox";
				cb.value = book.id;
				cb.checked = currentExtraIds.has(book.id);
				cb.setAttribute("data-testid", `char-edit-extra-lorebook-${book.id}`);
				lbl.append(cb, document.createTextNode(book.name));
				extraContainer.appendChild(lbl);
			}
		}

		const assetsGrid = el("char-editor-assets");
		assetsGrid.innerHTML = "";
		if (assetsRes.assets.length === 0) {
			assetsGrid.innerHTML = `<div class="search-status">${escapeHtml(t("charEdit.noAssets"))}</div>`;
		} else {
			for (const asset of assetsRes.assets) {
				const card = document.createElement("div");
				card.className = "char-asset-card";
				if (/\.(png|jpe?g|webp|gif)$/i.test(asset.path)) {
					const img = document.createElement("img");
					img.src = asset.url;
					img.alt = asset.path;
					card.appendChild(img);
				}
				const label = document.createElement("span");
				label.textContent = asset.path;
				card.appendChild(label);
				assetsGrid.appendChild(card);
			}
		}

		modalManager.open(el("character-editor-modal"), {
			initialFocus: el("char-edit-name"),
		});
	} catch (error) {
		showToast(t("toast.charLoadFailed", { error: (error as Error).message }), "error");
	}
}

function syncLorebookScopeBoundCharVisibility(): void {
	const scope = el<HTMLSelectElement>("lore-edit-scope").value;
	el("lore-edit-bound-char-wrap").classList.toggle("hidden", scope !== "character");
}

function populateLorebookBoundCharacterOptions(selectedCharId?: string): void {
	const boundSelect = el<HTMLSelectElement>("lore-edit-bound-char");
	boundSelect.innerHTML = "";
	const noneOpt = document.createElement("option");
	noneOpt.value = "";
	noneOpt.textContent = t("loreEdit.noBoundCharacter");
	boundSelect.appendChild(noneOpt);
	for (const char of state.characters) {
		const opt = document.createElement("option");
		opt.value = char.id;
		opt.textContent = char.name;
		if (char.id === selectedCharId) opt.selected = true;
		boundSelect.appendChild(opt);
	}
	boundSelect.value = selectedCharId ?? "";
}

function renderLorebookEditorEntries(): void {
	const list = el("lore-entries-list");
	list.innerHTML = "";
	if (state.editingLorebookEntries.length === 0) {
		list.innerHTML = `<div class="item-empty">${escapeHtml(t("loreEdit.noEntries"))}</div>`;
		return;
	}
	state.editingLorebookEntries.forEach((entry, idx) => {
		const card = document.createElement("div");
		card.className = "lore-entry-card";
		card.setAttribute("data-testid", `lore-entry-card-${idx}`);

		// Row 0: Comment (title/memo) + Remove
		const row0 = document.createElement("div");
		row0.className = "lore-entry-row";

		const commentInput = document.createElement("input");
		commentInput.type = "text";
		commentInput.className = "text-input";
		commentInput.placeholder = t("loreEdit.commentPlaceholder");
		commentInput.value = entry.comment ?? "";
		commentInput.setAttribute("aria-label", `Entry ${idx + 1} title`);
		commentInput.setAttribute("data-testid", `lore-entry-comment-${idx}`);
		commentInput.addEventListener("input", () => {
			entry.comment = commentInput.value;
		});

		const removeBtn = document.createElement("button");
		removeBtn.type = "button";
		removeBtn.className = "btn btn-xs btn-ghost";
		removeBtn.textContent = t("loreEdit.remove");
		removeBtn.addEventListener("click", () => {
			state.editingLorebookEntries.splice(idx, 1);
			renderLorebookEditorEntries();
		});

		row0.append(commentInput, removeBtn);

		// Row 1: Primary keys + Secondary keys
		const row1 = document.createElement("div");
		row1.className = "lore-entry-row";

		const keysInput = document.createElement("input");
		keysInput.type = "text";
		keysInput.className = "text-input";
		keysInput.placeholder = t("loreEdit.keysPlaceholder");
		keysInput.value = entry.keys.join(", ");
		keysInput.setAttribute("aria-label", `Entry ${idx + 1} keys`);
		keysInput.setAttribute("data-testid", `lore-entry-keys-${idx}`);
		keysInput.addEventListener("input", () => {
			entry.keys = keysInput.value
				.split(",")
				.map((k) => k.trim())
				.filter(Boolean);
		});

		const secKeysInput = document.createElement("input");
		secKeysInput.type = "text";
		secKeysInput.className = "text-input";
		secKeysInput.placeholder = t("loreEdit.secondaryKeysPlaceholder");
		secKeysInput.value = (entry.secondaryKeys ?? []).join(", ");
		secKeysInput.setAttribute("aria-label", `Entry ${idx + 1} secondary keys`);
		secKeysInput.setAttribute("data-testid", `lore-entry-secondary-keys-${idx}`);
		secKeysInput.addEventListener("input", () => {
			entry.secondaryKeys = secKeysInput.value
				.split(",")
				.map((k) => k.trim())
				.filter(Boolean);
		});

		row1.append(keysInput, secKeysInput);

		// Row 2: Position, Depth, Role, Order, Probability
		const metaRow = document.createElement("div");
		metaRow.className = "lore-entry-meta-row";

		const posField = document.createElement("label");
		posField.className = "lore-entry-meta-field";
		posField.textContent = t("loreEdit.position");
		const posSelect = document.createElement("select");
		posSelect.className = "select-input";
		posSelect.setAttribute("data-testid", `lore-entry-position-${idx}`);
		const positions: Array<{ value: NonNullable<LorebookEntryData["position"]>; label: string }> = [
			{ value: "before_char", label: t("loreEdit.posBeforeChar") },
			{ value: "after_char", label: t("loreEdit.posAfterChar") },
			{ value: "before_an", label: t("loreEdit.posBeforeAn") },
			{ value: "after_an", label: t("loreEdit.posAfterAn") },
			{ value: "at_depth", label: t("loreEdit.posAtDepth") },
		];
		for (const pos of positions) {
			const opt = document.createElement("option");
			opt.value = pos.value;
			opt.textContent = pos.label;
			if ((entry.position ?? "after_char") === pos.value) opt.selected = true;
			posSelect.appendChild(opt);
		}
		posField.appendChild(posSelect);

		const depthField = document.createElement("label");
		depthField.className = `lore-entry-meta-field${(entry.position ?? "after_char") === "at_depth" ? "" : " hidden"}`;
		depthField.textContent = t("loreEdit.depth");
		const depthInput = document.createElement("input");
		depthInput.type = "number";
		depthInput.min = "0";
		depthInput.className = "text-input";
		depthInput.value = String(entry.depth ?? 4);
		depthInput.setAttribute("data-testid", `lore-entry-depth-${idx}`);
		depthInput.addEventListener("input", () => {
			const parsed = Number.parseInt(depthInput.value, 10);
			entry.depth = Number.isFinite(parsed) && parsed >= 0 ? parsed : 4;
		});
		depthField.appendChild(depthInput);

		const roleField = document.createElement("label");
		roleField.className = `lore-entry-meta-field${(entry.position ?? "after_char") === "at_depth" ? "" : " hidden"}`;
		roleField.textContent = t("loreEdit.role");
		const roleSelect = document.createElement("select");
		roleSelect.className = "select-input";
		roleSelect.setAttribute("data-testid", `lore-entry-role-${idx}`);
		for (const roleVal of ["system", "user", "assistant"] as const) {
			const opt = document.createElement("option");
			opt.value = roleVal;
			opt.textContent = roleVal;
			if ((entry.role ?? "system") === roleVal) opt.selected = true;
			roleSelect.appendChild(opt);
		}
		roleSelect.addEventListener("change", () => {
			entry.role = roleSelect.value as "system" | "user" | "assistant";
		});
		roleField.appendChild(roleSelect);

		posSelect.addEventListener("change", () => {
			entry.position = posSelect.value as LorebookEntryData["position"];
			const isAtDepth = entry.position === "at_depth";
			depthField.classList.toggle("hidden", !isAtDepth);
			roleField.classList.toggle("hidden", !isAtDepth);
		});

		const orderField = document.createElement("label");
		orderField.className = "lore-entry-meta-field";
		orderField.textContent = t("loreEdit.orderTitle");
		const orderInput = document.createElement("input");
		orderInput.type = "number";
		orderInput.className = "text-input";
		orderInput.value = String(entry.insertionOrder);
		orderInput.setAttribute("aria-label", `Entry ${idx + 1} order`);
		orderInput.setAttribute("data-testid", `lore-entry-order-${idx}`);
		orderInput.addEventListener("input", () => {
			const parsed = Number.parseInt(orderInput.value, 10);
			entry.insertionOrder = Number.isFinite(parsed) ? parsed : 100;
		});
		orderField.appendChild(orderInput);

		const probField = document.createElement("label");
		probField.className = "lore-entry-meta-field";
		probField.textContent = t("loreEdit.probability");
		const probInput = document.createElement("input");
		probInput.type = "number";
		probInput.min = "0";
		probInput.max = "100";
		probInput.className = "text-input";
		probInput.value = String(entry.probability ?? 100);
		probInput.setAttribute("data-testid", `lore-entry-probability-${idx}`);
		probInput.addEventListener("input", () => {
			const parsed = Number.parseInt(probInput.value, 10);
			entry.probability = Number.isFinite(parsed) ? Math.max(0, Math.min(100, parsed)) : 100;
		});
		probField.appendChild(probInput);

		const logicField = document.createElement("label");
		logicField.className = "lore-entry-meta-field";
		logicField.textContent = t("loreEdit.selectiveLogic");
		const logicSelect = document.createElement("select");
		logicSelect.className = "select-input";
		logicSelect.setAttribute("data-testid", `lore-entry-selective-logic-${idx}`);
		const logicOptions: Array<{ value: NonNullable<LorebookEntryData["selectiveLogic"]>; label: string }> = [
			{ value: "AND_ANY", label: t("loreEdit.logicAndAny") },
			{ value: "AND_ALL", label: t("loreEdit.logicAndAll") },
			{ value: "NOT_ALL", label: t("loreEdit.logicNotAll") },
			{ value: "NOT_ANY", label: t("loreEdit.logicNotAny") },
		];
		for (const optDef of logicOptions) {
			const opt = document.createElement("option");
			opt.value = optDef.value;
			opt.textContent = optDef.label;
			if ((entry.selectiveLogic ?? "AND_ANY") === optDef.value) opt.selected = true;
			logicSelect.appendChild(opt);
		}
		logicSelect.addEventListener("change", () => {
			entry.selectiveLogic = logicSelect.value as LorebookEntryData["selectiveLogic"];
		});
		logicField.appendChild(logicSelect);

		metaRow.append(posField, depthField, roleField, orderField, probField, logicField);

		const contentArea = document.createElement("textarea");
		contentArea.className = "text-input";
		contentArea.rows = 2;
		contentArea.placeholder = t("loreEdit.contentPlaceholder");
		contentArea.value = entry.content;
		contentArea.setAttribute("aria-label", `Entry ${idx + 1} content`);
		contentArea.setAttribute("data-testid", `lore-entry-content-${idx}`);
		contentArea.addEventListener("input", () => {
			entry.content = contentArea.value;
		});

		const flags = document.createElement("div");
		flags.className = "lore-entry-flags";

		const makeFlag = (labelText: string, checked: boolean, testId: string, onChange: (val: boolean) => void) => {
			const lbl = document.createElement("label");
			const cb = document.createElement("input");
			cb.type = "checkbox";
			cb.checked = checked;
			cb.setAttribute("data-testid", testId);
			cb.addEventListener("change", () => onChange(cb.checked));
			lbl.append(cb, labelText);
			return lbl;
		};

		flags.append(
			makeFlag(t("loreEdit.enabled"), entry.enabled !== false, `lore-entry-enabled-${idx}`, (v) => {
				entry.enabled = v;
			}),
			makeFlag(t("loreEdit.constant"), Boolean(entry.constant), `lore-entry-constant-${idx}`, (v) => {
				entry.constant = v;
			}),
			makeFlag(t("loreEdit.selective"), Boolean(entry.selective), `lore-entry-selective-${idx}`, (v) => {
				entry.selective = v;
			}),
			makeFlag(t("loreEdit.caseSensitive"), Boolean(entry.caseSensitive), `lore-entry-case-${idx}`, (v) => {
				entry.caseSensitive = v;
			}),
			makeFlag(t("loreEdit.matchWholeWords"), Boolean(entry.matchWholeWords), `lore-entry-whole-words-${idx}`, (v) => {
				entry.matchWholeWords = v;
			}),
		);

		card.append(row0, row1, metaRow, contentArea, flags);
		list.appendChild(card);
	});
}

function openNewLorebookEditor(): void {
	state.editingLorebookId = null;
	state.editingLorebookMode = "create";
	state.editingLorebookEntries = [];
	el("lorebook-editor-title").textContent = t("loreEdit.createTitle");
	el("save-lorebook-editor-btn").textContent = t("loreEdit.create");
	el<HTMLInputElement>("lore-edit-name").value = "";
	el<HTMLSelectElement>("lore-edit-scope").value = "global";
	populateLorebookBoundCharacterOptions(state.activeChat?.characterId ?? state.activeCharacterId ?? undefined);
	syncLorebookScopeBoundCharVisibility();
	renderLorebookEditorEntries();
	modalManager.open(el("lorebook-editor-modal"), {
		initialFocus: el("lore-edit-name"),
	});
}

async function openLorebookEditor(bookId: string): Promise<void> {
	try {
		const { lorebook } = await apiJson<{ lorebook: LorebookSummary }>(`/api/lorebooks/${encodeURIComponent(bookId)}`);
		state.editingLorebookId = lorebook.id;
		state.editingLorebookMode = "edit";
		state.editingLorebookEntries = (lorebook.entries ?? []).map((e) => ({
			...e,
			keys: [...(e.keys ?? [])],
			secondaryKeys: [...(e.secondaryKeys ?? [])],
			...(e.extensions && typeof e.extensions === "object" && !Array.isArray(e.extensions)
				? { extensions: structuredClone(e.extensions) }
				: {}),
		}));
		el("lorebook-editor-title").textContent = t("loreEdit.title");
		el("save-lorebook-editor-btn").textContent = t("loreEdit.save");
		el<HTMLInputElement>("lore-edit-name").value = lorebook.name;
		el<HTMLSelectElement>("lore-edit-scope").value = lorebook.scope === "character" ? "character" : "global";
		populateLorebookBoundCharacterOptions(lorebook.boundCharacterId);
		syncLorebookScopeBoundCharVisibility();
		renderLorebookEditorEntries();
		modalManager.open(el("lorebook-editor-modal"), {
			initialFocus: el("lore-edit-name"),
		});
	} catch (error) {
		showToast(t("toast.lorebookLoadFailed", { error: (error as Error).message }), "error");
	}
}

// ---- Tavern Helper Script & Regex Script Editor Modals ----

let editingTavernScript: { id: string; scope: string } | null = null;
let editingRegexScript: { id: string; scope: string } | null = null;

function populateScriptScopeSelect(selectEl: HTMLSelectElement, currentScope: string, disableSwitch: boolean): void {
	selectEl.innerHTML = "";
	const globalOpt = document.createElement("option");
	globalOpt.value = "global";
	globalOpt.textContent = t("loreEdit.scopeGlobal");
	selectEl.appendChild(globalOpt);

	const activeCharId = state.activeChat?.characterId ?? state.activeCharacterId;
	const activeChar = activeCharId ? state.characters.find((c) => c.id === activeCharId) : undefined;
	if (activeCharId) {
		const charOpt = document.createElement("option");
		charOpt.value = `character:${activeCharId}`;
		charOpt.textContent = activeChar
			? `${t("assets.scopeCharacter")} (${activeChar.name})`
			: `${t("assets.scopeCharacter")} (${activeCharId})`;
		selectEl.appendChild(charOpt);
	}
	if (
		currentScope &&
		currentScope !== "global" &&
		!Array.from(selectEl.options).some((o) => o.value === currentScope)
	) {
		const customOpt = document.createElement("option");
		customOpt.value = currentScope;
		customOpt.textContent = currentScope;
		selectEl.appendChild(customOpt);
	}
	selectEl.value = currentScope || "global";
	selectEl.disabled = disableSwitch;
}

function openTavernScriptEditor(existing?: TavernScriptSummary): void {
	const modal = document.getElementById("tavern-script-editor-modal");
	if (!modal) return;
	editingTavernScript = existing ? { id: existing.id, scope: existing.scope } : null;
	el("tavern-script-editor-title").textContent = existing ? t("scriptEdit.editTitle") : t("scriptEdit.newTitle");
	el<HTMLInputElement>("th-script-name").value = existing?.name ?? "";
	el<HTMLInputElement>("th-script-info").value = existing?.info ?? "";
	el<HTMLTextAreaElement>("th-script-content").value = existing?.content ?? "";
	el<HTMLInputElement>("th-script-enabled").checked = existing ? existing.enabled : true;
	const defaultScope = existing?.scope ?? "global";
	populateScriptScopeSelect(el<HTMLSelectElement>("th-script-scope"), defaultScope, Boolean(existing));
	modalManager.open(modal, { initialFocus: el("th-script-name") });
}

function openRegexScriptEditor(existing?: RegexScriptSummary): void {
	const modal = document.getElementById("regex-script-editor-modal");
	if (!modal) return;
	editingRegexScript = existing ? { id: existing.id, scope: existing.scope } : null;
	el("regex-script-editor-title").textContent = existing ? t("regexEdit.editTitle") : t("regexEdit.newTitle");
	el<HTMLInputElement>("rx-script-name").value = existing?.scriptName ?? "";
	el<HTMLInputElement>("rx-script-find").value = existing?.findRegex ?? "";
	el<HTMLTextAreaElement>("rx-script-replace").value = existing?.replaceString ?? "";
	el<HTMLInputElement>("rx-script-markdown-only").checked = existing ? existing.markdownOnly !== false : true;
	el<HTMLInputElement>("rx-script-prompt-only").checked = existing ? Boolean(existing.promptOnly) : false;
	el<HTMLInputElement>("rx-script-run-on-edit").checked = existing ? existing.runOnEdit !== false : true;
	el<HTMLInputElement>("rx-script-disabled").checked = existing ? Boolean(existing.disabled) : false;
	const placements = new Set(existing?.placement?.length ? existing.placement : ["ai_output"]);
	for (const cb of modal.querySelectorAll<HTMLInputElement>('input[name="rx-placement"]')) {
		cb.checked = placements.has(cb.value);
	}
	const defaultScope = existing?.scope ?? "global";
	populateScriptScopeSelect(el<HTMLSelectElement>("rx-script-scope"), defaultScope, Boolean(existing));
	modalManager.open(modal, { initialFocus: el("rx-script-name") });
}

function setupScriptEditorModals(): void {
	// Tavern Helper Script modal
	document.getElementById("add-tavern-script-btn")?.addEventListener("click", () => openTavernScriptEditor());
	document
		.getElementById("close-tavern-script-editor-btn")
		?.addEventListener("click", () => modalManager.close(el("tavern-script-editor-modal")));
	document
		.getElementById("cancel-tavern-script-editor-btn")
		?.addEventListener("click", () => modalManager.close(el("tavern-script-editor-modal")));
	document
		.getElementById("tavern-script-editor-backdrop")
		?.addEventListener("click", () => modalManager.close(el("tavern-script-editor-modal")));

	document.getElementById("th-script-import-input")?.addEventListener("change", async (ev) => {
		const input = ev.target as HTMLInputElement;
		const file = input.files?.[0];
		input.value = "";
		if (!file) return;
		try {
			const parsed: unknown = JSON.parse(await file.text());
			const item = (Array.isArray(parsed) ? parsed[0] : parsed) as Record<string, unknown> | undefined;
			if (!item || typeof item !== "object") throw new Error("Expected JSON object");
			if (typeof item.name === "string") el<HTMLInputElement>("th-script-name").value = item.name;
			if (typeof item.content === "string") el<HTMLTextAreaElement>("th-script-content").value = item.content;
			if (typeof item.info === "string") el<HTMLInputElement>("th-script-info").value = item.info;
			if (typeof item.enabled === "boolean") el<HTMLInputElement>("th-script-enabled").checked = item.enabled;
		} catch (error) {
			showToast(t("toast.importJsonFailed", { error: (error as Error).message }), "error");
		}
	});

	document.getElementById("tavern-script-editor-form")?.addEventListener("submit", async (ev) => {
		ev.preventDefault();
		const name = el<HTMLInputElement>("th-script-name").value.trim();
		const content = el<HTMLTextAreaElement>("th-script-content").value;
		const info = el<HTMLInputElement>("th-script-info").value.trim();
		const enabled = el<HTMLInputElement>("th-script-enabled").checked;
		const scope = el<HTMLSelectElement>("th-script-scope").value || "global";
		if (!name || !content.trim()) return;
		try {
			if (editingTavernScript) {
				await apiJson(
					`/api/tavern-scripts/${encodeURIComponent(editingTavernScript.scope)}/${encodeURIComponent(editingTavernScript.id)}`,
					{
						method: "PATCH",
						body: JSON.stringify({ name, content, info, enabled }),
					},
				);
				showToast(t("toast.scriptSaved", { name }), "success");
			} else {
				await apiJson("/api/tavern-scripts", {
					method: "POST",
					body: JSON.stringify({ name, content, info, enabled, scope }),
				});
				showToast(t("toast.scriptCreated", { name }), "success");
			}
			modalManager.close(el("tavern-script-editor-modal"));
			await refreshScriptsForCharacter(state.activeChat?.characterId ?? state.activeCharacterId);
			if (state.activeChat) {
				await openChat(state.activeChat.id, { preserveScroll: true });
			}
		} catch (error) {
			showToast(t("toast.scriptUpdateFailed", { error: (error as Error).message }), "error");
		}
	});

	// Regex Script modal
	document.getElementById("add-regex-script-btn")?.addEventListener("click", () => openRegexScriptEditor());
	document
		.getElementById("close-regex-script-editor-btn")
		?.addEventListener("click", () => modalManager.close(el("regex-script-editor-modal")));
	document
		.getElementById("cancel-regex-script-editor-btn")
		?.addEventListener("click", () => modalManager.close(el("regex-script-editor-modal")));
	document
		.getElementById("regex-script-editor-backdrop")
		?.addEventListener("click", () => modalManager.close(el("regex-script-editor-modal")));

	document.getElementById("rx-script-import-input")?.addEventListener("change", async (ev) => {
		const input = ev.target as HTMLInputElement;
		const file = input.files?.[0];
		input.value = "";
		if (!file) return;
		try {
			const parsed: unknown = JSON.parse(await file.text());
			const item = (Array.isArray(parsed) ? parsed[0] : parsed) as Record<string, unknown> | undefined;
			if (!item || typeof item !== "object") throw new Error("Expected JSON object");
			if (typeof item.scriptName === "string") el<HTMLInputElement>("rx-script-name").value = item.scriptName;
			if (typeof item.findRegex === "string") el<HTMLInputElement>("rx-script-find").value = item.findRegex;
			if (typeof item.replaceString === "string")
				el<HTMLTextAreaElement>("rx-script-replace").value = item.replaceString;
			if (typeof item.markdownOnly === "boolean")
				el<HTMLInputElement>("rx-script-markdown-only").checked = item.markdownOnly;
			if (typeof item.promptOnly === "boolean") el<HTMLInputElement>("rx-script-prompt-only").checked = item.promptOnly;
			if (typeof item.runOnEdit === "boolean") el<HTMLInputElement>("rx-script-run-on-edit").checked = item.runOnEdit;
			if (typeof item.disabled === "boolean") el<HTMLInputElement>("rx-script-disabled").checked = item.disabled;
		} catch (error) {
			showToast(t("toast.importJsonFailed", { error: (error as Error).message }), "error");
		}
	});

	document.getElementById("regex-script-editor-form")?.addEventListener("submit", async (ev) => {
		ev.preventDefault();
		const modal = el("regex-script-editor-modal");
		const scriptName = el<HTMLInputElement>("rx-script-name").value.trim();
		const findRegex = el<HTMLInputElement>("rx-script-find").value;
		const replaceString = el<HTMLTextAreaElement>("rx-script-replace").value;
		const scope = el<HTMLSelectElement>("rx-script-scope").value || "global";
		const markdownOnly = el<HTMLInputElement>("rx-script-markdown-only").checked;
		const promptOnly = el<HTMLInputElement>("rx-script-prompt-only").checked;
		const runOnEdit = el<HTMLInputElement>("rx-script-run-on-edit").checked;
		const disabled = el<HTMLInputElement>("rx-script-disabled").checked;
		const placement = Array.from(modal.querySelectorAll<HTMLInputElement>('input[name="rx-placement"]:checked')).map(
			(cb) => cb.value,
		);
		if (!scriptName || !findRegex.trim()) return;
		try {
			if (editingRegexScript) {
				await apiJson(
					`/api/regex-scripts/${encodeURIComponent(editingRegexScript.scope)}/${encodeURIComponent(editingRegexScript.id)}`,
					{
						method: "PATCH",
						body: JSON.stringify({
							scriptName,
							findRegex,
							replaceString,
							placement: placement.length > 0 ? placement : ["ai_output"],
							markdownOnly,
							promptOnly,
							runOnEdit,
							disabled,
						}),
					},
				);
				showToast(t("toast.regexSaved", { name: scriptName }), "success");
			} else {
				await apiJson("/api/regex-scripts", {
					method: "POST",
					body: JSON.stringify({
						scriptName,
						findRegex,
						replaceString,
						placement: placement.length > 0 ? placement : ["ai_output"],
						markdownOnly,
						promptOnly,
						runOnEdit,
						disabled,
						scope,
					}),
				});
				showToast(t("toast.regexCreated", { name: scriptName }), "success");
			}
			modalManager.close(modal);
			await refreshScriptsForCharacter(state.activeChat?.characterId ?? state.activeCharacterId);
			if (state.activeChat) {
				await openChat(state.activeChat.id, { preserveScroll: true });
			}
		} catch (error) {
			showToast(t("toast.regexUpdateFailed", { error: (error as Error).message }), "error");
		}
	});
}

// ---- Iframe RPC Relay ----

function setupIframeRpcRelay(): void {
	window.addEventListener("message", async (event: MessageEvent) => {
		const data = event.data as Record<string, unknown> | null;
		if (data?.__piStRpc !== true) {
			return;
		}
		if (data.kind === "ready") {
			const source = event.source as Window | null;
			if (source) {
				const binding = iframeBindings.get(source);
				if (binding?.iframe.isConnected && binding.iframe.contentWindow === source) {
					const wasReady = binding.ready;
					binding.ready = true;
					binding.resolveReady();
					hydrateIframeStorage(source, binding);
					// Replay any already-registered cross-iframe globals to newly ready iframes
					for (const [gName, rec] of registeredIframeGlobals.entries()) {
						if (rec.ownerWin === source) continue;
						try {
							source.postMessage(
								{
									__piStRpc: true,
									kind: "global_available",
									name: gName,
									methods: rec.methods,
									snapshot: rec.snapshot,
								},
								"*",
							);
						} catch {
							// Ignore detached postMessage error
						}
					}
					if (!wasReady && !binding.isScriptRunner) {
						broadcastIframeEvent("message_iframe_render_ended", [binding.blockId]);
					}
				}
			}
			return;
		}
		if (data.kind === "storage_sync") {
			const source = event.source as Window | null;
			if (source) {
				const binding = iframeBindings.get(source);
				if (binding?.iframe.isConnected && binding.iframe.contentWindow === source) {
					const ns = getStorageNamespaceForBinding(binding);
					const prefix = `${SCRIPT_STORAGE_PREFIX}${ns}:`;
					const hostStorage = data.scope === "session" ? window.sessionStorage : window.localStorage;
					try {
						if (data.op === "set" && typeof data.key === "string" && typeof data.value === "string") {
							if (data.key.length <= MAX_STORAGE_KEY_LENGTH && data.value.length <= MAX_STORAGE_VALUE_LENGTH) {
								const fullKey = `${prefix}${data.key}`;
								const isNewKey = hostStorage.getItem(fullKey) === null;
								if (isNewKey) {
									let existingCount = 0;
									for (let i = 0; i < hostStorage.length; i++) {
										if (hostStorage.key(i)?.startsWith(prefix)) existingCount++;
									}
									if (existingCount >= MAX_STORAGE_KEYS_PER_NAMESPACE) {
										return;
									}
								}
								hostStorage.setItem(fullKey, data.value);
							}
						} else if (data.op === "remove" && typeof data.key === "string") {
							if (data.key.length <= MAX_STORAGE_KEY_LENGTH) {
								hostStorage.removeItem(`${prefix}${data.key}`);
							}
						} else if (data.op === "clear") {
							const toDelete: string[] = [];
							for (let i = 0; i < hostStorage.length; i++) {
								const k = hostStorage.key(i);
								if (k?.startsWith(prefix)) toDelete.push(k);
							}
							for (const k of toDelete) hostStorage.removeItem(k);
						}
					} catch {
						// Ignore host storage quota/security errors
					}
				}
			}
			return;
		}
		if (data.kind === "script_ui_state") {
			const source = event.source as Window | null;
			if (source) {
				const binding = iframeBindings.get(source);
				if (binding?.iframe.isConnected && binding.iframe.contentWindow === source && binding.isScriptRunner) {
					const slot = binding.iframe.closest(".tavern-script-runner-slot");
					const hasUi = data.hasUi === true;
					const scriptId = binding.iframe.dataset.scriptId || (typeof data.scriptId === "string" ? data.scriptId : "");
					const prevHasUi = scriptId ? state.tavernScriptStatuses[scriptId]?.hasUi === true : false;
					if (slot) {
						slot.classList.toggle("has-ui", hasUi);
					}
					if (hasUi) {
						const rawHeight = Number(data.height);
						if (Number.isFinite(rawHeight) && rawHeight > 0) {
							const clamped = Math.min(Math.max(Math.ceil(rawHeight) + 12, 120), 480);
							binding.iframe.style.height = `${clamped}px`;
						}
					} else {
						binding.iframe.style.height = "";
					}
					if (scriptId) {
						const existing = state.tavernScriptStatuses[scriptId];
						state.tavernScriptStatuses[scriptId] = {
							status: existing?.status ?? "loaded",
							error: existing?.error,
							isEsModule: existing?.isEsModule,
							hasUi,
						};
					}
					syncScriptUiDockState();
					if (prevHasUi !== hasUi) {
						renderTavernScriptsList();
					}
				}
			}
			return;
		}
		if (data.kind === "global_init" && typeof data.name === "string") {
			const source = event.source as Window | null;
			if (source) {
				const binding = iframeBindings.get(source);
				if (binding?.iframe.isConnected && binding.iframe.contentWindow === source) {
					const methods = Array.isArray(data.methods)
						? data.methods.filter((m): m is string => typeof m === "string")
						: [];
					const snapshot =
						data.snapshot && typeof data.snapshot === "object" && !Array.isArray(data.snapshot)
							? (data.snapshot as Record<string, unknown>)
							: {};
					registeredIframeGlobals.set(data.name, { ownerWin: source, methods, snapshot });
					pendingGlobalWaiters.delete(data.name);
					for (const [win, other] of iframeBindings.entries()) {
						if (win === source || !other.iframe.isConnected || other.iframe.contentWindow !== win) continue;
						try {
							win.postMessage(
								{
									__piStRpc: true,
									kind: "global_available",
									name: data.name,
									methods,
									snapshot,
								},
								"*",
							);
						} catch {
							// Ignore detached postMessage errors
						}
					}
				}
			}
			return;
		}
		if (data.kind === "global_wait" && typeof data.name === "string") {
			const source = event.source as Window | null;
			if (source) {
				const binding = iframeBindings.get(source);
				if (binding?.iframe.isConnected && binding.iframe.contentWindow === source) {
					const existing = registeredIframeGlobals.get(data.name);
					if (existing && existing.ownerWin !== source && iframeBindings.has(existing.ownerWin)) {
						try {
							source.postMessage(
								{
									__piStRpc: true,
									kind: "global_available",
									name: data.name,
									methods: existing.methods,
									snapshot: existing.snapshot,
								},
								"*",
							);
						} catch {
							// Ignore
						}
					} else if (!hasBootingScriptRunners()) {
						try {
							source.postMessage(
								{
									__piStRpc: true,
									kind: "global_not_found",
									name: data.name,
								},
								"*",
							);
						} catch {
							// Ignore
						}
					} else {
						let waiters = pendingGlobalWaiters.get(data.name);
						if (!waiters) {
							waiters = new Set();
							pendingGlobalWaiters.set(data.name, waiters);
						}
						waiters.add(source);
					}
				}
			}
			return;
		}
		if (
			data.kind === "global_call" &&
			typeof data.id === "string" &&
			typeof data.name === "string" &&
			typeof data.method === "string"
		) {
			const source = event.source as Window | null;
			if (source) {
				const binding = iframeBindings.get(source);
				if (binding?.iframe.isConnected && binding.iframe.contentWindow === source) {
					const rec = registeredIframeGlobals.get(data.name);
					const ownerBinding = rec ? iframeBindings.get(rec.ownerWin) : undefined;
					if (!rec || !ownerBinding?.iframe.isConnected || ownerBinding.iframe.contentWindow !== rec.ownerWin) {
						try {
							source.postMessage(
								{
									__piStRpc: true,
									kind: "global_call_result",
									id: data.id,
									error: { message: `Global "${data.name}" is no longer available` },
								},
								"*",
							);
						} catch {
							// Ignore
						}
						return;
					}
					const relayId = `${data.id}:${Date.now()}:${Math.random().toString(36).slice(2, 6)}`;
					pendingGlobalCalls.set(relayId, {
						callerWin: source,
						ownerWin: rec.ownerWin,
						originalId: data.id,
						globalName: data.name,
					});
					try {
						rec.ownerWin.postMessage(
							{
								__piStRpc: true,
								kind: "global_invoke",
								id: relayId,
								name: data.name,
								method: data.method,
								args: Array.isArray(data.args) ? data.args : [],
							},
							"*",
						);
					} catch (err) {
						pendingGlobalCalls.delete(relayId);
						try {
							source.postMessage(
								{
									__piStRpc: true,
									kind: "global_call_result",
									id: data.id,
									error: { message: err instanceof Error ? err.message : String(err) },
								},
								"*",
							);
						} catch {
							// Ignore
						}
					}
				}
			}
			return;
		}
		if (data.kind === "global_invoke_result" && typeof data.id === "string") {
			const pendingCall = pendingGlobalCalls.get(data.id);
			if (pendingCall && event.source === pendingCall.ownerWin) {
				pendingGlobalCalls.delete(data.id);
				const callerBinding = iframeBindings.get(pendingCall.callerWin);
				if (callerBinding?.iframe.isConnected && callerBinding.iframe.contentWindow === pendingCall.callerWin) {
					try {
						pendingCall.callerWin.postMessage(
							{
								__piStRpc: true,
								kind: "global_call_result",
								id: pendingCall.originalId,
								...(data.error ? { error: data.error } : { result: data.result }),
							},
							"*",
						);
					} catch {
						// Ignore
					}
				}
			}
			return;
		}
		if (data.kind === "script_status") {
			const source = event.source as Window | null;
			if (source) {
				const binding = iframeBindings.get(source);
				if (binding?.iframe.isConnected && binding.iframe.contentWindow === source) {
					const scriptId =
						typeof data.scriptId === "string" && data.scriptId.trim()
							? data.scriptId.trim()
							: binding.iframe.dataset.scriptId;
					if (scriptId) {
						const rawStatus = data.status === "error" ? "error" : data.status === "loaded" ? "loaded" : "loading";
						state.tavernScriptStatuses[scriptId] = {
							status: rawStatus,
							error: typeof data.error === "string" ? data.error : undefined,
							isEsModule:
								typeof data.isEsModule === "boolean"
									? data.isEsModule
									: state.tavernScriptStatuses[scriptId]?.isEsModule,
							hasUi: state.tavernScriptStatuses[scriptId]?.hasUi,
						};
						renderTavernScriptsList();
						if (rawStatus === "loaded" || rawStatus === "error") {
							flushPendingGlobalWaitersIfSettled();
						}
					}
				}
			}
			return;
		}
		if (data.kind === "resize") {
			const source = event.source as Window | null;
			if (source) {
				const binding = iframeBindings.get(source);
				if (binding?.iframe.isConnected && binding.iframe.contentWindow === source && !binding.isScriptRunner) {
					const rawHeight = Number(data.height);
					if (Number.isFinite(rawHeight) && rawHeight > 0) {
						const clamped = Math.min(Math.max(Math.ceil(rawHeight) + 8, 48), 960);
						binding.iframe.style.height = `${clamped}px`;
						virtualList?.remeasureItem(binding.messageId);
					}
				}
			}
			return;
		}
		if (data.kind !== undefined && data.kind !== "request") {
			return;
		}
		const source = event.source as Window | null;
		if (!source) return;

		const binding = iframeBindings.get(source);
		if (!binding?.iframe.isConnected || binding.iframe.contentWindow !== source) {
			if (binding) {
				binding.ready = true;
				binding.resolveReady();
				iframeBindings.delete(source);
			}
			source.postMessage(
				{
					__piStRpc: true,
					kind: "response",
					id: data.id,
					error: { message: "Unauthorized iframe RPC source", code: "UNAUTHORIZED_SOURCE" },
				},
				"*",
			);
			return;
		}

		const method = typeof data.method === "string" ? data.method : "";
		if (!method || !binding.allowedMethods.has(method)) {
			source.postMessage(
				{
					__piStRpc: true,
					kind: "response",
					id: data.id,
					error: { message: `RPC method "${method}" is not allowed`, code: "METHOD_NOT_ALLOWED" },
				},
				"*",
			);
			return;
		}

		try {
			const args = Array.isArray(data.args) ? data.args : [];
			if (BROWSER_OWNED_RPC_METHODS.has(method)) {
				const browserResult = await handleBrowserOwnedIframeRpc(method, args, source, binding);
				if (iframeBindings.get(source) === binding && binding.iframe.isConnected) {
					source.postMessage(
						{
							__piStRpc: true,
							kind: "response",
							id: data.id,
							...(browserResult.error ? { error: browserResult.error } : { result: browserResult.result }),
						},
						"*",
					);
				}
				return;
			}

			const boundChatId = binding.chatId;
			const outboundRpcPayload = {
				__piStRpc: data.__piStRpc,
				kind: data.kind,
				id: data.id,
				method: data.method,
				args: data.args,
				context: {
					messageId: binding.messageId,
					iframeName: binding.blockId,
				},
			};
			const response = await apiJson<Record<string, unknown> & { events?: Array<{ event: string; args: unknown[] }> }>(
				`/api/chats/${encodeURIComponent(boundChatId)}/rpc`,
				{
					method: "POST",
					body: JSON.stringify(outboundRpcPayload),
				},
			);
			if (iframeBindings.get(source) === binding && binding.iframe.isConnected) {
				source.postMessage(response, "*");
			}
			if (!response.error && Array.isArray(response.events)) {
				for (const ev of response.events) {
					if (ev && typeof ev.event === "string") {
						broadcastIframeEvent(ev.event, Array.isArray(ev.args) ? ev.args : []);
					}
				}
			}
			if (!response.error && method === "eventEmit" && typeof args[0] === "string") {
				broadcastIframeEvent(args[0], args.slice(1));
			}
			if (
				!response.error &&
				MESSAGE_MUTATING_RPC_METHODS.has(method) &&
				state.activeChat?.id === boundChatId &&
				iframeBindings.get(source) === binding
			) {
				await openChat(boundChatId);
			}
		} catch (error) {
			if (iframeBindings.get(source) === binding && binding.iframe.isConnected) {
				source.postMessage(
					{
						__piStRpc: true,
						kind: "response",
						id: data.id,
						error: { message: (error as Error).message },
					},
					"*",
				);
			}
		}
	});
}

// ---- Event Wiring ----

function setupEvents(): void {
	// Drawers
	el("toggle-sidebar-btn").addEventListener("click", () => {
		const sidebar = el("sidebar");
		const willOpen = sidebar.classList.contains("collapsed");
		if (willOpen && isMobileViewport()) {
			el("cache-hud").classList.add("collapsed");
		}
		sidebar.classList.toggle("collapsed");
		syncDrawerBackdrop();
	});
	el("toggle-hud-btn").addEventListener("click", () => {
		const hud = el("cache-hud");
		const willOpen = hud.classList.contains("collapsed");
		if (willOpen && isMobileViewport()) {
			el("sidebar").classList.add("collapsed");
		}
		hud.classList.toggle("collapsed");
		syncDrawerBackdrop();
	});
	el("close-sidebar-btn").addEventListener("click", closeAllMobileDrawers);
	el("close-hud-btn").addEventListener("click", closeAllMobileDrawers);
	el("drawer-backdrop").addEventListener("click", closeAllMobileDrawers);

	// Header inline model switcher, Language Switcher, Global Search, Shortcuts Help
	el<HTMLSelectElement>("header-model-switcher").addEventListener("change", async (ev) => {
		const raw = (ev.target as HTMLSelectElement).value;
		const [provider, ...modelParts] = raw.split("::");
		const model = modelParts.join("::");
		if (!provider || !model) return;
		try {
			state.settings = await apiJson<ProviderSettings>("/api/settings", {
				method: "PUT",
				body: JSON.stringify({ provider, model }),
			});
			syncProviderIndicators();
			showToast(
				t("toast.switchedModel", { provider: state.settings.provider, model: state.settings.model }),
				"success",
			);
		} catch (error) {
			showToast(t("toast.modelSwitchFailed", { error: (error as Error).message }), "error");
			syncProviderIndicators();
		}
	});
	el("lang-switcher").addEventListener("click", () => {
		const next: Locale = getLocale() === "zh-CN" ? "en" : "zh-CN";
		setLocale(next, { persist: true });
		void apiJson<ProviderSettings>("/api/settings", {
			method: "PUT",
			body: JSON.stringify({ language: next }),
		})
			.then((updated) => {
				state.settings = updated;
			})
			.catch(() => {
				// Local storage persistence already succeeded
			});
	});
	el("global-search-btn").addEventListener("click", openGlobalSearchModal);
	el("shortcuts-help-btn").addEventListener("click", openShortcutsModal);

	// Sidebar tabs & search
	el("tab-chats").addEventListener("click", () => setActiveTab("chats"));
	el("tab-characters").addEventListener("click", () => setActiveTab("characters"));
	el("tab-assets").addEventListener("click", () => setActiveTab("assets"));
	el<HTMLInputElement>("sidebar-search").addEventListener("input", (ev) => {
		state.searchQuery = (ev.target as HTMLInputElement).value;
		renderSidebar();
	});

	el("new-chat-btn").addEventListener("click", () => {
		void createNewChat();
		closeAllMobileDrawers();
	});

	// Chat Toolbar: Rename, Session Guide, Original Turns, Settle Turn, Fork, Export
	el("rename-chat-btn").addEventListener("click", () => {
		if (!state.activeChat) return;
		const form = el("rename-chat-form");
		const input = el<HTMLInputElement>("rename-chat-input");
		input.value = state.activeChat.title || "";
		form.classList.remove("hidden");
		el("rename-chat-btn").classList.add("hidden");
		input.focus();
		input.select();
	});
	el("rename-chat-cancel").addEventListener("click", () => {
		el("rename-chat-form").classList.add("hidden");
		el("rename-chat-btn").classList.remove("hidden");
	});
	el<HTMLInputElement>("rename-chat-input").addEventListener("keydown", (ev) => {
		if (isImeComposing(ev)) return;
		if (ev.key === "Escape") {
			ev.preventDefault();
			ev.stopPropagation();
			el("rename-chat-form").classList.add("hidden");
			el("rename-chat-btn").classList.remove("hidden");
		}
	});
	el<HTMLFormElement>("rename-chat-form").addEventListener("submit", async (ev) => {
		ev.preventDefault();
		if (!state.activeChat) return;
		const originChatId = state.activeChat.id;
		const nextTitle = el<HTMLInputElement>("rename-chat-input").value.trim();
		if (!nextTitle) return;
		try {
			const updated = await apiJson<ChatDetail>(`/api/chats/${encodeURIComponent(originChatId)}`, {
				method: "PATCH",
				body: JSON.stringify({ title: nextTitle }),
			});
			const summary = state.chats.find((c) => c.id === originChatId);
			if (summary) summary.title = updated.title || nextTitle;
			if (state.activeChat?.id === originChatId) {
				state.activeChat.title = updated.title;
				el("active-chat-title").textContent = updated.title || nextTitle;
				syncActiveChatSummary();
				el("rename-chat-form").classList.add("hidden");
				el("rename-chat-btn").classList.remove("hidden");
			} else {
				renderSidebar();
			}
			showToast(t("toast.chatRenamed"), "success");
		} catch (error) {
			showToast(t("toast.renameFailed", { error: (error as Error).message }), "error");
		}
	});

	el("script-ui-dock-toggle").addEventListener("click", () => {
		setScriptUiDockExpanded(!scriptDockOpen, true);
	});
	el("script-ui-dock-collapse").addEventListener("click", () => {
		setScriptUiDockExpanded(false, true);
	});

	el("session-guide-toggle").addEventListener("click", () => {
		const panel = el("session-guide-panel");
		const willOpen = panel.classList.contains("hidden");
		panel.classList.toggle("hidden", !willOpen);
		el("session-guide-toggle").setAttribute("aria-expanded", String(willOpen));
		if (willOpen) {
			el<HTMLTextAreaElement>("session-guide-input").focus();
		}
	});
	el("session-guide-close").addEventListener("click", () => {
		el("session-guide-panel").classList.add("hidden");
		el("session-guide-toggle").setAttribute("aria-expanded", "false");
	});
	el<HTMLTextAreaElement>("session-guide-input").addEventListener("keydown", (ev) => {
		if (isImeComposing(ev)) return;
		if (ev.key === "Escape") {
			ev.preventDefault();
			ev.stopPropagation();
			el("session-guide-panel").classList.add("hidden");
			el("session-guide-toggle").setAttribute("aria-expanded", "false");
		}
	});
	el("session-guide-save").addEventListener("click", async () => {
		if (!state.activeChat) return;
		const originChatId = state.activeChat.id;
		const guide = el<HTMLTextAreaElement>("session-guide-input").value;
		try {
			await apiJson(`/api/chats/${encodeURIComponent(originChatId)}/guide`, {
				method: "PUT",
				body: JSON.stringify({ guide }),
			});
			if (state.activeChat?.id === originChatId) {
				state.activeChat.guide = guide;
			}
			showToast(t("toast.guideSaved"), "success");
		} catch (error) {
			showToast(t("toast.guideSaveFailed", { error: (error as Error).message }), "error");
		}
	});

	el("original-turns-btn").addEventListener("click", () => void openOriginalTurnsModal());
	el("settle-turn-btn").addEventListener("click", async () => {
		if (!state.activeChat) return;
		const originChatId = state.activeChat.id;
		const btn = el<HTMLButtonElement>("settle-turn-btn");
		btn.disabled = true;
		btn.textContent = t("toolbar.settling");
		try {
			const res = await apiJson<{ suggestedOptions?: string[] }>(
				`/api/chats/${encodeURIComponent(originChatId)}/settle`,
				{ method: "POST", body: JSON.stringify({}) },
			);
			if (state.activeChat?.id !== originChatId) return;
			if (Array.isArray(res.suggestedOptions)) {
				state.activeChat.suggestedOptions = res.suggestedOptions;
				renderSuggestedOptions(state.activeChat.suggestedOptions);
			}
			showToast(t("toast.turnSettled"), "success");
		} catch (error) {
			if (state.activeChat?.id === originChatId) {
				showToast(t("toast.settlementFailed", { error: (error as Error).message }), "error");
			}
		} finally {
			btn.disabled = false;
			btn.textContent = t("toolbar.settleTurn");
		}
	});
	el("fork-chat-btn").addEventListener("click", () => void forkCurrentChat());
	el("export-chat-json-btn").addEventListener("click", () => exportActiveChat("json"));
	el("export-chat-md-btn").addEventListener("click", () => exportActiveChat("md"));

	// Jump to bottom
	el("jump-to-bottom-btn").addEventListener("click", () => {
		state.autoScrollPaused = false;
		virtualList?.scrollToBottom(true);
		el("jump-to-bottom-btn").classList.add("hidden");
	});

	// Messages container delegated events (Risu triggers & fenced code block copy buttons)
	el("messages-container").addEventListener("click", (ev) => {
		const targetEl = ev.target as HTMLElement | null;
		const codeCopyBtn = targetEl?.closest<HTMLButtonElement>(".md-code-copy-btn");
		if (codeCopyBtn) {
			const rawEncoded = codeCopyBtn.dataset.codeRaw ?? "";
			const decoded = rawEncoded ? decodeURIComponent(rawEncoded) : "";
			void copyTextToClipboard(decoded).then(() => {
				codeCopyBtn.textContent = t("msg.copied");
				announceStreamStatus(t("status.codeCopied"));
				window.setTimeout(() => {
					if (codeCopyBtn.isConnected) codeCopyBtn.textContent = t("msg.copy");
				}, 1500);
			});
			return;
		}

		const triggerBtn = targetEl?.closest<HTMLButtonElement>(".risu-trigger-btn");
		if (triggerBtn && state.activeChat) {
			const triggerData = triggerBtn.dataset.risuTrigger ?? "";
			void runManualTrigger(triggerData, triggerBtn);
		}
	});

	el<HTMLSelectElement>("preset-select").addEventListener("change", (ev) => {
		const nextPresetId = (ev.target as HTMLSelectElement).value;
		void persistPresetSelection(nextPresetId);
	});

	// Dedicated + Import Preset button in Active Preset header
	const presetFileInput = el<HTMLInputElement>("import-preset-input");
	el("import-preset-btn").addEventListener("click", () => presetFileInput.click());
	presetFileInput.addEventListener("change", () => {
		if (presetFileInput.files && presetFileInput.files.length > 0) {
			void importFiles(presetFileInput.files, { autoSelectPreset: true });
			presetFileInput.value = "";
		}
	});

	// Error banner actions
	el("error-retry-btn").addEventListener("click", () => {
		const action = state.retryAction;
		clearErrorBanner();
		if (action) {
			void action();
		}
	});
	el("error-settings-btn").addEventListener("click", openSettingsModal);
	el("error-dismiss-btn").addEventListener("click", clearErrorBanner);

	// Drag-and-drop importer
	const dropzone = el("import-dropzone");
	const fileInput = el<HTMLInputElement>("import-file-input");
	el("import-browse-btn").addEventListener("click", () => fileInput.click());
	fileInput.addEventListener("change", () => {
		if (fileInput.files && fileInput.files.length > 0) {
			void importFiles(fileInput.files);
			fileInput.value = "";
		}
	});
	dropzone.addEventListener("dragover", (ev) => {
		ev.preventDefault();
		dropzone.classList.add("drag-over");
	});
	dropzone.addEventListener("dragleave", () => {
		dropzone.classList.remove("drag-over");
	});
	dropzone.addEventListener("drop", (ev) => {
		ev.preventDefault();
		dropzone.classList.remove("drag-over");
		if (ev.dataTransfer?.files && ev.dataTransfer.files.length > 0) {
			void importFiles(ev.dataTransfer.files);
		}
	});

	// Composer & Slash Command Autocomplete
	const composerInput = el<HTMLTextAreaElement>("composer-input");
	slashAutocomplete = new SlashAutocompleteController(composerInput, el<HTMLDivElement>("slash-autocomplete"));
	el<HTMLFormElement>("composer-form").addEventListener("submit", (ev) => {
		ev.preventDefault();
		void sendPrompt(composerInput.value);
	});
	composerInput.addEventListener("keydown", (ev) => {
		if (isImeComposing(ev)) return;
		if (slashAutocomplete?.handleKeyDown(ev)) {
			return;
		}
		if (ev.key === "Enter" && !ev.shiftKey) {
			ev.preventDefault();
			void sendPrompt(composerInput.value);
		}
	});
	el("stop-btn").addEventListener("click", () => {
		state.abortController?.abort();
	});

	// Global Keyboard Shortcuts & Escape Priority (Modals > Streaming > Mobile Drawers)
	document.addEventListener("keydown", (ev) => {
		if (isImeComposing(ev)) return;
		if (ev.key === "Escape") {
			if (modalManager.hasOpenModal) {
				ev.preventDefault();
				modalManager.closeTop();
				return;
			}
			if (state.abortController) {
				ev.preventDefault();
				state.abortController.abort();
				return;
			}
			if (isMobileViewport() && !el("drawer-backdrop").classList.contains("hidden")) {
				ev.preventDefault();
				closeAllMobileDrawers();
			}
			return;
		}

		// Do not fire global shortcuts while typing in an input/textarea/select
		if (isTypingTarget(ev.target)) return;
		if (modalManager.hasOpenModal) return;

		const mod = ev.ctrlKey || ev.metaKey;
		if (mod && ev.key.toLowerCase() === "b") {
			ev.preventDefault();
			el("toggle-sidebar-btn").click();
		} else if (mod && ev.key === ",") {
			ev.preventDefault();
			openSettingsModal();
		} else if (mod && ev.key.toLowerCase() === "k") {
			ev.preventDefault();
			openGlobalSearchModal();
		} else if (mod && ev.shiftKey && ev.key.toLowerCase() === "r") {
			ev.preventDefault();
			const lastAssistant = [...(state.activeChat?.messages ?? [])].reverse().find((m) => m.role === "assistant");
			if (lastAssistant) {
				void regenerateLastAssistant(lastAssistant.id);
			}
		} else if (ev.altKey && ev.key.toLowerCase() === "n") {
			ev.preventDefault();
			void createNewChat();
		} else if (ev.key === "?" && !mod && !ev.altKey) {
			ev.preventDefault();
			openShortcutsModal();
		} else if (ev.key === "/" && !mod && !ev.altKey) {
			ev.preventDefault();
			const sidebar = el("sidebar");
			if (sidebar.classList.contains("collapsed")) {
				sidebar.classList.remove("collapsed");
				syncDrawerBackdrop();
			}
			el<HTMLInputElement>("sidebar-search").focus();
		}
	});

	// Confirm modal buttons
	el("confirm-modal-cancel").addEventListener("click", () => resolveConfirmModal(false));
	el("confirm-close-btn").addEventListener("click", () => resolveConfirmModal(false));
	el("confirm-backdrop").addEventListener("click", () => resolveConfirmModal(false));
	el("confirm-modal-confirm").addEventListener("click", () => resolveConfirmModal(true));

	// Shortcuts modal
	el("close-shortcuts-btn").addEventListener("click", () => modalManager.close(el("shortcuts-modal")));
	el("shortcuts-done-btn").addEventListener("click", () => modalManager.close(el("shortcuts-modal")));
	el("shortcuts-backdrop").addEventListener("click", () => modalManager.close(el("shortcuts-modal")));

	// Global Search modal
	el("close-global-search-btn").addEventListener("click", () => modalManager.close(el("global-search-modal")));
	el("global-search-backdrop").addEventListener("click", () => modalManager.close(el("global-search-modal")));
	el("global-search-submit").addEventListener("click", () => {
		void runGlobalSearch(el<HTMLInputElement>("global-search-input").value);
	});
	el<HTMLInputElement>("global-search-input").addEventListener("keydown", (ev) => {
		if (isImeComposing(ev)) return;
		if (ev.key === "Enter") {
			ev.preventDefault();
			void runGlobalSearch(el<HTMLInputElement>("global-search-input").value);
		}
	});

	// Original Turns modal
	el("close-original-turns-btn").addEventListener("click", () => modalManager.close(el("original-turns-modal")));
	el("original-turns-backdrop").addEventListener("click", () => modalManager.close(el("original-turns-modal")));
	el<HTMLFormElement>("original-turns-filter-form").addEventListener("submit", (ev) => {
		ev.preventDefault();
		void queryOriginalTurns();
	});

	// Character Editor modal
	el("close-character-editor-btn").addEventListener("click", () => modalManager.close(el("character-editor-modal")));
	el("cancel-character-editor-btn").addEventListener("click", () => modalManager.close(el("character-editor-modal")));
	el("character-editor-backdrop").addEventListener("click", () => modalManager.close(el("character-editor-modal")));
	el("char-add-alt-greeting-btn").addEventListener("click", () => {
		state.editingCharacterAltGreetings.push("");
		renderCharacterAltGreetings();
	});
	el<HTMLSelectElement>("char-edit-primary-lorebook").addEventListener("change", updateCharacterEditLorebookButton);
	el("char-edit-open-lorebook-btn").addEventListener("click", () => {
		const selectedId = el<HTMLSelectElement>("char-edit-primary-lorebook").value;
		if (!selectedId) return;
		modalManager.close(el("character-editor-modal"));
		void openLorebookEditor(selectedId);
	});
	el<HTMLFormElement>("character-editor-form").addEventListener("submit", async (ev) => {
		ev.preventDefault();
		if (!state.editingCharacterId) return;
		try {
			const primaryLorebookId = el<HTMLSelectElement>("char-edit-primary-lorebook").value;
			const extraCheckboxes = el("char-edit-extra-lorebooks").querySelectorAll<HTMLInputElement>(
				'input[type="checkbox"]:checked',
			);
			const extraWorldbooks = Array.from(extraCheckboxes).map((cb) => cb.value);
			const nextExtensions: Record<string, unknown> = {
				...state.editingCharacterExtensions,
				world: primaryLorebookId || "",
				extraWorldbooks,
			};
			delete nextExtensions.extra_worldbooks;
			delete nextExtensions.charLore;
			delete nextExtensions.worldbooks;

			const cleanedGreetings = state.editingCharacterAltGreetings.filter((g) => g.trim().length > 0);

			await apiJson(`/api/characters/${encodeURIComponent(state.editingCharacterId)}`, {
				method: "PUT",
				body: JSON.stringify({
					name: el<HTMLInputElement>("char-edit-name").value.trim(),
					description: el<HTMLTextAreaElement>("char-edit-description").value,
					personality: el<HTMLTextAreaElement>("char-edit-personality").value,
					scenario: el<HTMLTextAreaElement>("char-edit-scenario").value,
					systemPrompt: el<HTMLTextAreaElement>("char-edit-system-prompt").value,
					postHistoryInstructions: el<HTMLTextAreaElement>("char-edit-post-history").value,
					firstMes: el<HTMLTextAreaElement>("char-edit-first-mes").value,
					alternateGreetings: cleanedGreetings,
					creatorNotes: el<HTMLTextAreaElement>("char-edit-creator-notes").value,
					extensions: nextExtensions,
				}),
			});
			modalManager.close(el("character-editor-modal"));
			showToast(t("toast.charSaved"), "success");
			await refreshAll();
		} catch (error) {
			showToast(t("toast.charSaveFailed", { error: (error as Error).message }), "error");
		}
	});

	// Tavern Helper Script & Regex Script Editor Modals
	setupScriptEditorModals();

	// Lorebook Editor modal
	el("new-lorebook-btn").addEventListener("click", () => openNewLorebookEditor());
	el<HTMLSelectElement>("lore-edit-scope").addEventListener("change", syncLorebookScopeBoundCharVisibility);
	el("close-lorebook-editor-btn").addEventListener("click", () => modalManager.close(el("lorebook-editor-modal")));
	el("cancel-lorebook-editor-btn").addEventListener("click", () => modalManager.close(el("lorebook-editor-modal")));
	el("lorebook-editor-backdrop").addEventListener("click", () => modalManager.close(el("lorebook-editor-modal")));
	el("lore-add-entry-btn").addEventListener("click", () => {
		state.editingLorebookEntries.push({
			uid: `entry-${Date.now()}`,
			keys: [],
			secondaryKeys: [],
			comment: "",
			content: "",
			constant: false,
			selective: false,
			selectiveLogic: "AND_ANY",
			insertionOrder: 100,
			enabled: true,
			position: "after_char",
			depth: 4,
			role: "system",
			probability: 100,
			caseSensitive: false,
			matchWholeWords: false,
		});
		renderLorebookEditorEntries();
	});
	el<HTMLFormElement>("lorebook-editor-form").addEventListener("submit", async (ev) => {
		ev.preventDefault();
		const name = el<HTMLInputElement>("lore-edit-name").value.trim();
		if (!name) return;
		const scope = el<HTMLSelectElement>("lore-edit-scope").value === "character" ? "character" : "global";
		const boundCharacterId =
			scope === "character" ? el<HTMLSelectElement>("lore-edit-bound-char").value || undefined : undefined;
		try {
			if (state.editingLorebookMode === "create" || !state.editingLorebookId) {
				await apiJson("/api/lorebooks", {
					method: "POST",
					body: JSON.stringify({
						name,
						scope,
						...(boundCharacterId ? { boundCharacterId } : {}),
						entries: state.editingLorebookEntries,
					}),
				});
				modalManager.close(el("lorebook-editor-modal"));
				showToast(t("toast.lorebookCreated"), "success");
			} else {
				await apiJson(`/api/lorebooks/${encodeURIComponent(state.editingLorebookId)}`, {
					method: "PUT",
					body: JSON.stringify({
						name,
						scope,
						boundCharacterId: boundCharacterId ?? null,
						entries: state.editingLorebookEntries,
					}),
				});
				modalManager.close(el("lorebook-editor-modal"));
				showToast(t("toast.lorebookSaved"), "success");
			}
			await refreshAll();
		} catch (error) {
			showToast(t("toast.lorebookSaveFailed", { error: (error as Error).message }), "error");
		}
	});

	// Settings modal
	el("open-settings-btn").addEventListener("click", openSettingsModal);
	el("close-settings-btn").addEventListener("click", closeSettingsModal);
	el("cancel-settings-btn").addEventListener("click", closeSettingsModal);
	el("settings-backdrop").addEventListener("click", closeSettingsModal);

	const langSelect = el<HTMLSelectElement>("setting-language");
	const providerSelect = el<HTMLSelectElement>("setting-provider");
	const modelInput = el<HTMLInputElement>("setting-model");
	const baseUrlInput = el<HTMLInputElement>("setting-base-url");

	langSelect.addEventListener("change", () => {
		const nextLocale: Locale = langSelect.value === "zh-CN" ? "zh-CN" : "en";
		setLocale(nextLocale, { persist: true });
	});

	providerSelect.addEventListener("change", () => {
		const nextProvider = providerSelect.value;
		const models = getModelsForProvider(nextProvider);
		const defaultModel = models[0] ?? "";
		modelInput.value = defaultModel;
		el<HTMLInputElement>("setting-api-key").value = "";
		if (nextProvider !== "faux") {
			const piProv = findClientPiProvider(nextProvider);
			baseUrlInput.value =
				state.settings.provider === nextProvider
					? (state.settings.baseURL ?? piProv?.baseUrl ?? "")
					: (piProv?.baseUrl ?? "");
		} else {
			baseUrlInput.value = "";
		}
		renderModelPresets(nextProvider, defaultModel);
		updateSettingsFieldVisibility(nextProvider);
		showTestResult(null);
	});

	el("reload-pi-config-btn").addEventListener("click", async () => {
		const btn = el<HTMLButtonElement>("reload-pi-config-btn");
		btn.disabled = true;
		btn.textContent = t("settings.reloadingPiConfig");
		try {
			const resp = await apiJson<{ piConfig: PiLocalConfigPayload; settings: ProviderSettings }>(
				"/api/pi-config/reload",
				{ method: "POST" },
			);
			state.settings = resp.settings;
			renderPiLocalBanner();
			renderProviderSelectOptions(state.settings.provider);
			modelInput.value = state.settings.model;
			baseUrlInput.value = state.settings.baseURL ?? "";
			renderModelPresets(state.settings.provider, state.settings.model);
			updateSettingsFieldVisibility(state.settings.provider);
			syncProviderIndicators();
			const count = (resp.piConfig.providers ?? []).filter((p) => p.fromPiLocal && p.configured).length;
			showToast(t("toast.piConfigReloaded", { count }), "success");
		} catch (error) {
			showToast(t("toast.piConfigReloadFailed", { error: (error as Error).message }), "error");
		} finally {
			btn.disabled = false;
			btn.textContent = t("settings.reloadPiConfig");
		}
	});

	baseUrlInput.addEventListener("input", () => {
		updateSettingsFieldVisibility(providerSelect.value);
		showTestResult(null);
	});

	modelInput.addEventListener("input", () => {
		renderModelPresets(providerSelect.value, modelInput.value.trim());
	});

	el("settings-clear-key-btn").addEventListener("click", async () => {
		try {
			const provider = providerSelect.value;
			const baseURL = baseUrlInput.value.trim();
			state.settings = await apiJson<ProviderSettings>("/api/settings", {
				method: "PUT",
				body: JSON.stringify({
					provider,
					...(provider !== "faux" ? { baseURL } : {}),
					clearApiKey: true,
					clearKeyOnly: true,
				}),
			});
			el<HTMLInputElement>("setting-api-key").value = "";
			syncProviderIndicators();
			updateSettingsFieldVisibility(provider);
			showTestResult({ ok: true, message: t("toast.keyClearedMsg") });
			showToast(t("toast.keyCleared"), "info");
		} catch (error) {
			showTestResult({ ok: false, message: (error as Error).message });
		}
	});

	el("settings-test-btn").addEventListener("click", async () => {
		const testBtn = el<HTMLButtonElement>("settings-test-btn");
		testBtn.disabled = true;
		testBtn.textContent = t("settings.testing");
		showTestResult(null);
		try {
			const provider = providerSelect.value;
			const model = modelInput.value.trim() || getModelsForProvider(provider)[0] || "";
			const apiKey = el<HTMLInputElement>("setting-api-key").value.trim();
			const baseURL = baseUrlInput.value.trim();
			const result = await apiJson<SettingsTestResponse>("/api/settings/test", {
				method: "POST",
				body: JSON.stringify({
					provider,
					model,
					...(apiKey ? { apiKey } : {}),
					...(provider !== "faux" ? { baseURL } : {}),
				}),
			});
			showTestResult({ ok: result.ok, message: result.message });
		} catch (error) {
			showTestResult({ ok: false, message: (error as Error).message });
		} finally {
			testBtn.disabled = false;
			testBtn.textContent = t("settings.testConnection");
		}
	});

	el<HTMLFormElement>("settings-form").addEventListener("submit", async (ev) => {
		ev.preventDefault();
		const language: Locale = langSelect.value === "zh-CN" ? "zh-CN" : "en";
		const provider = providerSelect.value;
		const model = modelInput.value.trim() || getModelsForProvider(provider)[0] || "";
		const apiKey = el<HTMLInputElement>("setting-api-key").value.trim();
		const baseURL = el<HTMLInputElement>("setting-base-url").value.trim();
		const geminiExplicitCache = el<HTMLInputElement>("setting-gemini-explicit").checked;
		const backgroundSettlement = el<HTMLInputElement>("setting-background-settlement").checked;
		const tempRaw = el<HTMLInputElement>("setting-temperature").value.trim();
		const topPRaw = el<HTMLInputElement>("setting-top-p").value.trim();
		const maxTokensRaw = el<HTMLInputElement>("setting-max-tokens").value.trim();
		const userName = el<HTMLInputElement>("setting-user-name").value.trim() || "User";
		const userPersona = el<HTMLTextAreaElement>("setting-user-persona").value;

		const payload: Record<string, unknown> = {
			language,
			provider,
			model,
			geminiExplicitCache,
			backgroundSettlement,
			userName,
			userPersona,
			temperature: tempRaw === "" ? null : Number(tempRaw),
			topP: topPRaw === "" ? null : Number(topPRaw),
			maxTokens: maxTokensRaw === "" ? null : Number(maxTokensRaw),
		};
		if (apiKey) payload.apiKey = apiKey;
		if (provider !== "faux") {
			payload.baseURL = baseURL || "";
		}

		try {
			state.settings = await apiJson<ProviderSettings>("/api/settings", {
				method: "PUT",
				body: JSON.stringify(payload),
			});
			setLocale(language, { persist: true });
			syncProviderIndicators();
			showToast(
				t("toast.settingsSaved", { provider: state.settings.provider, model: state.settings.model }),
				"success",
			);
			closeSettingsModal();
		} catch (error) {
			showTestResult({ ok: false, message: (error as Error).message });
		}
	});
}

initLocale();
onLocaleChange((locale) => {
	const langSelect = document.getElementById("setting-language") as HTMLSelectElement | null;
	if (langSelect) {
		langSelect.value = locale;
	}
	syncProviderIndicators();
	renderSidebar();
	renderChat({ preserveScroll: true });
	const settingsModal = document.getElementById("settings-modal");
	if (settingsModal && !settingsModal.classList.contains("hidden")) {
		const providerSelect = el<HTMLSelectElement>("setting-provider");
		const selected = providerSelect.value;
		renderPiLocalBanner();
		renderProviderSelectOptions(selected);
		updateSettingsFieldVisibility(selected);
	}
});
initResponsiveDrawers();
initVirtualList();
setupEvents();
setupIframeRpcRelay();
void refreshAll();
