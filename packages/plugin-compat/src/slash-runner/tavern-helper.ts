import {
	assertValidVariableScope,
	type CharacterCard,
	type ChatMessage,
	type CoreEventName,
	createSafeRegExp,
	findLorebookByRef,
	getCharacterWorldbookBindings,
	type LorebookEntry,
	MAX_REGEX_INPUT_LENGTH,
	type MessageRole,
	type OriginalTurnRecord,
	type Preset,
	type RegexPlacement,
	type RegexScript,
	replaceSafeRegExpWithTimeout,
	type ScopedVariables,
	type VariableMap,
	type VariableScope,
} from "@pi-sillytavern/core";
import { applyRegexScripts, type CbsContext, evaluateCbs, slugifyWithHashFallback } from "@pi-sillytavern/risu-compat";
import { resolveBuiltInExtensionType, TAVERN_HELPER_VERSION } from "../builtin-extensions.ts";
import { evaluateEjs } from "../prompt-template/ejs-engine.ts";
import {
	isPlainObject,
	merge,
	type PathInput,
	parsePath,
	get as pathGet,
	set as pathSet,
	cloneDeep as sandboxCloneDeep,
	unset,
} from "../prompt-template/lodash-lite.ts";
import { expandVariableMacros, formatVariableMacroValue } from "../prompt-template/variable-macros.ts";
import {
	type AudioChannel,
	type AudioSettings,
	type AudioTrack,
	type ExtensionType,
	type GenerateConfig,
	type GenerateRawConfig,
	NotSupportedError,
	type ScriptButton,
	type SlashRunnerPromptInjection,
	type TavernRuntimeHost,
	type WorkerHandle,
} from "./runtime.ts";

/**
 * Host-side deep clone for TavernHelper state (large character cards, lorebooks with 250+ entries,
 * chat histories, and variables). Uses native `structuredClone` to avoid hitting the 10k-node
 * untrusted EJS sandbox cap, falling back to `sandboxCloneDeep` if non-cloneable values exist.
 */
function cloneDeep<T>(value: T): T {
	try {
		return structuredClone(value);
	} catch {
		return sandboxCloneDeep(value);
	}
}

/**
 * Standard JS-Slash-Runner / SillyTavern event constants.
 */
export const tavern_events = Object.freeze({
	MESSAGE_RECEIVED: "message_received",
	MESSAGE_SENT: "message_sent",
	MESSAGE_EDITED: "message_edited",
	MESSAGE_DELETED: "message_deleted",
	MESSAGE_SWIPED: "message_swiped",
	MESSAGE_UPDATED: "message_updated",
	CHAT_CHANGED: "chat_id_changed",
	GENERATION_STARTED: "generation_started",
	GENERATION_ENDED: "generation_ended",
	GENERATION_STOPPED: "generation_stopped",
	GENERATION_AFTER_COMMANDS: "generation_after_commands",
	JS_GENERATION_STARTED: "js_generation_started",
	JS_STREAM_TOKEN_RECEIVED_FULLY: "js_stream_token_received_fully",
	JS_STREAM_TOKEN_RECEIVED_INCREMENTALLY: "js_stream_token_received_incrementally",
	JS_GENERATION_BEFORE_END: "js_generation_before_end",
	JS_GENERATION_ENDED: "js_generation_ended",
	WORLDINFO_UPDATED: "worldinfo_updated",
	CHARACTER_EDITED: "character_edited",
	VARIABLES_UPDATED: "variables_updated",
	MESSAGE_RENDERED: "message_rendered",
	BEFORE_PROMPT_BUILD: "before_prompt_build",
	AFTER_PROMPT_BUILD: "after_prompt_build",
});

/**
 * Standard JS-Slash-Runner iframe lifecycle & generation event constants.
 */
export const iframe_events = Object.freeze({
	MESSAGE_IFRAME_RENDER_STARTED: "message_iframe_render_started",
	MESSAGE_IFRAME_RENDER_ENDED: "message_iframe_render_ended",
	GENERATION_STARTED: tavern_events.JS_GENERATION_STARTED,
	STREAM_TOKEN_RECEIVED_FULLY: tavern_events.JS_STREAM_TOKEN_RECEIVED_FULLY,
	STREAM_TOKEN_RECEIVED_INCREMENTALLY: tavern_events.JS_STREAM_TOKEN_RECEIVED_INCREMENTALLY,
	GENERATION_ENDED: tavern_events.JS_GENERATION_ENDED,
});

export type TavernEventName = (typeof tavern_events)[keyof typeof tavern_events] | (string & {});

const TAVERN_TO_CORE_EVENT: Partial<Record<string, CoreEventName>> = {
	[tavern_events.MESSAGE_RECEIVED]: "MESSAGE_RECEIVED",
	[tavern_events.MESSAGE_RENDERED]: "MESSAGE_RENDERED",
	[tavern_events.MESSAGE_EDITED]: "MESSAGE_EDITED",
	[tavern_events.MESSAGE_DELETED]: "MESSAGE_DELETED",
	[tavern_events.MESSAGE_SWIPED]: "MESSAGE_SWIPED",
	[tavern_events.BEFORE_PROMPT_BUILD]: "BEFORE_PROMPT_BUILD",
	[tavern_events.AFTER_PROMPT_BUILD]: "AFTER_PROMPT_BUILD",
	[tavern_events.GENERATION_STARTED]: "GENERATION_STARTED",
	[tavern_events.GENERATION_ENDED]: "GENERATION_ENDED",
	[tavern_events.VARIABLES_UPDATED]: "VARIABLES_UPDATED",
};

export interface TavernChatMessage {
	message_id: number;
	name: string;
	role: MessageRole;
	is_hidden: boolean;
	message: string;
	data: VariableMap;
	extra: Record<string, unknown>;
	swipe_id?: number;
	swipes?: string[];
	swipes_data?: VariableMap[];
}

export interface GetChatMessagesOptions {
	role?: "all" | MessageRole;
	hide_state?: "all" | "hidden" | "unhidden";
	include_swipes?: boolean;
}

export interface SetChatMessageInput {
	message_id: number;
	message?: string;
	name?: string;
	role?: MessageRole;
	is_hidden?: boolean;
	data?: VariableMap;
	extra?: Record<string, unknown>;
	swipe_id?: number;
	swipes?: string[];
}

export interface CreateChatMessageInput {
	role: MessageRole;
	message: string;
	name?: string;
	is_hidden?: boolean;
	data?: VariableMap;
	extra?: Record<string, unknown>;
}

export interface CreateChatMessagesOptions {
	insert_at?: number | "end";
	refresh?: "none" | "affected" | "all";
}

export interface VariableOption {
	type?: VariableScope;
	message_id?: number | "latest";
}

export interface InjectPromptInput {
	id: string;
	position?: "in_chat" | "none" | "before_prompt" | "after_prompt" | string;
	depth?: number;
	role?: MessageRole;
	content: string;
	should_scan?: boolean;
	tier?: 0 | 1 | 2;
}

export interface FormatRegexOptions {
	is_markdown?: boolean;
	is_prompt?: boolean;
	is_edit?: boolean;
	depth?: number;
}

type EventListenerFn = (...args: unknown[]) => void | Promise<void>;

interface RegisteredEventEntry {
	listener: EventListenerFn;
	once: boolean;
	coreUnsubscribe?: () => void;
}

function toStringRecord(map: VariableMap): Record<string, string | number | boolean> {
	const out: Record<string, string | number | boolean> = {};
	for (const [k, v] of Object.entries(map)) {
		if (typeof v === "string" || typeof v === "number" || typeof v === "boolean") {
			out[k] = v;
		} else if (v !== null && v !== undefined) {
			out[k] = formatVariableMacroValue(v, "get");
		}
	}
	return out;
}

function normalizeMessageIndex(index: number, length: number): number {
	return index < 0 ? length + index : index;
}

/**
 * Splits a slash command string on unquoted top-level `|` pipe operators.
 */
function splitPipes(input: string): string[] {
	const segments: string[] = [];
	let current = "";
	let inSingle = false;
	let inDouble = false;

	for (let i = 0; i < input.length; i++) {
		const ch = input[i];
		if (ch === "\\" && (inSingle || inDouble) && i + 1 < input.length) {
			current += ch + input[++i];
			continue;
		}
		if (ch === "'" && !inDouble) {
			inSingle = !inSingle;
			current += ch;
			continue;
		}
		if (ch === '"' && !inSingle) {
			inDouble = !inDouble;
			current += ch;
			continue;
		}
		if (ch === "|" && !inSingle && !inDouble) {
			segments.push(current.trim());
			current = "";
			continue;
		}
		current += ch;
	}
	if (current.trim()) {
		segments.push(current.trim());
	}
	return segments;
}

