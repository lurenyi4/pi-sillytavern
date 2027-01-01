import type { TavernHelperScript, TavernHelperScriptButton, VariableMap } from "@pi-sillytavern/core";

export interface ExtractedTavernHelperData {
	scripts: TavernHelperScript[];
	variables: VariableMap;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
	if (typeof value === "object" && value !== null && !Array.isArray(value)) {
		return value as Record<string, unknown>;
	}
	return undefined;
}

function normalizeButtons(raw: unknown): TavernHelperScript["button"] | undefined {
	const rec = asRecord(raw);
	if (!rec) return undefined;
	const rawButtons = Array.isArray(rec.buttons) ? rec.buttons : [];
	const buttons: TavernHelperScriptButton[] = [];
	for (const item of rawButtons) {
		const btn = asRecord(item);
		if (!btn || typeof btn.name !== "string" || !btn.name.trim()) continue;
		buttons.push({
			name: btn.name.trim(),
			visible: btn.visible !== false,
		});
	}
	return {
		enabled: Boolean(rec.enabled),
		buttons,
	};
}

export const MAX_TAVERN_HELPER_FOLDER_DEPTH = 32;
export const MAX_TAVERN_HELPER_NODES = 10_000;
export const MAX_TAVERN_HELPER_SCRIPTS = 2_000;

interface ScriptWorkItem {
	raw: unknown;
	/** Top-level index when `isFolderChild` is false; child index within folder when true. */
	index: number;
	isFolderChild: boolean;
	depth: number;
}

function normalizeScriptTree(
	rootRaw: unknown,
	rootIndex: number,
	out: TavernHelperScript[],
	budget: { nodes: number },
	seenFolders: Set<object>,
): void {
	const stack: ScriptWorkItem[] = [{ raw: rootRaw, index: rootIndex, isFolderChild: false, depth: 0 }];

	while (stack.length > 0) {
		if (budget.nodes >= MAX_TAVERN_HELPER_NODES || out.length >= MAX_TAVERN_HELPER_SCRIPTS) {
			break;
		}
		const item = stack.pop();
		if (!item) break;
		budget.nodes++;

		const rec = asRecord(item.raw);
		if (!rec) continue;

		// JS-Slash-Runner v4 supports nested folders: { type: "folder", name, scripts: [...] }
		if (rec.type === "folder" && Array.isArray(rec.scripts)) {
			if (item.depth >= MAX_TAVERN_HELPER_FOLDER_DEPTH || seenFolders.has(rec)) {
				continue;
			}
			seenFolders.add(rec);
			const remainingBudget = MAX_TAVERN_HELPER_NODES - budget.nodes;
			const childLimit = Math.min(rec.scripts.length, remainingBudget);
			for (let i = childLimit - 1; i >= 0; i--) {
				stack.push({
					raw: rec.scripts[i],
					index: i,
					isFolderChild: true,
					depth: item.depth + 1,
				});
			}
			continue;
		}

		// Standard script item: { type?: "script", id, name, content, info, enabled, button, data }
		const content = typeof rec.content === "string" ? rec.content : typeof rec.script === "string" ? rec.script : null;
		if (content === null) continue;

		const effectiveIndex = item.isFolderChild ? out.length + item.index : item.index;
		const id = typeof rec.id === "string" && rec.id.trim() ? rec.id.trim() : `th-script-${effectiveIndex + 1}`;
		const name =
			typeof rec.name === "string" && rec.name.trim()
				? rec.name.trim()
				: typeof rec.scriptName === "string" && rec.scriptName.trim()
					? rec.scriptName.trim()
					: `Tavern Script ${effectiveIndex + 1}`;
		const info = typeof rec.info === "string" && rec.info.trim() ? rec.info : undefined;
		const enabled =
			rec.enabled !== undefined ? Boolean(rec.enabled) : rec.disabled !== undefined ? !rec.disabled : true;
		const button = normalizeButtons(rec.button);
		const data = asRecord(rec.data);

		out.push({
			id,
			name,
			content,
			...(info !== undefined ? { info } : {}),
			enabled,
			...(button !== undefined ? { button } : {}),
			...(data !== undefined ? { data: { ...data } } : {}),
		});
	}
}

