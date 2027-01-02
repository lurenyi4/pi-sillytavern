export type ScriptScopeKind = "character" | "preset" | "module" | "global";

/**
 * Builds the `?characterId=...&presetId=...` query string for listing regex and TavernHelper scripts.
 */
export function buildScriptListQuery(characterId?: string | null, presetId?: string | null): string {
	const params = new URLSearchParams();
	const trimmedChar = characterId?.trim() ?? "";
	const trimmedPreset = presetId?.trim() ?? "";
	if (trimmedChar) params.set("characterId", trimmedChar);
	if (trimmedPreset) params.set("presetId", trimmedPreset);
	const qs = params.toString();
	return qs ? `?${qs}` : "";
}

/**
 * Builds the query string for PATCH/DELETE calls on `/api/regex-scripts/:scope/:id`
 * and `/api/tavern-scripts/:scope/:id`, preserving bare `character` and `preset` scopes.
 */
export function buildScriptMutationQuery(scope: string, characterId?: string | null, presetId?: string | null): string {
	const params = new URLSearchParams();
	if (scope === "character") {
		const trimmedChar = characterId?.trim() ?? "";
		if (trimmedChar) params.set("characterId", trimmedChar);
	} else if (scope === "preset") {
		const trimmedPreset = presetId?.trim() ?? "";
		if (trimmedPreset) params.set("presetId", trimmedPreset);
	}
	const qs = params.toString();
	return qs ? `?${qs}` : "";
}

/**
 * Builds the full URL for PATCH/DELETE calls on `/api/regex-scripts/:scope/:id`
 * or `/api/tavern-scripts/:scope/:id`, preserving bare `character` and `preset` scopes.
 */
export function buildScriptMutationUrl(
	basePath: "/api/tavern-scripts" | "/api/regex-scripts",
	scope: string,
	scriptId: string,
	characterId?: string | null,
	presetId?: string | null,
): string {
	const query = buildScriptMutationQuery(scope, characterId, presetId);
	return `${basePath}/${encodeURIComponent(scope)}/${encodeURIComponent(scriptId)}${query}`;
}

/**
 * Classifies a script's scope string into its canonical display category.
 */
export function classifyScriptScope(scope: string): ScriptScopeKind {
	if (scope === "character" || scope.startsWith("character:")) return "character";
	if (scope === "preset" || scope.startsWith("preset:")) return "preset";
	if (scope === "module" || scope.startsWith("module:")) return "module";
	return "global";
}

/**
 * Returns the CSS badge class for a classified script scope.
 */
export function getScriptScopeBadgeClass(kind: ScriptScopeKind): string {
	if (kind === "character") return "badge-scope-character";
	if (kind === "preset") return "badge-scope-preset";
	return "badge-scope-global";
}

export interface ScriptScopeLabels {
	global: string;
	character: string;
	preset: string;
	module?: string;
}

/**
 * Creates the scope badge `<span>` for a regex or TavernHelper script row.
 */
export function createScriptScopeBadge(scope: string, labels: ScriptScopeLabels): HTMLSpanElement {
	const kind = classifyScriptScope(scope);
	const badge = document.createElement("span");
	badge.className = `badge ${getScriptScopeBadgeClass(kind)}`;
	badge.textContent =
		kind === "character"
			? labels.character
			: kind === "preset"
				? labels.preset
				: kind === "module" && labels.module
					? labels.module
					: labels.global;
	return badge;
}

export interface PopulateScriptScopeOptionsParams {
	selectEl: HTMLSelectElement;
	currentScope: string;
	disableSwitch: boolean;
	activeCharId?: string | null;
	activeCharName?: string | null;
	activePresetId?: string | null;
	activePresetName?: string | null;
	labels: {
		globalOption: string;
		character: string;
		preset: string;
	};
}

/**
 * Populates the script scope `<select>` dropdown in the Regex / TavernHelper script editor modal,
 * preserving `global`, `character:<id>`, `preset:<id>`, and any existing custom scope.
 */
