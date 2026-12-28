import vm from "node:vm";
import {
	type CharacterCard,
	type ChatMessage,
	createScopedVariables,
	type Lorebook,
	type MessageRole,
	type ScopedVariables,
	VARIABLE_SCOPE_ORDER,
	type VariableMap,
	type VariableScope,
} from "@pi-sillytavern/core";
import type { PromptTier } from "@pi-sillytavern/prompt-engine";
import {
	cloneDeep,
	lodashLite,
	merge,
	get as pathGet,
	has as pathHas,
	set as pathSet,
	unset as pathUnset,
} from "./lodash-lite.ts";

export interface JsonPatchOperation {
	op: "add" | "remove" | "replace" | "move" | "copy" | "test";
	path: string;
	value?: unknown;
	from?: string;
}

const FORBIDDEN_PATCH_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function parseJsonPointer(pointer: string): string[] {
	if (pointer === "" || pointer === "/") return [];
	if (!pointer.startsWith("/")) {
		throw new Error(`Invalid JSON Pointer "${pointer}": must start with "/"`);
	}
	const parts = pointer
		.slice(1)
		.split("/")
		.map((part) => part.replace(/~1/g, "/").replace(/~0/g, "~"));
	for (const seg of parts) {
		if (FORBIDDEN_PATCH_KEYS.has(seg)) {
			throw new Error(`Forbidden JSON Pointer segment: "${seg}"`);
		}
	}
	return parts;
}

function deepEqual(a: unknown, b: unknown): boolean {
	if (Object.is(a, b)) return true;
	if (typeof a !== typeof b || a === null || b === null || typeof a !== "object") return false;
	if (Array.isArray(a) !== Array.isArray(b)) return false;
	if (Array.isArray(a) && Array.isArray(b)) {
		if (a.length !== b.length) return false;
		for (let i = 0; i < a.length; i++) {
			if (!deepEqual(a[i], b[i])) return false;
		}
		return true;
	}
	const keysA = Object.keys(a as Record<string, unknown>);
	const keysB = Object.keys(b as Record<string, unknown>);
	if (keysA.length !== keysB.length) return false;
	for (const k of keysA) {
		if (!Object.hasOwn(b as object, k)) return false;
		if (!deepEqual((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k])) return false;
	}
	return true;
}

function resolvePointerParent(root: unknown, segments: string[]): { parent: unknown; key: string } {
	let current: unknown = root;
	for (let i = 0; i < segments.length - 1; i++) {
		const seg = segments[i];
		if (current === null || typeof current !== "object") {
			throw new Error(`Cannot traverse path segment "${seg}" on non-object`);
		}
		if (Array.isArray(current)) {
			const idx = Number.parseInt(seg, 10);
			if (!Number.isInteger(idx) || idx < 0 || idx >= current.length) {
				throw new Error(`Array index out of bounds: "${seg}"`);
			}
			current = current[idx];
		} else {
			if (!Object.hasOwn(current, seg)) {
				throw new Error(`Path segment "${seg}" does not exist`);
			}
			current = (current as Record<string, unknown>)[seg];
		}
	}
	return { parent: current, key: segments[segments.length - 1] };
}

function getByPointer(root: unknown, pointer: string): unknown {
	const segments = parseJsonPointer(pointer);
	if (segments.length === 0) return root;
	const { parent, key } = resolvePointerParent(root, segments);
	if (parent === null || typeof parent !== "object") {
		throw new Error(`Cannot read "${key}" from non-object`);
	}
	if (Array.isArray(parent)) {
		const idx = Number.parseInt(key, 10);
		if (!Number.isInteger(idx) || idx < 0 || idx >= parent.length) {
			throw new Error(`Array index out of bounds: "${key}"`);
		}
		return parent[idx];
	}
	if (!Object.hasOwn(parent, key)) {
		throw new Error(`Path "${pointer}" does not exist`);
	}
	return (parent as Record<string, unknown>)[key];
}

/**
 * Minimal, safe RFC 6902 JSON Patch implementation supporting `add`, `replace`, `remove`, `move`, `copy`, `test`.
 * Operates on a deep clone so failed `test` operations never leave partial mutations.
 */
