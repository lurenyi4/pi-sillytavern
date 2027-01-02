import { AsyncLocalStorage } from "node:async_hooks";
import {
	assertValidVariableScope,
	type CharacterCard,
	type ChatMessage,
	createSafeRegExp,
	createScopedVariables,
	type Lorebook,
	type MessageRole,
	type Preset,
	type ScopedVariables,
	VARIABLE_SCOPE_ORDER,
	type VariableMap,
	type VariableScope,
} from "@pi-sillytavern/core";
import type { PromptTier } from "@pi-sillytavern/prompt-engine";
import {
	BUILT_IN_EXTENSION_NAMES,
	BUILT_IN_EXTENSION_SETTINGS,
	isBuiltInExtensionInstalled,
	resolveBuiltInExtensionType,
	TAVERN_HELPER_VERSION,
} from "../builtin-extensions.ts";
import {
	cloneDeep,
	lodashLite,
	merge,
	get as pathGet,
	has as pathHas,
	set as pathSet,
	unset as pathUnset,
} from "./lodash-lite.ts";
import {
	createExecutionBudget,
	createPreparedSafeScope,
	type ExecutionBudget,
	evaluateSafeExpression,
	evaluateSafeProgram,
	FORBIDDEN_IDENTIFIERS,
	tickExecutionBudget,
} from "./safe-interpreter.ts";
import {
	ARRAY_PROTOTYPE_FUNCTIONS,
	assertSafeArrayLength,
	assertSafeRegexInputLength,
	assertSafeStringLength,
	BUILTIN_GUARDED_PROTOTYPE_FUNCTIONS,
	boundedObjectEntries,
	boundedObjectKeys,
	guardBuiltinPrototypeCall,
	MAX_SANDBOX_ARRAY_LENGTH,
	MAX_SANDBOX_STRING_LENGTH,
	STRING_PROTOTYPE_FUNCTIONS,
	safeJsonParse,
	safeToNumber,
	safeToString,
	sanitizeSandboxError,
	tickActiveExecution,
	withCoercionBudget,
	withExecutionTick,
} from "./sandbox-bounds.ts";
import { timedRegexTest } from "./sandbox-regex-exec.ts";

/**
 * Host-side deep clone for trusted host-owned state (character cards with 250+ lorebook entries,
 * presets, and host variable bags). Uses native `structuredClone` to avoid hitting the 10k-node
 * untrusted EJS sandbox cap, falling back to `cloneDeep` if non-cloneable values exist.
 */
function hostCloneDeep<T>(value: T): T {
	try {
		return structuredClone(value);
	} catch {
		return cloneDeep(value);
	}
}

const BUILTIN_GUARDED_PROTOTYPE_SET: ReadonlySet<(...args: unknown[]) => unknown> = new Set(
	BUILTIN_GUARDED_PROTOTYPE_FUNCTIONS,
);

export interface JsonPatchOperation {
	op: "add" | "remove" | "replace" | "move" | "copy" | "test";
	path: string;
	value?: unknown;
	from?: string;
}

const FORBIDDEN_PATCH_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const MAX_JSON_POINTER_SEGMENTS = 256;

function parseJsonPointer(pointer: string): string[] {
	tickActiveExecution();
	if (pointer === "" || pointer === "/") return [];
	if (!pointer.startsWith("/")) {
		throw new Error(`Invalid JSON Pointer "${pointer}": must start with "/"`);
	}
	const rawParts = pointer.slice(1).split("/", MAX_JSON_POINTER_SEGMENTS + 1);
	if (rawParts.length > MAX_JSON_POINTER_SEGMENTS) {
		throw sanitizeSandboxError(
			new RangeError(`JSON Pointer exceeds maximum segment limit (${MAX_JSON_POINTER_SEGMENTS})`),
		);
	}
	const parts = rawParts.map((part) => part.replace(/~1/g, "/").replace(/~0/g, "~"));
	for (const seg of parts) {
		if (FORBIDDEN_PATCH_KEYS.has(seg)) {
			throw new Error(`Forbidden JSON Pointer segment: "${seg}"`);
		}
	}
	return parts;
}

const MAX_DEEP_EQUAL_DEPTH = 64;
const MAX_DEEP_EQUAL_NODES = MAX_SANDBOX_ARRAY_LENGTH;

interface DeepEqualState {
	nodes: number;
	seen: WeakMap<object, WeakSet<object>>;
}

function deepEqualInner(a: unknown, b: unknown, depth: number, state: DeepEqualState): boolean {
	tickActiveExecution();
	if (Object.is(a, b)) return true;
	if (typeof a !== typeof b || a === null || b === null || typeof a !== "object") return false;
	if (depth > MAX_DEEP_EQUAL_DEPTH) {
		throw sanitizeSandboxError(
			new RangeError(`jsonPatch.test exceeds maximum sandbox depth limit (${MAX_DEEP_EQUAL_DEPTH})`),
		);
	}
	state.nodes++;
	if (state.nodes > MAX_DEEP_EQUAL_NODES) {
		throw sanitizeSandboxError(
			new RangeError(`jsonPatch.test exceeds maximum sandbox object graph limit (${MAX_DEEP_EQUAL_NODES} nodes)`),
		);
	}
	const objA = a as object;
	const objB = b as object;
	let seenForA = state.seen.get(objA);
	if (seenForA?.has(objB)) return true;
	if (!seenForA) {
		seenForA = new WeakSet<object>();
		state.seen.set(objA, seenForA);
	}
	seenForA.add(objB);

	if (Array.isArray(a) !== Array.isArray(b)) return false;
	if (Array.isArray(a) && Array.isArray(b)) {
		assertSafeArrayLength(a.length, "jsonPatch.test");
		assertSafeArrayLength(b.length, "jsonPatch.test");
		if (a.length !== b.length) return false;
		for (let i = 0; i < a.length; i++) {
			if (!deepEqualInner(a[i], b[i], depth + 1, state)) return false;
		}
		return true;
	}
	const keysA = boundedObjectKeys(a, "jsonPatch.test");
	const keysB = boundedObjectKeys(b, "jsonPatch.test");
	if (keysA.length !== keysB.length) return false;
	for (const k of keysA) {
		if (!Object.hasOwn(b as object, k)) return false;
		if (!deepEqualInner((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k], depth + 1, state)) {
			return false;
		}
	}
	return true;
}

