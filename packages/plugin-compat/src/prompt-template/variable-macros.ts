import {
	assertValidVariableScope,
	type ScopedVariables,
	type VariableMap,
	type VariableScope,
} from "@pi-sillytavern/core";
import { stringify as stringifyYaml } from "yaml";
import { isPlainObject, get as pathGet } from "./lodash-lite.ts";

const VARIABLE_MACRO_PREFIX_RE = /\s*(get|format)_(global|preset|character|chat|message)_variable(_quoted)?::/iy;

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
	let pos = 0;
	while (pos < text.length) {
		const openIdx = text.indexOf("{{", pos);
		if (openIdx === -1) return false;
		VARIABLE_MACRO_PREFIX_RE.lastIndex = openIdx + 2;
		const match = VARIABLE_MACRO_PREFIX_RE.exec(text);
		if (!match) {
			pos = openIdx + 2;
			continue;
		}
		const closeIdx = text.indexOf("}}", VARIABLE_MACRO_PREFIX_RE.lastIndex);
		return closeIdx !== -1;
	}
	return false;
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
	let out = "";
	let lastEnd = 0;
	let pos = 0;
	let matchedAny = false;

	while (pos < text.length) {
		const openIdx = text.indexOf("{{", pos);
		if (openIdx === -1) break;

		VARIABLE_MACRO_PREFIX_RE.lastIndex = openIdx + 2;
		const match = VARIABLE_MACRO_PREFIX_RE.exec(text);
		if (!match) {
			pos = openIdx + 2;
			continue;
		}

		const bodyStart = VARIABLE_MACRO_PREFIX_RE.lastIndex;
		const closeIdx = text.indexOf("}}", bodyStart);
		if (closeIdx === -1) {
			// No closing `}}` remains anywhere in `text`; no later macro can close either.
			break;
		}

		const scope = assertValidVariableScope(match[2].toLowerCase());
		const op = match[1].toLowerCase();
		const quoted = Boolean(match[3]);
		const path = text.slice(bodyStart, closeIdx).trim();

		accessed.add(scope);

		const bag: VariableMap =
			scope === "message" && options.messageVariables !== undefined ? options.messageVariables : variables[scope];

		const val = path === "" ? bag : pathGet(bag, path);
		const mode = op === "get" ? "get" : quoted ? "format_quoted" : "format";
		const replacement = formatVariableMacroValue(val, mode);

		out += text.slice(lastEnd, openIdx) + replacement;
		lastEnd = closeIdx + 2;
		pos = lastEnd;
		matchedAny = true;
	}

	const expanded = matchedAny ? out + text.slice(lastEnd) : text;
	const accessedScopes = Array.from(accessed);
	const usedMutableScope = accessedScopes.some((s) => MUTABLE_SCOPES.has(s));

	return {
		text: expanded,
		accessedScopes,
		usedMutableScope,
	};
}
