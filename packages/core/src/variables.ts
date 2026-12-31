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

const VARIABLE_SCOPE_SET: ReadonlySet<string> = new Set<string>(VARIABLE_SCOPE_ORDER);

/**
 * Runtime type guard validating that a value is one of the canonical `VariableScope` keys.
 */
export function isVariableScope(value: unknown): value is VariableScope {
	return typeof value === "string" && VARIABLE_SCOPE_SET.has(value);
}

/**
 * Validates and returns a canonical `VariableScope`, throwing a `RangeError` for any
 * unrecognized or prototype-chain key (such as `"__proto__"`, `"constructor"`, `"prototype"`).
 */
export function assertValidVariableScope(value: unknown): VariableScope {
	if (!isVariableScope(value)) {
		const rendered = typeof value === "string" ? JSON.stringify(value) : typeof value;
		throw new RangeError(`Invalid variable scope: ${rendered}. Expected one of: ${VARIABLE_SCOPE_ORDER.join(", ")}`);
	}
	return value;
}

export function createScopedVariables(initial?: Partial<ScopedVariables>): ScopedVariables {
	const vars = Object.create(null) as ScopedVariables;
	vars.global = { ...(initial?.global ?? {}) };
	vars.character = { ...(initial?.character ?? {}) };
	vars.preset = { ...(initial?.preset ?? {}) };
	vars.chat = { ...(initial?.chat ?? {}) };
	vars.message = { ...(initial?.message ?? {}) };
	return vars;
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
	const validScope = assertValidVariableScope(scope);
	return createScopedVariables({
		...vars,
		[validScope]: {
			...vars[validScope],
			...patch,
		},
	});
}