const SLASH_NAMED_ARG_RE = /([a-zA-Z_][a-zA-Z0-9_-]*)=/y;

function parseSlashCommandArgs(
	rawArgs: string,
	allowedNamedKeys?: ReadonlySet<string>,
): { named: Record<string, string>; positional: string } {
	const named: Record<string, string> = {};
	let i = 0;
	const str = rawArgs.trim();

	while (i < str.length) {
		while (i < str.length && /\s/.test(str[i])) i++;
		if (i >= str.length) break;

		const start = i;
		SLASH_NAMED_ARG_RE.lastIndex = i;
		const match = SLASH_NAMED_ARG_RE.exec(str);
		if (!match || (allowedNamedKeys && !allowedNamedKeys.has(match[1]))) {
			let positional = str.slice(start).trim();
			if (
				positional.length >= 2 &&
				((positional.startsWith('"') && positional.endsWith('"')) ||
					(positional.startsWith("'") && positional.endsWith("'")))
			) {
				positional = positional.slice(1, -1);
			}
			return { named, positional };
		}

		const key = match[1];
		i += match[0].length;
		let value = "";
		if (str[i] === '"' || str[i] === "'") {
			const quote = str[i++];
			while (i < str.length && str[i] !== quote) {
				if (str[i] === "\\" && i + 1 < str.length) i++;
				value += str[i++];
			}
			if (str[i] === quote) i++;
		} else {
			while (i < str.length && !/\s/.test(str[i])) {
				value += str[i++];
			}
		}
		named[key] = value;
	}

	return { named, positional: "" };
}

/**
 * Full `N0VI028/JS-Slash-Runner` `TavernHelper` runtime API backed by `TavernRuntimeHost`.
 */
export class TavernHelper {
	private readonly host: TavernRuntimeHost;
	private readonly eventListeners = new Map<string, RegisteredEventEntry[]>();
	private readonly macroLikes: Array<{
		key: string;
		regex: RegExp;
		replace: string | ((...args: string[]) => string);
	}> = [];
	private readonly detachBeforePromptBuild: () => void;
	private messageIdCounter = 0;
	private currentMessageIdOverride?: number;
	private readonly initializedGlobals = new Map<string, unknown>();
	private readonly globalWaiters = new Map<
		string,
		Array<{ resolve: (val: unknown) => void; reject: (err: Error) => void; timer?: ReturnType<typeof setTimeout> }>
	>();

	constructor(host: TavernRuntimeHost) {
		this.host = host;
		// Bridge active Tier 2 prompt injections into @pi-sillytavern/core's BEFORE_PROMPT_BUILD event
		this.detachBeforePromptBuild = this.host.eventBus.on("BEFORE_PROMPT_BUILD", (payload) => {
			if (payload.sessionId && payload.sessionId !== this.host.getSession().id) return;
			for (const inj of this.host.getPromptInjections()) {
				if (inj.position === "none" || !inj.content.trim()) continue;
				payload.dynamicInjections.push({
					role: inj.role,
					content: inj.content,
					source: `tavern-helper.inject.${inj.id}`,
				});
			}
		});
	}

	/** Cleans up all listeners registered by this TavernHelper instance. */
	dispose(): void {
		this.detachBeforePromptBuild();
		this.eventClearAll();
		const pendingWaiters = Array.from(this.globalWaiters.values()).flat();
		this.globalWaiters.clear();
		for (const waiter of pendingWaiters) {
			if (waiter.timer) clearTimeout(waiter.timer);
			waiter.reject(new Error("TavernHelper disposed"));
		}
	}

	// ==================== CHAT MESSAGES ====================

	getLastMessageId(): number {
		const messages = this.host.getSession().messages;
		return messages.length - 1;
	}

	getCurrentMessageId(): number {
		if (this.currentMessageIdOverride !== undefined) {
			return this.currentMessageIdOverride;
		}
		return this.getLastMessageId();
	}

	setCurrentMessageId(messageId: number | undefined): void {
		this.currentMessageIdOverride = messageId;
	}