export function jsonPatch<T>(target: T, operations: readonly JsonPatchOperation[]): T {
	let doc: unknown = cloneDeep(target);
	if (!Array.isArray(operations)) {
		return doc as T;
	}

	const applyAdd = (pointer: string, val: unknown): void => {
		const segments = parseJsonPointer(pointer);
		if (segments.length === 0) {
			doc = cloneDeep(val);
			return;
		}
		const { parent, key } = resolvePointerParent(doc, segments);
		if (Array.isArray(parent)) {
			if (key === "-") {
				parent.push(cloneDeep(val));
			} else {
				const idx = Number.parseInt(key, 10);
				if (!Number.isInteger(idx) || idx < 0 || idx > parent.length) {
					throw new Error(`Invalid array index "${key}" for add`);
				}
				parent.splice(idx, 0, cloneDeep(val));
			}
		} else if (parent !== null && typeof parent === "object") {
			(parent as Record<string, unknown>)[key] = cloneDeep(val);
		} else {
			throw new Error(`Cannot add "${key}" on non-object`);
		}
	};

	const applyRemove = (pointer: string): unknown => {
		const segments = parseJsonPointer(pointer);
		if (segments.length === 0) {
			const prev = doc;
			doc = undefined;
			return prev;
		}
		const { parent, key } = resolvePointerParent(doc, segments);
		if (Array.isArray(parent)) {
			const idx = Number.parseInt(key, 10);
			if (!Number.isInteger(idx) || idx < 0 || idx >= parent.length) {
				throw new Error(`Invalid array index "${key}" for remove`);
			}
			return parent.splice(idx, 1)[0];
		}
		if (parent !== null && typeof parent === "object") {
			if (!Object.hasOwn(parent, key)) {
				throw new Error(`Cannot remove missing path "${pointer}"`);
			}
			const prev = (parent as Record<string, unknown>)[key];
			delete (parent as Record<string, unknown>)[key];
			return prev;
		}
		throw new Error(`Cannot remove "${key}" from non-object`);
	};

	for (const op of operations) {
		switch (op.op) {
			case "add":
				applyAdd(op.path, op.value);
				break;
			case "remove":
				applyRemove(op.path);
				break;
			case "replace": {
				const segments = parseJsonPointer(op.path);
				if (segments.length === 0) {
					doc = cloneDeep(op.value);
				} else {
					const { parent, key } = resolvePointerParent(doc, segments);
					if (Array.isArray(parent)) {
						const idx = Number.parseInt(key, 10);
						if (!Number.isInteger(idx) || idx < 0 || idx >= parent.length) {
							throw new Error(`Invalid array index "${key}" for replace`);
						}
						parent[idx] = cloneDeep(op.value);
					} else if (parent !== null && typeof parent === "object") {
						if (!Object.hasOwn(parent, key)) {
							throw new Error(`Cannot replace missing path "${op.path}"`);
						}
						(parent as Record<string, unknown>)[key] = cloneDeep(op.value);
					} else {
						throw new Error(`Cannot replace "${key}" on non-object`);
					}
				}
				break;
			}
			case "move": {
				if (typeof op.from !== "string") throw new Error('JSON Patch "move" requires "from"');
				const moved = applyRemove(op.from);
				applyAdd(op.path, moved);
				break;
			}
			case "copy": {
				if (typeof op.from !== "string") throw new Error('JSON Patch "copy" requires "from"');
				const copied = getByPointer(doc, op.from);
				applyAdd(op.path, copied);
				break;
			}
			case "test": {
				const actual = getByPointer(doc, op.path);
				if (!deepEqual(actual, op.value)) {
					throw new Error(`JSON Patch "test" failed at "${op.path}"`);
				}
				break;
			}
			default:
				throw new Error(`Unsupported JSON Patch operation: "${String((op as { op?: unknown }).op)}"`);
		}
	}

	return doc as T;
}

/**
 * Safe JSON parser (strips optional fenced ```json blocks and returns `fallback` on invalid JSON).
 */
export function parseJSON<T = unknown>(input: unknown, fallback?: T): T | undefined {
	if (typeof input !== "string") {
		return input === undefined ? fallback : (input as T);
	}
	const trimmed = input.trim();
	if (!trimmed) return fallback;
	const fenced = /^```(?:json)?\s*\r?\n([\s\S]*?)\r?\n```\s*$/i.exec(trimmed);
	const body = fenced ? fenced[1].trim() : trimmed;
	try {
		return JSON.parse(body) as T;
	} catch {
		return fallback;
	}
}

export interface TemplatePromptInjection {
	id: string;
	role: MessageRole;
	content: string;
	position: "in_chat" | "before_prompt" | "after_prompt" | string;
	depth: number;
	order: number;
	/** Defaults to Tier 2 so dynamic EJS injections never break Gemini/DeepSeek prefix cache. */
	tier: PromptTier;
}

export interface InjectPromptOptions {
	id?: string;
	role?: MessageRole;
	position?: "in_chat" | "before_prompt" | "after_prompt" | string;
	depth?: number;
	order?: number;
	tier?: PromptTier;
}

export interface GetVarOptions {
	scope?: VariableScope;
	defaults?: unknown;
}

export interface SetVarOptions {
	scope?: VariableScope;
}

export interface EjsEvalContext {
	variables?: ScopedVariables;
	character?: CharacterCard;
	lorebooks?: Lorebook[];
	userName?: string;
	/** Optional chat session identifier exposed as `chatId`. */
	chatId?: string;
	/** Optional chat message history exposed via `getChatMessage` / `getChatMessages` / `last*Message*`. */
	messages?: readonly ChatMessage[];
	/** Extra read-only globals exposed into the template scope. */
	globals?: Record<string, unknown>;
	/** Shared injection sink across multiple template evaluations in a single compile pass. */
	injections?: TemplatePromptInjection[];
	/** Maximum execution time in milliseconds (both sync VM and async promise). Default: 2000. */
	timeoutMs?: number;
}

export interface EjsEvalResult {
	output: string;
	injections: TemplatePromptInjection[];
	accessedScopes: VariableScope[];
	mutatedScopes: VariableScope[];
	/** True if template contains EJS tags. */
	hasEjsTags: boolean;
	/**
	 * True if the template read mutable chat/message variables, mutated any variable,
	 * or called `injectPrompt()` — meaning it must live in Tier 2 to preserve prefix cache.
	 */
	usedDynamicFeatures: boolean;
}

const ESCAPE_EJS_BLOCK_RE = /<#escape-ejs>([\s\S]*?)<\/#escape-ejs>/gi;
const MUTABLE_SCOPES = new Set<VariableScope>(["chat", "message"]);

const CHARACTER_FIELD_ALIASES: Record<string, keyof CharacterCard> = {
	first_mes: "firstMes",
	mes_example: "mesExample",
	creator_notes: "creatorNotes",
	system_prompt: "systemPrompt",
	post_history_instructions: "postHistoryInstructions",
	alternate_greetings: "alternateGreetings",
	group_only_greetings: "groupOnlyGreetings",
	character_version: "characterVersion",
	character_book: "characterBook",
	creation_date: "creationDate",
	modification_date: "modificationDate",
};