export function populateScriptScopeOptions(params: PopulateScriptScopeOptionsParams): void {
	const { selectEl, currentScope, disableSwitch, activeCharId, activeCharName, activePresetId, activePresetName } =
		params;
	selectEl.innerHTML = "";
	const globalOpt = document.createElement("option");
	globalOpt.value = "global";
	globalOpt.textContent = params.labels.globalOption;
	selectEl.appendChild(globalOpt);

	if (activeCharId) {
		const charOpt = document.createElement("option");
		charOpt.value = `character:${activeCharId}`;
		charOpt.textContent = `${params.labels.character} (${activeCharName || activeCharId})`;
		selectEl.appendChild(charOpt);
	}
	if (activePresetId) {
		const presetOpt = document.createElement("option");
		presetOpt.value = `preset:${activePresetId}`;
		presetOpt.textContent = `${params.labels.preset} (${activePresetName || activePresetId})`;
		selectEl.appendChild(presetOpt);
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

export interface PresetSelectionGuardState {
	presetSelectionSeq: number;
	activePresetId: string;
	activeChatId: string | null;
}

/**
 * Checks whether an in-flight preset selection is still current for the active UI state.
 */
export function isPresetSelectionCurrent(
	seq: number,
	presetId: string,
	originChatId: string | null,
	current: PresetSelectionGuardState,
): boolean {
	return (
		seq === current.presetSelectionSeq &&
		current.activePresetId === presetId &&
		(originChatId ? current.activeChatId === originChatId : !current.activeChatId)
	);
}

export interface PresetSelectionMutableState<TSettings, TChat extends { id: string; characterId?: string | null }> {
	presetSelectionSeq: number;
	scriptsRefreshSeq: number;
	activePresetId: string;
	activeChat: TChat | null;
	activeCharacterId: string | null;
	settings: TSettings;
	chats: Array<{ id: string; presetId?: string }>;
	chatPresetPersistSeq?: Map<string, number>;
}

const fallbackChatPresetSeqMap = new WeakMap<object, Map<string, number>>();

function getChatPresetSeqMap(state: object & { chatPresetPersistSeq?: Map<string, number> }): Map<string, number> {
	if (state.chatPresetPersistSeq) return state.chatPresetPersistSeq;
	let map = fallbackChatPresetSeqMap.get(state);
	if (!map) {
		map = new Map<string, number>();
		fallbackChatPresetSeqMap.set(state, map);
	}
	return map;
}

export interface GuardedPresetSelectionActions<TSettings, TChat extends { id: string; characterId?: string | null }> {
	renderSidebar: () => void;
	saveSettings: (presetId: string) => Promise<TSettings>;
	patchChatPreset: (chatId: string, presetId: string) => Promise<TChat>;
	refreshScripts: (characterId: string | null, presetId: string) => Promise<void>;
	renderChat: () => void;
	refreshDiagnostics: (chatId: string) => Promise<void>;
	onSuccess: (presetId: string) => void;
	onError: (error: Error) => void;
}

/**
 * Persists a preset selection with monotonic global + per-chatId sequence guards so:
 * - rapid preset switches on the same chat drop stale writes, while
 * - switching to another chat does NOT cancel an in-flight `patchChatPreset` for the earlier chat.
 */
export async function runGuardedPresetSelection<TSettings, TChat extends { id: string; characterId?: string | null }>(
	state: PresetSelectionMutableState<TSettings, TChat>,
	presetId: string,
	actions: GuardedPresetSelectionActions<TSettings, TChat>,
): Promise<void> {
	const seq = ++state.presetSelectionSeq;
	state.scriptsRefreshSeq++;
	const originChatId = state.activeChat?.id ?? null;
	const chatSeqMap = getChatPresetSeqMap(state);
	const chatSeq = originChatId !== null ? (chatSeqMap.get(originChatId) ?? 0) + 1 : 0;
	if (originChatId !== null) {
		chatSeqMap.set(originChatId, chatSeq);
	}
	state.activePresetId = presetId;
	actions.renderSidebar();

	const isCurrent = () =>
		isPresetSelectionCurrent(seq, presetId, originChatId, {
			presetSelectionSeq: state.presetSelectionSeq,
			activePresetId: state.activePresetId,
			activeChatId: state.activeChat?.id ?? null,
		});
	const isChatPersistCurrent = () => originChatId !== null && chatSeq === chatSeqMap.get(originChatId);

	try {
		const nextSettings = await actions.saveSettings(presetId);
		if (seq === state.presetSelectionSeq) {
			state.settings = nextSettings;
		}

		if (originChatId && isChatPersistCurrent()) {
			const updatedChat = await actions.patchChatPreset(originChatId, presetId);
			if (isChatPersistCurrent()) {
				const summary = state.chats.find((c) => c.id === updatedChat.id);
				if (summary) summary.presetId = presetId;
				if (isCurrent()) {
					state.activeChat = updatedChat;
				}
			}
		}

		if (isCurrent()) {
			await actions.refreshScripts(state.activeChat?.characterId ?? state.activeCharacterId, presetId);
		}
		if (originChatId && isCurrent()) {
			actions.renderChat();
			await actions.refreshDiagnostics(originChatId);
		}
		if (isCurrent()) {
			actions.onSuccess(presetId);
		}
	} catch (error) {
		if (seq === state.presetSelectionSeq) {
			actions.onError(error as Error);
		}
	}
}

export interface ScriptsRefreshMutableState<TTavern, TRegex> {
	scriptsRefreshSeq: number;
	activePresetId: string;
	activeChat: { presetId?: string } | null;
	tavernScripts: TTavern[];
	regexScripts: TRegex[];
}

/**
 * Refreshes TavernHelper and regex scripts with a monotonic sequence guard so late or
 * out-of-order responses never overwrite newer script lists.
 */
export async function runGuardedScriptsRefresh<TTavern, TRegex>(
	state: ScriptsRefreshMutableState<TTavern, TRegex>,
	characterId: string | null | undefined,
	presetId: string | null | undefined,
	fetchScripts: (query: string) => Promise<{ tavernScripts: TTavern[]; regexScripts: TRegex[] }>,
	onApplied: () => void,
): Promise<boolean> {
	const seq = ++state.scriptsRefreshSeq;
	const effectivePresetId = presetId !== undefined ? presetId : state.activeChat?.presetId || state.activePresetId;
	const query = buildScriptListQuery(characterId, effectivePresetId);
	try {
		const { tavernScripts, regexScripts } = await fetchScripts(query);
		if (seq !== state.scriptsRefreshSeq) return false;
		state.tavernScripts = tavernScripts;
		state.regexScripts = regexScripts;
		onApplied();
		return true;
	} catch {
		// Non-fatal: keep previous script lists
		return false;
	}
}
