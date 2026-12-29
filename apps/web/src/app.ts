interface CharacterSummary {
	id: string;
	name: string;
	spec?: string;
	firstMes?: string;
}

interface PresetSummary {
	id: string;
	name: string;
}

interface LorebookSummary {
	id: string;
	name: string;
	enabled?: boolean;
	entryCount?: number;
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

interface ChatDetail {
	id: string;
	characterId: string;
	presetId?: string;
	title?: string;
	messages: RenderedMessage[];
	backgroundHtml?: string;
}

interface CacheMetaPayload {
	provider: string;
	model: string;
	tier0Tokens: number;
	tier1Tokens: number;
	tier2Tokens: number;
	totalEstimatedTokens: number;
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

type ProviderKind = "faux" | "gemini" | "deepseek";
type KeySource = "settings" | "env" | "none";
type SidebarTab = "chats" | "characters" | "assets";

interface ProviderSettings {
	provider: ProviderKind;
	model: string;
	baseURL?: string;
	geminiExplicitCache: boolean;
	hasApiKey?: boolean;
	keySource?: KeySource;
	savedScopes?: string[];
	envProviders?: {
		gemini: boolean;
		deepseek: boolean;
	};
}

const DEFAULT_GEMINI_BASE_URL = "https://generativelanguage.googleapis.com";
const DEFAULT_DEEPSEEK_BASE_URL = "https://api.deepseek.com";

function normalizeClientEndpointOrigin(provider: ProviderKind, baseURL?: string): string {
	if (provider === "faux") return "default";
	const defaultUrl = provider === "gemini" ? DEFAULT_GEMINI_BASE_URL : DEFAULT_DEEPSEEK_BASE_URL;
	const raw = provider === "deepseek" ? baseURL?.trim() || defaultUrl : defaultUrl;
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
	if (!isCustomClientEndpoint(provider, baseURL) && state.settings.envProviders?.[provider]) {
		return "env";
	}
	// Backwards-compatible fallback when server response lacks savedScopes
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
		cacheReadTokens: number;
		cacheHitRate: number;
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
	editingMessageId: string | null;
	retryAction: (() => Promise<void>) | null;
	lastFocusedBeforeModal: HTMLElement | null;
} = {
	characters: [],
	presets: [],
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
		hasApiKey: false,
		keySource: "none",
	},
	abortController: null,
	editingMessageId: null,
	retryAction: null,
	lastFocusedBeforeModal: null,
};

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

async function extractErrorMessage(res: Response): Promise<string> {
	const text = await res.text();
	if (text) {
		try {
			const parsed = JSON.parse(text) as { error?: unknown; message?: unknown };
			if (typeof parsed.error === "string" && parsed.error.trim()) {
				return parsed.error.trim();
			}
			if (typeof parsed.message === "string" && parsed.message.trim()) {
				return parsed.message.trim();
			}
		} catch {
			return text.trim();
		}
	}
	return res.statusText ? `HTTP ${res.status} (${res.statusText})` : `HTTP ${res.status}`;
}

async function apiJson<T>(url: string, init?: RequestInit): Promise<T> {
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
	return (await res.json()) as T;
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

// ---- Accessible Confirmation Modal ----

let pendingConfirmResolve: ((confirmed: boolean) => void) | null = null;

function confirmAction(options: { title: string; description: string; confirmLabel?: string }): Promise<boolean> {
	const modal = el<HTMLDivElement>("confirm-modal");
	const titleEl = el<HTMLHeadingElement>("confirm-title");
	const descEl = el<HTMLParagraphElement>("confirm-description");
	const confirmBtn = el<HTMLButtonElement>("confirm-modal-confirm");
	const cancelBtn = el<HTMLButtonElement>("confirm-modal-cancel");

	state.lastFocusedBeforeModal = document.activeElement as HTMLElement | null;
	titleEl.textContent = options.title;
	descEl.textContent = options.description;
	confirmBtn.textContent = options.confirmLabel ?? "Delete";
	modal.classList.remove("hidden");
	cancelBtn.focus();

	return new Promise<boolean>((resolve) => {
		pendingConfirmResolve = resolve;
	});
}

function resolveConfirmModal(confirmed: boolean): void {
	const modal = el<HTMLDivElement>("confirm-modal");
	modal.classList.add("hidden");
	const resolver = pendingConfirmResolve;
	pendingConfirmResolve = null;
	state.lastFocusedBeforeModal?.focus();
	state.lastFocusedBeforeModal = null;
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

// ---- Markdown & Safe HTML Rendering ----

function escapeHtml(text: string): string {
	return text
		.replaceAll("&", "&amp;")
		.replaceAll("<", "&lt;")
		.replaceAll(">", "&gt;")
		.replaceAll('"', "&quot;")
		.replaceAll("'", "&#39;");
}

const RISU_BUTTON_TAG_RE =
	/<button\s+type="button"\s+class="risu-trigger-btn"\s+data-risu-trigger="([^"]*)">([^<]*)<\/button>/g;
const RISU_ASSET_IMG_RE = /<img\s+src="(\/api\/assets\/[^"]*)"\s+alt="([^"]*)"\s+class="risu-asset-img"\s*\/>/g;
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
}

const iframeBindings = new Map<Window, PluginIframeBinding>();

function revokeIframeBindings(): void {
	iframeBindings.clear();
}

function broadcastIframeEvent(eventName: string, args: unknown[] = [], excludeSource?: Window | null): void {
	for (const [win, binding] of iframeBindings.entries()) {
		if (excludeSource && win === excludeSource) continue;
		if (!binding.iframe.isConnected || binding.iframe.contentWindow !== win) {
			iframeBindings.delete(win);
			continue;
		}
		try {
			win.postMessage({ __piStRpc: true, kind: "event", event: eventName, args }, "*");
		} catch {
			// Ignore detached iframe postMessage errors
		}
	}
}

const BACKGROUND_HTML_CSP_META =
	"<meta http-equiv=\"Content-Security-Policy\" content=\"default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src data: blob: https: http:; font-src data:; connect-src 'none'; form-action 'none'; base-uri 'none';\">";

function wrapBackgroundHtmlWithCsp(rawHtml: string): string {
	// Skip HTML comments (e.g. `<!-- <head> -->`) so commented-out tags cannot bypass CSP injection.
	const tokenRe = /<!--[\s\S]*?-->|<head\b[^>]*>/gi;
	for (let match = tokenRe.exec(rawHtml); match !== null; match = tokenRe.exec(rawHtml)) {
		if (match[0].startsWith("<!--")) {
			continue;
		}
		const insertAt = match.index + match[0].length;
		return `${rawHtml.slice(0, insertAt)}${BACKGROUND_HTML_CSP_META}${rawHtml.slice(insertAt)}`;
	}
	return `<!doctype html><html><head><meta charset="utf-8">${BACKGROUND_HTML_CSP_META}</head><body>${rawHtml}</body></html>`;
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
		iframeBindings.set(win, {
			chatId,
			messageId,
			blockId,
			iframe,
			allowedMethods: PLUGIN_IFRAME_ALLOWED_METHODS,
		});
	}
}