	/**
	 * Returns verbatim original turn data at 0-based `index` (supports negative indexing from the end),
	 * independent of Tier 1 prompt compaction.
	 */
	getOriginalTurn(index: number): OriginalTurnRecord | null {
		const messages = this.host.getSession().messages;
		if (!Number.isInteger(index) || messages.length === 0) return null;
		const resolved = normalizeMessageIndex(index, messages.length);
		if (resolved < 0 || resolved >= messages.length) return null;
		const msg = messages[resolved];
		const activeSwipe =
			msg.swipes.length > 0 && msg.swipeId >= 0 && msg.swipeId < msg.swipes.length
				? cloneDeep(msg.swipes[msg.swipeId])
				: undefined;
		return {
			index: resolved,
			turnNumber: resolved + 1,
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
	}

	/**
	 * Queries verbatim original turns by optional 0-based inclusive `[from, to]` range and/or
	 * case-insensitive substring `q`.
	 */
	lookupOriginalTurns(query: { from?: number; to?: number; q?: string } = {}): OriginalTurnRecord[] {
		const messages = this.host.getSession().messages;
		if (messages.length === 0) return [];
		const start =
			query.from !== undefined && Number.isInteger(query.from)
				? Math.max(0, normalizeMessageIndex(query.from, messages.length))
				: 0;
		const end =
			query.to !== undefined && Number.isInteger(query.to)
				? Math.min(messages.length - 1, normalizeMessageIndex(query.to, messages.length))
				: messages.length - 1;
		if (start > end) return [];
		const needle = query.q?.trim().toLowerCase() ?? "";
		const results: OriginalTurnRecord[] = [];
		for (let i = start; i <= end; i++) {
			const turn = this.getOriginalTurn(i);
			if (!turn) continue;
			if (needle && !turn.content.toLowerCase().includes(needle)) continue;
			results.push(turn);
		}
		return results;
	}

	getChatMessages(range?: number | string, options: GetChatMessagesOptions = {}): TavernChatMessage[] {
		const messages = this.host.getSession().messages;
		if (messages.length === 0) return [];

		let startIdx = 0;
		let endIdx = messages.length - 1;

		if (range !== undefined && range !== null && range !== "") {
			const expanded = typeof range === "string" ? this.substitudeMacros(range).trim() : String(range);
			const rangeMatch = /^(-?\d+)\s*-\s*(-?\d+)$/.exec(expanded);
			if (rangeMatch) {
				startIdx = normalizeMessageIndex(Number.parseInt(rangeMatch[1], 10), messages.length);
				endIdx = normalizeMessageIndex(Number.parseInt(rangeMatch[2], 10), messages.length);
			} else {
				const single = Number.parseInt(expanded, 10);
				if (Number.isFinite(single)) {
					startIdx = normalizeMessageIndex(single, messages.length);
					endIdx = startIdx;
				}
			}
		}

		startIdx = Math.max(0, Math.min(startIdx, messages.length - 1));
		endIdx = Math.max(0, Math.min(endIdx, messages.length - 1));
		if (startIdx > endIdx) return [];

		const roleFilter = options.role ?? "all";
		const hideFilter = options.hide_state ?? "all";
		const includeSwipes = options.include_swipes ?? false;

		const results: TavernChatMessage[] = [];
		for (let i = startIdx; i <= endIdx; i++) {
			const msg = messages[i];
			if (roleFilter !== "all" && msg.role !== roleFilter) continue;
			const isHidden = Boolean(msg.isHidden);
			if (hideFilter === "hidden" && !isHidden) continue;
			if (hideFilter === "unhidden" && isHidden) continue;

			const activeSwipe =
				msg.swipes.length > 0 && msg.swipeId >= 0 && msg.swipeId < msg.swipes.length
					? msg.swipes[msg.swipeId]
					: undefined;

			const item: TavernChatMessage = {
				message_id: i,
				name: msg.name ?? (msg.role === "user" ? this.host.userName : (this.host.getActiveCharacter()?.name ?? "")),
				role: msg.role,
				is_hidden: isHidden,
				message: activeSwipe ? activeSwipe.content : msg.content,
				data: cloneDeep(this.getEffectiveMessageVariables(msg) ?? {}),
				extra: cloneDeep(msg.metadata ?? {}),
			};

			if (includeSwipes) {
				item.swipe_id = msg.swipeId;
				item.swipes = msg.swipes.length > 0 ? msg.swipes.map((s) => s.content) : [msg.content];
				item.swipes_data = msg.swipes.length > 0 ? msg.swipes.map((s) => cloneDeep(s.variables ?? {})) : [item.data];
			}

			results.push(item);
		}
		return results;
	}

	async setChatMessages(messages: SetChatMessageInput[], _options?: { refresh?: string }): Promise<void> {
		const session = this.host.getSession();
		for (const patch of messages) {
			const idx = normalizeMessageIndex(patch.message_id, session.messages.length);
			if (idx < 0 || idx >= session.messages.length) continue;
			const target = session.messages[idx];

			if (patch.swipes !== undefined) {
				const now = Date.now();
				target.swipes = patch.swipes.map((content, sIdx) => {
					const existing = target.swipes[sIdx];
					return {
						...(existing ?? {}),
						id: existing?.id ?? `${target.id}-swipe-${sIdx}`,
						content,
						createdAt: existing?.createdAt ?? now,
					};
				});
			}
			if (patch.swipe_id !== undefined) {
				target.swipeId = patch.swipe_id;
			}
			target.swipeId = target.swipes.length > 0 ? Math.max(0, Math.min(target.swipeId, target.swipes.length - 1)) : 0;
			if (patch.swipes !== undefined || patch.swipe_id !== undefined) {
				const activeSwipe = target.swipes[target.swipeId];
				if (activeSwipe) {
					if (patch.message === undefined) {
						target.content = activeSwipe.content;
					}
					target.reasoning = activeSwipe.reasoning;
					if (patch.data === undefined) {
						target.variables = activeSwipe.variables !== undefined ? cloneDeep(activeSwipe.variables) : {};
					}
				}
			}
			if (patch.name !== undefined) target.name = patch.name;
			if (patch.role !== undefined) target.role = patch.role;
			if (patch.is_hidden !== undefined) target.isHidden = patch.is_hidden;
			if (patch.extra !== undefined) target.metadata = cloneDeep(patch.extra);
			if (patch.message !== undefined) {
				target.content = patch.message;
				if (target.swipes.length > 0 && target.swipeId >= 0 && target.swipeId < target.swipes.length) {
					target.swipes[target.swipeId] = { ...target.swipes[target.swipeId], content: patch.message };
				}
			}
			if (patch.data !== undefined) {
				target.variables = cloneDeep(patch.data);
				if (target.swipes.length > 0 && target.swipeId >= 0 && target.swipeId < target.swipes.length) {
					target.swipes[target.swipeId] = {
						...target.swipes[target.swipeId],
						variables: cloneDeep(patch.data),
					};
				}
			}
			target.updatedAt = Date.now();
			await this.eventEmit(tavern_events.MESSAGE_EDITED, idx);
		}
		session.updatedAt = Date.now();
	}

	async createChatMessages(
		messages: CreateChatMessageInput[],
		options: CreateChatMessagesOptions = {},
	): Promise<TavernChatMessage[]> {
		const session = this.host.getSession();
		const created: TavernChatMessage[] = [];
		let insertIndex =
			typeof options.insert_at === "number"
				? Math.max(0, Math.min(options.insert_at, session.messages.length))
				: session.messages.length;

		for (const input of messages) {
			const now = Date.now();
			this.messageIdCounter++;
			const id = `msg-${now}-${this.messageIdCounter}`;
			const defaultName =
				input.name ?? (input.role === "user" ? this.host.userName : (this.host.getActiveCharacter()?.name ?? ""));
			const chatMsg: ChatMessage = {
				id,
				role: input.role,
				name: defaultName,
				content: input.message,
				swipes: [
					{
						id: `${id}-swipe-0`,
						content: input.message,
						createdAt: now,
						...(input.data ? { variables: cloneDeep(input.data) } : {}),
					},
				],
				swipeId: 0,
				createdAt: now,
				...(input.data ? { variables: cloneDeep(input.data) } : {}),
				...(input.extra ? { metadata: cloneDeep(input.extra) } : {}),
				...(input.is_hidden !== undefined ? { isHidden: input.is_hidden } : {}),
			};

			session.messages.splice(insertIndex, 0, chatMsg);
			const assignedIndex = insertIndex;
			insertIndex++;

			created.push({
				message_id: assignedIndex,
				name: defaultName,
				role: chatMsg.role,
				is_hidden: Boolean(chatMsg.isHidden),
				message: chatMsg.content,
				data: cloneDeep(chatMsg.variables ?? {}),
				extra: cloneDeep(chatMsg.metadata ?? {}),
			});

			if (chatMsg.role === "user") {
				await this.eventEmit(tavern_events.MESSAGE_SENT, assignedIndex);
			} else {
				await this.eventEmit(tavern_events.MESSAGE_RECEIVED, assignedIndex);
			}
		}

		session.updatedAt = Date.now();
		return created;
	}

	async deleteChatMessages(messageIds: number[]): Promise<void> {
		const session = this.host.getSession();
		const normalized = Array.from(
			new Set(
				messageIds
					.map((id) => normalizeMessageIndex(id, session.messages.length))
					.filter((id) => id >= 0 && id < session.messages.length),
			),
		).sort((a, b) => b - a);

		for (const idx of normalized) {
			session.messages.splice(idx, 1);
			await this.eventEmit(tavern_events.MESSAGE_DELETED, idx);
		}
		session.updatedAt = Date.now();
	}

	/**
	 * Rotates chat messages in `[begin, end]` so that `middle` becomes the first element of the range.
	 */
	async rotateChatMessages(begin: number, middle: number, end: number): Promise<void> {
		const session = this.host.getSession();
		const len = session.messages.length;
		if (len === 0) return;
		const b = Math.max(0, Math.min(normalizeMessageIndex(begin, len), len - 1));
		const e = Math.max(0, Math.min(normalizeMessageIndex(end, len), len - 1));
		const m = Math.max(b, Math.min(normalizeMessageIndex(middle, len), e + 1));
		if (b >= e || m <= b || m > e) return;

		const slice = session.messages.slice(b, e + 1);
		const pivot = m - b;
		const rotated = [...slice.slice(pivot), ...slice.slice(0, pivot)];
		session.messages.splice(b, slice.length, ...rotated);
		session.updatedAt = Date.now();
		await this.eventEmit(tavern_events.MESSAGE_UPDATED, b);
	}

	getTavernRegexes(option?: {
		scope?: "all" | "global" | "character";
		enable_state?: "all" | "enabled" | "disabled";
	}): RegexScript[] {
		let list = cloneDeep(this.host.getRegexScripts());
		const scope = option?.scope ?? "all";
		if (scope === "global") {
			list = list.filter((r) => r.scope === "global");
		} else if (scope === "character") {
			const activeCharId = this.host.getActiveCharacter()?.id;
			const expectedScope = activeCharId ? `character:${activeCharId}` : undefined;
			list = list.filter(
				(r) => !r.scope || (expectedScope ? r.scope === expectedScope : r.scope.startsWith("character:")),
			);
		}
		const enableState = option?.enable_state ?? "all";
		if (enableState === "enabled") return list.filter((r) => !r.disabled);
		if (enableState === "disabled") return list.filter((r) => r.disabled);
		return list;
	}

	replaceTavernRegexes(regexes: RegexScript[], option?: { scope?: string }): RegexScript[] {
		const activeCharId = this.host.getActiveCharacter()?.id;
		const charScope = activeCharId ? (`character:${activeCharId}` as const) : undefined;
		const targetScope = option?.scope;
		const existing = cloneDeep(this.host.getRegexScripts());

		let next: RegexScript[];
		if (targetScope === "character") {
			const nonChar = existing.filter((r) => r.scope === "global" || r.scope?.startsWith("module:"));
			const incomingChar = cloneDeep(regexes).map((r) => ({
				...r,
				...(charScope ? { scope: charScope } : {}),
			}));
			next = [...nonChar, ...incomingChar];
		} else if (targetScope === "global") {
			const nonGlobal = existing.filter((r) => r.scope !== "global");
			const incomingGlobal = cloneDeep(regexes).map((r) => ({
				...r,
				scope: "global" as const,
			}));
			next = [...incomingGlobal, ...nonGlobal];
		} else {
			// Preserve existing scope tags on known global/module scripts; tag untagged scripts as character-scoped
			const existingScopeById = new Map<string, RegexScript["scope"]>();
			for (const prev of existing) {
				if (prev.scope) {
					existingScopeById.set(prev.id, prev.scope);
				}
			}
			next = cloneDeep(regexes).map((r) => {
				if (r.scope) return r;
				const preserved = existingScopeById.get(r.id);
				if (preserved) return { ...r, scope: preserved };
				return charScope ? { ...r, scope: charScope } : r;
			});
		}

		if (this.host.setRegexScripts) {
			this.host.setRegexScripts(next);
		} else {
			const hostList = this.host.getRegexScripts();
			hostList.splice(0, hostList.length, ...next);
		}
		return cloneDeep(next);
	}

	updateTavernRegexesWith(
		updater: ((regexes: RegexScript[]) => RegexScript[] | undefined) | ((regexes: RegexScript[]) => void),
		option?: { scope?: string },
	): RegexScript[] {
		const scope = option?.scope === "global" || option?.scope === "character" ? option.scope : "all";
		const working = this.getTavernRegexes({ scope });
		const returned = updater(working);
		const next = returned !== undefined ? returned : working;
		return this.replaceTavernRegexes(next, option);
	}

	isCharacterTavernRegexesEnabled(): boolean {
		return this.host.isCharacterRegexEnabled ? this.host.isCharacterRegexEnabled() : true;
	}

	getScriptButtons(): ScriptButton[] {
		return cloneDeep(this.host.getScriptButtons ? this.host.getScriptButtons() : []);
	}

	replaceScriptButtons(buttons: ScriptButton[]): ScriptButton[] {
		const cloned = cloneDeep(buttons);
		this.host.setScriptButtons?.(cloned);
		return cloneDeep(cloned);
	}

	formatAsTavernRegexedString(
		text: string,
		placement: RegexPlacement | number,
		options: FormatRegexOptions = {},
	): string {
		const placementMap: Record<number, RegexPlacement> = {
			0: "md_display",
			1: "user_input",
			2: "ai_output",
			3: "slash_command",
			4: "slash_command",
			5: "world_info",
			6: "reasoning",
		};
		const resolvedPlacement: RegexPlacement =
			typeof placement === "number" ? (placementMap[placement] ?? "ai_output") : placement;

		return applyRegexScripts(text, this.host.getRegexScripts(), {
			placement: resolvedPlacement,
			isMarkdown: options.is_markdown,
			isPrompt: options.is_prompt,
			isEdit: options.is_edit,
			depth: options.depth,
			cbsContext: this.buildCbsContext(),
		});
	}

	// ==================== VARIABLES ====================

	private getEffectiveMessageVariables(msg: ChatMessage | undefined): VariableMap | undefined {
		if (!msg) return undefined;
		const activeSwipe =
			msg.swipes.length > 0 && msg.swipeId >= 0 && msg.swipeId < msg.swipes.length
				? msg.swipes[msg.swipeId]
				: undefined;
		if (activeSwipe?.variables && isPlainObject(activeSwipe.variables)) {
			return activeSwipe.variables;
		}
		if (msg.variables && isPlainObject(msg.variables)) {
			return msg.variables;
		}
		return undefined;
	}

	private resolveVariableBag(option: VariableOption = {}): {
		scope: VariableScope;
		bag: VariableMap;
		setBag: (next: VariableMap) => void;
	} {
		const scope = assertValidVariableScope(option?.type ?? "chat");
		if (scope === "message") {
			const messages = this.host.getSession().messages;
			const targetIdx =
				option.message_id === undefined
					? this.getCurrentMessageId()
					: option.message_id === "latest"
						? messages.length - 1
						: normalizeMessageIndex(option.message_id, messages.length);
			if (targetIdx >= 0 && targetIdx < messages.length) {
				const msg = messages[targetIdx];
				const activeSwipe =
					msg.swipes.length > 0 && msg.swipeId >= 0 && msg.swipeId < msg.swipes.length
						? msg.swipes[msg.swipeId]
						: undefined;
				let bag: VariableMap;
				if (activeSwipe?.variables && isPlainObject(activeSwipe.variables)) {
					bag = activeSwipe.variables;
				} else {
					if (!msg.variables || !isPlainObject(msg.variables)) {
						msg.variables = {};
					}
					bag = msg.variables;
				}
				return {
					scope: "message",
					bag,
					setBag: (next) => {
						msg.variables = next;
						if (activeSwipe) {
							activeSwipe.variables = cloneDeep(next);
						}
					},
				};
			}
			const fallback = this.host.getVariables().message;
			return {
				scope: "message",
				bag: fallback,
				setBag: (next) => {
					this.host.getVariables().message = next;
				},
			};
		}

		const vars = this.host.getVariables();
		return {
			scope,
			bag: vars[scope],
			setBag: (next) => {
				vars[scope] = next;
				if (scope === "chat") {
					this.host.getSession().variables = next;
				}
			},
		};
	}

	getVariables(option: VariableOption = {}): VariableMap {
		const { bag } = this.resolveVariableBag(option);
		return cloneDeep(bag);
	}

	/**
	 * Merges all variable scopes in ascending priority:
	 * `global < character < preset < chat < cumulative message[0..N]`.
	 */
	getAllVariables(option?: { message_id?: number | "latest" }): VariableMap {
		const vars = this.host.getVariables();
		const merged: VariableMap = {};
		merge(merged, vars.global, vars.character, vars.preset, vars.chat);

		const messages = this.host.getSession().messages;
		if (messages.length > 0) {
			const endIdx =
				option?.message_id === undefined
					? Math.min(this.getCurrentMessageId(), messages.length - 1)
					: option.message_id === "latest"
						? messages.length - 1
						: Math.min(normalizeMessageIndex(option.message_id, messages.length), messages.length - 1);
			for (let i = 0; i <= endIdx; i++) {
				const msgVars = this.getEffectiveMessageVariables(messages[i]);
				if (msgVars) {
					merge(merged, msgVars);
				}
			}
		} else if (isPlainObject(vars.message)) {
			merge(merged, vars.message);
		}

		return cloneDeep(merged);
	}

	private getCumulativeMessageVariables(messageId?: number | "latest"): VariableMap {
		const messages = this.host.getSession().messages;
		if (messages.length === 0) {
			return cloneDeep(this.host.getVariables().message);
		}
		const endIdx =
			messageId === undefined
				? Math.min(this.getCurrentMessageId(), messages.length - 1)
				: messageId === "latest"
					? messages.length - 1
					: Math.min(normalizeMessageIndex(messageId, messages.length), messages.length - 1);
		const cumulative: VariableMap = {};
		for (let i = 0; i <= endIdx; i++) {
			const msgVars = this.getEffectiveMessageVariables(messages[i]);
			if (msgVars) {
				merge(cumulative, msgVars);
			}
		}
		return cumulative;
	}

	/**
	 * Inserts only missing keys into the target scope without overwriting existing values.
	 */
	insertVariables(vars: VariableMap, option: VariableOption = {}): VariableMap {
		const { scope, bag, setBag } = this.resolveVariableBag(option);
		const insertMissing = (target: VariableMap, source: VariableMap): boolean => {
			let changed = false;
			for (const [k, v] of Object.entries(source)) {
				if (k === "__proto__" || k === "constructor" || k === "prototype") continue;
				if (!Object.hasOwn(target, k) || target[k] === undefined) {
					target[k] = cloneDeep(v);
					changed = true;
				} else if (isPlainObject(target[k]) && isPlainObject(v)) {
					if (insertMissing(target[k] as VariableMap, v)) {
						changed = true;
					}
				}
			}
			return changed;
		};

		if (insertMissing(bag, vars)) {
			setBag(bag);
			void this.host.eventBus.emit("VARIABLES_UPDATED", {
				sessionId: this.host.getSession().id,
				scope,
				patch: cloneDeep(vars),
				variables: this.host.getVariables(),
			});
		}
		return cloneDeep(bag);
	}

	replaceVariables(vars: VariableMap, option: VariableOption = {}): VariableMap {
		const { scope, setBag } = this.resolveVariableBag(option);
		const cloned = cloneDeep(vars);
		setBag(cloned);
		void this.host.eventBus.emit("VARIABLES_UPDATED", {
			sessionId: this.host.getSession().id,
			scope,
			patch: cloned,
			variables: this.host.getVariables(),
		});
		return cloneDeep(cloned);
	}

	insertOrAssignVariables(vars: VariableMap, option: VariableOption = {}): VariableMap {
		const { scope, bag, setBag } = this.resolveVariableBag(option);
		merge(bag, vars);
		setBag(bag);
		void this.host.eventBus.emit("VARIABLES_UPDATED", {
			sessionId: this.host.getSession().id,
			scope,
			patch: cloneDeep(vars),
			variables: this.host.getVariables(),
		});
		return cloneDeep(bag);
	}

	updateVariablesWith(
		updater: ((variables: VariableMap) => VariableMap | undefined) | ((variables: VariableMap) => void),
		option: VariableOption = {},
	): VariableMap {
		const { scope, bag, setBag } = this.resolveVariableBag(option);
		const working = cloneDeep(bag);
		const returned = updater(working);
		const next = returned !== undefined ? cloneDeep(returned) : working;
		setBag(next);
		void this.host.eventBus.emit("VARIABLES_UPDATED", {
			sessionId: this.host.getSession().id,
			scope,
			patch: next,
			variables: this.host.getVariables(),
		});
		return cloneDeep(next);
	}

	setVariable(path: PathInput, value: unknown, option: VariableOption = {}): VariableMap {
		if (typeof path !== "string" && !Array.isArray(path)) {
			throw new TypeError("Variable path must be a string or path segment array");
		}
		const { scope, bag, setBag } = this.resolveVariableBag(option);
		const segments = parsePath(path);
		if (segments.length === 0) {
			return cloneDeep(bag);
		}
		const clonedValue = cloneDeep(value);
		pathSet(bag, segments, clonedValue);
		setBag(bag);
		const patch: VariableMap = {};
		pathSet(patch, segments, cloneDeep(clonedValue));
		void this.host.eventBus.emit("VARIABLES_UPDATED", {
			sessionId: this.host.getSession().id,
			scope,
			patch,
			variables: this.host.getVariables(),
		});
		return cloneDeep(bag);
	}

	deleteVariable(path: string, option: VariableOption = {}): { variables: VariableMap; delete_occurred: boolean } {
		const { scope, bag, setBag } = this.resolveVariableBag(option);
		const deleted = unset(bag, path);
		if (deleted) {
			setBag(bag);
			void this.host.eventBus.emit("VARIABLES_UPDATED", {
				sessionId: this.host.getSession().id,
				scope,
				patch: {},
				variables: this.host.getVariables(),
			});
		}
		return {
			variables: cloneDeep(bag),
			delete_occurred: deleted,
		};
	}

	// ==================== WORLDBOOK / LOREBOOK ====================

	getWorldbookNames(): string[] {
		return this.host.getLorebooks().map((book) => book.name);
	}

	getGlobalWorldbookNames(): string[] {
		return this.host
			.getLorebooks()
			.filter((book) => book.scope !== "character")
			.map((book) => book.name);
	}

	getWorldbook(name: string): LorebookEntry[] {
		const book = this.host.getLorebook(name);
		return book ? cloneDeep(book.entries) : [];
	}

	createOrReplaceWorldbook(name: string, entries: LorebookEntry[]): LorebookEntry[] {
		const existing = this.host.getLorebook(name);
		const cloned = cloneDeep(entries);
		this.host.setLorebook({
			id: existing?.id ?? `wb-${slugifyWithHashFallback(name, "book", "book")}`,
			name: existing?.name ?? name,
			description: existing?.description,
			enabled: existing?.enabled ?? true,
			scope: existing?.scope,
			boundCharacterId: existing?.boundCharacterId,
			scanDepth: existing?.scanDepth,
			tokenBudget: existing?.tokenBudget,
			recursiveScanning: existing?.recursiveScanning,
			entries: cloned,
			extensions: existing?.extensions,
		});
		void this.eventEmit(tavern_events.WORLDINFO_UPDATED, existing?.name ?? name);
		return cloneDeep(cloned);
	}

	createWorldbook(name: string, entries: LorebookEntry[] = []): boolean {
		if (this.host.getLorebook(name)) {
			return false;
		}
		this.createOrReplaceWorldbook(name, entries);
		return true;
	}

	deleteWorldbook(name: string): boolean {
		const deleted = this.host.deleteLorebook(name);
		if (deleted) {
			void this.eventEmit(tavern_events.WORLDINFO_UPDATED, name);
		}
		return deleted;
	}

	replaceWorldbook(name: string, entries: LorebookEntry[]): LorebookEntry[] {
		return this.createOrReplaceWorldbook(name, entries);
	}

	createWorldbookEntries(name: string, entries: Array<Partial<LorebookEntry>>): LorebookEntry[] {
		return this.createLorebookEntries(name, entries);
	}

	deleteWorldbookEntries(
		name: string,
		predicateOrUids: string[] | ((entry: LorebookEntry) => boolean),
	): { worldbook: LorebookEntry[]; delete_occurred: boolean } {
		if (typeof predicateOrUids === "function") {
			let deleteOccurred = false;
			const worldbook = this.updateWorldbookWith(name, (current) =>
				current.filter((entry) => {
					if (predicateOrUids(entry)) {
						deleteOccurred = true;
						return false;
					}
					return true;
				}),
			);
			return { worldbook, delete_occurred: deleteOccurred };
		}
		return this.deleteLorebookEntries(name, predicateOrUids);
	}

	updateWorldbookWith(
		name: string,
		updater: ((entries: LorebookEntry[]) => LorebookEntry[] | undefined) | ((entries: LorebookEntry[]) => void),
	): LorebookEntry[] {
		const current = this.getWorldbook(name);
		const returned = updater(current);
		const next = returned !== undefined ? returned : current;
		return this.createOrReplaceWorldbook(name, next);
	}

	getLorebookEntries(name: string): LorebookEntry[] {
		return this.getWorldbook(name);
	}

	setLorebookEntries(name: string, entries: Array<Partial<LorebookEntry> & { uid: string }>): LorebookEntry[] {
		return this.updateWorldbookWith(name, (current) => {
			for (const patch of entries) {
				const idx = current.findIndex((e) => e.uid === patch.uid);
				if (idx >= 0) {
					current[idx] = { ...current[idx], ...cloneDeep(patch) };
				}
			}
			return current;
		});
	}

	createLorebookEntries(name: string, entries: Array<Partial<LorebookEntry>>): LorebookEntry[] {
		const created: LorebookEntry[] = [];
		this.updateWorldbookWith(name, (current) => {
			let nextUidNum = current.length + 1;
			for (const raw of entries) {
				const entry: LorebookEntry = {
					uid: raw.uid ?? `entry-${nextUidNum++}`,
					keys: raw.keys ?? [],
					secondaryKeys: raw.secondaryKeys ?? [],
					comment: raw.comment ?? "",
					content: raw.content ?? "",
					constant: raw.constant ?? false,
					selective: raw.selective ?? false,
					selectiveLogic: raw.selectiveLogic,
					insertionOrder: raw.insertionOrder ?? 100,
					enabled: raw.enabled ?? true,
					position: raw.position,
					depth: raw.depth,
					role: raw.role,
					caseSensitive: raw.caseSensitive,
					matchWholeWords: raw.matchWholeWords,
					useRegex: raw.useRegex,
					probability: raw.probability,
					extensions: raw.extensions ? cloneDeep(raw.extensions) : undefined,
				};
				current.push(entry);
				created.push(cloneDeep(entry));
			}
			return current;
		});
		return created;
	}

	deleteLorebookEntries(name: string, uids: string[]): { worldbook: LorebookEntry[]; delete_occurred: boolean } {
		const uidSet = new Set(uids);
		let deleteOccurred = false;
		const worldbook = this.updateWorldbookWith(name, (current) => {
			const filtered = current.filter((e) => {
				if (uidSet.has(e.uid)) {
					deleteOccurred = true;
					return false;
				}
				return true;
			});
			return filtered;
		});
		return { worldbook, delete_occurred: deleteOccurred };
	}

	getCharWorldbookNames(target?: string): { primary: string | null; additional: string[] } {
		const char = this.host.getCharacter(target);
		if (!char) return { primary: null, additional: [] };
		const lorebooks = this.host.getLorebooks();
		const bindings = getCharacterWorldbookBindings(char);
		const resolveDisplayName = (ref: string | null): string | null => {
			if (!ref) return null;
			const matched = findLorebookByRef(ref, lorebooks);
			return matched ? matched.name : ref;
		};
		const ext =
			char.extensions && typeof char.extensions === "object" && !Array.isArray(char.extensions)
				? (char.extensions as Record<string, unknown>)
				: undefined;
		const hasExplicitWorldKey = Boolean(ext && Object.hasOwn(ext, "world"));
		let primary = resolveDisplayName(bindings.primary);
		if (!primary && !hasExplicitWorldKey) {
			const boundById = lorebooks.find((book) => book.boundCharacterId === char.id);
			if (boundById) {
				primary = boundById.name;
			}
		}
		const additional: string[] = [];
		const seen = new Set<string>(primary ? [primary.toLowerCase()] : []);
		for (const ref of bindings.additional) {
			const name = resolveDisplayName(ref);
			if (!name) continue;
			const key = name.toLowerCase();
			if (seen.has(key)) continue;
			seen.add(key);
			additional.push(name);
		}
		return { primary, additional };
	}

	// ==================== CHARACTER & PRESET ====================

	getCharacter(name?: string): CharacterCard | undefined {
		const char = this.host.getCharacter(name);
		return char ? cloneDeep(char) : undefined;
	}

	getPreset(name?: string): Preset | undefined {
		const preset = this.host.getPreset(name);
		return preset ? cloneDeep(preset) : undefined;
	}

	getPresetNames(): string[] {
		return this.host.getPresetNames();
	}

	// ==================== PROMPT INJECTION (CACHE-AWARE) ====================

	injectPrompts(prompts: InjectPromptInput[]): SlashRunnerPromptInjection[] {
		const normalized: SlashRunnerPromptInjection[] = prompts.map((p) => ({
			id: p.id,
			position: p.position ?? "in_chat",
			depth: p.depth ?? 0,
			role: p.role ?? "system",
			content: p.content,
			should_scan: p.should_scan ?? false,
			// Default strictly to Tier 2 so Gemini/DeepSeek prefix caches remain warm
			tier: p.tier ?? 2,
		}));
		this.host.upsertPromptInjections(normalized);
		return normalized;
	}

	uninjectPrompts(ids: string[]): void {
		this.host.removePromptInjections(ids);
	}

	getInjectedPrompts(): SlashRunnerPromptInjection[] {
		return cloneDeep(this.host.getPromptInjections());
	}

	// ==================== EVENTS ====================

	eventOn(event: TavernEventName, listener: EventListenerFn): () => void {
		return this.addEventListener(event, listener, false);
	}

	eventOnce(event: TavernEventName, listener: EventListenerFn): () => void {
		return this.addEventListener(event, listener, true);
	}

	async eventEmit(event: TavernEventName, ...args: unknown[]): Promise<void> {
		const entries = this.eventListeners.get(event);
		if (entries && entries.length > 0) {
			const snapshot = [...entries];
			for (const entry of snapshot) {
				if (entry.once) {
					this.eventRemoveListener(event, entry.listener);
				}
				await entry.listener(...args);
			}
		}
	}

	eventRemoveListener(event: TavernEventName, listener: EventListenerFn): void {
		const entries = this.eventListeners.get(event);
		if (!entries) return;
		const remaining: RegisteredEventEntry[] = [];
		for (const entry of entries) {
			if (entry.listener === listener) {
				entry.coreUnsubscribe?.();
			} else {
				remaining.push(entry);
			}
		}
		if (remaining.length === 0) {
			this.eventListeners.delete(event);
		} else {
			this.eventListeners.set(event, remaining);
		}
	}

	eventClearEvent(event: TavernEventName): void {
		const entries = this.eventListeners.get(event);
		if (!entries) return;
		for (const entry of entries) {
			entry.coreUnsubscribe?.();
		}
		this.eventListeners.delete(event);
	}

	eventClearAll(): void {
		for (const entries of this.eventListeners.values()) {
			for (const entry of entries) {
				entry.coreUnsubscribe?.();
			}
		}
		this.eventListeners.clear();
	}

	private addEventListener(event: TavernEventName, listener: EventListenerFn, once: boolean): () => void {
		const list = this.eventListeners.get(event) ?? [];
		const coreEvent = TAVERN_TO_CORE_EVENT[event];
		let coreUnsubscribe: (() => void) | undefined;

		if (coreEvent) {
			const wrapper = async (payload: unknown) => {
				if (
					payload &&
					typeof payload === "object" &&
					"sessionId" in payload &&
					typeof (payload as { sessionId?: unknown }).sessionId === "string" &&
					(payload as { sessionId: string }).sessionId !== this.host.getSession().id
				) {
					return;
				}
				if (once) {
					this.eventRemoveListener(event, listener);
				}
				await listener(payload);
			};
			// Always use .on() so cross-chat events for other sessions do not consume this chat's once listener;
			// the wrapper unsubscribes via eventRemoveListener() after verifying sessionId.
			coreUnsubscribe = this.host.eventBus.on(coreEvent, wrapper as never);
		}

		list.push({ listener, once, coreUnsubscribe });
		this.eventListeners.set(event, list);
		return () => this.eventRemoveListener(event, listener);
	}

	// ==================== MACROS & SLASH COMMANDS ====================

	private buildCbsContext(): CbsContext {
		const char = this.host.getActiveCharacter();
		const messages = this.host.getSession().messages;
		const lastMsg = messages.length > 0 ? messages[messages.length - 1] : undefined;
		const lastUser = [...messages].reverse().find((m) => m.role === "user");
		const lastChar = [...messages].reverse().find((m) => m.role === "assistant");
		const vars = this.host.getVariables();

		return {
			char: char?.name ?? "",
			user: this.host.userName,
			description: char?.description ?? "",
			personality: char?.personality ?? "",
			scenario: char?.scenario ?? "",
			lastMessage: lastMsg?.content ?? "",
			lastUserMessage: lastUser?.content ?? "",
			lastCharMessage: lastChar?.content ?? "",
			variables: toStringRecord(vars.chat),
			globalVariables: toStringRecord(vars.global),
		};
	}

	registerMacroLike(regex: RegExp | string, replace: string | ((...args: string[]) => string)): () => void {
		const compiled =
			typeof regex === "string"
				? createSafeRegExp(regex, "g")
				: createSafeRegExp(regex.source, regex.flags.includes("g") ? regex.flags : `${regex.flags}g`);
		const key = typeof regex === "string" ? regex : `${regex.source}/${regex.flags}`;
		this.unregisterMacroLike(regex);
		this.macroLikes.push({ key, regex: compiled, replace });
		return () => {
			this.unregisterMacroLike(regex);
		};
	}

	unregisterMacroLike(regex: RegExp | string): boolean {
		const key = typeof regex === "string" ? regex : `${regex.source}/${regex.flags}`;
		const before = this.macroLikes.length;
		for (let i = this.macroLikes.length - 1; i >= 0; i--) {
			if (this.macroLikes[i].key === key) {
				this.macroLikes.splice(i, 1);
			}
		}
		return this.macroLikes.length < before;
	}

	/**
	 * Exact JS-Slash-Runner method name (`substitudeMacros`).
	 */
	substitudeMacros(text: string): string {
		let expanded = String(text ?? "").replace(/\{\{\s*lastMessageId\s*\}\}/gi, String(this.getLastMessageId()));
		// Expand MVU & JS-Slash-Runner scoped variable macros first
		expanded = expandVariableMacros(expanded, this.host.getVariables(), {
			messageVariables: this.getCumulativeMessageVariables(undefined),
		}).text;
		// Apply custom macro-likes registered via registerMacroLike
		for (const ml of this.macroLikes) {
			if (expanded.length > MAX_REGEX_INPUT_LENGTH) break;
			ml.regex.lastIndex = 0;
			try {
				if (typeof ml.replace === "function") {
					const fn = ml.replace;
					expanded = replaceSafeRegExpWithTimeout(expanded, ml.regex, (...args: unknown[]) =>
						fn(...args.filter((a): a is string => typeof a === "string")),
					);
				} else {
					expanded = replaceSafeRegExpWithTimeout(expanded, ml.regex, ml.replace);
				}
			} catch {
				// Timed-out or oversized untrusted regex leaves expanded text unchanged
			}
		}
		const result = evaluateCbs(expanded, this.buildCbsContext());
		return result.text;
	}

	/** Alias with corrected spelling. */
	substituteMacros(text: string): string {
		return this.substitudeMacros(text);
	}

	/** Alias returning the final piped result of `triggerSlash`. */
	async triggerSlashWithResult(command: string): Promise<string> {
		return this.triggerSlash(command);
	}

	/** Evaluates an EJS template against the current TavernRuntimeHost state. */
	async evalEjsTemplate(template: string, extraGlobals?: Record<string, unknown>): Promise<string> {
		const hostVars = this.host.getVariables();
		const messageBinding = this.resolveVariableBag({ type: "message" });
		const scopedVars: ScopedVariables = Object.assign(Object.create(null) as ScopedVariables, hostVars, {
			message: messageBinding.bag,
		});
		const res = await evaluateEjs(String(template ?? ""), {
			variables: scopedVars,
			character: this.host.getActiveCharacter(),
			lorebooks: this.host.getLorebooks(),
			messages: this.host.getSession().messages,
			chatId: this.host.getSession().id,
			userName: this.host.userName,
			globals: extraGlobals,
		});
		for (const scope of res.mutatedScopes) {
			if (scope === "message") {
				messageBinding.setBag(scopedVars.message);
			} else {
				this.resolveVariableBag({ type: scope }).setBag(scopedVars[scope]);
			}
			void this.host.eventBus.emit("VARIABLES_UPDATED", {
				sessionId: this.host.getSession().id,
				scope,
				patch: cloneDeep(scopedVars[scope]),
				variables: this.host.getVariables(),
			});
		}
		return res.output;
	}

	/**
	 * Executes STScript slash commands with pipe (`|`) chaining:
	 * `/echo`, `/setvar`, `/getvar`, `/addvar`, `/pass`, `/let`, `/var`, `/send`, `/inject`, `/flushinject`.
	 */
	async triggerSlash(command: string): Promise<string> {
		const segments = splitPipes(command);
		let pipeValue = "";
		const localVars: Record<string, string> = Object.create(null);

		const expandMacrosWithPipe = (raw: string): string => {
			let text = raw.replace(/\{\{\s*pipe\s*\}\}/gi, pipeValue);
			text = text.replace(/\{\{\s*var::([^}]+)\s*\}\}/gi, (_m, k: string) => {
				const key = k.trim();
				return Object.hasOwn(localVars, key) ? localVars[key] : "";
			});
			return this.substitudeMacros(text);
		};

		for (const segment of segments) {
			const trimmed = segment.trim();
			if (!trimmed) continue;

			const cmdMatch = /^\/([a-zA-Z0-9_-]+)(?:\s+([\s\S]*))?$/.exec(trimmed);
			if (!cmdMatch) {
				pipeValue = expandMacrosWithPipe(trimmed);
				continue;
			}

			const cmdName = cmdMatch[1].toLowerCase();
			const rawArgs = cmdMatch[2] ?? "";
			const allowedNamedMap: Record<string, ReadonlySet<string>> = Object.assign(Object.create(null), {
				echo: new Set(["severity", "title", "timeout"]),
				pass: new Set(),
				setvar: new Set(["key", "scope", "index"]),
				getvar: new Set(["key", "scope", "index"]),
				addvar: new Set(["key", "scope"]),
				let: new Set(["key"]),
				var: new Set(["key"]),
				send: new Set(["role", "name"]),
				inject: new Set(["id", "role", "position", "depth", "scan"]),
				flushinject: new Set(["id"]),
				"event-emit": new Set(),
				ejs: new Set(),
				gen: new Set(),
				genraw: new Set(),
			});
			const { named, positional } = parseSlashCommandArgs(rawArgs, allowedNamedMap[cmdName]);
			const expandedPositional = positional ? expandMacrosWithPipe(positional) : "";
			const effectiveValue = expandedPositional || pipeValue;

			switch (cmdName) {
				case "echo":
				case "pass": {
					pipeValue = effectiveValue;
					break;
				}
				case "setvar": {
					const scope = assertValidVariableScope(named.scope ?? "chat");
					const key = named.key ? expandMacrosWithPipe(named.key) : "";
					if (key) {
						this.insertOrAssignVariables({ [key]: effectiveValue }, { type: scope });
						pipeValue = effectiveValue;
					}
					break;
				}
				case "getvar": {
					const scope = assertValidVariableScope(named.scope ?? "chat");
					const key = (named.key ? expandMacrosWithPipe(named.key) : expandedPositional).trim();
					const vars = this.getVariables({ type: scope });
					const val = Object.hasOwn(vars, key) ? vars[key] : "";
					pipeValue = val === undefined || val === null ? "" : String(val);
					break;
				}
				case "addvar": {
					const scope = assertValidVariableScope(named.scope ?? "chat");
					const key = named.key ? expandMacrosWithPipe(named.key) : "";
					if (key) {
						const vars = this.getVariables({ type: scope });
						const current = Object.hasOwn(vars, key) ? vars[key] : undefined;
						const currNum = Number(current ?? 0);
						const deltaNum = Number(effectiveValue);
						const nextVal =
							Number.isFinite(currNum) && Number.isFinite(deltaNum)
								? currNum + deltaNum
								: `${current ?? ""}${effectiveValue}`;
						this.insertOrAssignVariables({ [key]: nextVal }, { type: scope });
						pipeValue = String(nextVal);
					}
					break;
				}
				case "let":
				case "var": {
					const key = named.key ? expandMacrosWithPipe(named.key) : "";
					if (key) {
						if (expandedPositional || !Object.hasOwn(localVars, key)) {
							localVars[key] = effectiveValue;
						}
						pipeValue = localVars[key] ?? "";
					} else if (expandedPositional) {
						// `/let foo bar` or `/var foo`
						const parts = expandedPositional.split(/\s+/);
						const varKey = parts[0];
						if (parts.length > 1) {
							localVars[varKey] = parts.slice(1).join(" ");
						}
						pipeValue = localVars[varKey] ?? "";
					}
					break;
				}
				case "send": {
					const role = (named.role as MessageRole | undefined) ?? "user";
					const name = named.name ? expandMacrosWithPipe(named.name) : undefined;
					if (effectiveValue) {
						await this.createChatMessages([{ role, message: effectiveValue, name }]);
					}
					pipeValue = effectiveValue;
					break;
				}
				case "inject": {
					const id = named.id ? expandMacrosWithPipe(named.id) : `slash-inject-${Date.now()}`;
					const role = (named.role as MessageRole | undefined) ?? "system";
					const position = named.position ?? "in_chat";
					const depth = named.depth !== undefined ? Number.parseInt(named.depth, 10) : 0;
					this.injectPrompts([
						{
							id,
							role,
							position,
							depth: Number.isFinite(depth) ? depth : 0,
							content: effectiveValue,
							tier: 2,
						},
					]);
					pipeValue = effectiveValue;
					break;
				}
				case "flushinject": {
					const id = (named.id ? expandMacrosWithPipe(named.id) : expandedPositional).trim();
					if (id) {
						this.uninjectPrompts([id]);
					} else {
						this.uninjectPrompts(this.host.getPromptInjections().map((i) => i.id));
					}
					pipeValue = "";
					break;
				}
				case "event-emit": {
					const rawEmitArgs = expandedPositional.trim();
					if (rawEmitArgs) {
						const parts = rawEmitArgs.split(/\s+/);
						const eventName = parts[0];
						const extraArgs = parts.slice(1).map((tok) => {
							try {
								return JSON.parse(tok) as unknown;
							} catch {
								return tok;
							}
						});
						await this.eventEmit(eventName, ...extraArgs);
					}
					break;
				}
				case "ejs": {
					const templateInput = positional ? positional.replace(/\{\{\s*pipe\s*\}\}/gi, pipeValue) : pipeValue;
					pipeValue = await this.evalEjsTemplate(templateInput, { pipe: pipeValue });
					break;
				}
				case "gen": {
					pipeValue = await this.generate({ user_input: effectiveValue || undefined });
					break;
				}
				case "genraw": {
					pipeValue = await this.generateRaw({ user_input: effectiveValue || undefined });
					break;
				}
				default:
					throw new Error(`Unsupported slash command: /${cmdName}`);
			}
		}

		return pipeValue;
	}

