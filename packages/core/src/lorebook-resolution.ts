import type { CharacterCard, Lorebook } from "./types.ts";

export interface CharacterWorldbookBindings {
	primary: string | null;
	additional: string[];
}

function normalizeRefString(value: unknown): string | null {
	if (typeof value !== "string") return null;
	const trimmed = value.trim();
	return trimmed.length > 0 ? trimmed : null;
}

function collectRefStrings(value: unknown): string[] {
	if (!Array.isArray(value)) return [];
	const out: string[] = [];
	for (const item of value) {
		const normalized = normalizeRefString(item);
		if (normalized) {
			out.push(normalized);
		} else if (item && typeof item === "object" && !Array.isArray(item)) {
			const objName = normalizeRefString((item as Record<string, unknown>).name);
			if (objName) {
				out.push(objName);
			}
		}
	}
	return out;
}

/**
 * Finds a lorebook in a list by ID first, then exact name, then case-insensitive trimmed name.
 */
export function findLorebookByRef(ref: string, lorebooks: readonly Lorebook[]): Lorebook | undefined {
	const trimmed = ref.trim();
	if (!trimmed) return undefined;
	const byId = lorebooks.find((book) => book.id === trimmed);
	if (byId) return byId;
	const byExactName = lorebooks.find((book) => book.name === trimmed);
	if (byExactName) return byExactName;
	const lower = trimmed.toLowerCase();
	return lorebooks.find((book) => book.name.trim().toLowerCase() === lower);
}

/**
 * Extracts a character's primary (`extensions.world` / `characterBook`) and auxiliary
 * (`extensions.extraWorldbooks`, `extensions.extra_worldbooks`, `extensions.charLore`, `extensions.worldbooks`)
 * lorebook references.
 */
export function getCharacterWorldbookBindings(character: CharacterCard | undefined): CharacterWorldbookBindings {
	if (!character) {
		return { primary: null, additional: [] };
	}
	const ext =
		character.extensions && typeof character.extensions === "object" && !Array.isArray(character.extensions)
			? (character.extensions as Record<string, unknown>)
			: undefined;

	const hasExplicitWorldKey = Boolean(ext && Object.hasOwn(ext, "world"));
	const extWorld = normalizeRefString(ext?.world);
	const primary = hasExplicitWorldKey
		? extWorld
		: (normalizeRefString(character.characterBook?.id) ?? normalizeRefString(character.characterBook?.name));

	const rawAdditional = [
		...collectRefStrings(ext?.extraWorldbooks),
		...collectRefStrings(ext?.extra_worldbooks),
		...collectRefStrings(ext?.charLore),
		...collectRefStrings(ext?.worldbooks),
	];

	const seen = new Set<string>();
	if (primary) {
		seen.add(primary.toLowerCase());
	}
	const additional: string[] = [];
	for (const ref of rawAdditional) {
		const key = ref.toLowerCase();
		if (seen.has(key)) continue;
		seen.add(key);
		additional.push(ref);
	}

	return { primary, additional };
}

/**
 * Resolves the active lorebooks for a character in deterministic priority order:
 * `[primary, ...auxiliary, ...global]`, deduplicated by lorebook ID.
 *
 * Enforces strict isolation: a lorebook with `scope === "character"` is NEVER injected
 * into another character's chat unless explicitly bound to that other character via
 * `extensions.world` or `extensions.extraWorldbooks` (or legacy `boundCharacterId === character.id`).
 */
export function resolveActiveLorebooksForCharacter(
	character: CharacterCard,
	allStoredLorebooks: readonly Lorebook[],
	disabledLorebookIds?: ReadonlySet<string>,
): Lorebook[] {
	const resolved: Lorebook[] = [];
	const seenIds = new Set<string>();

	const isAllowed = (book: Lorebook): boolean => {
		if (book.enabled === false) return false;
		if (disabledLorebookIds?.has(book.id)) return false;
		return true;
	};

	const tryAdd = (book: Lorebook | undefined): void => {
		if (!book) return;
		if (!isAllowed(book)) return;
		if (book.id && seenIds.has(book.id)) return;
		if (book.id) seenIds.add(book.id);
		resolved.push(book);
	};

	const ext =
		character.extensions && typeof character.extensions === "object" && !Array.isArray(character.extensions)
			? (character.extensions as Record<string, unknown>)
			: undefined;
	const hasExplicitWorldKey = ext !== undefined && Object.hasOwn(ext, "world");
	const explicitWorldRef = normalizeRefString(ext?.world);

	// 1. Primary character lorebook
	let primaryFound: Lorebook | undefined;
	if (explicitWorldRef) {
		primaryFound = findLorebookByRef(explicitWorldRef, allStoredLorebooks);
	} else if (!hasExplicitWorldKey) {
		// Only fall back to boundCharacterId or legacy embedded characterBook when `extensions.world`
		// was not explicitly cleared (e.g. set to "" or null by unbinding in Character Editor).
		primaryFound = allStoredLorebooks.find((book) => book.boundCharacterId === character.id);
		if (!primaryFound && character.characterBook) {
			const storedMatch = character.characterBook.id
				? allStoredLorebooks.find((book) => book.id === character.characterBook?.id)
				: undefined;
			primaryFound = storedMatch ?? character.characterBook;
		}
	}
	tryAdd(primaryFound);

	// 2. Auxiliary character lorebooks
	const bindings = getCharacterWorldbookBindings(character);
	for (const ref of bindings.additional) {
		const matched = findLorebookByRef(ref, allStoredLorebooks);
		tryAdd(matched);
	}

	// 3. Global lorebooks (strictly excluding scope === "character" books)
	for (const book of allStoredLorebooks) {
		const scope = book.scope ?? "global";
		if (scope !== "global") continue;
		tryAdd(book);
	}

	return resolved;
}
