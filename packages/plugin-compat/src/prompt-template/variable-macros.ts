import {
	assertValidVariableScope,
	type ScopedVariables,
	type VariableMap,
	type VariableScope,
} from "@pi-sillytavern/core";
import { stringify as stringifyYaml } from "yaml";
import { get as pathGet } from "./lodash-lite.ts";

const VARIABLE_MACRO_PREFIX_RE = /\s*(get|format)_(global|preset|character|chat|message)_variable(_quoted)?::/iy;

const MUTABLE_SCOPES = new Set<VariableScope>(["chat", "message"]);
const FORBIDDEN_META_KEYS = new Set(["__proto__", "constructor", "prototype"]);

export const MAX_VARIABLE_FORMAT_DEPTH = 64;
export const MAX_VARIABLE_FORMAT_NODES = 2_000;
export const MAX_VARIABLE_FORMAT_OUTPUT_CHARS = 128 * 1024;

interface StripBudget {
	nodes: number;
	chars: number;
}

function stripDollarMetaKeysInternal(
	value: unknown,
	ancestors: Set<object>,
	depth: number,
	budget: StripBudget,
): unknown {
	if (value === null || value === undefined) {
		budget.nodes++;
		budget.chars += 4;
		return value;
	}
	const valueType = typeof value;
	if (valueType === "string") {
		budget.nodes++;
		const str = value as string;
		const remaining = MAX_VARIABLE_FORMAT_OUTPUT_CHARS - budget.chars;
		if (remaining <= 0) {
			return "[Truncated]";
		}
		if (str.length > remaining) {
			budget.chars = MAX_VARIABLE_FORMAT_OUTPUT_CHARS;
			return `${str.slice(0, remaining)}...[Truncated]`;
		}
		budget.chars += str.length;
		return str;
	}
	if (valueType === "bigint") {
		budget.nodes++;
		const str = String(value);
		budget.chars += str.length;
		return str;
	}
	if (valueType === "number" || valueType === "boolean") {
		budget.nodes++;
		budget.chars += 8;
		return value;
	}
	if (valueType !== "object") {
		budget.nodes++;
		budget.chars += 4;
		return undefined;
	}

	const obj = value as object;
	if (ancestors.has(obj)) {
		return "[Circular]";
	}
	if (depth >= MAX_VARIABLE_FORMAT_DEPTH) {
		return "[MaxDepth]";
	}
	if (budget.nodes >= MAX_VARIABLE_FORMAT_NODES || budget.chars >= MAX_VARIABLE_FORMAT_OUTPUT_CHARS) {
		return "[Truncated]";
	}
	budget.nodes++;
	budget.chars += 2;

	if (value instanceof Date) {
		const time = Date.prototype.getTime.call(value);
		const iso = Number.isNaN(time) ? null : Date.prototype.toISOString.call(value);
		budget.chars += iso ? iso.length : 4;
		return iso;
	}

	if (value instanceof RegExp) {
		const str = RegExp.prototype.toString.call(value);
		budget.chars += str.length;
		return str;
	}

	if (Array.isArray(value)) {
		ancestors.add(obj);
		try {
			const out: unknown[] = [];
			for (let i = 0; i < value.length; i++) {
				if (budget.nodes >= MAX_VARIABLE_FORMAT_NODES || budget.chars >= MAX_VARIABLE_FORMAT_OUTPUT_CHARS) {
					out.push("[Truncated]");
					break;
				}
				out.push(stripDollarMetaKeysInternal(value[i], ancestors, depth + 1, budget));
			}
			return out;
		} finally {
			ancestors.delete(obj);
		}
	}

	if (value instanceof Map) {
		ancestors.add(obj);
		try {
			const out: Record<string, unknown> = {};
			for (const [k, v] of value.entries()) {
				if (budget.nodes >= MAX_VARIABLE_FORMAT_NODES || budget.chars >= MAX_VARIABLE_FORMAT_OUTPUT_CHARS) {
					out["…"] = "[Truncated]";
					break;
				}
				const key = typeof k === "string" ? k : String(k);
				if (key.startsWith("$") || FORBIDDEN_META_KEYS.has(key)) continue;
				budget.chars += key.length + 4;
				out[key] = stripDollarMetaKeysInternal(v, ancestors, depth + 1, budget);
			}
			return out;
		} finally {
			ancestors.delete(obj);
		}
	}

	if (value instanceof Set) {
		ancestors.add(obj);
		try {
			const out: unknown[] = [];
			for (const item of value.values()) {
				if (budget.nodes >= MAX_VARIABLE_FORMAT_NODES || budget.chars >= MAX_VARIABLE_FORMAT_OUTPUT_CHARS) {
					out.push("[Truncated]");
					break;
				}
				out.push(stripDollarMetaKeysInternal(item, ancestors, depth + 1, budget));
			}
			return out;
		} finally {
			ancestors.delete(obj);
		}
	}

	ancestors.add(obj);
	try {
		const out: Record<string, unknown> = {};
		const record = value as Record<string, unknown>;
		for (const k of Object.keys(record)) {
			if (k.startsWith("$") || FORBIDDEN_META_KEYS.has(k)) continue;
			if (budget.nodes >= MAX_VARIABLE_FORMAT_NODES || budget.chars >= MAX_VARIABLE_FORMAT_OUTPUT_CHARS) {
				out["…"] = "[Truncated]";
				break;
			}
			budget.chars += k.length + 4;
			out[k] = stripDollarMetaKeysInternal(record[k], ancestors, depth + 1, budget);
		}
		return out;
	} finally {
		ancestors.delete(obj);
	}
}

/**
 * Recursively strips `$`-prefixed internal metadata keys (e.g. `$meta`, `$schema`)
 * from plain objects, matching JS-Slash-Runner / MVU formatting conventions.
 * Bounded against cycles, deep nesting, and exponential DAG blowups.
 */
export function stripDollarMetaKeys(value: unknown): unknown {
	return stripDollarMetaKeysInternal(value, new Set<object>(), 0, { nodes: 0, chars: 0 });
}

function capFormattedOutput(text: string): string {
	if (text.length > MAX_VARIABLE_FORMAT_OUTPUT_CHARS) {
		return `${text.slice(0, MAX_VARIABLE_FORMAT_OUTPUT_CHARS)}...[Truncated]`;
	}
	return text;
}

export function formatVariableMacroValue(value: unknown, mode: "get" | "format" | "format_quoted"): string {
	if (value === undefined || value === null) return "";

	if (typeof value === "object") {
		try {
			const cleaned = stripDollarMetaKeys(value);
			if (mode === "get") {
				const jsonOut = JSON.stringify(cleaned);
				return jsonOut === undefined ? "" : capFormattedOutput(jsonOut);
			}
			const yamlOut =
				mode === "format_quoted"
					? stringifyYaml(cleaned, { defaultStringType: "QUOTE_DOUBLE" })
					: stringifyYaml(cleaned);
			return capFormattedOutput(yamlOut.trimEnd());
		} catch {
			return "[Unserializable]";
		}
	}

	if (mode === "format_quoted" && typeof value === "string") {
		return capFormattedOutput(JSON.stringify(value));
	}
	try {
		return capFormattedOutput(String(value));
	} catch {
		return "[Unserializable]";
	}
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
