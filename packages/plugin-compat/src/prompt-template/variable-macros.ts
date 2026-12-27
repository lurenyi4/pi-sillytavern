import type { ScopedVariables, VariableMap, VariableScope } from "@pi-sillytavern/core";
import { stringify as stringifyYaml } from "yaml";
import { isPlainObject, get as pathGet } from "./lodash-lite.ts";

const VARIABLE_MACRO_RE =
	/\{\{\s*(get|format)_(global|preset|character|chat|message)_variable(_quoted)?::([\s\S]*?)\s*\}\}/gi;

const MUTABLE_SCOPES = new Set<VariableScope>(["chat", "message"]);

/**
 * Recursively strips `$`-prefixed internal metadata keys (e.g. `$meta`, `$schema`)
 * from plain objects, matching JS-Slash-Runner / MVU formatting conventions.
 */
export function stripDollarMetaKeys(value: unknown): unknown {
	if (Array.isArray(value)) {
		return value.map((item) => stripDollarMetaKeys(item));
	}
	if (isPlainObject(value)) {
		const out: Record<string, unknown> = {};
		for (const [k, v] of Object.entries(value)) {
			if (k.startsWith("$")) continue;
			out[k] = stripDollarMetaKeys(v);
		}
		return out;
	}
	return value;
}

export function formatVariableMacroValue(value: unknown, mode: "get" | "format" | "format_quoted"): string {
	if (value === undefined || value === null) return "";

	if (typeof value === "object") {
		const cleaned = stripDollarMetaKeys(value);
		if (mode === "get") {
			return JSON.stringify(cleaned);
		}
		const yamlOut =
			mode === "format_quoted" ? stringifyYaml(cleaned, { defaultStringType: "QUOTE_DOUBLE" }) : stringifyYaml(cleaned);
		return yamlOut.trimEnd();
	}

	if (mode === "format_quoted" && typeof value === "string") {
		return JSON.stringify(value);
	}
	return String(value);
}

export interface ExpandVariableMacrosOptions {
	/** Optional override bag for `message` scope (e.g. cumulative message[0..N] variables). */
	messageVariables?: VariableMap;
}

export interface ExpandVariableMacrosResult {
	text: string;
	accessedScopes: VariableScope[];
	usedMutableScope: boolean;
}

export function containsVariableMacros(text: string): boolean {
	VARIABLE_MACRO_RE.lastIndex = 0;
	const matched = VARIABLE_MACRO_RE.test(text);
	VARIABLE_MACRO_RE.lastIndex = 0;
	return matched;
}

/**
 * Expands MVU & JS-Slash-Runner variable macros:
 * - `{{get_{global,preset,character,chat,message}_variable::<path>}}`
 * - `{{format_{global,preset,character,chat,message}_variable::<path>}}`
 * - `{{format_{global,preset,character,chat,message}_variable_quoted::<path>}}`
 */
export function expandVariableMacros(
	text: string,
	variables: ScopedVariables,
	options: ExpandVariableMacrosOptions = {},
): ExpandVariableMacrosResult {
	if (!text.includes("{{")) {
		return { text, accessedScopes: [], usedMutableScope: false };
	}

	const accessed = new Set<VariableScope>();
	VARIABLE_MACRO_RE.lastIndex = 0;

	const expanded = text.replace(
		VARIABLE_MACRO_RE,
		(_full, rawOp: string, rawScope: string, rawQuoted: string | undefined, rawPath: string) => {
			const scope = rawScope.toLowerCase() as VariableScope;
			const op = rawOp.toLowerCase();
			const quoted = Boolean(rawQuoted);
			const path = rawPath.trim();

			accessed.add(scope);

			const bag: VariableMap =
				scope === "message" && options.messageVariables !== undefined ? options.messageVariables : variables[scope];

			const val = path === "" ? bag : pathGet(bag, path);
			const mode = op === "get" ? "get" : quoted ? "format_quoted" : "format";
			return formatVariableMacroValue(val, mode);
		},
	);

	const accessedScopes = Array.from(accessed);
	const usedMutableScope = accessedScopes.some((s) => MUTABLE_SCOPES.has(s));

	return {
		text: expanded,
		accessedScopes,
		usedMutableScope,
	};
}