	// ==================== GENERATION ====================

	async generate(config: GenerateConfig = {}): Promise<string> {
		if (!this.host.generate) {
			throw new Error("TavernRuntimeHost does not provide a generate callback");
		}
		await this.eventEmit(tavern_events.GENERATION_AFTER_COMMANDS, config);
		await this.eventEmit(tavern_events.GENERATION_STARTED, config);
		await this.eventEmit(tavern_events.JS_GENERATION_STARTED, config);
		const output = await this.host.generate(config, "normal");
		if (config.should_stream && output.length > 0) {
			await this.eventEmit(tavern_events.JS_STREAM_TOKEN_RECEIVED_INCREMENTALLY, output);
			await this.eventEmit(tavern_events.JS_STREAM_TOKEN_RECEIVED_FULLY, output);
		}
		await this.eventEmit(tavern_events.JS_GENERATION_BEFORE_END, output);
		await this.eventEmit(tavern_events.GENERATION_ENDED, output);
		await this.eventEmit(tavern_events.JS_GENERATION_ENDED, output);
		return output;
	}

	async generateRaw(config: GenerateRawConfig = {}): Promise<string> {
		if (!this.host.generate) {
			throw new Error("TavernRuntimeHost does not provide a generate callback");
		}
		await this.eventEmit(tavern_events.GENERATION_STARTED, config);
		await this.eventEmit(tavern_events.JS_GENERATION_STARTED, config);
		const output = await this.host.generate(config, "raw");
		if (config.should_stream && output.length > 0) {
			await this.eventEmit(tavern_events.JS_STREAM_TOKEN_RECEIVED_INCREMENTALLY, output);
			await this.eventEmit(tavern_events.JS_STREAM_TOKEN_RECEIVED_FULLY, output);
		}
		await this.eventEmit(tavern_events.JS_GENERATION_BEFORE_END, output);
		await this.eventEmit(tavern_events.GENERATION_ENDED, output);
		await this.eventEmit(tavern_events.JS_GENERATION_ENDED, output);
		return output;
	}