function unescapeBasicEntities(text: string): string {
	return text
		.replaceAll("&quot;", '"')
		.replaceAll("&#39;", "'")
		.replaceAll("&lt;", "<")
		.replaceAll("&gt;", ">")
		.replaceAll("&amp;", "&");
}

function renderBasicMarkdown(text: string): string {
	const preservedTokens: string[] = [];
	const tokenized = text
		.replace(RISU_BUTTON_TAG_RE, (_match, rawData: string, rawLabel: string) => {
			const safeData = escapeHtml(unescapeBasicEntities(rawData));
			const safeLabel = escapeHtml(unescapeBasicEntities(rawLabel));
			const idx = preservedTokens.length;
			preservedTokens.push(
				`<button type="button" class="risu-trigger-btn" data-risu-trigger="${safeData}">${safeLabel}</button>`,
			);
			return `\uE000RISU_TOKEN_${idx}\uE001`;
		})
		.replace(RISU_ASSET_IMG_RE, (_match, rawSrc: string, rawAlt: string) => {
			const safeSrc = escapeHtml(unescapeBasicEntities(rawSrc));
			const safeAlt = escapeHtml(unescapeBasicEntities(rawAlt));
			const idx = preservedTokens.length;
			preservedTokens.push(`<img src="${safeSrc}" alt="${safeAlt}" class="risu-asset-img" />`);
			return `\uE000RISU_TOKEN_${idx}\uE001`;
		});

	let html = escapeHtml(tokenized)
		.replace(/```([\s\S]*?)```/g, "<pre><code>$1</code></pre>")
		.replace(/`([^`]+)`/g, "<code>$1</code>")
		.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")
		.replace(/\*([^*]+)\*/g, "<em>$1</em>");

	for (let i = 0; i < preservedTokens.length; i++) {
		html = html.replace(`\uE000RISU_TOKEN_${i}\uE001`, preservedTokens[i]);
	}
	return html;
}

// ---- Provider Topbar & HUD Sync ----

function syncProviderIndicators(): void {
	el("hud-provider").textContent = state.settings.provider;
	el("hud-provider-pill").textContent = state.settings.provider;
	el("topbar-model-name").textContent = state.settings.model;
	el("hud-model").textContent = state.settings.model;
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

function renderSidebar(): void {
	el("tab-count-chats").textContent = String(state.chats.length);
	el("tab-count-characters").textContent = String(state.characters.length);
	el("tab-count-assets").textContent = String(state.presets.length + state.lorebooks.length + state.modules.length);

	// 1. Chats
	const chatList = el<HTMLUListElement>("chat-list");
	chatList.innerHTML = "";
	const filteredChats = state.chats.filter((c) => matchesFilter(c.title || c.id));
	if (filteredChats.length === 0) {
		const empty = document.createElement("li");
		empty.className = "item-empty";
		empty.textContent = state.chats.length === 0 ? "No chats yet. Click + New Chat to begin." : "No matching chats.";
		chatList.appendChild(empty);
	} else {
		for (const chat of filteredChats) {
			const li = document.createElement("li");
			li.className = `item-row clickable${state.activeChat?.id === chat.id ? " active" : ""}`;
			li.setAttribute("data-testid", `chat-item-${chat.id}`);

			const main = document.createElement("div");
			main.className = "item-main";
			const nameBtn = document.createElement("button");
			nameBtn.type = "button";
			nameBtn.className = "item-name-btn";
			nameBtn.textContent = chat.title || `Chat ${chat.id.slice(0, 8)}`;
			nameBtn.addEventListener("click", async () => {
				clearErrorBanner();
				await openChat(chat.id);
				closeAllMobileDrawers();
			});
			main.appendChild(nameBtn);

			if (typeof chat.messageCount === "number") {
				const badges = document.createElement("div");
				badges.className = "item-badges";
				const countBadge = document.createElement("span");
				countBadge.className = "badge";
				countBadge.textContent = `${chat.messageCount} msg`;
				badges.appendChild(countBadge);
				main.appendChild(badges);
			}

			const delBtn = document.createElement("button");
			delBtn.type = "button";
			delBtn.className = "item-delete";
			delBtn.textContent = "✕";
			delBtn.setAttribute("aria-label", `Delete chat ${chat.title || chat.id}`);
			delBtn.setAttribute("data-testid", `delete-chat-${chat.id}`);
			delBtn.addEventListener("click", async (ev) => {
				ev.stopPropagation();
				const confirmed = await confirmAction({
					title: "Delete Chat",
					description: `Delete "${chat.title || chat.id}"? This cannot be undone.`,
					confirmLabel: "Delete Chat",
				});
				if (!confirmed) return;
				try {
					await apiJson(`/api/chats/${encodeURIComponent(chat.id)}`, { method: "DELETE" });
					if (state.activeChat?.id === chat.id) {
						state.activeChat = null;
					}
					showToast("Chat deleted", "info");
					await refreshAll();
				} catch (error) {
					showToast(`Failed to delete chat: ${(error as Error).message}`, "error");
				}
			});

			li.append(main, delBtn);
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
			state.characters.length === 0
				? "No characters yet. Import a card or start a demo chat."
				: "No matching characters.";
		charList.appendChild(empty);
	} else {
		for (const char of filteredChars) {
			const li = document.createElement("li");
			li.className = `item-row clickable${char.id === state.activeCharacterId ? " active" : ""}`;
			li.setAttribute("data-testid", `character-item-${char.id}`);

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

			const controls = document.createElement("div");
			controls.className = "item-controls";

			const startBtn = document.createElement("button");
			startBtn.type = "button";
			startBtn.className = "btn btn-xs btn-secondary";
			startBtn.textContent = "Chat";
			startBtn.setAttribute("aria-label", `Start new chat with ${char.name}`);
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
			delBtn.setAttribute("aria-label", `Delete character ${char.name}`);
			delBtn.setAttribute("data-testid", `delete-character-${char.id}`);
			delBtn.addEventListener("click", async (ev) => {
				ev.stopPropagation();
				const confirmed = await confirmAction({
					title: "Delete Character",
					description: `Delete "${char.name}" and any chats associated with this character?`,
					confirmLabel: "Delete Character",
				});
				if (!confirmed) return;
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
					showToast(`Deleted character "${char.name}"`, "info");
					await refreshAll();
				} catch (error) {
					showToast(`Failed to delete character: ${(error as Error).message}`, "error");
				}
			});

			controls.append(startBtn, delBtn);
			li.append(main, controls);
			charList.appendChild(li);
		}
	}

	// 3. Assets: Presets
	const presetSelect = el<HTMLSelectElement>("preset-select");
	if (state.activePresetId && !state.presets.some((p) => p.id === state.activePresetId)) {
		state.activePresetId = "";
	}
	presetSelect.innerHTML = '<option value="">Default Preset</option>';
	for (const preset of state.presets) {
		const opt = document.createElement("option");
		opt.value = preset.id;
		opt.textContent = preset.name;
		if (preset.id === state.activePresetId) opt.selected = true;
		presetSelect.appendChild(opt);
	}

	const presetList = el<HTMLUListElement>("preset-list");
	presetList.innerHTML = "";
	const filteredPresets = state.presets.filter((p) => matchesFilter(p.name));
	if (filteredPresets.length === 0) {
		const empty = document.createElement("li");
		empty.className = "item-empty";
		empty.textContent = state.presets.length === 0 ? "No custom presets imported." : "No matching presets.";
		presetList.appendChild(empty);
	} else {
		for (const preset of filteredPresets) {
			const li = document.createElement("li");
			li.className = `item-row${preset.id === state.activePresetId ? " active" : ""}`;
			li.setAttribute("data-testid", `preset-item-${preset.id}`);

			const main = document.createElement("div");
			main.className = "item-main";
			const nameBtn = document.createElement("button");
			nameBtn.type = "button";
			nameBtn.className = "item-name-btn";
			nameBtn.textContent = preset.name;
			nameBtn.addEventListener("click", () => {
				state.activePresetId = preset.id;
				renderSidebar();
				showToast(`Active preset: ${preset.name}`, "info");
			});
			main.appendChild(nameBtn);

			const delBtn = document.createElement("button");
			delBtn.type = "button";
			delBtn.className = "item-delete";
			delBtn.textContent = "✕";
			delBtn.setAttribute("aria-label", `Delete preset ${preset.name}`);
			delBtn.setAttribute("data-testid", `delete-preset-${preset.id}`);
			delBtn.addEventListener("click", async () => {
				const confirmed = await confirmAction({
					title: "Delete Preset",
					description: `Delete preset "${preset.name}"?`,
					confirmLabel: "Delete Preset",
				});
				if (!confirmed) return;
				try {
					await apiJson(`/api/presets/${encodeURIComponent(preset.id)}`, { method: "DELETE" });
					if (state.activePresetId === preset.id) {
						state.activePresetId = "";
					}
					showToast(`Deleted preset "${preset.name}"`, "info");
					await refreshAll();
				} catch (error) {
					showToast(`Failed to delete preset: ${(error as Error).message}`, "error");
				}
			});

			li.append(main, delBtn);
			presetList.appendChild(li);
		}
	}

	// 4. Assets: Lorebooks
	const loreList = el<HTMLUListElement>("lorebook-list");
	loreList.innerHTML = "";
	const filteredLorebooks = state.lorebooks.filter((b) => matchesFilter(b.name));
	if (filteredLorebooks.length === 0) {
		const empty = document.createElement("li");
		empty.className = "item-empty";
		empty.textContent = state.lorebooks.length === 0 ? "No lorebooks imported." : "No matching lorebooks.";
		loreList.appendChild(empty);
	} else {
		for (const book of filteredLorebooks) {
			const enabled = book.enabled !== false;
			const li = document.createElement("li");
			li.className = `item-row${enabled ? "" : " disabled-asset"}`;
			li.setAttribute("data-testid", `lorebook-item-${book.id}`);

			const main = document.createElement("div");
			main.className = "item-main";
			const name = document.createElement("span");
			name.className = "item-name";
			name.textContent = book.name;
			const badges = document.createElement("div");
			badges.className = "item-badges";
			const countBadge = document.createElement("span");
			countBadge.className = "badge";
			countBadge.textContent = `${book.entryCount ?? 0} entries`;
			badges.appendChild(countBadge);
			main.append(name, badges);

			const controls = document.createElement("div");
			controls.className = "item-controls";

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
						showToast(`${book.name} ${nextEnabled ? "enabled" : "disabled"}`, "info");
					} catch (error) {
						showToast(`Failed to update lorebook: ${(error as Error).message}`, "error");
						await refreshAll();
					}
				},
			);

			const delBtn = document.createElement("button");
			delBtn.type = "button";
			delBtn.className = "item-delete";
			delBtn.textContent = "✕";
			delBtn.setAttribute("aria-label", `Delete lorebook ${book.name}`);
			delBtn.setAttribute("data-testid", `delete-lorebook-${book.id}`);
			delBtn.addEventListener("click", async () => {
				const confirmed = await confirmAction({
					title: "Delete Lorebook",
					description: `Delete lorebook "${book.name}"?`,
					confirmLabel: "Delete Lorebook",
				});
				if (!confirmed) return;
				try {
					await apiJson(`/api/lorebooks/${encodeURIComponent(book.id)}`, { method: "DELETE" });
					showToast(`Deleted lorebook "${book.name}"`, "info");
					await refreshAll();
				} catch (error) {
					showToast(`Failed to delete lorebook: ${(error as Error).message}`, "error");
				}
			});

			controls.append(toggle, delBtn);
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
		empty.textContent = state.modules.length === 0 ? "No RisuAI modules imported." : "No matching modules.";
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
			if ((mod.regexCount ?? 0) > 0) {
				const b = document.createElement("span");
				b.className = "badge";
				b.textContent = `${mod.regexCount} regex`;
				badges.appendChild(b);
			}
			if ((mod.triggerCount ?? 0) > 0) {
				const b = document.createElement("span");
				b.className = "badge";
				b.textContent = `${mod.triggerCount} trigger`;
				badges.appendChild(b);
			}
			if (mod.lorebookId) {
				const b = document.createElement("span");
				b.className = "badge";
				b.textContent = "lorebook";
				badges.appendChild(b);
			}
			if (badges.childElementCount === 0) {
				const b = document.createElement("span");
				b.className = "badge";
				b.textContent = "module";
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
						showToast(`Module "${mod.name}" ${nextEnabled ? "enabled" : "disabled"}`, "info");
					} catch (error) {
						showToast(`Failed to update module: ${(error as Error).message}`, "error");
						await refreshAll();
					}
				},
			);

			const delBtn = document.createElement("button");
			delBtn.type = "button";
			delBtn.className = "item-delete";
			delBtn.textContent = "✕";
			delBtn.setAttribute("aria-label", `Delete module ${mod.name}`);
			delBtn.setAttribute("data-testid", `delete-module-${mod.id}`);
			delBtn.addEventListener("click", async () => {
				const confirmed = await confirmAction({
					title: "Delete Module",
					description: `Delete module "${mod.name}" and its associated scripts?`,
					confirmLabel: "Delete Module",
				});
				if (!confirmed) return;
				try {
					await apiJson(`/api/modules/${encodeURIComponent(mod.id)}`, { method: "DELETE" });
					showToast(`Deleted module "${mod.name}"`, "info");
					await refreshAll();
				} catch (error) {
					showToast(`Failed to delete module: ${(error as Error).message}`, "error");
				}
			});

			controls.append(toggle, delBtn);
			li.append(main, controls);
			modList.appendChild(li);
		}
	}
}

// ---- Message Rendering & Inline Multi-Line Editor ----

function buildMessageElement(msg: RenderedMessage, options: { isLastAssistant?: boolean } = {}): HTMLDivElement {
	const card = document.createElement("div");
	card.className = `message role-${msg.role}`;
	card.dataset.messageId = msg.id;
	card.setAttribute("data-testid", "message-item");

	const header = document.createElement("div");
	header.className = "message-header";

	const author = document.createElement("span");
	author.className = "message-author";
	author.textContent = msg.name || (msg.role === "user" ? "You" : msg.role === "assistant" ? "Assistant" : "System");
	header.appendChild(author);

	const actions = document.createElement("div");
	actions.className = "message-actions";

	if (msg.swipes && msg.swipes.length > 1) {
		const prevSwipe = document.createElement("button");
		prevSwipe.type = "button";
		prevSwipe.className = "msg-btn";
		prevSwipe.textContent = "◀";
		prevSwipe.setAttribute("aria-label", "Previous swipe");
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
		nextSwipe.setAttribute("aria-label", "Next swipe");
		nextSwipe.setAttribute("data-testid", "msg-swipe-next-btn");
		nextSwipe.addEventListener("click", () => void mutateMessage({ action: "swipe", messageId: msg.id, direction: 1 }));

		actions.append(prevSwipe, swipeLabel, nextSwipe);
	}

	if (options.isLastAssistant) {
		const regenBtn = document.createElement("button");
		regenBtn.type = "button";
		regenBtn.className = "msg-btn regen-btn";
		regenBtn.textContent = "↻ Regenerate";
		regenBtn.title = "Generate a new swipe";
		regenBtn.setAttribute("data-testid", "msg-regen-btn");
		regenBtn.addEventListener("click", () => {
			void regenerateLastAssistant(msg.id);
		});
		actions.appendChild(regenBtn);
	}

	const isEditing = state.editingMessageId === msg.id;

	if (!isEditing) {
		const editBtn = document.createElement("button");
		editBtn.type = "button";
		editBtn.className = "msg-btn";
		editBtn.textContent = "Edit";
		editBtn.setAttribute("data-testid", "msg-edit-btn");
		editBtn.addEventListener("click", () => {
			state.editingMessageId = msg.id;
			renderChat({ preserveScroll: true });
			const textarea = document.querySelector<HTMLTextAreaElement>(
				`.message[data-message-id="${CSS.escape(msg.id)}"] [data-testid="msg-edit-textarea"]`,
			);
			textarea?.focus();
		});

		const delBtn = document.createElement("button");
		delBtn.type = "button";
		delBtn.className = "msg-btn msg-btn-danger";
		delBtn.textContent = "Delete";
		delBtn.setAttribute("data-testid", "msg-delete-btn");
		delBtn.addEventListener("click", async () => {
			const confirmed = await confirmAction({
				title: "Delete Message",
				description: "Delete this message from the conversation?",
				confirmLabel: "Delete Message",
			});
			if (!confirmed) return;
			await mutateMessage({ action: "delete", messageId: msg.id });
		});

		actions.append(editBtn, delBtn);
	}

	header.appendChild(actions);
	card.appendChild(header);

	if (msg.reasoning) {
		const details = document.createElement("details");
		details.className = "reasoning-block";
		const summary = document.createElement("summary");
		summary.textContent = "Thought Process";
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
		textarea.setAttribute("aria-label", "Edit message content");
		textarea.setAttribute("data-testid", "msg-edit-textarea");

		const saveEdit = async () => {
			const next = textarea.value;
			state.editingMessageId = null;
			if (next !== msg.content) {
				await mutateMessage({ action: "edit", messageId: msg.id, content: next });
			} else {
				renderChat({ preserveScroll: true });
			}
		};

		const cancelEdit = () => {
			state.editingMessageId = null;
			renderChat({ preserveScroll: true });
		};

		textarea.addEventListener("keydown", (ev) => {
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
		hint.textContent = "Ctrl/Cmd+Enter to save · Esc to cancel";

		const buttons = document.createElement("div");
		buttons.className = "inline-editor-buttons";

		const cancelBtn = document.createElement("button");
		cancelBtn.type = "button";
		cancelBtn.className = "btn btn-xs btn-secondary";
		cancelBtn.textContent = "Cancel";
		cancelBtn.setAttribute("data-testid", "msg-edit-cancel-btn");
		cancelBtn.addEventListener("click", cancelEdit);

		const saveBtn = document.createElement("button");
		saveBtn.type = "button";
		saveBtn.className = "btn btn-xs btn-primary";
		saveBtn.textContent = "Save";
		saveBtn.setAttribute("data-testid", "msg-edit-save-btn");
		saveBtn.addEventListener("click", () => void saveEdit());

		buttons.append(cancelBtn, saveBtn);
		editorFooter.append(hint, buttons);
		editor.append(textarea, editorFooter);
		card.appendChild(editor);
	} else {
		const body = document.createElement("div");
		body.className = "message-body";
		const displayText = (msg.displayContent ?? msg.content).replace(/<!--PI_ST_IFRAME:[^>]+-->/g, "").trim();
		body.innerHTML = renderBasicMarkdown(displayText);
		card.appendChild(body);
	}

	if (!isEditing && msg.iframeBlocks && msg.iframeBlocks.length > 0) {
		for (const block of msg.iframeBlocks) {
			const iframe = document.createElement("iframe");
			iframe.className = "iframe-widget";
			iframe.setAttribute("sandbox", "allow-scripts");
			iframe.dataset.blockId = block.id;
			iframe.dataset.messageId = msg.id;
			iframe.srcdoc = block.wrappedHtml;
			iframe.title = `Widget ${block.id}`;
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
		<h2>Welcome to pi-sillytavern</h2>
		<p>Fast, cache-first roleplay engine. Start an offline demo chat, import your SillyTavern/RisuAI cards &amp; modules, or configure an AI provider.</p>
	`;
	wrap.appendChild(header);

	const actions = document.createElement("div");
	actions.className = "welcome-actions";

	const startBtn = document.createElement("button");
	startBtn.type = "button";
	startBtn.className = "welcome-card-btn primary";
	startBtn.setAttribute("data-testid", "welcome-new-chat-btn");
	startBtn.innerHTML = `
		<span class="welcome-card-title">+ Start New Chat</span>
		<span class="welcome-card-desc">Launch immediately with ${escapeHtml(state.characters[0]?.name ?? "Aria (Demo)")}</span>
	`;
	startBtn.addEventListener("click", () => void createNewChat());

	const importBtn = document.createElement("button");
	importBtn.type = "button";
	importBtn.className = "welcome-card-btn";
	importBtn.setAttribute("data-testid", "welcome-import-btn");
	importBtn.innerHTML = `
		<span class="welcome-card-title">Import Card or Asset</span>
		<span class="welcome-card-desc">.png · .charx · .risum · .risup · .json</span>
	`;
	importBtn.addEventListener("click", () => el<HTMLInputElement>("import-file-input").click());

	const settingsBtn = document.createElement("button");
	settingsBtn.type = "button";
	settingsBtn.className = "welcome-card-btn";
	settingsBtn.setAttribute("data-testid", "welcome-settings-btn");
	settingsBtn.innerHTML = `
		<span class="welcome-card-title">Configure AI Provider</span>
		<span class="welcome-card-desc">Current: ${escapeHtml(state.settings.provider)} (${escapeHtml(state.settings.model)})</span>
	`;
	settingsBtn.addEventListener("click", openSettingsModal);

	actions.append(startBtn, importBtn, settingsBtn);
	wrap.appendChild(actions);

	if (state.characters.length > 0) {
		const charsWrap = document.createElement("div");
		charsWrap.className = "welcome-chars";
		const label = document.createElement("div");
		label.className = "welcome-chars-label";
		label.textContent = "Quick-start with character";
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

function renderChat(options: { preserveScroll?: boolean } = {}): void {
	const titleEl = el<HTMLSpanElement>("active-chat-title");
	const container = el<HTMLDivElement>("messages-container");
	const prevScroll = container.scrollTop;

	// Revoke all previously mounted plugin iframe bindings before clearing/re-rendering DOM
	revokeIframeBindings();

	if (!state.activeChat) {
		titleEl.textContent = "No active chat";
		container.innerHTML = "";
		container.appendChild(buildWelcomeElement());
		renderBackgroundHtmlLayer(undefined);
		resetCacheHud();
		return;
	}

	renderBackgroundHtmlLayer(state.activeChat.backgroundHtml);
	titleEl.textContent = state.activeChat.title || `Chat ${state.activeChat.id.slice(0, 8)}`;
	container.innerHTML = "";

	let lastAssistantIndex = -1;
	for (let i = state.activeChat.messages.length - 1; i >= 0; i--) {
		if (state.activeChat.messages[i].role === "assistant") {
			lastAssistantIndex = i;
			break;
		}
	}

	const activeChatId = state.activeChat.id;
	for (let i = 0; i < state.activeChat.messages.length; i++) {
		const msg = state.activeChat.messages[i];
		const card = buildMessageElement(msg, { isLastAssistant: i === lastAssistantIndex });
		container.appendChild(card);
		registerMessageIframes(card, activeChatId, msg.id);
	}
	container.scrollTop = options.preserveScroll ? prevScroll : container.scrollHeight;
}

// ---- Cache HUD ----

function resetCacheHud(): void {
	syncProviderIndicators();
	el("hud-hit-rate").textContent = "--%";
	el("hud-hit-badge").textContent = "Cache: --";
	el("hud-cached-tokens").textContent = "0 / 0 prompt tokens cached";
	el("hud-prefix-hash").textContent = "--------";
	const stableEl = el("hud-prefix-stable");
	stableEl.textContent = "--";
	stableEl.style.color = "";
	el<HTMLDivElement>("tier0-bar").style.width = "0%";
	el<HTMLDivElement>("tier1-bar").style.width = "0%";
	el<HTMLDivElement>("tier2-bar").style.width = "0%";
	el("tier0-tokens").textContent = "0";
	el("tier1-tokens").textContent = "0";
	el("tier2-tokens").textContent = "0";
	const warnList = el<HTMLUListElement>("hud-warnings");
	warnList.innerHTML = '<li class="warning-ok">No cache leaks detected</li>';
	el<HTMLUListElement>("hud-history").innerHTML = "";
}

function updateHudFromMeta(meta: CacheMetaPayload, usage?: UsagePayload): void {
	el("hud-provider").textContent = meta.provider;
	el("hud-provider-pill").textContent = meta.provider;
	el("topbar-model-name").textContent = meta.model;
	el("hud-model").textContent = meta.model;
	el("hud-prefix-hash").textContent = meta.prefixHash.slice(0, 12);

	const stableEl = el("hud-prefix-stable");
	if (meta.tier0Preserved === undefined) {
		stableEl.textContent = "Turn 1";
		stableEl.style.color = "var(--accent)";
	} else if (meta.tier0Preserved) {
		stableEl.textContent = "Stable ✓";
		stableEl.style.color = "var(--tier0)";
	} else {
		stableEl.textContent = "Broken ✕";
		stableEl.style.color = "var(--danger)";
	}

	const total = Math.max(1, meta.tier0Tokens + meta.tier1Tokens + meta.tier2Tokens);
	el<HTMLDivElement>("tier0-bar").style.width = `${(meta.tier0Tokens / total) * 100}%`;
	el<HTMLDivElement>("tier1-bar").style.width = `${(meta.tier1Tokens / total) * 100}%`;
	el<HTMLDivElement>("tier2-bar").style.width = `${(meta.tier2Tokens / total) * 100}%`;
	el("tier0-tokens").textContent = String(meta.tier0Tokens);
	el("tier1-tokens").textContent = String(meta.tier1Tokens);
	el("tier2-tokens").textContent = String(meta.tier2Tokens);

	const warnList = el<HTMLUListElement>("hud-warnings");
	warnList.innerHTML = "";
	if (!meta.warnings || meta.warnings.length === 0) {
		const li = document.createElement("li");
		li.className = "warning-ok";
		li.textContent = "No cache leaks detected";
		warnList.appendChild(li);
	} else {
		for (const warning of meta.warnings) {
			const li = document.createElement("li");
			li.className = "warning-item";
			li.textContent = warning;
			warnList.appendChild(li);
		}
	}

	if (usage) {
		updateHudUsage(usage);
	}
}

function updateHudUsage(usage: UsagePayload): void {
	const pct = Math.round(usage.cacheHitRate * 100);
	el("hud-hit-rate").textContent = `${pct}%`;
	el("hud-hit-badge").textContent = `Cache: ${pct}%`;
	el("hud-cached-tokens").textContent = `${usage.cacheReadTokens} / ${usage.inputTokens} prompt tokens cached`;
}

async function refreshDiagnostics(chatId: string): Promise<void> {
	try {
		const diag = await apiJson<CacheDiagnosticsResponse>(`/api/chats/${encodeURIComponent(chatId)}/cache-diagnostics`);
		const histList = el<HTMLUListElement>("hud-history");
		histList.innerHTML = "";
		for (const turn of diag.turns.slice(-8).reverse()) {
			const li = document.createElement("li");
			li.className = "history-item";
			li.innerHTML = `<span>T${turn.turn} · ${escapeHtml(turn.prefixHash.slice(0, 8))}</span><span>${Math.round(turn.cacheHitRate * 100)}%</span>`;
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
					prefixHash: latest.prefixHash,
					stablePrefixHash: latest.prefixHash,
					tier0Preserved: diag.turns.length > 1 ? latest.tier0Preserved : undefined,
					warnings: latest.warnings,
				},
				{
					inputTokens: latest.totalTokens,
					outputTokens: 0,
					cacheReadTokens: latest.cacheReadTokens,
					cacheWriteTokens: 0,
					totalTokens: latest.totalTokens,
					cacheHitRate: latest.cacheHitRate,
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

async function openChat(chatId: string): Promise<void> {
	try {
		const detail = await apiJson<ChatDetail>(`/api/chats/${encodeURIComponent(chatId)}`);
		state.activeChat = detail;
		state.activeCharacterId = detail.characterId;
		state.editingMessageId = null;
		if (detail.presetId && state.presets.some((p) => p.id === detail.presetId)) {
			state.activePresetId = detail.presetId;
		}
		const summary = state.chats.find((c) => c.id === detail.id);
		if (summary) {
			summary.messageCount = detail.messages.length;
		}
		renderSidebar();
		renderChat();
		broadcastIframeEvent("chat_id_changed", [chatId]);
		await refreshDiagnostics(chatId);
	} catch (error) {
		showErrorBanner({ message: `Failed to load chat: ${(error as Error).message}` });
	}
}

async function refreshAll(): Promise<void> {
	try {
		const [chars, presets, lorebooks, modules, chats, settings] = await Promise.all([
			apiJson<{ characters: CharacterSummary[] }>("/api/characters"),
			apiJson<{ presets: PresetSummary[] }>("/api/presets"),
			apiJson<{ lorebooks: LorebookSummary[] }>("/api/lorebooks"),
			apiJson<{ modules: ModuleSummary[] }>("/api/modules"),
			apiJson<{ chats: ChatSummary[] }>("/api/chats"),
			apiJson<ProviderSettings>("/api/settings"),
		]);
		state.characters = chars.characters;
		state.presets = presets.presets;
		state.lorebooks = lorebooks.lorebooks;
		state.modules = modules.modules;
		state.chats = chats.chats;
		state.settings = settings;

		if (!state.activeCharacterId || !state.characters.some((c) => c.id === state.activeCharacterId)) {
			state.activeCharacterId = state.characters[0]?.id ?? null;
		}

		syncProviderIndicators();
		renderSidebar();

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
	} catch (error) {
		showErrorBanner({ message: `Failed to load workspace: ${(error as Error).message}` });
	}
}

async function createNewChat(characterIdOverride?: string): Promise<void> {
	try {
		clearErrorBanner();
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
		showErrorBanner({ message: `Failed to create chat: ${(error as Error).message}` });
	}
}

async function mutateMessage(payload: Record<string, unknown>): Promise<void> {
	if (!state.activeChat) return;
	try {
		const updated = await apiJson<ChatDetail & { slashResult?: string }>(
			`/api/chats/${encodeURIComponent(state.activeChat.id)}/messages`,
			{
				method: "POST",
				body: JSON.stringify(payload),
			},
		);
		state.activeChat = updated;
		syncActiveChatSummary();
		renderChat();
		if (payload.action === "edit") {
			broadcastIframeEvent("message_edited", [payload.messageId]);
		} else if (payload.action === "delete") {
			broadcastIframeEvent("message_deleted", [payload.messageId]);
		} else if (payload.action === "swipe") {
			broadcastIframeEvent("message_swiped", [payload.messageId]);
		}
	} catch (error) {
		showErrorBanner({ message: `Message action failed: ${(error as Error).message}` });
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
		state.activeChat = res.chat;
		syncActiveChatSummary();
		renderChat();
		await refreshDiagnostics(chatId);
	} catch (error) {
		showErrorBanner({ message: `Trigger failed: ${(error as Error).message}` });
	} finally {
		if (buttonEl) {
			buttonEl.disabled = false;
		}
	}
}

// ---- Streaming & Error Resilience ----

async function streamGeneration(
	chatId: string,
	payload: Record<string, unknown>,
	targetCard: HTMLDivElement,
	options: { onAccepted?: () => void; draftToRestore?: string; retryAction?: () => Promise<void> } = {},
): Promise<boolean> {
	const container = el<HTMLDivElement>("messages-container");
	let reasoningDetails = targetCard.querySelector(".reasoning-block") as HTMLDetailsElement | null;
	if (!reasoningDetails) {
		reasoningDetails = document.createElement("details");
		reasoningDetails.className = "reasoning-block hidden";
		reasoningDetails.innerHTML = '<summary>Thought Process</summary><div class="reasoning-content"></div>';
		const bodyEl = targetCard.querySelector(".message-body");
		if (bodyEl) {
			targetCard.insertBefore(reasoningDetails, bodyEl);
		} else {
			targetCard.appendChild(reasoningDetails);
		}
	}
	const reasoningBody = reasoningDetails.querySelector(".reasoning-content") as HTMLDivElement;
	const textBody = targetCard.querySelector(".message-body") as HTMLDivElement;

	const abortController = new AbortController();
	state.abortController = abortController;
	el("stop-btn").classList.remove("hidden");
	el("send-btn").setAttribute("disabled", "true");
	el("hud-status-dot").className = "status-dot status-streaming";
	announceStreamStatus("Generating response...");

	let streamedText = "";
	let streamedReasoning = "";
	let hadError = false;
	let errorMessage = "";
	textBody.innerHTML = "";
	reasoningBody.textContent = "";
	reasoningDetails.classList.add("hidden");
	broadcastIframeEvent("generation_started", [chatId]);

	try {
		const response = await fetch(`/api/chats/${encodeURIComponent(chatId)}/generate`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify(payload),
			signal: abortController.signal,
		});

		if (!response.ok || !response.body) {
			throw new Error(await extractErrorMessage(response));
		}

		// Request accepted — safe to clear composer draft now
		options.onAccepted?.();

		const reader = response.body.getReader();
		const decoder = new TextDecoder();
		let buffer = "";

		while (true) {
			const { value, done } = await reader.read();
			if (done) break;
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
					updateHudFromMeta(parsed as CacheMetaPayload);
				} else if (eventType === "thinking") {
					streamedReasoning += String(parsed.text ?? "");
					reasoningDetails.classList.remove("hidden");
					reasoningBody.textContent = streamedReasoning;
					container.scrollTop = container.scrollHeight;
				} else if (eventType === "token") {
					const delta = String(parsed.text ?? "");
					streamedText += delta;
					textBody.innerHTML = renderBasicMarkdown(streamedText);
					container.scrollTop = container.scrollHeight;
					broadcastIframeEvent("js_stream_token_received_incrementally", [delta, streamedText]);
				} else if (eventType === "usage") {
					updateHudUsage(parsed as UsagePayload);
				} else if (eventType === "error") {
					hadError = true;
					errorMessage = String(parsed.message ?? "Generation failed");
				}
			}
		}
	} catch (error) {
		const err = error as Error;
		if (err.name === "AbortError") {
			showToast("Generation stopped", "info");
			announceStreamStatus("Generation stopped.");
		} else {
			hadError = true;
			errorMessage = err.message || "Network error during generation";
		}
	} finally {
		state.abortController = null;
		el("stop-btn").classList.add("hidden");
		el("send-btn").removeAttribute("disabled");
		el("hud-status-dot").className = "status-dot status-idle";
		announceStreamStatus(hadError ? "Generation failed." : "Response complete.");

		await openChat(chatId);
		await refreshChatsList();
		if (!hadError) {
			broadcastIframeEvent("js_stream_token_received_fully", [streamedText]);
			broadcastIframeEvent("message_received", [chatId]);
		}
		broadcastIframeEvent("generation_ended", [chatId]);

		if (hadError) {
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

	return !hadError;
}

async function regenerateLastAssistant(messageId: string): Promise<void> {
	if (!state.activeChat || state.abortController) return;
	clearErrorBanner();
	const chatId = state.activeChat.id;
	const container = el<HTMLDivElement>("messages-container");
	let targetCard = container.querySelector(
		`.message[data-message-id="${CSS.escape(messageId)}"]`,
	) as HTMLDivElement | null;
	if (!targetCard) {
		targetCard = document.createElement("div");
		targetCard.className = "message role-assistant";
		targetCard.setAttribute("data-testid", "message-item");
		targetCard.innerHTML = `
			<div class="message-header"><span class="message-author">Assistant</span></div>
			<details class="reasoning-block hidden"><summary>Thought Process</summary><div class="reasoning-content"></div></details>
			<div class="message-body"></div>
		`;
		container.appendChild(targetCard);
	}
	await streamGeneration(
		chatId,
		{
			regenerate: true,
			swipeMessageId: messageId,
			presetId: state.activePresetId || undefined,
		},
		targetCard,
		{
			retryAction: () => regenerateLastAssistant(messageId),
		},
	);
}

async function sendPrompt(inputText: string): Promise<void> {
	const trimmed = inputText.trim();
	if (!trimmed || state.abortController) return;

	const composerInput = el<HTMLTextAreaElement>("composer-input");
	clearErrorBanner();

	if (!state.activeChat) {
		await createNewChat();
	}
	if (!state.activeChat) return;

	// Slash command path
	if (trimmed.startsWith("/")) {
		try {
			const updated = await apiJson<ChatDetail & { slashResult?: string }>(
				`/api/chats/${encodeURIComponent(state.activeChat.id)}/messages`,
				{
					method: "POST",
					body: JSON.stringify({ action: "slash", command: trimmed }),
				},
			);
			composerInput.value = "";
			state.activeChat = updated;
			syncActiveChatSummary();
			renderChat();
		} catch (error) {
			showErrorBanner({
				message: `Slash command failed: ${(error as Error).message}`,
				retryAction: () => sendPrompt(trimmed),
			});
		}
		return;
	}

	const chatId = state.activeChat.id;
	const container = el<HTMLDivElement>("messages-container");

	const optimisticUser: RenderedMessage = {
		id: `pending-user-${Date.now()}`,
		role: "user",
		name: "You",
		content: trimmed,
		swipes: [],
		swipeId: 0,
	};
	container.appendChild(buildMessageElement(optimisticUser));

	const assistantCard = document.createElement("div");
	assistantCard.className = "message role-assistant";
	assistantCard.setAttribute("data-testid", "message-item");
	assistantCard.innerHTML = `
		<div class="message-header"><span class="message-author">Assistant</span></div>
		<details class="reasoning-block hidden"><summary>Thought Process</summary><div class="reasoning-content"></div></details>
		<div class="message-body"></div>
	`;
	container.appendChild(assistantCard);
	container.scrollTop = container.scrollHeight;
	broadcastIframeEvent("message_sent", [trimmed]);

	await streamGeneration(
		chatId,
		{
			userInput: trimmed,
			presetId: state.activePresetId || undefined,
		},
		assistantCard,
		{
			onAccepted: () => {
				if (composerInput.value.trim() === trimmed) {
					composerInput.value = "";
				}
			},
			draftToRestore: trimmed,
			retryAction: () => sendPrompt(trimmed),
		},
	);
}

// ---- Unified File Importer ----

async function importFiles(files: FileList | File[]): Promise<void> {
	const imported: string[] = [];
	try {
		for (const file of Array.from(files)) {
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
			const result = (await res.json()) as { kind: string; name?: string };
			imported.push(`${result.kind}: ${result.name ?? file.name}`);
		}
		showToast(`Imported ${imported.join(", ")}`, "success");
		await refreshAll();
	} catch (error) {
		showToast(`Import failed: ${(error as Error).message}`, "error");
	}
}

// ---- Settings Modal Logic ----

function renderModelPresets(provider: ProviderKind, currentModel: string): void {
	const container = el<HTMLDivElement>("model-presets");
	const modelInput = el<HTMLInputElement>("setting-model");
	container.innerHTML = "";
	for (const presetModel of PROVIDER_MODELS[provider]) {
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

	apiKeyField.classList.toggle("hidden", provider === "faux");
	baseUrlField.classList.toggle("hidden", provider !== "deepseek");
	geminiExplicitField.classList.toggle("hidden", provider !== "gemini");

	const keyStatus = el("setting-key-status");
	const clearKeyBtn = el("settings-clear-key-btn");
	const currentBaseUrl = provider === "deepseek" ? baseUrlInput.value.trim() : "";
	const keySource = resolveClientKeySource(provider, currentBaseUrl);
	const customEndpoint = isCustomClientEndpoint(provider, currentBaseUrl);

	apiKeyInput.placeholder = customEndpoint
		? "Enter API key for this custom endpoint"
		: "Enter API key (or leave blank to keep current / use env)";

	if (keySource === "settings") {
		keyStatus.textContent = "Saved in settings";
		keyStatus.className = "key-status-badge configured";
		clearKeyBtn.classList.remove("hidden");
	} else if (keySource === "env") {
		keyStatus.textContent = "Using env var";
		keyStatus.className = "key-status-badge configured";
		clearKeyBtn.classList.add("hidden");
	} else {
		keyStatus.textContent = "Not configured";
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
	state.lastFocusedBeforeModal = document.activeElement as HTMLElement | null;
	const providerSelect = el<HTMLSelectElement>("setting-provider");
	const modelInput = el<HTMLInputElement>("setting-model");

	providerSelect.value = state.settings.provider;
	modelInput.value = state.settings.model;
	el<HTMLInputElement>("setting-api-key").value = "";
	el<HTMLInputElement>("setting-base-url").value = state.settings.baseURL ?? "";
	el<HTMLInputElement>("setting-gemini-explicit").checked = state.settings.geminiExplicitCache;

	renderModelPresets(state.settings.provider, state.settings.model);
	updateSettingsFieldVisibility(state.settings.provider);
	showTestResult(null);

	el("settings-modal").classList.remove("hidden");
	providerSelect.focus();
}

function closeSettingsModal(): void {
	el("settings-modal").classList.add("hidden");
	state.lastFocusedBeforeModal?.focus();
	state.lastFocusedBeforeModal = null;
}

// ---- Iframe RPC Relay ----

function setupIframeRpcRelay(): void {
	window.addEventListener("message", async (event: MessageEvent) => {
		const data = event.data as Record<string, unknown> | null;
		if (data?.__piStRpc !== true || (data.kind !== undefined && data.kind !== "request")) {
			return;
		}
		const source = event.source as Window | null;
		if (!source) return;

		const binding = iframeBindings.get(source);
		if (!binding?.iframe.isConnected || binding.iframe.contentWindow !== source) {
			if (binding) {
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
			const boundChatId = binding.chatId;
			const response = await apiJson<Record<string, unknown>>(`/api/chats/${encodeURIComponent(boundChatId)}/rpc`, {
				method: "POST",
				body: JSON.stringify(data),
			});
			if (iframeBindings.get(source) === binding && binding.iframe.isConnected) {
				source.postMessage(response, "*");
			}
			if (!response.error && method === "eventEmit" && Array.isArray(data.args) && typeof data.args[0] === "string") {
				broadcastIframeEvent(data.args[0], data.args.slice(1));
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

	el("messages-container").addEventListener("click", (ev) => {
		const target = (ev.target as HTMLElement | null)?.closest(".risu-trigger-btn") as HTMLButtonElement | null;
		if (!target || !state.activeChat) return;
		const triggerData = target.dataset.risuTrigger ?? "";
		void runManualTrigger(triggerData, target);
	});

	el<HTMLSelectElement>("preset-select").addEventListener("change", (ev) => {
		state.activePresetId = (ev.target as HTMLSelectElement).value;
		renderSidebar();
	});

	// Error banner actions
	el("error-retry-btn").addEventListener("click", () => {
		const action = state.retryAction;
		clearErrorBanner();
		if (action) {
			void action();
		}
	});
	el("error-settings-btn").addEventListener("click", () => {
		openSettingsModal();
	});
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

	// Composer
	const composerInput = el<HTMLTextAreaElement>("composer-input");
	el<HTMLFormElement>("composer-form").addEventListener("submit", (ev) => {
		ev.preventDefault();
		void sendPrompt(composerInput.value);
	});
	composerInput.addEventListener("keydown", (ev) => {
		if (ev.key === "Enter" && !ev.shiftKey) {
			ev.preventDefault();
			void sendPrompt(composerInput.value);
		}
	});
	el("stop-btn").addEventListener("click", () => {
		state.abortController?.abort();
	});

	// Global Escape key handler (Modals > Streaming > Mobile Drawers)
	document.addEventListener("keydown", (ev) => {
		if (ev.key !== "Escape") return;
		if (!el("confirm-modal").classList.contains("hidden")) {
			ev.preventDefault();
			resolveConfirmModal(false);
			return;
		}
		if (!el("settings-modal").classList.contains("hidden")) {
			ev.preventDefault();
			closeSettingsModal();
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
	});

	// Confirm modal buttons
	el("confirm-modal-cancel").addEventListener("click", () => resolveConfirmModal(false));
	el("confirm-close-btn").addEventListener("click", () => resolveConfirmModal(false));
	el("confirm-backdrop").addEventListener("click", () => resolveConfirmModal(false));
	el("confirm-modal-confirm").addEventListener("click", () => resolveConfirmModal(true));

	// Settings modal
	el("open-settings-btn").addEventListener("click", openSettingsModal);
	el("close-settings-btn").addEventListener("click", closeSettingsModal);
	el("cancel-settings-btn").addEventListener("click", closeSettingsModal);
	el("settings-backdrop").addEventListener("click", closeSettingsModal);

	const providerSelect = el<HTMLSelectElement>("setting-provider");
	const modelInput = el<HTMLInputElement>("setting-model");
	const baseUrlInput = el<HTMLInputElement>("setting-base-url");

	providerSelect.addEventListener("change", () => {
		const nextProvider = providerSelect.value as ProviderKind;
		const defaultModel = PROVIDER_MODELS[nextProvider][0];
		modelInput.value = defaultModel;
		el<HTMLInputElement>("setting-api-key").value = "";
		if (nextProvider === "deepseek") {
			baseUrlInput.value = state.settings.provider === "deepseek" ? (state.settings.baseURL ?? "") : "";
		}
		renderModelPresets(nextProvider, defaultModel);
		updateSettingsFieldVisibility(nextProvider);
		showTestResult(null);
	});

	baseUrlInput.addEventListener("input", () => {
		updateSettingsFieldVisibility(providerSelect.value as ProviderKind);
		showTestResult(null);
	});

	modelInput.addEventListener("input", () => {
		renderModelPresets(providerSelect.value as ProviderKind, modelInput.value.trim());
	});

	el("settings-clear-key-btn").addEventListener("click", async () => {
		try {
			const provider = providerSelect.value as ProviderKind;
			const baseURL = baseUrlInput.value.trim();
			state.settings = await apiJson<ProviderSettings>("/api/settings", {
				method: "PUT",
				body: JSON.stringify({
					provider,
					...(provider === "deepseek" ? { baseURL } : {}),
					clearApiKey: true,
					clearKeyOnly: true,
				}),
			});
			el<HTMLInputElement>("setting-api-key").value = "";
			syncProviderIndicators();
			updateSettingsFieldVisibility(provider);
			showTestResult({ ok: true, message: "Saved API key cleared." });
			showToast("Saved API key cleared", "info");
		} catch (error) {
			showTestResult({ ok: false, message: (error as Error).message });
		}
	});

	el("settings-test-btn").addEventListener("click", async () => {
		const testBtn = el<HTMLButtonElement>("settings-test-btn");
		testBtn.disabled = true;
		testBtn.textContent = "Testing...";
		showTestResult(null);
		try {
			const provider = providerSelect.value as ProviderKind;
			const model = modelInput.value.trim() || PROVIDER_MODELS[provider][0];
			const apiKey = el<HTMLInputElement>("setting-api-key").value.trim();
			const baseURL = baseUrlInput.value.trim();
			const result = await apiJson<SettingsTestResponse>("/api/settings/test", {
				method: "POST",
				body: JSON.stringify({
					provider,
					model,
					...(apiKey ? { apiKey } : {}),
					...(provider === "deepseek" ? { baseURL } : {}),
				}),
			});
			showTestResult({ ok: result.ok, message: result.message });
		} catch (error) {
			showTestResult({ ok: false, message: (error as Error).message });
		} finally {
			testBtn.disabled = false;
			testBtn.textContent = "Test Connection";
		}
	});

	el<HTMLFormElement>("settings-form").addEventListener("submit", async (ev) => {
		ev.preventDefault();
		const provider = providerSelect.value as ProviderKind;
		const model = modelInput.value.trim() || PROVIDER_MODELS[provider][0];
		const apiKey = el<HTMLInputElement>("setting-api-key").value.trim();
		const baseURL = el<HTMLInputElement>("setting-base-url").value.trim();
		const geminiExplicitCache = el<HTMLInputElement>("setting-gemini-explicit").checked;

		const payload: Record<string, unknown> = {
			provider,
			model,
			geminiExplicitCache,
		};
		if (apiKey) payload.apiKey = apiKey;
		if (provider === "deepseek") {
			payload.baseURL = baseURL || "";
		}

		try {
			state.settings = await apiJson<ProviderSettings>("/api/settings", {
				method: "PUT",
				body: JSON.stringify(payload),
			});
			syncProviderIndicators();
			showToast(`Settings saved (${state.settings.provider} · ${state.settings.model})`, "success");
			closeSettingsModal();
		} catch (error) {
			showTestResult({ ok: false, message: (error as Error).message });
		}
	});
}

initResponsiveDrawers();
setupEvents();
setupIframeRpcRelay();
void refreshAll();