function deepEqual(a: unknown, b: unknown): boolean {
	return deepEqualInner(a, b, 0, { nodes: 0, seen: new WeakMap() });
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
	assertSafeArrayLength(operations.length, "jsonPatch");

	const applyAdd = (pointer: string, val: unknown): void => {
		const segments = parseJsonPointer(pointer);
		if (segments.length === 0) {
			doc = cloneDeep(val);
			return;
		}
		const { parent, key } = resolvePointerParent(doc, segments);
		if (Array.isArray(parent)) {
			assertSafeArrayLength(parent.length + 1, "jsonPatch");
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
		tickActiveExecution();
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
				throw new Error(
					`Unsupported JSON Patch operation: "${safeToString((op as { op?: unknown }).op, "jsonPatch")}"`,
				);
		}
	}

	return doc as T;
}

/**
 * Strips an optional Markdown code fence (``` or ```json) in strictly linear time.
 */
function stripJsonCodeFence(trimmed: string): string {
	if (!trimmed.startsWith("```") || !trimmed.endsWith("```") || trimmed.length < 7) {
		return trimmed;
	}
	const firstNewline = trimmed.indexOf("\n");
	if (firstNewline === -1) {
		return trimmed;
	}
	const headerEnd = firstNewline > 3 && trimmed[firstNewline - 1] === "\r" ? firstNewline - 1 : firstNewline;
	const header = trimmed.slice(3, headerEnd);
	let hIdx = 0;
	if (header.length >= 4 && header.slice(0, 4).toLowerCase() === "json") {
		hIdx = 4;
	}
	for (let i = hIdx; i < header.length; i++) {
		if (header[i] !== " " && header[i] !== "\t") {
			return trimmed;
		}
	}
	const closeFenceStart = trimmed.length - 3;
	if (closeFenceStart <= firstNewline || trimmed[closeFenceStart - 1] !== "\n") {
		return trimmed;
	}
	let bodyEnd = closeFenceStart - 1;
	if (bodyEnd > firstNewline + 1 && trimmed[bodyEnd - 1] === "\r") {
		bodyEnd--;
	}
	return trimmed.slice(firstNewline + 1, bodyEnd).trim();
}

/**
 * Safe JSON parser (strips optional fenced ```json blocks and returns `fallback` on invalid JSON).
 */