	// ==================== AUDIO ====================

	private requireAudioHost(method: string) {
		if (!this.host.audio) {
			throw new NotSupportedError(
				`"${method}" is a browser-owned audio capability not supported by this headless host`,
			);
		}
		return this.host.audio;
	}

	async playAudio(type: AudioChannel = "bgm", audio?: AudioTrack): Promise<{ playing: boolean; current?: AudioTrack }> {
		const channel: AudioChannel = type === "ambient" ? "ambient" : "bgm";
		const res = await this.requireAudioHost("playAudio").playAudio(channel, audio);
		await this.eventEmit("audio_play", { type: channel, audio: res.current });
		return res;
	}

	pauseAudio(type: AudioChannel = "bgm"): { playing: boolean; current?: AudioTrack } {
		const channel: AudioChannel = type === "ambient" ? "ambient" : "bgm";
		const res = this.requireAudioHost("pauseAudio").pauseAudio(channel);
		void this.eventEmit("audio_pause", { type: channel });
		return res;
	}

	stopAudio(type: AudioChannel = "bgm"): { playing: boolean; current?: AudioTrack } {
		const channel: AudioChannel = type === "ambient" ? "ambient" : "bgm";
		const res = this.requireAudioHost("stopAudio").stopAudio(channel);
		void this.eventEmit("audio_stop", { type: channel });
		return res;
	}