/**
 * Normalizes a raw array of JS-Slash-Runner / Tavern Helper scripts (including nested folders).
 */
export function normalizeTavernHelperScripts(rawScripts: readonly unknown[]): TavernHelperScript[] {
	const out: TavernHelperScript[] = [];
	const seenIds = new Set<string>();
	const seenFolders = new Set<object>();
	const budget = { nodes: 0 };
	for (let i = 0; i < rawScripts.length; i++) {
		if (budget.nodes >= MAX_TAVERN_HELPER_NODES || out.length >= MAX_TAVERN_HELPER_SCRIPTS) {
			break;
		}
		const beforeLen = out.length;
		normalizeScriptTree(rawScripts[i], i, out, budget, seenFolders);
		for (let j = beforeLen; j < out.length; j++) {
			const script = out[j];
			if (seenIds.has(script.id)) {
				script.id = `${script.id}-${j + 1}`;
			}
			seenIds.add(script.id);
		}
	}
	return out;
}

/**
 * Extracts `scripts` and `variables` from `extensions.tavern_helper` (or `TavernHelper` / `JS-Slash-Runner`)
 * across all real-world JS-Slash-Runner formats:
 * - v3/v4 tuple array: `[["scripts", [...]], ["variables", {...}]]`
 * - v1/v2 object: `{ scripts: [...], variables: {...} }`
 * - Direct array of script objects: `[{ type: "script", id, name, content, enabled }, ...]`
 * - Single script object: `{ type: "script", id, name, content, enabled }`
 */
export function extractTavernHelperData(raw: unknown): ExtractedTavernHelperData {
	const scripts: TavernHelperScript[] = [];
	const variables: VariableMap = {};

	if (raw === null || raw === undefined) {
		return { scripts, variables };
	}

	if (Array.isArray(raw)) {
		// Check for JS-Slash-Runner tuple-entry format: [["scripts", [...]], ["variables", {...}]]
		let matchedTuple = false;
		const directScriptCandidates: unknown[] = [];
		for (const entry of raw) {
			if (Array.isArray(entry) && entry.length >= 2 && typeof entry[0] === "string") {
				matchedTuple = true;
				const key = entry[0].trim().toLowerCase();
				const value = entry[1];
				if (key === "scripts" && Array.isArray(value)) {
					scripts.push(...normalizeTavernHelperScripts(value));
				} else if (key === "variables") {
					const varRec = asRecord(value);
					if (varRec) {
						Object.assign(variables, varRec);
					}
				}
			} else if (typeof entry === "object" && entry !== null) {
				directScriptCandidates.push(entry);
			}
		}
		if (!matchedTuple && directScriptCandidates.length > 0) {
			scripts.push(...normalizeTavernHelperScripts(directScriptCandidates));
		}
		return { scripts, variables };
	}

	const rec = asRecord(raw);
	if (!rec) {
		return { scripts, variables };
	}

	if (Array.isArray(rec.scripts)) {
		scripts.push(...normalizeTavernHelperScripts(rec.scripts));
	} else if (typeof rec.content === "string" || typeof rec.script === "string") {
		scripts.push(...normalizeTavernHelperScripts([rec]));
	}

	const varRec = asRecord(rec.variables);
	if (varRec) {
		Object.assign(variables, varRec);
	}

	return { scripts, variables };
}

/**
 * Extracts Tavern Helper scripts & variables from a character/preset `extensions` bag.
 */
export function extractTavernHelperFromExtensions(
	extensions: Record<string, unknown> | undefined,
): ExtractedTavernHelperData {
	if (!extensions) return { scripts: [], variables: {} };
	const sources = [extensions.tavern_helper, extensions.TavernHelper, extensions["JS-Slash-Runner"]];
	const scripts: TavernHelperScript[] = [];
	const variables: VariableMap = {};
	const seenIds = new Set<string>();

	for (const source of sources) {
		if (source === undefined || source === null) continue;
		const extracted = extractTavernHelperData(source);
		for (const script of extracted.scripts) {
			if (seenIds.has(script.id)) continue;
			seenIds.add(script.id);
			scripts.push(script);
		}
		Object.assign(variables, extracted.variables);
	}

	return { scripts, variables };
}