function escapeHtml(value: unknown): string {
	if (value === null || value === undefined) return "";
	return String(value)
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;")
		.replace(/'/g, "&#39;");
}

function rawOutput(value: unknown): string {
	if (value === null || value === undefined) return "";
	return String(value);
}

interface EjsToken {
	kind: "text" | "scriptlet" | "escaped" | "raw" | "comment";
	value: string;
	trimBefore?: boolean;
	trimAfterLine?: boolean;
	trimAfterAll?: boolean;
}

/**
 * Checks whether a string contains any EJS tags (outside `<#escape-ejs>...</#escape-ejs>`).
 */
export function containsEjsTags(template: string): boolean {
	const stripped = template.replace(ESCAPE_EJS_BLOCK_RE, "");
	return stripped.includes("<%");
}

/**
 * Finds the matching closing `%>` (or `-%>` / `_%>`) starting from `start`,
 * skipping over quoted strings and JS comments so `%>` inside strings doesn't terminate early.
 */
function findClosingTag(source: string, start: number): number {
	let i = start;
	let inSingle = false;
	let inDouble = false;
	let inTemplate = false;
	let inLineComment = false;
	let inBlockComment = false;

	while (i < source.length) {
		const ch = source[i];
		const next = source[i + 1];

		if (inLineComment) {
			if (ch === "\n") inLineComment = false;
			i++;
			continue;
		}
		if (inBlockComment) {
			if (ch === "*" && next === "/") {
				inBlockComment = false;
				i += 2;
				continue;
			}
			i++;
			continue;
		}
		if (inSingle) {
			if (ch === "\\") {
				i += 2;
				continue;
			}
			if (ch === "'") inSingle = false;
			i++;
			continue;
		}
		if (inDouble) {
			if (ch === "\\") {
				i += 2;
				continue;
			}
			if (ch === '"') inDouble = false;
			i++;
			continue;
		}
		if (inTemplate) {
			if (ch === "\\") {
				i += 2;
				continue;
			}
			if (ch === "`") inTemplate = false;
			i++;
			continue;
		}

		if (ch === "/" && next === "/") {
			inLineComment = true;
			i += 2;
			continue;
		}
		if (ch === "/" && next === "*") {
			inBlockComment = true;
			i += 2;
			continue;
		}
		if (ch === "'") {
			inSingle = true;
			i++;
			continue;
		}
		if (ch === '"') {
			inDouble = true;
			i++;
			continue;
		}
		if (ch === "`") {
			inTemplate = true;
			i++;
			continue;
		}

		if (ch === "%" && next === ">") {
			return i;
		}
		i++;
	}

	return -1;
}

function tokenizeEjsSegment(segment: string): { tokens: EjsToken[]; hasTags: boolean } {
	const tokens: EjsToken[] = [];
	let hasTags = false;
	let cursor = 0;

	while (cursor < segment.length) {
		const openIdx = segment.indexOf("<%", cursor);
		if (openIdx === -1) {
			tokens.push({ kind: "text", value: segment.slice(cursor) });
			break;
		}

		if (openIdx > cursor) {
			tokens.push({ kind: "text", value: segment.slice(cursor, openIdx) });
		}

		// Escaped literal `<%%`
		if (segment[openIdx + 2] === "%") {
			tokens.push({ kind: "text", value: "<%" });
			cursor = openIdx + 3;
			continue;
		}

		hasTags = true;
		let bodyStart = openIdx + 2;
		let kind: EjsToken["kind"] = "scriptlet";
		let trimBefore = false;

		const modifier = segment[bodyStart];
		if (modifier === "=") {
			kind = "escaped";
			bodyStart++;
		} else if (modifier === "-") {
			kind = "raw";
			bodyStart++;
		} else if (modifier === "#") {
			kind = "comment";
			bodyStart++;
		} else if (modifier === "_") {
			kind = "scriptlet";
			trimBefore = true;
			bodyStart++;
		}

		const closeIdx = kind === "comment" ? segment.indexOf("%>", bodyStart) : findClosingTag(segment, bodyStart);
		if (closeIdx === -1) {
			throw new SyntaxError(`Unclosed EJS tag starting at offset ${openIdx}`);
		}

		let bodyEnd = closeIdx;
		let trimAfterLine = false;
		let trimAfterAll = false;

		if (bodyEnd > bodyStart) {
			const tailMod = segment[bodyEnd - 1];
			if (tailMod === "-") {
				trimAfterLine = true;
				bodyEnd--;
			} else if (tailMod === "_") {
				trimAfterAll = true;
				bodyEnd--;
			}
		}

		const body = segment.slice(bodyStart, bodyEnd);
		tokens.push({
			kind,
			value: body,
			trimBefore,
			trimAfterLine,
			trimAfterAll,
		});

		cursor = closeIdx + 2;
	}

	// Apply whitespace trimming modifiers on adjacent text tokens
	for (let i = 0; i < tokens.length; i++) {
		const tok = tokens[i];
		if (tok.kind === "text") {
			tok.value = tok.value.replace(/%%>/g, "%>");
			continue;
		}
		if (tok.trimBefore && i > 0 && tokens[i - 1].kind === "text") {
			tokens[i - 1].value = tokens[i - 1].value.replace(/[ \t]+$/, "");
		}
		if (tok.trimAfterAll && i + 1 < tokens.length && tokens[i + 1].kind === "text") {
			tokens[i + 1].value = tokens[i + 1].value.replace(/^[ \t]*(?:\r?\n)?/, "");
		} else if (tok.trimAfterLine && i + 1 < tokens.length && tokens[i + 1].kind === "text") {
			tokens[i + 1].value = tokens[i + 1].value.replace(/^\r?\n/, "");
		}
	}

	return { tokens, hasTags };
}

/**
 * Compiles an EJS template string into an async JavaScript function body.
 * Preserves `<#escape-ejs>...</#escape-ejs>` regions as literal text without executing inner tags.
 */
export function compileEjsToCode(template: string): { code: string; hasEjsTags: boolean } {
	const chunks: string[] = ["const __out = [];"];
	let hasEjsTags = false;

	const emitTokens = (tokens: EjsToken[]) => {
		for (const tok of tokens) {
			switch (tok.kind) {
				case "text":
					if (tok.value.length > 0) {
						chunks.push(`__out.push(${JSON.stringify(tok.value)});`);
					}
					break;
				case "escaped":
					chunks.push(`__out.push(__escape(${tok.value.trim()}));`);
					break;
				case "raw":
					chunks.push(`__out.push(__raw(${tok.value.trim()}));`);
					break;
				case "scriptlet":
					chunks.push(tok.value);
					break;
				case "comment":
					break;
			}
		}
	};

	let lastIdx = 0;
	ESCAPE_EJS_BLOCK_RE.lastIndex = 0;
	for (let match = ESCAPE_EJS_BLOCK_RE.exec(template); match !== null; match = ESCAPE_EJS_BLOCK_RE.exec(template)) {
		if (match.index > lastIdx) {
			const { tokens, hasTags } = tokenizeEjsSegment(template.slice(lastIdx, match.index));
			if (hasTags) hasEjsTags = true;
			emitTokens(tokens);
		}
		// Literal escaped block content
		const literal = match[1];
		if (literal.length > 0) {
			chunks.push(`__out.push(${JSON.stringify(literal)});`);
		}
		lastIdx = match.index + match[0].length;
	}

	if (lastIdx < template.length) {
		const { tokens, hasTags } = tokenizeEjsSegment(template.slice(lastIdx));
		if (hasTags) hasEjsTags = true;
		emitTokens(tokens);
	}

	chunks.push('return __out.join("");');
	const code = `(async () => {\n${chunks.join("\n")}\n})()`;
	return { code, hasEjsTags };
}

/**
 * Matches `text` against a key or list of keys (case-insensitive substring or `/regex/flags`).
 */
export function matchKeys(text: string, keys: string | readonly string[]): boolean {
	const haystack = String(text ?? "");
	const list = typeof keys === "string" ? [keys] : Array.isArray(keys) ? keys : [];
	for (const rawKey of list) {
		const key = String(rawKey).trim();
		if (!key) continue;
		if (key.startsWith("/") && key.lastIndexOf("/") > 0) {
			const lastSlash = key.lastIndexOf("/");
			const pattern = key.slice(1, lastSlash);
			const flags = key.slice(lastSlash + 1).replace(/[^gimsuyd]/g, "");
			try {
				if (new RegExp(pattern, flags).test(haystack)) {
					return true;
				}
			} catch {
				// Invalid regex falls back to literal check
			}
		}
		if (haystack.toLowerCase().includes(key.toLowerCase())) {
			return true;
		}
	}
	return false;
}

interface SandboxRuntime {
	vmContext: vm.Context;
	accessedScopes: Set<VariableScope>;
	mutatedScopes: Set<VariableScope>;
	localInjections: TemplatePromptInjection[];
}

function createTemplateSandbox(context: EjsEvalContext): SandboxRuntime {
	const variables = context.variables ?? createScopedVariables();
	const accessedScopes = new Set<VariableScope>();
	const mutatedScopes = new Set<VariableScope>();
	const sharedInjections = context.injections;
	const localInjections: TemplatePromptInjection[] = [];
	let autoInjectCounter = 0;

	const getvar = (path: string, options?: GetVarOptions): unknown => {
		const explicitScope = options?.scope;
		if (explicitScope) {
			accessedScopes.add(explicitScope);
			const val = pathGet(variables[explicitScope], path);
			return val === undefined ? options?.defaults : val;
		}
		for (let i = VARIABLE_SCOPE_ORDER.length - 1; i >= 0; i--) {
			const scope = VARIABLE_SCOPE_ORDER[i];
			if (pathHas(variables[scope], path)) {
				accessedScopes.add(scope);
				const val = pathGet(variables[scope], path);
				return val === undefined ? options?.defaults : val;
			}
		}
		// Reading an unset dynamic variable without explicit scope still depends on mutable chat state
		accessedScopes.add("chat");
		return options?.defaults;
	};

	const setvar = (path: string, value: unknown, options?: SetVarOptions): unknown => {
		const scope: VariableScope = options?.scope ?? "chat";
		mutatedScopes.add(scope);
		pathSet(variables[scope], path, value);
		return value;
	};

	const incvar = (path: string, amount = 1, options?: SetVarOptions): number => {
		const scope: VariableScope = options?.scope ?? "chat";
		accessedScopes.add(scope);
		mutatedScopes.add(scope);
		const cur = Number(pathGet(variables[scope], path) ?? 0);
		const delta = Number(amount);
		const next = (Number.isFinite(cur) ? cur : 0) + (Number.isFinite(delta) ? delta : 1);
		pathSet(variables[scope], path, next);
		return next;
	};

	const decvar = (path: string, amount = 1, options?: SetVarOptions): number => {
		return incvar(path, -Number(amount), options);
	};

	const delvar = (path: string, options?: SetVarOptions): boolean => {
		const scope: VariableScope = options?.scope ?? "chat";
		mutatedScopes.add(scope);
		return pathUnset(variables[scope], path);
	};

	const insvar = (path: string, value: unknown, options?: SetVarOptions): unknown => {
		const scope: VariableScope = options?.scope ?? "chat";
		accessedScopes.add(scope);
		if (pathHas(variables[scope], path)) {
			return pathGet(variables[scope], path);
		}
		mutatedScopes.add(scope);
		pathSet(variables[scope], path, value);
		return value;
	};

	const patchVariables = (operations: readonly JsonPatchOperation[], options?: SetVarOptions): VariableMap => {
		const scope: VariableScope = options?.scope ?? "chat";
		accessedScopes.add(scope);
		mutatedScopes.add(scope);
		const patched = jsonPatch(variables[scope], operations);
		// Update scope bag in place so references remain synchronized
		for (const k of Object.keys(variables[scope])) {
			delete variables[scope][k];
		}
		Object.assign(variables[scope], patched);
		return cloneDeep(variables[scope]);
	};

	// Scope-specific aliases (*LocalVar -> chat, *GlobalVar -> global, *MessageVar -> message)
	const getLocalVar = (path: string, defaults?: unknown) => getvar(path, { scope: "chat", defaults });
	const setLocalVar = (path: string, value: unknown) => setvar(path, value, { scope: "chat" });
	const incLocalVar = (path: string, amount = 1) => incvar(path, amount, { scope: "chat" });
	const decLocalVar = (path: string, amount = 1) => decvar(path, amount, { scope: "chat" });
	const delLocalVar = (path: string) => delvar(path, { scope: "chat" });
	const insLocalVar = (path: string, value: unknown) => insvar(path, value, { scope: "chat" });

	const getGlobalVar = (path: string, defaults?: unknown) => getvar(path, { scope: "global", defaults });
	const setGlobalVar = (path: string, value: unknown) => setvar(path, value, { scope: "global" });
	const incGlobalVar = (path: string, amount = 1) => incvar(path, amount, { scope: "global" });
	const decGlobalVar = (path: string, amount = 1) => decvar(path, amount, { scope: "global" });
	const delGlobalVar = (path: string) => delvar(path, { scope: "global" });
	const insGlobalVar = (path: string, value: unknown) => insvar(path, value, { scope: "global" });

	const getMessageVar = (path: string, defaults?: unknown) => getvar(path, { scope: "message", defaults });
	const setMessageVar = (path: string, value: unknown) => setvar(path, value, { scope: "message" });
	const incMessageVar = (path: string, amount = 1) => incvar(path, amount, { scope: "message" });
	const decMessageVar = (path: string, amount = 1) => decvar(path, amount, { scope: "message" });
	const delMessageVar = (path: string) => delvar(path, { scope: "message" });
	const insMessageVar = (path: string, value: unknown) => insvar(path, value, { scope: "message" });

	const variablesProxy = new Proxy<Record<string, unknown>>(
		{},
		{
			get(_target, prop) {
				if (typeof prop === "symbol") return undefined;
				for (let i = VARIABLE_SCOPE_ORDER.length - 1; i >= 0; i--) {
					const scope = VARIABLE_SCOPE_ORDER[i];
					if (Object.hasOwn(variables[scope], prop)) {
						accessedScopes.add(scope);
						return variables[scope][prop];
					}
				}
				accessedScopes.add("chat");
				return undefined;
			},
			set(_target, prop, value) {
				if (typeof prop === "symbol") return false;
				mutatedScopes.add("chat");
				variables.chat[prop] = value;
				return true;
			},
			has(_target, prop) {
				if (typeof prop === "symbol") return false;
				for (let i = VARIABLE_SCOPE_ORDER.length - 1; i >= 0; i--) {
					const scope = VARIABLE_SCOPE_ORDER[i];
					if (Object.hasOwn(variables[scope], prop)) {
						accessedScopes.add(scope);
						return true;
					}
				}
				return false;
			},
			ownKeys() {
				const keys = new Set<string>();
				for (const scope of VARIABLE_SCOPE_ORDER) {
					accessedScopes.add(scope);
					for (const k of Object.keys(variables[scope])) {
						keys.add(k);
					}
				}
				return Array.from(keys);
			},
			getOwnPropertyDescriptor(_target, prop) {
				if (typeof prop === "symbol") return undefined;
				for (let i = VARIABLE_SCOPE_ORDER.length - 1; i >= 0; i--) {
					const scope = VARIABLE_SCOPE_ORDER[i];
					if (Object.hasOwn(variables[scope], prop)) {
						return {
							enumerable: true,
							configurable: true,
							value: variables[scope][prop],
						};
					}
				}
				return undefined;
			},
		},
	);

	const getwi = (lorebookName: string, entryNameOrUid: string): string => {
		const allBooks: Lorebook[] = [];
		if (context.character?.characterBook) {
			allBooks.push(context.character.characterBook);
		}
		if (context.lorebooks) {
			allBooks.push(...context.lorebooks);
		}
		const targetBook = String(lorebookName ?? "")
			.trim()
			.toLowerCase();
		const targetEntry = String(entryNameOrUid ?? "").trim();

		for (const book of allBooks) {
			if (targetBook && targetBook !== "*" && book.name.trim().toLowerCase() !== targetBook) {
				continue;
			}
			for (const entry of book.entries) {
				if (entry.uid === targetEntry || entry.comment === targetEntry) {
					return entry.content;
				}
			}
		}
		return "";
	};

	const getchar = (field?: string): unknown => {
		const char = context.character;
		if (!char) return undefined;
		if (!field) return { ...char };
		const alias = CHARACTER_FIELD_ALIASES[field];
		if (alias && Object.hasOwn(char, alias)) {
			return char[alias];
		}
		return pathGet(char, field);
	};

	const injectPrompt = (content: string, options?: InjectPromptOptions): TemplatePromptInjection => {
		autoInjectCounter++;
		const injection: TemplatePromptInjection = {
			id: options?.id ?? `ejs-inject-${autoInjectCounter}`,
			role: options?.role ?? "system",
			content: String(content ?? ""),
			position: options?.position ?? "in_chat",
			depth: options?.depth ?? 0,
			order: options?.order ?? 100,
			tier: options?.tier ?? 2,
		};
		localInjections.push(injection);
		if (sharedInjections) {
			const existingIdx = sharedInjections.findIndex((item) => item.id === injection.id);
			if (existingIdx >= 0) {
				sharedInjections[existingIdx] = injection;
			} else {
				sharedInjections.push(injection);
			}
		}
		return injection;
	};

	const getPromptsInjected = (): TemplatePromptInjection[] => {
		return [...(sharedInjections ?? localInjections)];
	};

	const hasPromptsInjected = (id?: string): boolean => {
		const list = sharedInjections ?? localInjections;
		if (id === undefined) return list.length > 0;
		return list.some((item) => item.id === id);
	};

	const activateWorldInfo = (lorebookName: string, entryNameOrUid: string, options?: InjectPromptOptions): string => {
		const content = getwi(lorebookName, entryNameOrUid);
		if (content) {
			injectPrompt(content, {
				id: options?.id ?? `wi-${lorebookName}-${entryNameOrUid}`,
				role: options?.role ?? "system",
				position: options?.position ?? "in_chat",
				depth: options?.depth ?? 0,
				order: options?.order ?? 100,
				tier: 2,
			});
		}
		return content;
	};

	const messages = context.messages ?? [];
	const formatChatMsg = (msg: ChatMessage, index: number) => ({
		message_id: index,
		id: msg.id,
		role: msg.role,
		name: msg.name ?? (msg.role === "user" ? (context.userName ?? "User") : (context.character?.name ?? "")),
		mes: msg.content,
		message: msg.content,
		is_user: msg.role === "user",
		is_system: msg.role === "system",
		is_hidden: Boolean(msg.isHidden),
		variables: cloneDeep(msg.variables ?? {}),
	});

	const getChatMessage = (index: number) => {
		if (messages.length === 0) return undefined;
		const resolved = index < 0 ? messages.length + index : index;
		if (resolved < 0 || resolved >= messages.length) return undefined;
		return formatChatMsg(messages[resolved], resolved);
	};

	const getChatMessages = (start?: number, end?: number) => {
		if (messages.length === 0) return [];
		let s = start === undefined ? 0 : start < 0 ? messages.length + start : start;
		let e = end === undefined ? messages.length - 1 : end < 0 ? messages.length + end : end;
		s = Math.max(0, Math.min(s, messages.length - 1));
		e = Math.max(0, Math.min(e, messages.length - 1));
		if (s > e) return [];
		const out = [];
		for (let i = s; i <= e; i++) {
			out.push(formatChatMsg(messages[i], i));
		}
		return out;
	};

	let lastUserMessage = "";
	let lastUserMessageId = -1;
	let lastCharMessage = "";
	let lastCharMessageId = -1;
	for (let i = messages.length - 1; i >= 0; i--) {
		const m = messages[i];
		if (lastUserMessageId === -1 && m.role === "user") {
			lastUserMessage = m.content;
			lastUserMessageId = i;
		}
		if (lastCharMessageId === -1 && m.role === "assistant") {
			lastCharMessage = m.content;
			lastCharMessageId = i;
		}
		if (lastUserMessageId !== -1 && lastCharMessageId !== -1) break;
	}
	const lastMessageId = messages.length - 1;

	const userName = context.userName ?? "User";
	const charName = context.character?.name ?? "";
	const chatId = context.chatId ?? "";
	const characterId = context.character?.id ?? "";

	const SANDBOX_BLOCKED_PROPS = new Set<PropertyKey>([
		"constructor",
		"__proto__",
		"prototype",
		"caller",
		"callee",
		"arguments",
		"__defineGetter__",
		"__defineSetter__",
		"__lookupGetter__",
		"__lookupSetter__",
	]);

	const SANDBOX_FORBIDDEN_DEFINE_KEYS = new Set([
		...FORBIDDEN_PATCH_KEYS,
		"globalThis",
		"global",
		"Function",
		"Object",
		"Array",
		"Promise",
		"eval",
	]);

	// Wrap host functions and host objects so VM code cannot reach host Function via `.constructor`
	// or mutate host prototypes while preserving normal call/read/write behavior on variables/helpers.
	const wrapCache = new WeakMap<object, unknown>();
	const wrapForSandbox = <T>(value: T): T => {
		if (value === null || (typeof value !== "object" && typeof value !== "function")) {
			return value;
		}
		const obj = value as unknown as object;
		const cached = wrapCache.get(obj);
		if (cached !== undefined) return cached as T;

		if (typeof value === "function") {
			const fnTarget = (...callArgs: unknown[]) => {
				const result = (value as (...a: unknown[]) => unknown)(...callArgs);
				if (result && typeof (result as PromiseLike<unknown>).then === "function") {
					return Promise.resolve(result).then((resolved) => wrapForSandbox(resolved));
				}
				return wrapForSandbox(result);
			};
			const fnProxy = new Proxy(fnTarget, {
				get(target, prop) {
					if (SANDBOX_BLOCKED_PROPS.has(prop)) {
						return undefined;
					}
					return Reflect.get(target, prop, target);
				},
				set() {
					return false;
				},
				defineProperty() {
					return false;
				},
				setPrototypeOf() {
					return false;
				},
				getPrototypeOf() {
					return null;
				},
			});
			wrapCache.set(obj, fnProxy);
			return fnProxy as unknown as T;
		}

		// Frozen objects (e.g. `lodashLite`) cannot have non-configurable properties wrapped by Proxy directly.
		// Materialize a shallow null-prototype copy with wrapped values instead.
		if (Object.isFrozen(obj) && !Array.isArray(obj)) {
			const copy = Object.create(null) as Record<string, unknown>;
			for (const [k, v] of Object.entries(obj)) {
				if (!SANDBOX_BLOCKED_PROPS.has(k)) {
					copy[k] = wrapForSandbox(v);
				}
			}
			Object.freeze(copy);
			wrapCache.set(obj, copy);
			return copy as unknown as T;
		}

		const proxy = new Proxy(obj, {
			get(target, prop) {
				if (SANDBOX_BLOCKED_PROPS.has(prop)) {
					return undefined;
				}
				const val = Reflect.get(target, prop, target);
				if (typeof val === "function") {
					return wrapForSandbox((...callArgs: unknown[]) =>
						(val as (...a: unknown[]) => unknown).apply(target, callArgs),
					);
				}
				return wrapForSandbox(val);
			},
			set(target, prop, nextVal) {
				if (SANDBOX_BLOCKED_PROPS.has(prop)) {
					return false;
				}
				return Reflect.set(target, prop, nextVal, target);
			},
			defineProperty(target, prop, descriptor) {
				if (SANDBOX_BLOCKED_PROPS.has(prop)) {
					return false;
				}
				return Reflect.defineProperty(target, prop, descriptor);
			},
			setPrototypeOf() {
				return false;
			},
			getPrototypeOf() {
				return null;
			},
		});
		wrapCache.set(obj, proxy);
		return proxy as unknown as T;
	};

	// Read-only filtered SillyTavern proxy (never exposes $/jQuery, constructor escapes, or allows writes)
	const createReadOnlyProxy = <T extends object>(obj: T): T =>
		new Proxy(obj, {
			get(target, prop, receiver) {
				if (
					prop === "$" ||
					prop === "jQuery" ||
					prop === "window" ||
					prop === "document" ||
					SANDBOX_BLOCKED_PROPS.has(prop)
				) {
					return undefined;
				}
				const val = Reflect.get(target, prop, receiver);
				if (typeof val === "function") {
					return wrapForSandbox((...callArgs: unknown[]) =>
						createReadOnlyProxy((val as (...a: unknown[]) => unknown).apply(target, callArgs) as object),
					);
				}
				if (val !== null && typeof val === "object") {
					return createReadOnlyProxy(val as object);
				}
				return val;
			},
			set() {
				return false;
			},
			deleteProperty() {
				return false;
			},
			defineProperty() {
				return false;
			},
			setPrototypeOf() {
				return false;
			},
			getPrototypeOf() {
				return null;
			},
		});

	const sillyTavernContextSnapshot = {
		name1: userName,
		name2: charName,
		chatId,
		characterId,
		chat: messages.map((m, i) => formatChatMsg(m, i)),
		characters: context.character ? [cloneDeep(context.character)] : [],
		chatMetadata: {
			variables: cloneDeep(variables.chat),
		},
	};

	const sillyTavernProxy = createReadOnlyProxy({
		getContext: () => createReadOnlyProxy(sillyTavernContextSnapshot),
	});

	let vmContextRef: vm.Context | undefined;

	const define = (name: string, value: unknown): unknown => {
		const key = String(name ?? "").trim();
		if (key && !SANDBOX_FORBIDDEN_DEFINE_KEYS.has(key) && vmContextRef) {
			(vmContextRef as Record<string, unknown>)[key] = value;
		}
		return value;
	};

	const evalTemplate = async (nestedTemplate: string, extraGlobals?: Record<string, unknown>): Promise<string> => {
		const res = await evaluateEjs(String(nestedTemplate ?? ""), {
			...context,
			variables,
			injections: sharedInjections ?? localInjections,
			globals: {
				...(context.globals ?? {}),
				...(extraGlobals ?? {}),
			},
		});
		for (const s of res.accessedScopes) accessedScopes.add(s);
		for (const s of res.mutatedScopes) mutatedScopes.add(s);
		return res.output;
	};

	// Use a null-prototype sandbox object and omit host JS built-ins (Object, Array, Math, Promise, etc.)
	// so `vm.createContext` provides isolated VM-realm built-ins that cannot pollute or escape to host realm.
	const sandboxGlobals: Record<string, unknown> = Object.assign(Object.create(null) as Record<string, unknown>, {
		__escape: wrapForSandbox(escapeHtml),
		__raw: wrapForSandbox(rawOutput),
		getvar: wrapForSandbox(getvar),
		setvar: wrapForSandbox(setvar),
		incvar: wrapForSandbox(incvar),
		decvar: wrapForSandbox(decvar),
		delvar: wrapForSandbox(delvar),
		insvar: wrapForSandbox(insvar),
		patchVariables: wrapForSandbox(patchVariables),
		jsonPatch: wrapForSandbox(jsonPatch),
		parseJSON: wrapForSandbox(parseJSON),
		getLocalVar: wrapForSandbox(getLocalVar),
		setLocalVar: wrapForSandbox(setLocalVar),
		incLocalVar: wrapForSandbox(incLocalVar),
		decLocalVar: wrapForSandbox(decLocalVar),
		delLocalVar: wrapForSandbox(delLocalVar),
		insLocalVar: wrapForSandbox(insLocalVar),
		getGlobalVar: wrapForSandbox(getGlobalVar),
		setGlobalVar: wrapForSandbox(setGlobalVar),
		incGlobalVar: wrapForSandbox(incGlobalVar),
		decGlobalVar: wrapForSandbox(decGlobalVar),
		delGlobalVar: wrapForSandbox(delGlobalVar),
		insGlobalVar: wrapForSandbox(insGlobalVar),
		getMessageVar: wrapForSandbox(getMessageVar),
		setMessageVar: wrapForSandbox(setMessageVar),
		incMessageVar: wrapForSandbox(incMessageVar),
		decMessageVar: wrapForSandbox(decMessageVar),
		delMessageVar: wrapForSandbox(delMessageVar),
		insMessageVar: wrapForSandbox(insMessageVar),
		variables: wrapForSandbox(variablesProxy),
		getwi: wrapForSandbox(getwi),
		activewi: wrapForSandbox(activateWorldInfo),
		activateWorldInfo: wrapForSandbox(activateWorldInfo),
		getchar: wrapForSandbox(getchar),
		getChatMessage: wrapForSandbox(getChatMessage),
		getChatMessages: wrapForSandbox(getChatMessages),
		injectPrompt: wrapForSandbox(injectPrompt),
		getPromptsInjected: wrapForSandbox(getPromptsInjected),
		hasPromptsInjected: wrapForSandbox(hasPromptsInjected),
		define: wrapForSandbox(define),
		evalTemplate: wrapForSandbox(evalTemplate),
		matchKeys: wrapForSandbox(matchKeys),
		_: wrapForSandbox(lodashLite),
		user: userName,
		userName,
		char: charName,
		charName,
		assistantName: charName,
		chatId,
		characterId,
		lastUserMessage,
		lastUserMessageId,
		lastCharMessage,
		lastCharMessageId,
		lastMessageId,
		SillyTavern: sillyTavernProxy,
	});

	if (context.globals) {
		for (const [k, v] of Object.entries(context.globals)) {
			if (!SANDBOX_FORBIDDEN_DEFINE_KEYS.has(k)) {
				sandboxGlobals[k] = wrapForSandbox(v);
			}
		}
	}

	const vmContext = vm.createContext(sandboxGlobals, {
		codeGeneration: { strings: false, wasm: false },
	});
	vmContextRef = vmContext;

	return {
		vmContext,
		accessedScopes,
		mutatedScopes,
		localInjections,
	};
}

async function runInSandboxWithTimeout<T>(code: string, vmContext: vm.Context, timeoutMs: number): Promise<T> {
	const script = new vm.Script(code, { filename: "st-prompt-template.ejs" });
	const maybePromise = script.runInContext(vmContext, { timeout: timeoutMs }) as Promise<T> | T;

	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		return await Promise.race([
			Promise.resolve(maybePromise),
			new Promise<never>((_resolve, reject) => {
				timer = setTimeout(() => {
					reject(new Error(`EJS template execution timed out after ${timeoutMs}ms`));
				}, timeoutMs);
			}),
		]);
	} finally {
		if (timer !== undefined) clearTimeout(timer);
	}
}