	getAudioList(type: AudioChannel = "bgm"): AudioTrack[] {
		const channel: AudioChannel = type === "ambient" ? "ambient" : "bgm";
		return this.requireAudioHost("getAudioList").getAudioList(channel);
	}

	insertAudioList(type: AudioChannel = "bgm", list: AudioTrack[] = []): AudioTrack[] {
		const channel: AudioChannel = type === "ambient" ? "ambient" : "bgm";
		return this.requireAudioHost("insertAudioList").insertAudioList(channel, list);
	}

	replaceAudioList(type: AudioChannel = "bgm", list: AudioTrack[] = []): AudioTrack[] {
		const channel: AudioChannel = type === "ambient" ? "ambient" : "bgm";
		return this.requireAudioHost("replaceAudioList").replaceAudioList(channel, list);
	}

	getAudioSettings(type: AudioChannel = "bgm"): AudioSettings {
		const channel: AudioChannel = type === "ambient" ? "ambient" : "bgm";
		return this.requireAudioHost("getAudioSettings").getAudioSettings(channel);
	}

	setAudioSettings(type: AudioChannel = "bgm", settings: Partial<AudioSettings> = {}): AudioSettings {
		const channel: AudioChannel = type === "ambient" ? "ambient" : "bgm";
		return this.requireAudioHost("setAudioSettings").setAudioSettings(channel, settings);
	}

