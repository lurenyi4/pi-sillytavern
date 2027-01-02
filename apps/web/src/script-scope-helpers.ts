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