/**
 * Evaluates an ST-Prompt-Template EJS string inside an isolated, timeout-protected `node:vm` sandbox.
 */
export async function evaluateEjs(template: string, context: EjsEvalContext = {}): Promise<EjsEvalResult> {
	const timeoutMs = context.timeoutMs ?? 2000;
	const { code, hasEjsTags } = compileEjsToCode(template);

	// Fast path: no EJS tags and no <#escape-ejs> wrappers
	if (!hasEjsTags && !ESCAPE_EJS_BLOCK_RE.test(template)) {
		ESCAPE_EJS_BLOCK_RE.lastIndex = 0;
		return {
			output: template.replace(/<%%/g, "<%").replace(/%%>/g, "%>"),
			injections: [],
			accessedScopes: [],
			mutatedScopes: [],
			hasEjsTags: false,
			usedDynamicFeatures: false,
		};
	}
	ESCAPE_EJS_BLOCK_RE.lastIndex = 0;

	const sandbox = createTemplateSandbox(context);
	const output = await runInSandboxWithTimeout<string>(code, sandbox.vmContext, timeoutMs);

	const accessedList = Array.from(sandbox.accessedScopes);
	const mutatedList = Array.from(sandbox.mutatedScopes);
	const readMutableScope = accessedList.some((scope) => MUTABLE_SCOPES.has(scope));
	const usedDynamicFeatures =
		hasEjsTags && (readMutableScope || mutatedList.length > 0 || sandbox.localInjections.length > 0);

	return {
		output: String(output ?? ""),
		injections: sandbox.localInjections,
		accessedScopes: accessedList,
		mutatedScopes: mutatedList,
		hasEjsTags,
		usedDynamicFeatures,
	};
}