	// ==================== WEB WORKER ====================

	private requireWorkerHost(method: string) {
		if (!this.host.worker) {
			throw new NotSupportedError(`"${method}" is a browser-owned Web Worker capability not supported by this host`);
		}
		return this.host.worker;
	}

	createWorker(scriptOrUrl: string): WorkerHandle {
		return this.requireWorkerHost("createWorker").createWorker(scriptOrUrl);
	}

	async postWorkerMessage(workerId: string, payload: unknown): Promise<{ delivered: boolean; workerId: string }> {
		const res = await this.requireWorkerHost("postWorkerMessage").postWorkerMessage(workerId, payload);
		await this.eventEmit(`worker_message_${workerId}`, payload);
		return res;
	}

	terminateWorker(workerId: string): boolean {
		return this.requireWorkerHost("terminateWorker").terminateWorker(workerId);
	}

	// ==================== IFRAME GLOBALS & SCRIPTS/BUTTONS ====================

	getIframeName(): string {
		return this.host.iframeName ?? "TH-message--0--0";
	}

	getScriptName(): string {
		return this.host.scriptName ?? this.host.getActiveCharacter()?.name ?? "pi-sillytavern-script";
	}

	getScriptId(): string {
		return this.host.scriptId ?? this.host.getActiveCharacter()?.id ?? "pi-sillytavern-script";
	}