export function parseJSON<T = unknown>(input: unknown, fallback?: T): T | undefined {
	if (typeof input !== "string") {
		return input === undefined ? fallback : (input as T);
	}
	assertSafeStringLength(input.length, "parseJSON");
	const trimmed = input.trim();
	if (!trimmed) return fallback;
	const body = stripJsonCodeFence(trimmed);
	try {
		return safeJsonParse(body, undefined, "parseJSON") as T;
	} catch (err) {
		if (err instanceof SyntaxError) {
			return fallback;
		}
		throw err;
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
	preset?: Preset;
	lorebooks?: Lorebook[];
	userName?: string;
	/** Optional chat session identifier exposed as `chatId`. */
	chatId?: string;
	/** Optional chat message history exposed via `getChatMessage` / `getChatMessages` / `last*Message*`. */
	messages?: readonly ChatMessage[];
	/** Whether this evaluation is a dry-run / preview compilation (`isDryRun`). Default: false. */
	isDryRun?: boolean;
	/** Execution trigger type (`runType`, e.g. "normal", "generate", "render", "swipe", "regenerate", "continue", "quiet"). */
	runType?: string;
	/** True when evaluating UI display hooks (`[RENDER:*]`). Default: false. */
	isVisual?: boolean;
	/** Whether the current chat is a group chat (`isGroup`). Default: false. */
	isGroup?: boolean;
	/** Optional group chat identifier (`groupId`). */
	groupId?: string | null;
	/** Optional group member names (`groupMembers`). */
	groupMembers?: readonly string[];
	/** Extra read-only globals exposed into the template scope. */
	globals?: Record<string, unknown>;
	/** Shared injection sink across multiple template evaluations in a single compile pass. */
	injections?: TemplatePromptInjection[];
	/** When true, do not automatically include `character.characterBook` (use `lorebooks` exclusively). */
	skipEmbeddedCharacterBook?: boolean;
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

const ESCAPE_EJS_OPEN_TAG = "<#escape-ejs>";
const ESCAPE_EJS_CLOSE_TAG = "</#escape-ejs>";
const MUTABLE_SCOPES = new Set<VariableScope>(["chat", "message"]);

function toAsciiLowerCasePreservingLength(input: string): string {
	const lower = input.toLowerCase();
	if (lower.length === input.length) {
		return lower;
	}
	let out = "";
	for (let i = 0; i < input.length; i++) {
		const code = input.charCodeAt(i);
		out += code >= 65 && code <= 90 ? String.fromCharCode(code + 32) : input[i];
	}
	return out;
}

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
	const raw = safeToString(value, "EJS escaped output");
	let escapedLen = raw.length;
	for (let i = 0; i < raw.length; i++) {
		const code = raw.charCodeAt(i);
		if (code === 38) escapedLen += 4;
		else if (code === 60 || code === 62) escapedLen += 3;
		else if (code === 34) escapedLen += 5;
		else if (code === 39) escapedLen += 4;
		if (escapedLen > MAX_SANDBOX_STRING_LENGTH) {
			assertSafeStringLength(escapedLen, "EJS escaped output");
		}
	}
	if (escapedLen === raw.length) return raw;
	return raw
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;")
		.replace(/'/g, "&#39;");
}

function rawOutput(value: unknown): string {
	if (value === null || value === undefined) return "";
	return safeToString(value, "EJS raw output");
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
	const str = typeof template === "string" ? template : safeToString(template ?? "", "containsEjsTags");
	let ejsIdx = str.indexOf("<%", 0);
	if (ejsIdx === -1) return false;
	const lower = toAsciiLowerCasePreservingLength(str);
	let pos = 0;
	while (pos < str.length) {
		tickActiveExecution();
		const openIdx = lower.indexOf(ESCAPE_EJS_OPEN_TAG, pos);
		if (openIdx === -1) {
			return true;
		}
		const closeIdx = lower.indexOf(ESCAPE_EJS_CLOSE_TAG, openIdx + ESCAPE_EJS_OPEN_TAG.length);
		if (closeIdx === -1) {
			return true;
		}
		if (ejsIdx < openIdx) {
			return true;
		}
		pos = closeIdx + ESCAPE_EJS_CLOSE_TAG.length;
		if (ejsIdx < pos) {
			ejsIdx = str.indexOf("<%", pos);
			if (ejsIdx === -1) return false;
		}
	}
	return false;
}

/**
 * Finds the matching closing `%>` (or `-%>` / `_%>`) starting from `start`,
 * skipping over quoted strings and JS comments so `%>` inside strings doesn't terminate early.
 */
function findClosingTag(source: string, start: number): number {
	let i = start;
	let scanSteps = 0;
	let inSingle = false;
	let inDouble = false;
	let inTemplate = false;
	let inLineComment = false;
	let inBlockComment = false;

	while (i < source.length) {
		if ((++scanSteps & 255) === 0) {
			tickActiveExecution();
		}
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

const MAX_EJS_TOKENS = 50_000;

function tokenizeEjsSegment(segment: string): { tokens: EjsToken[]; hasTags: boolean } {
	const tokens: EjsToken[] = [];
	let hasTags = false;
	let cursor = 0;
	let iter = 0;

	while (cursor < segment.length) {
		if ((++iter & 63) === 0) {
			tickActiveExecution();
		}
		if (tokens.length >= MAX_EJS_TOKENS) {
			throw sanitizeSandboxError(
				new RangeError(`EJS template exceeds maximum sandbox limit (${MAX_EJS_TOKENS} tokens)`),
			);
		}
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
		if ((i & 63) === 0) {
			tickActiveExecution();
		}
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

const MAX_TEMPLATE_CACHE_SIZE = 512;

interface CompiledEjsTemplate {
	code: string;
	hasEjsTags: boolean;
	hasEscapeBlocks: boolean;
}

const COMPILED_EJS_CACHE = new Map<string, CompiledEjsTemplate>();

function compileEjsCached(template: string): CompiledEjsTemplate {
	const cached = COMPILED_EJS_CACHE.get(template);
	if (cached !== undefined) {
		COMPILED_EJS_CACHE.delete(template);
		COMPILED_EJS_CACHE.set(template, cached);
		return cached;
	}

	const chunks: string[] = ["const __out = [];"];
	let hasEjsTags = false;
	let hasEscapeBlocks = false;

	const emitTokens = (tokens: EjsToken[]) => {
		for (let i = 0; i < tokens.length; i++) {
			if ((i & 63) === 0) {
				tickActiveExecution();
			}
			const tok = tokens[i];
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
	const lower = toAsciiLowerCasePreservingLength(template);
	while (lastIdx < template.length) {
		tickActiveExecution();
		const openIdx = lower.indexOf(ESCAPE_EJS_OPEN_TAG, lastIdx);
		if (openIdx === -1) {
			break;
		}
		const contentStart = openIdx + ESCAPE_EJS_OPEN_TAG.length;
		const closeIdx = lower.indexOf(ESCAPE_EJS_CLOSE_TAG, contentStart);
		if (closeIdx === -1) {
			break;
		}
		hasEscapeBlocks = true;
		if (openIdx > lastIdx) {
			const { tokens, hasTags } = tokenizeEjsSegment(template.slice(lastIdx, openIdx));
			if (hasTags) hasEjsTags = true;
			emitTokens(tokens);
		}
		// Literal escaped block content
		const literal = template.slice(contentStart, closeIdx);
		if (literal.length > 0) {
			chunks.push(`__out.push(${JSON.stringify(literal)});`);
		}
		lastIdx = closeIdx + ESCAPE_EJS_CLOSE_TAG.length;
	}

	if (lastIdx < template.length) {
		const { tokens, hasTags } = tokenizeEjsSegment(template.slice(lastIdx));
		if (hasTags) hasEjsTags = true;
		emitTokens(tokens);
	}

	chunks.push('return __out.join("");');
	const result: CompiledEjsTemplate = {
		code: chunks.join("\n"),
		hasEjsTags,
		hasEscapeBlocks,
	};

	if (COMPILED_EJS_CACHE.size >= MAX_TEMPLATE_CACHE_SIZE) {
		const oldestKey = COMPILED_EJS_CACHE.keys().next().value;
		if (oldestKey !== undefined) {
			COMPILED_EJS_CACHE.delete(oldestKey);
		}
	}
	COMPILED_EJS_CACHE.set(template, result);
	return result;
}

/**
 * Compiles an EJS template string into an async JavaScript function body.
 * Preserves `<#escape-ejs>...</#escape-ejs>` regions as literal text without executing inner tags.
 */
export function compileEjsToCode(template: string): { code: string; hasEjsTags: boolean } {
	const compiled = compileEjsCached(template);
	return { code: compiled.code, hasEjsTags: compiled.hasEjsTags };
}

/**
 * Matches `text` against a key or list of keys (case-insensitive substring or `/regex/flags`).
 */
export function matchKeys(text: string, keys: string | readonly string[]): boolean {
	const haystack = typeof text === "string" ? text : safeToString(text ?? "", "matchKeys");
	const list = typeof keys === "string" ? [keys] : Array.isArray(keys) ? keys : [];
	assertSafeArrayLength(list.length, "matchKeys");
	let lowerHaystack: string | undefined;
	return withCoercionBudget(() => {
		for (const rawKey of list) {
			tickActiveExecution();
			const key = (typeof rawKey === "string" ? rawKey : safeToString(rawKey ?? "", "matchKeys")).trim();
			if (!key) continue;
			if (key.startsWith("/") && key.lastIndexOf("/") > 0) {
				const lastSlash = key.lastIndexOf("/");
				const pattern = key.slice(1, lastSlash);
				const rawFlags = key.slice(lastSlash + 1).replace(/<[^>]*>/g, "");
				const flags = Array.from(new Set(rawFlags.replace(/[^gimsuyd]/g, ""))).join("");
				assertSafeRegexInputLength(haystack.length, "matchKeys");
				let rx: RegExp | null = null;
				try {
					rx = createSafeRegExp(pattern, flags);
				} catch {
					// Invalid or unsafe regex falls back to literal check
				}
				if (rx && timedRegexTest(rx, haystack)) {
					return true;
				}
			}
			if (lowerHaystack === undefined) {
				lowerHaystack = haystack.toLowerCase();
			}
			if (lowerHaystack.includes(key.toLowerCase())) {
				return true;
			}
		}
		return false;
	});
}

const SANDBOX_FORBIDDEN_DEFINE_KEYS = new Set([
	...FORBIDDEN_PATCH_KEYS,
	...FORBIDDEN_IDENTIFIERS,
	"Object",
	"Array",
	"Promise",
]);

export interface ExpressionEvalResult {
	value: unknown;
	accessedScopes: VariableScope[];
	mutatedScopes: VariableScope[];
	usedDynamicFeatures: boolean;
}

/**
 * Reusable EJS sandbox environment constructed once per compilation pass or chat view render.
 * Shares helper closures, variable proxies, lorebook lookups, and read-only snapshots across
 * evaluations while keeping per-evaluation telemetry, `define()` bindings, and overlay globals isolated.
 */
export interface PreparedEjsSandbox {
	evaluateEjs(template: string, extraGlobals?: Record<string, unknown>): Promise<EjsEvalResult>;
	evaluateExpression(expression: string, extraGlobals?: Record<string, unknown>): Promise<ExpressionEvalResult>;
}

interface ActiveEvalFrame {
	sandboxToken: symbol;
	accessedScopes: Set<VariableScope>;
	mutatedScopes: Set<VariableScope>;
	localInjections: TemplatePromptInjection[];
	callOverlay: Record<string, unknown>;
	budget: ExecutionBudget;
}

const activeEvalFrameStorage = new AsyncLocalStorage<ActiveEvalFrame>();

/**
 * Builds a reusable prepared EJS execution environment once for a pass over multiple
 * lorebook entries, prompt blocks, or chat messages.
 */
export function createPreparedEjsSandbox(context: EjsEvalContext = {}): PreparedEjsSandbox {
	const variables = context.variables ?? createScopedVariables();
	const sharedInjections = context.injections;
	const timeoutMs = context.timeoutMs ?? 2000;
	let autoInjectCounter = 0;

	const sandboxToken = Symbol("PreparedEjsSandbox");
	const getActiveFrame = (): ActiveEvalFrame | undefined => {
		const store = activeEvalFrameStorage.getStore();
		return store?.sandboxToken === sandboxToken ? store : undefined;
	};

	const allBooks: Lorebook[] = [];
	const seenBookIds = new Set<string>();
	const seenBookRefs = new Set<Lorebook>();
	const addBook = (book: Lorebook | undefined): void => {
		if (!book) return;
		if (book.enabled === false) return;
		if (seenBookRefs.has(book)) return;
		if (book.id && seenBookIds.has(book.id)) return;
		seenBookRefs.add(book);
		if (book.id) seenBookIds.add(book.id);
		allBooks.push(book);
	};
	if (context.lorebooks) {
		for (const book of context.lorebooks) {
			addBook(book);
		}
	}
	if (!context.skipEmbeddedCharacterBook && context.character?.characterBook) {
		addBook(context.character.characterBook);
	}

	const isStaticScope = (scope: VariableScope): boolean => !MUTABLE_SCOPES.has(scope);
	const scopedProxyCache = new Map<VariableScope, WeakMap<object, object>>();
	const proxyToMeta = new WeakMap<object, { scope: VariableScope; depth: number }>();

	const wrapScopedValue = (scope: VariableScope, value: unknown): unknown => {
		if (value === null || typeof value !== "object") {
			return value;
		}
		// Never hand out live references to static scopes (global/character/preset):
		// deep-clone so nested mutations cannot silently corrupt static scopes without
		// recording mutatedScopes / usedDynamicFeatures.
		if (isStaticScope(scope)) {
			return hostCloneDeep(value);
		}
		const existingMeta = proxyToMeta.get(value);
		if (existingMeta && (existingMeta.scope === scope || existingMeta.depth >= 2)) {
			return value;
		}
		let cacheForScope = scopedProxyCache.get(scope);
		if (!cacheForScope) {
			cacheForScope = new WeakMap<object, object>();
			scopedProxyCache.set(scope, cacheForScope);
		}
		const cached = cacheForScope.get(value);
		if (cached) {
			return cached;
		}
		// For mutable scopes (chat/message), wrap nested objects/arrays in a recursive
		// tracking Proxy so nested mutations (e.g. `variables.stats.hp = 50`) are always
		// recorded in `mutatedScopes` and `usedDynamicFeatures`.
		const proxy = new Proxy(value as Record<PropertyKey, unknown>, {
			get(target, prop, receiver) {
				const isInternalSlotBuiltin =
					target instanceof Map ||
					target instanceof Set ||
					target instanceof URLSearchParams ||
					target instanceof RegExp ||
					target instanceof Date;
				const inner = Reflect.get(target, prop, isInternalSlotBuiltin ? target : receiver);
				if (typeof inner === "function") {
					if (
						ARRAY_PROTOTYPE_FUNCTIONS.has(inner as (...args: unknown[]) => unknown) ||
						STRING_PROTOTYPE_FUNCTIONS.has(inner as (...args: unknown[]) => unknown) ||
						inner === Object.prototype.hasOwnProperty
					) {
						return inner;
					}
					if (BUILTIN_GUARDED_PROTOTYPE_SET.has(inner as (...args: unknown[]) => unknown)) {
						return (...args: unknown[]) => {
							const activeBudget = getActiveFrame()?.budget;
							const onTick = activeBudget ? () => tickExecutionBudget(activeBudget, true) : undefined;
							const getRemainingMs = activeBudget ? () => activeBudget.deadlineMs - Date.now() : undefined;
							const guarded = withExecutionTick(
								onTick,
								() => guardBuiltinPrototypeCall(inner, target, args, onTick),
								getRemainingMs,
							);
							if (guarded.handled) {
								if (
									(target instanceof URLSearchParams &&
										typeof prop === "string" &&
										(prop === "append" || prop === "set" || prop === "delete" || prop === "sort")) ||
									(target instanceof Date && typeof prop === "string" && prop.startsWith("set"))
								) {
									getActiveFrame()?.mutatedScopes.add(scope);
								}
								return guarded.result;
							}
							return (inner as (...a: unknown[]) => unknown).apply(target, args);
						};
					}
					if (
						(target instanceof Map || target instanceof Set) &&
						typeof prop === "string" &&
						(prop === "set" || prop === "add" || prop === "delete" || prop === "clear")
					) {
						return (...args: unknown[]) => {
							getActiveFrame()?.mutatedScopes.add(scope);
							return (inner as (...a: unknown[]) => unknown).apply(target, args);
						};
					}
					return inner.bind(target);
				}
				return wrapScopedValue(scope, inner);
			},
			set(target, prop, nextVal, receiver) {
				getActiveFrame()?.mutatedScopes.add(scope);
				return Reflect.set(target, prop, nextVal, receiver);
			},
			deleteProperty(target, prop) {
				getActiveFrame()?.mutatedScopes.add(scope);
				return Reflect.deleteProperty(target, prop);
			},
			defineProperty(target, prop, descriptor) {
				getActiveFrame()?.mutatedScopes.add(scope);
				return Reflect.defineProperty(target, prop, descriptor);
			},
		});
		cacheForScope.set(value, proxy);
		proxyToMeta.set(proxy, { scope, depth: (existingMeta?.depth ?? 0) + 1 });
		return proxy;
	};

	const getvar = (path: string, options?: GetVarOptions): unknown => {
		const frame = getActiveFrame();
		const rawScope = options?.scope;
		if (rawScope !== undefined) {
			const explicitScope = assertValidVariableScope(rawScope);
			frame?.accessedScopes.add(explicitScope);
			const val = pathGet(variables[explicitScope], path);
			return val === undefined ? options?.defaults : wrapScopedValue(explicitScope, val);
		}
		for (let i = VARIABLE_SCOPE_ORDER.length - 1; i >= 0; i--) {
			const scope = VARIABLE_SCOPE_ORDER[i];
			if (pathHas(variables[scope], path)) {
				frame?.accessedScopes.add(scope);
				const val = pathGet(variables[scope], path);
				return val === undefined ? options?.defaults : wrapScopedValue(scope, val);
			}
		}
		// Reading an unset dynamic variable without explicit scope still depends on mutable chat state
		frame?.accessedScopes.add("chat");
		return options?.defaults;
	};

	const setvar = (path: string, value: unknown, options?: SetVarOptions): unknown => {
		const scope = assertValidVariableScope(options?.scope ?? "chat");
		getActiveFrame()?.mutatedScopes.add(scope);
		pathSet(variables[scope], path, value);
		return value;
	};

	const incvar = (path: string, amount = 1, options?: SetVarOptions): number => {
		const scope = assertValidVariableScope(options?.scope ?? "chat");
		const frame = getActiveFrame();
		frame?.accessedScopes.add(scope);
		frame?.mutatedScopes.add(scope);
		const cur = safeToNumber(pathGet(variables[scope], path) ?? 0, "incvar");
		const delta = safeToNumber(amount, "incvar");
		const next = (Number.isFinite(cur) ? cur : 0) + (Number.isFinite(delta) ? delta : 1);
		pathSet(variables[scope], path, next);
		return next;
	};

	const decvar = (path: string, amount = 1, options?: SetVarOptions): number => {
		return incvar(path, -safeToNumber(amount, "decvar"), options);
	};

	const delvar = (path: string, options?: SetVarOptions): boolean => {
		const scope = assertValidVariableScope(options?.scope ?? "chat");
		getActiveFrame()?.mutatedScopes.add(scope);
		return pathUnset(variables[scope], path);
	};

	const insvar = (path: string, value: unknown, options?: SetVarOptions): unknown => {
		const scope = assertValidVariableScope(options?.scope ?? "chat");
		const frame = getActiveFrame();
		frame?.accessedScopes.add(scope);
		if (pathHas(variables[scope], path)) {
			return wrapScopedValue(scope, pathGet(variables[scope], path));
		}
		frame?.mutatedScopes.add(scope);
		pathSet(variables[scope], path, value);
		return wrapScopedValue(scope, value);
	};

	const patchVariables = (operations: readonly JsonPatchOperation[], options?: SetVarOptions): VariableMap => {
		const scope = assertValidVariableScope(options?.scope ?? "chat");
		const frame = getActiveFrame();
		frame?.accessedScopes.add(scope);
		frame?.mutatedScopes.add(scope);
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
				const frame = getActiveFrame();
				for (let i = VARIABLE_SCOPE_ORDER.length - 1; i >= 0; i--) {
					const scope = VARIABLE_SCOPE_ORDER[i];
					if (Object.hasOwn(variables[scope], prop)) {
						frame?.accessedScopes.add(scope);
						return wrapScopedValue(scope, variables[scope][prop]);
					}
				}
				frame?.accessedScopes.add("chat");
				return undefined;
			},
			set(_target, prop, value) {
				if (typeof prop === "symbol" || FORBIDDEN_PATCH_KEYS.has(prop)) return false;
				getActiveFrame()?.mutatedScopes.add("chat");
				variables.chat[prop] = value;
				return true;
			},
			deleteProperty(_target, prop) {
				if (typeof prop === "symbol" || FORBIDDEN_PATCH_KEYS.has(prop)) return false;
				getActiveFrame()?.mutatedScopes.add("chat");
				return delete variables.chat[prop];
			},
			has(_target, prop) {
				if (typeof prop === "symbol") return false;
				const frame = getActiveFrame();
				for (let i = VARIABLE_SCOPE_ORDER.length - 1; i >= 0; i--) {
					const scope = VARIABLE_SCOPE_ORDER[i];
					if (Object.hasOwn(variables[scope], prop)) {
						frame?.accessedScopes.add(scope);
						return true;
					}
				}
				return false;
			},
			ownKeys() {
				const frame = getActiveFrame();
				const keys = new Set<string>();
				for (const scope of VARIABLE_SCOPE_ORDER) {
					frame?.accessedScopes.add(scope);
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
							value: wrapScopedValue(scope, variables[scope][prop]),
						};
					}
				}
				return undefined;
			},
		},
	);

	const getwi = (lorebookName: string, entryNameOrUid: string): string => {
		const targetBook = safeToString(lorebookName ?? "", "getwi")
			.trim()
			.toLowerCase();
		const targetEntry = safeToString(entryNameOrUid ?? "", "getwi").trim();

		for (const book of allBooks) {
			if (
				targetBook &&
				targetBook !== "*" &&
				book.name.trim().toLowerCase() !== targetBook &&
				book.id.trim().toLowerCase() !== targetBook
			) {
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
		if (!field) return freezeReadOnlyDeep(hostCloneDeep(char));
		const alias = CHARACTER_FIELD_ALIASES[field];
		if (alias && Object.hasOwn(char, alias)) {
			return freezeReadOnlyDeep(hostCloneDeep(char[alias]));
		}
		return freezeReadOnlyDeep(hostCloneDeep(pathGet(char, field)));
	};

	const injectPrompt = (content: string, options?: InjectPromptOptions): TemplatePromptInjection => {
		autoInjectCounter++;
		const injection: TemplatePromptInjection = {
			id: options?.id !== undefined ? safeToString(options.id, "injectPrompt") : `ejs-inject-${autoInjectCounter}`,
			role: options?.role ?? "system",
			content: safeToString(content ?? "", "injectPrompt"),
			position: options?.position ?? "in_chat",
			depth: options?.depth ?? 0,
			order: options?.order ?? 100,
			tier: options?.tier ?? 2,
		};
		getActiveFrame()?.localInjections.push(injection);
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
		return [...(sharedInjections ?? getActiveFrame()?.localInjections ?? [])];
	};

	const hasPromptsInjected = (id?: string): boolean => {
		const list = sharedInjections ?? getActiveFrame()?.localInjections ?? [];
		if (id === undefined) return list.length > 0;
		return list.some((item) => item.id === id);
	};

	const activateWorldInfo = (lorebookName: string, entryNameOrUid: string, options?: InjectPromptOptions): string => {
		const content = getwi(lorebookName, entryNameOrUid);
		if (content) {
			injectPrompt(content, {
				id:
					options?.id ??
					`wi-${safeToString(lorebookName ?? "", "activateWorldInfo")}-${safeToString(entryNameOrUid ?? "", "activateWorldInfo")}`,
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
		variables: hostCloneDeep(msg.variables ?? {}),
	});

	const formatOriginalTurn = (msg: ChatMessage, index: number) => {
		const activeSwipe =
			msg.swipes.length > 0 && msg.swipeId >= 0 && msg.swipeId < msg.swipes.length
				? hostCloneDeep(msg.swipes[msg.swipeId])
				: undefined;
		return {
			index,
			turnNumber: index + 1,
			messageId: msg.id,
			role: msg.role,
			...(msg.name ? { name: msg.name } : {}),
			content: activeSwipe ? activeSwipe.content : msg.content,
			timestamp: msg.createdAt,
			swipeId: msg.swipeId,
			swipeCount: msg.swipes.length,
			...(activeSwipe ? { activeSwipe } : {}),
			...(msg.isHidden ? { isHidden: true } : {}),
		};
	};

	const getOriginalTurn = (index: number) => {
		if (!Number.isInteger(index) || messages.length === 0) return null;
		const resolved = index < 0 ? messages.length + index : index;
		if (resolved < 0 || resolved >= messages.length) return null;
		return formatOriginalTurn(messages[resolved], resolved);
	};

	const lookupOriginalTurns = (query?: { from?: number; to?: number; q?: string }) => {
		if (messages.length === 0) return [];
		const start =
			query?.from !== undefined && Number.isInteger(query.from)
				? Math.max(0, query.from < 0 ? messages.length + query.from : query.from)
				: 0;
		const end =
			query?.to !== undefined && Number.isInteger(query.to)
				? Math.min(messages.length - 1, query.to < 0 ? messages.length + query.to : query.to)
				: messages.length - 1;
		if (start > end) return [];
		const needle = query?.q?.trim().toLowerCase() ?? "";
		const out = [];
		for (let i = start; i <= end; i++) {
			const record = formatOriginalTurn(messages[i], i);
			if (needle && !record.content.toLowerCase().includes(needle)) continue;
			out.push(record);
		}
		return out;
	};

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
	const lastMessage = messages.length > 0 ? messages[messages.length - 1].content : "";

	const userName = context.userName ?? "User";
	const charName = context.character?.name ?? "";
	const chatId = context.chatId ?? "";
	const characterId = context.character?.id ?? "";
	const isDryRun = Boolean(context.isDryRun);
	const isVisual = Boolean(context.isVisual);
	const runType = context.runType ?? (isVisual ? "render" : "normal");
	const isGroup = Boolean(context.isGroup);
	const groupId = context.groupId ?? null;
	const groupMembers = Object.freeze([...(context.groupMembers ?? [])]);

	const readOnlyObjects = new WeakSet<object>();
	const freezeReadOnlyDeep = <T>(value: T): T => {
		if (value === null || (typeof value !== "object" && typeof value !== "function")) return value;
		const obj = value as object;
		if (readOnlyObjects.has(obj)) return value;
		readOnlyObjects.add(obj);
		if (Array.isArray(value)) {
			for (const item of value) freezeReadOnlyDeep(item);
		} else if (typeof value === "object") {
			for (const val of Object.values(value as Record<string, unknown>)) {
				freezeReadOnlyDeep(val);
			}
		}
		Object.freeze(obj);
		return value;
	};

	// Lazily build immutable SillyTavern.getContext() snapshot only when actually accessed by a template.
	// Static portions (chat, characters) are frozen once; chatMetadata.variables is cloned & frozen fresh
	// on every call so nested mutations (e.g. `_.set`, `variables.stats.hp = ...`) are always reflected.
	let cachedFormattedChat: readonly ReturnType<typeof formatChatMsg>[] | null = null;
	let cachedCharacters: readonly CharacterCard[] | null = null;

	const getFormattedChat = (): readonly ReturnType<typeof formatChatMsg>[] => {
		if (cachedFormattedChat === null) {
			cachedFormattedChat = freezeReadOnlyDeep(messages.map((m, i) => formatChatMsg(m, i)));
		}
		return cachedFormattedChat;
	};

	const getPreset = (field?: string): unknown => {
		const preset = context.preset;
		if (!preset) return undefined;
		if (!field) return freezeReadOnlyDeep(hostCloneDeep(preset));
		return freezeReadOnlyDeep(hostCloneDeep(pathGet(preset, field)));
	};

	const allVariablesFn = (): VariableMap => {
		const frame = getActiveFrame();
		for (const scope of VARIABLE_SCOPE_ORDER) {
			frame?.accessedScopes.add(scope);
		}
		return allVariables(variables);
	};

	const evalTemplateFn = (nestedTemplate: string, extraGlobals?: Record<string, unknown>): Promise<string> => {
		const promise = (async (): Promise<string> => {
			const parentFrame = getActiveFrame();
			if (parentFrame) {
				parentFrame.budget.callDepth++;
				if (parentFrame.budget.callDepth > parentFrame.budget.maxCallDepth) {
					parentFrame.budget.callDepth--;
					throw new RangeError(`Maximum call stack size exceeded (${parentFrame.budget.maxCallDepth})`);
				}
			}
			try {
				const mergedGlobals: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
				if (parentFrame) {
					for (const [k, v] of boundedObjectEntries(parentFrame.callOverlay, "evalTemplate")) {
						mergedGlobals[k] = v;
					}
				}
				if (extraGlobals && typeof extraGlobals === "object") {
					for (const [k, v] of boundedObjectEntries(extraGlobals, "evalTemplate")) {
						if (!SANDBOX_FORBIDDEN_DEFINE_KEYS.has(k)) {
							mergedGlobals[k] = v;
						}
					}
				}
				const res = await runEjs(
					safeToString(nestedTemplate ?? "", "evalTemplate"),
					mergedGlobals,
					parentFrame?.budget,
				);
				if (parentFrame) {
					for (const s of res.accessedScopes) parentFrame.accessedScopes.add(s);
					for (const s of res.mutatedScopes) parentFrame.mutatedScopes.add(s);
					for (const inj of res.injections) {
						const existingIdx = parentFrame.localInjections.findIndex((item) => item.id === inj.id);
						if (existingIdx >= 0) {
							parentFrame.localInjections[existingIdx] = inj;
						} else {
							parentFrame.localInjections.push(inj);
						}
					}
				}
				return res.output;
			} finally {
				if (parentFrame) {
					parentFrame.budget.callDepth--;
				}
			}
		})();
		promise.catch(() => {});
		return promise;
	};

	const sandboxEjsTemplate = freezeReadOnlyDeep({
		evalTemplate: evalTemplateFn,
		allVariables: allVariablesFn,
		parseJSON,
		jsonPatch,
		containsEjsTags,
	});

	const frozenExtensionNames = freezeReadOnlyDeep([...BUILT_IN_EXTENSION_NAMES]);
	const frozenExtensionSettings = freezeReadOnlyDeep(hostCloneDeep(BUILT_IN_EXTENSION_SETTINGS));

	const sillyTavernObject = freezeReadOnlyDeep({
		getContext: () => {
			getActiveFrame()?.accessedScopes.add("chat");
			const chatArr = getFormattedChat();
			if (cachedCharacters === null) {
				cachedCharacters = freezeReadOnlyDeep(context.character ? [hostCloneDeep(context.character)] : []);
			}
			const chatVarsClone = freezeReadOnlyDeep(hostCloneDeep(variables.chat));
			const chatMetadata = freezeReadOnlyDeep({ variables: chatVarsClone });
			return freezeReadOnlyDeep({
				name1: userName,
				name2: charName,
				chatId,
				characterId,
				chat: chatArr,
				characters: cachedCharacters,
				chatMetadata,
				extensionNames: frozenExtensionNames,
				extensionSettings: frozenExtensionSettings,
			});
		},
	});

	const sandboxGlobals: Record<string, unknown> = Object.assign(Object.create(null) as Record<string, unknown>, {
		__escape: escapeHtml,
		__raw: rawOutput,
		getvar,
		setvar,
		incvar,
		decvar,
		delvar,
		insvar,
		patchVariables,
		jsonPatch,
		parseJSON,
		getLocalVar,
		setLocalVar,
		incLocalVar,
		decLocalVar,
		delLocalVar,
		insLocalVar,
		getGlobalVar,
		setGlobalVar,
		incGlobalVar,
		decGlobalVar,
		delGlobalVar,
		insGlobalVar,
		getMessageVar,
		setMessageVar,
		incMessageVar,
		decMessageVar,
		delMessageVar,
		insMessageVar,
		variables: variablesProxy,
		allVariables: allVariablesFn,
		getwi,
		activewi: activateWorldInfo,
		activateWorldInfo,
		getchar,
		getPreset,
		getChatMessage,
		getChatMessages,
		getOriginalTurn,
		lookupOriginalTurns,
		injectPrompt,
		getPromptsInjected,
		hasPromptsInjected,
		define: (name: string, value: unknown): unknown => {
			const key = safeToString(name ?? "", "define").trim();
			const frame = getActiveFrame();
			if (frame && key && !SANDBOX_FORBIDDEN_DEFINE_KEYS.has(key)) {
				frame.callOverlay[key] = value;
			}
			return value;
		},
		evalTemplate: evalTemplateFn,
		EjsTemplate: sandboxEjsTemplate,
		matchKeys,
		_: lodashLite,
		user: userName,
		userName,
		char: charName,
		charName,
		assistantName: charName,
		chatId,
		characterId,
		isDryRun,
		runType,
		isVisual,
		isGroup,
		groupId,
		groupMembers,
		chat: getFormattedChat(),
		lastMessage,
		lastUserMessage,
		lastUserMessageId,
		lastCharMessage,
		lastCharMessageId,
		lastMessageId,
		SillyTavern: sillyTavernObject,
		isInstalledExtension: (name: unknown): boolean => isBuiltInExtensionInstalled(name),
		getExtensionType: (name: unknown) => resolveBuiltInExtensionType(name),
		getTavernHelperVersion: (): string => TAVERN_HELPER_VERSION,
	});

	if (context.globals) {
		for (const [k, v] of Object.entries(context.globals)) {
			if (!SANDBOX_FORBIDDEN_DEFINE_KEYS.has(k)) {
				sandboxGlobals[k] = v;
			}
		}
	}

	const baseScope = createPreparedSafeScope(sandboxGlobals);

	const buildCallOverlay = (extraGlobals?: Record<string, unknown>): Record<string, unknown> => {
		const overlay = Object.create(null) as Record<string, unknown>;
		if (extraGlobals && typeof extraGlobals === "object") {
			for (const [k, v] of boundedObjectEntries(extraGlobals, "evalTemplate")) {
				if (!SANDBOX_FORBIDDEN_DEFINE_KEYS.has(k)) {
					overlay[k] = v;
				}
			}
		}
		return overlay;
	};

	const createEvalFrame = (budget: ExecutionBudget, extraGlobals?: Record<string, unknown>): ActiveEvalFrame => ({
		sandboxToken,
		accessedScopes: new Set<VariableScope>(),
		mutatedScopes: new Set<VariableScope>(),
		localInjections: [],
		callOverlay: buildCallOverlay(extraGlobals),
		budget,
	});

	const runEjs = async (
		template: string,
		extraGlobals?: Record<string, unknown>,
		inheritedBudget?: ExecutionBudget,
	): Promise<EjsEvalResult> => {
		// Fast path: plain text with no EJS tags and no <#escape-ejs> wrappers
		if (!template.includes("<%") && !template.includes("<#escape-ejs")) {
			return {
				output: template.includes("%%>") ? template.replace(/%%>/g, "%>") : template,
				injections: [],
				accessedScopes: [],
				mutatedScopes: [],
				hasEjsTags: false,
				usedDynamicFeatures: false,
			};
		}

		const budget = inheritedBudget ?? createExecutionBudget({ timeoutMs });
		const { code, hasEjsTags, hasEscapeBlocks } = withExecutionTick(
			() => tickExecutionBudget(budget, true),
			() => compileEjsCached(template),
			() => budget.deadlineMs - Date.now(),
		);

		if (!hasEjsTags && !hasEscapeBlocks) {
			return {
				output: template.replace(/<%%/g, "<%").replace(/%%>/g, "%>"),
				injections: [],
				accessedScopes: [],
				mutatedScopes: [],
				hasEjsTags: false,
				usedDynamicFeatures: false,
			};
		}

		const frame = createEvalFrame(budget, extraGlobals);

		const output = await activeEvalFrameStorage.run(frame, () =>
			evaluateSafeProgram<string>(code, baseScope, {
				timeoutMs,
				budget,
				readOnlyObjects,
				callOverlay: frame.callOverlay,
			}),
		);

		const accessedList = Array.from(frame.accessedScopes);
		const mutatedList = Array.from(frame.mutatedScopes);
		const readMutableScope = accessedList.some((scope) => MUTABLE_SCOPES.has(scope));
		const usedDynamicFeatures =
			hasEjsTags && (readMutableScope || mutatedList.length > 0 || frame.localInjections.length > 0);

		return {
			output: safeToString(output ?? "", "EJS output"),
			injections: frame.localInjections,
			accessedScopes: accessedList,
			mutatedScopes: mutatedList,
			hasEjsTags,
			usedDynamicFeatures,
		};
	};

	const runExpression = async (
		expression: string,
		extraGlobals?: Record<string, unknown>,
	): Promise<ExpressionEvalResult> => {
		const budget = createExecutionBudget({ timeoutMs });
		const frame = createEvalFrame(budget, extraGlobals);

		const value = await activeEvalFrameStorage.run(frame, () =>
			evaluateSafeExpression<unknown>(expression, baseScope, {
				timeoutMs,
				budget,
				readOnlyObjects,
				callOverlay: frame.callOverlay,
			}),
		);

		const accessedScopes = Array.from(frame.accessedScopes);
		const mutatedScopes = Array.from(frame.mutatedScopes);
		const usedDynamicFeatures =
			accessedScopes.some((scope) => MUTABLE_SCOPES.has(scope)) ||
			mutatedScopes.length > 0 ||
			frame.localInjections.length > 0;

		return {
			value,
			accessedScopes,
			mutatedScopes,
			usedDynamicFeatures,
		};
	};

	return {
		evaluateEjs: runEjs,
		evaluateExpression: runExpression,
	};
}

/**
 * Evaluates an ST-Prompt-Template EJS string inside the pure-TypeScript isolated AST interpreter
 * with zero `node:vm` / host-realm reachability and strict step/timeout/call-depth limits.
 */
export async function evaluateEjs(template: string, context: EjsEvalContext = {}): Promise<EjsEvalResult> {
	// Fast path: skip sandbox construction entirely for plain text without EJS tags or escape blocks
	if (!template.includes("<%") && !template.includes("<#escape-ejs")) {
		return {
			output: template.includes("%%>") ? template.replace(/%%>/g, "%>") : template,
			injections: [],
			accessedScopes: [],
			mutatedScopes: [],
			hasEjsTags: false,
			usedDynamicFeatures: false,
		};
	}

	const compileBudget = createExecutionBudget({ timeoutMs: context.timeoutMs ?? 2000 });
	const { hasEjsTags, hasEscapeBlocks } = withExecutionTick(
		() => tickExecutionBudget(compileBudget, true),
		() => compileEjsCached(template),
		() => compileBudget.deadlineMs - Date.now(),
	);
	if (!hasEjsTags && !hasEscapeBlocks) {
		return {
			output: template.replace(/<%%/g, "<%").replace(/%%>/g, "%>"),
			injections: [],
			accessedScopes: [],
			mutatedScopes: [],
			hasEjsTags: false,
			usedDynamicFeatures: false,
		};
	}

	const sandbox = createPreparedEjsSandbox(context);
	return sandbox.evaluateEjs(template);
}

/**
 * Evaluates a single JavaScript expression (e.g. from `@@if <expr>`) in the same
 * isolated interpreter scope, returning both the result and scope access telemetry.
 */
export async function evaluateTemplateExpression(
	expression: string,
	context: EjsEvalContext = {},
): Promise<ExpressionEvalResult> {
	const sandbox = createPreparedEjsSandbox(context);
	return sandbox.evaluateExpression(expression);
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