/**
 * Evaluates a single JavaScript expression (e.g. from `@@if <expr>`) in the same
 * sandboxed template scope, returning both the boolean result and scope access telemetry.
 */
export async function evaluateTemplateExpression(
	expression: string,
	context: EjsEvalContext = {},
): Promise<{
	value: unknown;
	accessedScopes: VariableScope[];
	mutatedScopes: VariableScope[];
	usedDynamicFeatures: boolean;
}> {
	const timeoutMs = context.timeoutMs ?? 2000;
	const sandbox = createTemplateSandbox(context);
	const code = `(async () => (\n${expression}\n))()`;
	const value = await runInSandboxWithTimeout<unknown>(code, sandbox.vmContext, timeoutMs);

	const accessedScopes = Array.from(sandbox.accessedScopes);
	const mutatedScopes = Array.from(sandbox.mutatedScopes);
	const usedDynamicFeatures =
		accessedScopes.some((scope) => MUTABLE_SCOPES.has(scope)) ||
		mutatedScopes.length > 0 ||
		sandbox.localInjections.length > 0;

	return {
		value,
		accessedScopes,
		mutatedScopes,
		usedDynamicFeatures,
	};
}

/**
 * Merges all scopes in `ScopedVariables` into a single plain object (`global < character < preset < chat < message`).
 */
export function allVariables(variables?: ScopedVariables): VariableMap {
	if (!variables) return {};
	const merged: VariableMap = {};
	for (const scope of VARIABLE_SCOPE_ORDER) {
		merge(merged, variables[scope]);
	}
	return merged;
}

/**
 * Shared `EjsTemplate` facade matching ST-Prompt-Template conventions.
 */
export const EjsTemplate = Object.freeze({
	async evalTemplate(template: string, context: EjsEvalContext = {}): Promise<string> {
		const res = await evaluateEjs(template, context);
		return res.output;
	},
	prepareContext(context: EjsEvalContext = {}): EjsEvalContext {
		return {
			...context,
			variables: context.variables ?? createScopedVariables(),
			lorebooks: context.lorebooks ?? [],
			messages: context.messages ?? [],
			userName: context.userName ?? "User",
		};
	},
	allVariables,
	parseJSON,
	jsonPatch,
	containsEjsTags,
	evaluateEjs,
	evaluateExpression: evaluateTemplateExpression,
});