	getButtonEvent(buttonName: string): string {
		return `button_${this.getScriptId()}_${String(buttonName ?? "").trim()}`;
	}

	appendInexistentScriptButtons(buttons: ScriptButton[]): ScriptButton[] {
		const current = this.getScriptButtons();
		const existingNames = new Set(current.map((b) => b.name));
		const next = [...current];
		for (const btn of buttons) {
			if (btn && typeof btn.name === "string" && !existingNames.has(btn.name)) {
				next.push({ ...btn });
				existingNames.add(btn.name);
			}
		}
		return this.replaceScriptButtons(next);
	}

	eventOnButton(buttonName: string, listener: EventListenerFn): () => void {
		return this.eventOn(this.getButtonEvent(buttonName), listener);
	}

	initializeGlobal<T = unknown>(name: string, value: T): T {
		const key = String(name);
		this.initializedGlobals.set(key, value);
		const waiters = this.globalWaiters.get(key);
		if (waiters) {
			this.globalWaiters.delete(key);
			for (const w of waiters) {
				if (w.timer) clearTimeout(w.timer);
				w.resolve(value);
			}
		}
		return value;
	}

	waitGlobalInitialized<T = unknown>(name: string, timeoutMs?: number): Promise<T> {
		const key = String(name);
		if (this.initializedGlobals.has(key)) {
			return Promise.resolve(this.initializedGlobals.get(key) as T);
		}
		return new Promise<T>((resolve, reject) => {
			let list = this.globalWaiters.get(key);
			if (!list) {
				list = [];
				this.globalWaiters.set(key, list);
			}
			const waiter: {
				resolve: (val: unknown) => void;
				reject: (err: Error) => void;
				timer?: ReturnType<typeof setTimeout>;
			} = {
				resolve: (val) => resolve(val as T),
				reject,
			};
			if (typeof timeoutMs === "number" && timeoutMs > 0) {
				waiter.timer = setTimeout(() => {
					const cur = this.globalWaiters.get(key);
					if (cur) {
						const filtered = cur.filter((item) => item !== waiter);
						if (filtered.length === 0) this.globalWaiters.delete(key);
						else this.globalWaiters.set(key, filtered);
					}
					reject(new Error(`waitGlobalInitialized timeout for ${key}`));
				}, timeoutMs);
			}
			list.push(waiter);
		});
	}

	getLastValidVariable(path: string, option?: VariableOption): unknown {
		const keyPath = String(path ?? "").trim();
		if (option?.type !== undefined) {
			const scope = assertValidVariableScope(option.type);
			if (!keyPath) return undefined;
			if (scope !== "message") {
				const vars = this.getVariables({ ...option, type: scope });
				return cloneDeep(pathGet(vars, keyPath));
			}
		}
		if (!keyPath) return undefined;
		const messages = this.host.getSession().messages;
		const startIdx =
			typeof option?.message_id === "number"
				? Math.min(normalizeMessageIndex(option.message_id, messages.length), messages.length - 1)
				: option?.message_id === "latest"
					? messages.length - 1
					: Math.min(this.getCurrentMessageId(), messages.length - 1);
		for (let i = startIdx; i >= 0; i--) {
			const vars = this.getEffectiveMessageVariables(messages[i]);
			if (!vars) continue;
			const val = pathGet(vars, keyPath);
			if (val !== undefined) {
				return cloneDeep(val);
			}
		}
		const all = this.getAllVariables(option?.message_id !== undefined ? { message_id: option.message_id } : undefined);
		return cloneDeep(pathGet(all, keyPath));
	}

	// ==================== CROSS-PLUGIN ====================

	getTavernHelperVersion(): string {
		return TAVERN_HELPER_VERSION;
	}

	getExtensionType(name: string): ExtensionType | null {
		if (this.host.getExtensionType) {
			return this.host.getExtensionType(name);
		}
		return resolveBuiltInExtensionType(name);
	}

	isInstalledExtension(name: string): boolean {
		return this.getExtensionType(name) !== null;
	}

	async importRawCharacter(name: string, content: string | Record<string, unknown>): Promise<CharacterCard | null> {
		if (!this.host.importRawCharacter) {
			return null;
		}
		return this.host.importRawCharacter(name, content);
	}

	async reloadIframe(iframeName?: string): Promise<void> {
		if (!this.host.reloadIframe) {
			throw new NotSupportedError('"reloadIframe" is a browser-owned capability not supported by this headless host');
		}
		const target = iframeName ?? this.getIframeName();
		await this.host.reloadIframe(target);
		await this.eventEmit("iframe_reload_requested", target);
	}
}
