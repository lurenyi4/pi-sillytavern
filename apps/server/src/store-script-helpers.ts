import { readdir } from "node:fs/promises";
import type { RegexScriptScope, TavernHelperScriptScope } from "@pi-sillytavern/core";

export function isModuleActiveForContext(
	mod: { enabled?: boolean; scope?: "global" | "character" | "chat"; characterIds?: string[]; chatIds?: string[] },
	context?: { characterId?: string; chatId?: string },
): boolean {
	if (mod.enabled === false) return false;
	const scope = mod.scope ?? "global";
	if (scope === "global") return true;
	if (scope === "character") {
		return Boolean(context?.characterId && mod.characterIds?.includes(context.characterId));
	}
	if (scope === "chat") {
		return Boolean(context?.chatId && mod.chatIds?.includes(context.chatId));
	}
	return true;
}

export const PRESET_SCRIPT_OWNER_PREFIX = "preset__";

/**
 * Collects character/module owner sets and excluded owner IDs (other characters,
 * disabled modules, and inactive `preset-*` partitions) for `listRegexScriptsForCharacter`.
 */
export async function collectRegexOwnerFilters(params: {
	characterId: string;
	presetId?: string;
	disabledModuleIds?: ReadonlySet<string>;
	charactersDir: string;
	modulesDir: string;
	regexDir: string;
}): Promise<{
	excludeOwnerIds: Set<string>;
	characterIds: Set<string>;
	moduleIds: Set<string>;
}> {
	const excludeOwnerIds = new Set<string>(params.disabledModuleIds ?? []);
	const characterIds = new Set<string>([params.characterId]);
	const moduleIds = new Set<string>();
	const activePresetOwner = params.presetId ? presetScriptOwnerId(params.presetId) : null;

	const readJsonStems = async (dir: string): Promise<string[]> => {
		try {
			const files = await readdir(dir);
			return files.filter((n) => n.endsWith(".json")).map((n) => n.slice(0, -".json".length));
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
			throw error;
		}
	};

	const [charStems, modStems, regexStems] = await Promise.all([
		readJsonStems(params.charactersDir),
		readJsonStems(params.modulesDir),
		readJsonStems(params.regexDir),
	]);
	for (const otherId of charStems) {
		characterIds.add(otherId);
		if (otherId !== params.characterId) excludeOwnerIds.add(otherId);
	}
	for (const modId of modStems) {
		moduleIds.add(modId);
	}
	for (const owner of regexStems) {
		if (parsePresetScriptOwnerId(owner) !== null && owner !== activePresetOwner) {
			excludeOwnerIds.add(owner);
		}
	}
	return { excludeOwnerIds, characterIds, moduleIds };
}

/**
 * Maps a preset ID to a collision-free partition filename stem (`preset-<presetId>`)
 * inside `regex/` and `tavern-scripts/`.
 */
export function presetScriptOwnerId(presetId: string): string {
	return `${PRESET_SCRIPT_OWNER_PREFIX}${presetId}`;
}

/**
 * Extracts the underlying preset ID from a preset script partition key (`preset-<id>`),
 * or returns `null` if `ownerId` is not a preset partition.
 */
export function parsePresetScriptOwnerId(ownerId: string): string | null {
	if (ownerId.startsWith(PRESET_SCRIPT_OWNER_PREFIX) && ownerId.length > PRESET_SCRIPT_OWNER_PREFIX.length) {
		return ownerId.slice(PRESET_SCRIPT_OWNER_PREFIX.length);
	}
	return null;
}

/**
 * Resolves a TavernHelper script file owner ID to its canonical `TavernHelperScriptScope`.
 */
export function resolveTavernOwnerScope(ownerId: string): TavernHelperScriptScope {
	if (ownerId === "global") return "global";
	const presetId = parsePresetScriptOwnerId(ownerId);
	if (presetId) return `preset:${presetId}`;
	return `character:${ownerId}`;
}

/**
 * Resolves a REST API scope/owner selector (for POST `/api/regex-scripts` and `/api/tavern-scripts`)
 * into a partition `ownerId` and canonical scope tag without flattening `preset:<id>` to `"global"`.
 */
export function resolveScriptCreateTarget(input: {
	ownerId?: string;
	scope?: string;
	characterId?: string;
	presetId?: string;
}): { ownerId: string; scope: RegexScriptScope } {
	if (input.ownerId?.trim()) {
		const rawOwner = input.ownerId.trim();
		const presetId = parsePresetScriptOwnerId(rawOwner);
		if (rawOwner === "global") return { ownerId: "global", scope: "global" };
		if (presetId) return { ownerId: rawOwner, scope: `preset:${presetId}` };
		return { ownerId: rawOwner, scope: `character:${rawOwner}` };
	}
	const s = input.scope?.trim() ?? "";
	if (!s || s === "global") {
		return { ownerId: "global", scope: "global" };
	}
	if (s.startsWith("preset:")) {
		const presetId = s.slice("preset:".length).trim();
		if (presetId) return { ownerId: presetScriptOwnerId(presetId), scope: `preset:${presetId}` };
	}
	if (s === "preset" && input.presetId?.trim()) {
		const presetId = input.presetId.trim();
		return { ownerId: presetScriptOwnerId(presetId), scope: `preset:${presetId}` };
	}
	if (s.startsWith("character:")) {
		const charId = s.slice("character:".length).trim();
		if (charId) return { ownerId: charId, scope: `character:${charId}` };
	}
	if (s === "character" && input.characterId?.trim()) {
		const charId = input.characterId.trim();
		return { ownerId: charId, scope: `character:${charId}` };
	}
	if (s.startsWith("module:")) {
		const modId = s.slice("module:".length).trim();
		if (modId) return { ownerId: modId, scope: `module:${modId}` };
	}
	return { ownerId: "global", scope: "global" };
}

/**
 * Resolves a REST API path `:scope` parameter (for PATCH/DELETE `/api/regex-scripts/:scope/:id`
 * and `/api/tavern-scripts/:scope/:id`) into the partition `ownerId`.
 */
export function resolveScriptRouteOwnerId(
	rawScope: string,
	queryCharId?: string,
	queryPresetId?: string,
	allowModule = true,
): string {
	if (rawScope === "character" && queryCharId) return queryCharId;
	if (rawScope.startsWith("character:")) return rawScope.slice("character:".length);
	if (rawScope === "preset" && queryPresetId) return presetScriptOwnerId(queryPresetId);
	if (rawScope.startsWith("preset:")) {
		const presetId = rawScope.slice("preset:".length);
		return presetId ? presetScriptOwnerId(presetId) : rawScope;
	}
	if (allowModule && rawScope.startsWith("module:")) return rawScope.slice("module:".length);
	return rawScope;
}
