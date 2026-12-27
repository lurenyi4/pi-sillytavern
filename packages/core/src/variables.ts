import type { ScopedVariables, VariableMap, VariableScope } from "./types.ts";

/**
 * Resolution precedence from lowest to highest:
 * global -> character -> preset -> chat -> message
 */
export const VARIABLE_SCOPE_ORDER: readonly VariableScope[] = [
	"global",
	"character",
	"preset",
	"chat",
	"message",
] as const;

export function createScopedVariables(initial?: Partial<ScopedVariables>): ScopedVariables {
	return {
		global: { ...(initial?.global ?? {}) },
		character: { ...(initial?.character ?? {}) },
		preset: { ...(initial?.preset ?? {}) },
		chat: { ...(initial?.chat ?? {}) },
		message: { ...(initial?.message ?? {}) },
	};
}

/**
 * Resolves a variable key across all scopes using precedence:
 * message > chat > preset > character > global.
 */
export function resolveVariable(vars: ScopedVariables, key: string): unknown {
	for (let i = VARIABLE_SCOPE_ORDER.length - 1; i >= 0; i--) {
		const scope = VARIABLE_SCOPE_ORDER[i];
		const bag = vars[scope];
		if (Object.hasOwn(bag, key)) {
			return bag[key];
		}
	}
	return undefined;
}

/**
 * Merges all scopes into a single flat deterministic dictionary sorted by key.
 */
export function flattenScopedVariables(vars: ScopedVariables): VariableMap {
	const merged: VariableMap = {};
	for (const scope of VARIABLE_SCOPE_ORDER) {
		Object.assign(merged, vars[scope]);
	}
	const sorted: VariableMap = {};
	for (const key of Object.keys(merged).sort()) {
		sorted[key] = merged[key];
	}
	return sorted;
}

/**
 * Returns a new ScopedVariables object with the given scope patched immutably.
 */
export function patchScopedVariables(vars: ScopedVariables, scope: VariableScope, patch: VariableMap): ScopedVariables {
	return {
		...vars,
		[scope]: {
			...vars[scope],
			...patch,
		},
	};
}
