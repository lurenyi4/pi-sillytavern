import { BUILT_IN_EXTENSION_NAMES, BUILT_IN_EXTENSION_SETTINGS, TAVERN_HELPER_VERSION } from "../builtin-extensions.ts";
import { parseDecorators } from "../prompt-template/decorators.ts";
import {
	extractStyledHtmlFragments,
	generateJQueryLiteShim,
	generateOpaqueOriginStorageShim,
	generateZodV4Shim,
	replaceFencedCodeBlocks,
} from "./iframe-compat-helpers.ts";
import { iframe_events, type TavernHelper, tavern_events } from "./tavern-helper.ts";

export interface IframeRpcRequest {
	__piStRpc: true;
	kind?: "request";
	id: string;
	method: string;
	args?: unknown[];
}

export interface IframeRpcResponse {
	__piStRpc: true;
	kind: "response";
	id: string;
	result?: unknown;
	error?: { message: string; code?: string };
	/** Server-originated mutation events (e.g. variables_updated, worldinfo_updated) to propagate to subscribed browser iframes. */
	events?: Array<{ event: string; args: unknown[] }>;
}

export interface IframeRpcEventPush {
	__piStRpc: true;
	kind: "event";
	event: string;
	args: unknown[];
}

export type IframeRpcMessage = IframeRpcRequest | IframeRpcResponse | IframeRpcEventPush;

export interface PostMessageTarget {
	postMessage(message: unknown, targetOrigin?: string): void;
}

export interface MessageEventLike {
	data: unknown;
	origin?: string;
	source?: PostMessageTarget | null;
}

export interface MessageEventSource {
	addEventListener(type: "message", listener: (event: MessageEventLike) => void): void;
	removeEventListener(type: "message", listener: (event: MessageEventLike) => void): void;
}

interface PendingRpcEntry {
	id: string;
	targetId?: string;
	sourceTarget: PostMessageTarget;
	cancelled: boolean;
	reject: (err: Error) => void;
}

function createRpcLifecycleError(message: string, code: string): Error & { code: string } {
	const err = new Error(message) as Error & { code: string };
	err.code = code;
	return err;
}

/**
 * Explicit default allowlist of `TavernHelper` methods callable from sandboxed iframes.
 * Any method not present in this set is rejected by `IframeRpcHost`.
 */
export const IFRAME_RPC_ALLOWED_METHODS: readonly string[] = Object.freeze([
	// Chat messages
	"getChatMessages",
	"getOriginalTurn",
	"lookupOriginalTurns",
	"setChatMessages",
	"createChatMessages",
	"deleteChatMessages",
	"rotateChatMessages",
	"getLastMessageId",
	"getCurrentMessageId",
	"formatAsTavernRegexedString",
	// Regexes & Script buttons
	"getTavernRegexes",
	"replaceTavernRegexes",
	"isCharacterTavernRegexesEnabled",
	"getScriptButtons",
	"replaceScriptButtons",
	"appendInexistentScriptButtons",
	"getScriptName",
	"getScriptId",
	"getIframeName",
	"getButtonEvent",
	// Variables
	"getVariables",
	"getAllVariables",
	"getLastValidVariable",
	"replaceVariables",
	"insertOrAssignVariables",
	"insertVariables",
	"setVariable",
	"deleteVariable",
	// Worldbook / Lorebook
	"getWorldbookNames",
	"getGlobalWorldbookNames",
	"getWorldbook",
	"createWorldbook",
	"deleteWorldbook",
	"replaceWorldbook",
	"createOrReplaceWorldbook",
	"createWorldbookEntries",
	"deleteWorldbookEntries",
	"getLorebookEntries",
	"setLorebookEntries",
	"createLorebookEntries",
	"deleteLorebookEntries",
	"getCharWorldbookNames",
	// Character & Preset
	"getCharacter",
	"getPreset",
	"getPresetNames",
	// Prompt injection
	"injectPrompts",
	"uninjectPrompts",
	"getInjectedPrompts",
	// Events
	"eventEmit",
	"__subscribeEvent",
	"__unsubscribeEvent",
	// Macros, EJS & Slash commands
	"substitudeMacros",
	"substituteMacros",
	"registerMacroLike",
	"unregisterMacroLike",
	"triggerSlash",
	"triggerSlashWithResult",
	"__evalEjsTemplate",
	// Audio
	"playAudio",
	"pauseAudio",
	"stopAudio",
	"getAudioList",
	"insertAudioList",
	"replaceAudioList",
	"getAudioSettings",
	"setAudioSettings",
	// Web Worker
	"createWorker",
	"postWorkerMessage",
	"terminateWorker",
	// Cross-plugin
	"getExtensionType",
	"isInstalledExtension",
	"getTavernHelperVersion",
	"importRawCharacter",
	"reloadIframe",
	"initializeGlobal",
	"waitGlobalInitialized",
	// Generation
	"generate",
	"generateRaw",
]);

/** Backwards-compatible alias for `IFRAME_RPC_ALLOWED_METHODS`. */
export const DEFAULT_ALLOWED_RPC_METHODS: readonly string[] = IFRAME_RPC_ALLOWED_METHODS;

export interface IframeRpcHostOptions {
	/** Custom allowlist of callable methods. Defaults to `DEFAULT_ALLOWED_RPC_METHODS`. */
	allowedMethods?: Iterable<string>;
	/** Optional list of allowed `postMessage` origins (e.g. `["null"]` for sandboxed iframes). */
	allowedOrigins?: string[];
	/** Target origin passed to `target.postMessage(msg, targetOrigin)`. Default: `"*"`. */
	postMessageTargetOrigin?: string;
}

function isRpcRequest(data: unknown): data is IframeRpcRequest {
	if (typeof data !== "object" || data === null) return false;
	const obj = data as Record<string, unknown>;
	return (
		obj.__piStRpc === true &&
		typeof obj.id === "string" &&
		typeof obj.method === "string" &&
		(obj.kind === undefined || obj.kind === "request")
	);
}

/**
 * Host-side JSON-RPC router for sandboxed `<iframe sandbox="allow-scripts">` widgets.
 * Enforces an explicit method allowlist and bridges `TavernHelper` events to connected iframes.
 */
export class IframeRpcHost {
	private readonly helper: TavernHelper;
	private readonly allowedMethods: Set<string>;
	private readonly allowedOrigins?: Set<string>;
	private readonly targetOrigin: string;
	private readonly targets = new Map<string, PostMessageTarget>();
	private readonly targetSubscriptions = new Map<string, Map<string, () => void>>();
	private readonly pendingRequests = new Set<PendingRpcEntry>();
	private readonly messageCleanups = new Set<() => void>();
	private disposed = false;
	private nextTargetSeq = 0;

	constructor(helper: TavernHelper, options: IframeRpcHostOptions = {}) {
		this.helper = helper;
		this.allowedMethods = new Set(options.allowedMethods ?? DEFAULT_ALLOWED_RPC_METHODS);
		this.allowedOrigins = options.allowedOrigins ? new Set(options.allowedOrigins) : undefined;
		this.targetOrigin = options.postMessageTargetOrigin ?? "*";
	}

	get isDisposed(): boolean {
		return this.disposed;
	}

	get targetCount(): number {
		return this.targets.size;
	}

	get subscriptionCount(): number {
		let total = 0;
		for (const subs of this.targetSubscriptions.values()) {
			total += subs.size;
		}
		return total;
	}

	get pendingRequestCount(): number {
		return this.pendingRequests.size;
	}

	registerTarget(targetId: string, target: PostMessageTarget): () => void {
		if (this.disposed) {
			throw createRpcLifecycleError("IframeRpcHost has been disposed", "HOST_DISPOSED");
		}
		this.targets.set(targetId, target);
		return () => this.unregisterTarget(targetId);
	}

	/**
	 * Attaches a `message` event listener to a browser/host event source and tracks
	 * it for automatic removal when `dispose()` is called.
	 */
	attachMessageTarget(
		eventSource: MessageEventSource,
		resolveTarget?: (event: MessageEventLike) => { target: PostMessageTarget; targetId?: string } | null,
	): () => void {
		if (this.disposed) {
			throw createRpcLifecycleError("IframeRpcHost has been disposed", "HOST_DISPOSED");
		}
		const listener = (event: MessageEventLike): void => {
			if (this.disposed) return;
			const resolved = resolveTarget ? resolveTarget(event) : event.source ? { target: event.source } : null;
			if (!resolved) return;
			void this.handleMessage(event.data, resolved.target, {
				targetId: resolved.targetId,
				origin: event.origin,
			}).catch(() => {
				// Expected when host is disposed or target disconnects mid-flight
			});
		};
		eventSource.addEventListener("message", listener);
		let detached = false;
		const detach = (): void => {
			if (detached) return;
			detached = true;
			this.messageCleanups.delete(detach);
			eventSource.removeEventListener("message", listener);
		};
		this.messageCleanups.add(detach);
		return detach;
	}

	unregisterTarget(targetId: string): void {
		const removedTarget = this.targets.get(targetId);
		this.targets.delete(targetId);
		const subs = this.targetSubscriptions.get(targetId);
		if (subs) {
			for (const unsub of subs.values()) {
				unsub();
			}
			this.targetSubscriptions.delete(targetId);
		}
		const disconnectErr = createRpcLifecycleError(`Iframe target "${targetId}" disconnected`, "TARGET_DISCONNECTED");
		for (const entry of Array.from(this.pendingRequests)) {
			if (entry.targetId === targetId || (removedTarget !== undefined && entry.sourceTarget === removedTarget)) {
				entry.cancelled = true;
				this.pendingRequests.delete(entry);
				entry.reject(disconnectErr);
			}
		}
	}

	dispose(): void {
		if (this.disposed) return;
		this.disposed = true;

		for (const detach of Array.from(this.messageCleanups)) {
			detach();
		}
		this.messageCleanups.clear();

		const disposeErr = createRpcLifecycleError("IframeRpcHost disposed", "HOST_DISPOSED");
		for (const entry of Array.from(this.pendingRequests)) {
			entry.cancelled = true;
			this.pendingRequests.delete(entry);
			entry.reject(disposeErr);
		}

		const allTargetIds = new Set<string>([...this.targets.keys(), ...this.targetSubscriptions.keys()]);
		for (const targetId of allTargetIds) {
			const subs = this.targetSubscriptions.get(targetId);
			if (subs) {
				for (const unsub of subs.values()) {
					unsub();
				}
			}
		}
		this.targetSubscriptions.clear();
		this.targets.clear();
	}

	/**
	 * Handles a single incoming `postMessage` payload from an iframe target.
	 * Returns the response object (in addition to posting it back to `sourceTarget`).
	 */
	async handleMessage(
		data: unknown,
		sourceTarget: PostMessageTarget,
		options?: { targetId?: string; origin?: string; allowSubscriptions?: boolean },
	): Promise<IframeRpcResponse | null> {
		if (!isRpcRequest(data)) {
			return null;
		}
		if (this.disposed) {
			throw createRpcLifecycleError("IframeRpcHost has been disposed", "HOST_DISPOSED");
		}

		const sendResponse = (response: IframeRpcResponse): IframeRpcResponse => {
			if (!this.disposed) {
				sourceTarget.postMessage(response, this.targetOrigin);
			}
			return response;
		};

		if (this.allowedOrigins && (!options?.origin || !this.allowedOrigins.has(options.origin))) {
			const originLabel = options?.origin === undefined ? "<missing>" : options.origin;
			return sendResponse({
				__piStRpc: true,
				kind: "response",
				id: data.id,
				error: { message: `Origin "${originLabel}" is not allowed`, code: "ORIGIN_DENIED" },
			});
		}

		if (!this.allowedMethods.has(data.method)) {
			return sendResponse({
				__piStRpc: true,
				kind: "response",
				id: data.id,
				error: { message: `RPC method "${data.method}" is not allowed`, code: "METHOD_NOT_ALLOWED" },
			});
		}

		const args = Array.isArray(data.args) ? data.args : [];
		const resolvedTargetId = options?.targetId ?? this.findTargetId(sourceTarget);

		try {
			if (data.method === "__subscribeEvent") {
				if (options?.allowSubscriptions === false) {
					return sendResponse({
						__piStRpc: true,
						kind: "response",
						id: data.id,
						error: {
							message: "Event subscriptions are not supported on stateless RPC; subscribe in the browser host",
							code: "NOT_SUPPORTED",
						},
					});
				}
				const eventName = String(args[0] ?? "");
				const targetId = options?.targetId ?? this.findOrAssignTargetId(sourceTarget);
				this.subscribeTargetToEvent(targetId, sourceTarget, eventName);
				return sendResponse({ __piStRpc: true, kind: "response", id: data.id, result: true });
			}

			if (data.method === "__unsubscribeEvent") {
				if (options?.allowSubscriptions === false) {
					return sendResponse({
						__piStRpc: true,
						kind: "response",
						id: data.id,
						error: {
							message:
								"Event unsubscriptions are not supported on stateless RPC; manage subscriptions in the browser host",
							code: "NOT_SUPPORTED",
						},
					});
				}
				const eventName = String(args[0] ?? "");
				const targetId = options?.targetId ?? this.findTargetId(sourceTarget);
				if (targetId) {
					this.unsubscribeTargetFromEvent(targetId, eventName);
				}
				return sendResponse({ __piStRpc: true, kind: "response", id: data.id, result: true });
			}

			if (data.method === "__evalEjsTemplate") {
				const template = String(args[0] ?? "");
				const extraGlobals =
					typeof args[1] === "object" && args[1] !== null && !Array.isArray(args[1])
						? (args[1] as Record<string, unknown>)
						: undefined;
				const rendered = await this.runTrackedRpc(data.id, resolvedTargetId, sourceTarget, () =>
					this.helper.evalEjsTemplate(template, extraGlobals),
				);
				return sendResponse({ __piStRpc: true, kind: "response", id: data.id, result: rendered });
			}

			const fn = (this.helper as unknown as Record<string, unknown>)[data.method];
			if (typeof fn !== "function") {
				return sendResponse({
					__piStRpc: true,
					kind: "response",
					id: data.id,
					error: { message: `RPC method "${data.method}" is not implemented`, code: "METHOD_NOT_FOUND" },
				});
			}

			const result = await this.runTrackedRpc(data.id, resolvedTargetId, sourceTarget, () =>
				(fn as (...callArgs: unknown[]) => unknown).apply(this.helper, args),
			);
			return sendResponse({
				__piStRpc: true,
				kind: "response",
				id: data.id,
				result,
			});
		} catch (err) {
			if (
				err &&
				typeof err === "object" &&
				"code" in err &&
				((err as { code?: unknown }).code === "HOST_DISPOSED" ||
					(err as { code?: unknown }).code === "TARGET_DISCONNECTED")
			) {
				throw err;
			}
			const message = err instanceof Error ? err.message : String(err);
			const code =
				err && typeof err === "object" && "code" in err && typeof (err as { code?: unknown }).code === "string"
					? (err as { code: string }).code
					: "EXECUTION_ERROR";
			return sendResponse({
				__piStRpc: true,
				kind: "response",
				id: data.id,
				error: { message, code },
			});
		}
	}

	private runTrackedRpc<T>(
		id: string,
		targetId: string | undefined,
		sourceTarget: PostMessageTarget,
		work: () => T | Promise<T>,
	): Promise<T> {
		return new Promise<T>((resolve, reject) => {
			const entry: PendingRpcEntry = {
				id,
				targetId,
				sourceTarget,
				cancelled: false,
				reject,
			};
			this.pendingRequests.add(entry);

			Promise.resolve()
				.then(work)
				.then(
					(value) => {
						this.pendingRequests.delete(entry);
						if (!entry.cancelled && !this.disposed) {
							resolve(value);
						}
					},
					(err) => {
						this.pendingRequests.delete(entry);
						if (!entry.cancelled && !this.disposed) {
							reject(err);
						}
					},
				);
		});
	}

	private findTargetId(target: PostMessageTarget): string | undefined {
		for (const [id, existing] of this.targets.entries()) {
			if (existing === target) return id;
		}
		return undefined;
	}

	private findOrAssignTargetId(target: PostMessageTarget): string {
		const existingId = this.findTargetId(target);
		if (existingId) return existingId;
		let generated = `iframe-${++this.nextTargetSeq}`;
		while (this.targets.has(generated)) {
			generated = `iframe-${++this.nextTargetSeq}`;
		}
		this.targets.set(generated, target);
		return generated;
	}

	private subscribeTargetToEvent(targetId: string, target: PostMessageTarget, eventName: string): void {
		if (this.disposed || !eventName) return;
		if (!this.targets.has(targetId)) {
			this.targets.set(targetId, target);
		}
		let subs = this.targetSubscriptions.get(targetId);
		if (!subs) {
			subs = new Map();
			this.targetSubscriptions.set(targetId, subs);
		}
		if (subs.has(eventName)) return;

		const unsub = this.helper.eventOn(eventName, (...eventArgs: unknown[]) => {
			if (this.disposed || !this.targetSubscriptions.get(targetId)?.has(eventName)) return;
			const push: IframeRpcEventPush = {
				__piStRpc: true,
				kind: "event",
				event: eventName,
				args: eventArgs,
			};
			target.postMessage(push, this.targetOrigin);
		});
		subs.set(eventName, unsub);
	}

	private unsubscribeTargetFromEvent(targetId: string, eventName: string): void {
		const subs = this.targetSubscriptions.get(targetId);
		if (!subs) return;
		const unsub = subs.get(eventName);
		if (unsub) {
			unsub();
			subs.delete(eventName);
		}
		if (subs.size === 0) {
			this.targetSubscriptions.delete(targetId);
		}
	}
}

export interface IframeContextSnapshot {
	chatId?: string;
	characterId?: string;
	characterName?: string;
	userName?: string;
	chatMessages?: Array<{ name?: string; is_user?: boolean; mes?: string }>;
	charWorldbooks?: { primary: string | null; additional: string[] };
	worldbookNames?: string[];
	globalWorldbookNames?: string[];
}

export interface IframeClientShimOptions {
	/** Timeout in ms for pending RPC requests inside the iframe. Default: 10000. */
	timeoutMs?: number;
	/** Target origin used for `window.parent.postMessage`. Default: `"*"`. */
	targetOrigin?: string;
	/** Optional script ID for Tavern Helper script runner iframes. */
	scriptId?: string;
	/** Optional script name for Tavern Helper script runner iframes. */
	scriptName?: string;
	/** Optional iframe name for `getIframeName()`. */
	iframeName?: string;
	/** Optional initial context snapshot for `SillyTavern.getContext()`. */
	contextSnapshot?: IframeContextSnapshot;
	/** Optional explicit host origin (e.g. `http://127.0.0.1:3000`) for loading `/vendor/vue.global.prod.js` in opaque-origin srcdoc iframes. */
	vendorBaseUrl?: string;
}

export interface InitialIframeStorageSnapshot {
	local?: Record<string, string>;
	session?: Record<string, string>;
}

export function safeJsonForInlineScript(value: unknown): string {
	return JSON.stringify(value)
		.replace(/</g, "\\u003c")
		.replace(/>/g, "\\u003e")
		.replace(/\u2028/g, "\\u2028")
		.replace(/\u2029/g, "\\u2029");
}

const STORAGE_BOOTSTRAP_TAG_RE =
	/<script\s+data-pi-st-storage-bootstrap><\/script>|<script\s+data-pi-st-storage-bootstrap>[\s\S]*?<\/script>/i;

/**
 * Synchronously injects a pre-escaped `window.__piStInitialStorage` bootstrap `<script>`
 * into an iframe `srcdoc` HTML document BEFORE the client shim executes, eliminating
 * post-`load` hydration races for top-level ESM/classic scripts.
 */
export function injectInitialIframeStorage(html: string, initialStorage: InitialIframeStorageSnapshot): string {
	const cleaned = html.replace(STORAGE_BOOTSTRAP_TAG_RE, "");
	const hasLocal = Boolean(initialStorage.local && Object.keys(initialStorage.local).length > 0);
	const hasSession = Boolean(initialStorage.session && Object.keys(initialStorage.session).length > 0);
	if (!hasLocal && !hasSession) {
		return cleaned;
	}
	const payload = safeJsonForInlineScript({
		...(hasLocal ? { local: initialStorage.local } : {}),
		...(hasSession ? { session: initialStorage.session } : {}),
	}).replace(/<\/(script)/gi, "<\\/$1");
	const bootstrapTag = `<script data-pi-st-storage-bootstrap>window.__piStInitialStorage=${payload};</script>`;
	if (/<head\b[^>]*>/i.test(cleaned)) {
		return cleaned.replace(/<head\b[^>]*>/i, (match) => `${match}\n${bootstrapTag}`);
	}
	if (/<script\b/i.test(cleaned)) {
		return cleaned.replace(/<script\b/i, `${bootstrapTag}\n<script`);
	}
	return `${bootstrapTag}\n${cleaned}`;
}

/**
 * Generates a lightweight, zero-dependency inline JS shim to inject into sandboxed iframe HTML.
 * Exposes `window.TavernHelper` and global JS-Slash-Runner aliases backed by `window.parent.postMessage` Promises.
 */
export function generateIframeClientShim(options: IframeClientShimOptions = {}): string {
	const timeoutMs = options.timeoutMs ?? 10000;
	const targetOrigin = safeJsonForInlineScript(options.targetOrigin ?? "*");
	const rpcMethods = safeJsonForInlineScript(DEFAULT_ALLOWED_RPC_METHODS.filter((m) => !m.startsWith("__")));
	const eventsJson = safeJsonForInlineScript(tavern_events);
	const iframeEventsJson = safeJsonForInlineScript(iframe_events);
	const extensionNamesJson = safeJsonForInlineScript(BUILT_IN_EXTENSION_NAMES);
	const extensionSettingsJson = safeJsonForInlineScript(BUILT_IN_EXTENSION_SETTINGS);
	const scriptIdJson = safeJsonForInlineScript(options.scriptId ?? "");
	const scriptNameJson = safeJsonForInlineScript(options.scriptName ?? "");
	const iframeNameJson = safeJsonForInlineScript(options.iframeName ?? "");
	const contextSnapshotJson = safeJsonForInlineScript(options.contextSnapshot ?? {});
	const tavernHelperVersionJson = safeJsonForInlineScript(TAVERN_HELPER_VERSION);
	const storageNamespaceJson = safeJsonForInlineScript(
		`${options.contextSnapshot?.characterId || "global"}:${options.scriptId || options.iframeName || "iframe"}`,
	);
	const storageShim = generateOpaqueOriginStorageShim();
	const jqueryShim = generateJQueryLiteShim();
	const zodShim = generateZodV4Shim();

	return `(function () {
	if (window.__piStShimInstalled) return;
	window.__piStShimInstalled = true;
	// Remap deprecated "unload" listeners to "pagehide" to avoid Chromium Permissions-Policy console errors
	if (typeof window.addEventListener === "function") {
		var origAddEventListener = window.addEventListener.bind(window);
		window.addEventListener = function (type, listener, options) {
			return origAddEventListener(type === "unload" ? "pagehide" : type, listener, options);
		};
	}
	if (typeof window.removeEventListener === "function") {
		var origRemoveEventListener = window.removeEventListener.bind(window);
		window.removeEventListener = function (type, listener, options) {
			return origRemoveEventListener(type === "unload" ? "pagehide" : type, listener, options);
		};
	}
	if (typeof HTMLElement !== "undefined" && HTMLElement.prototype && typeof HTMLElement.prototype.focus === "function") {
		var origElemFocus = HTMLElement.prototype.focus;
		HTMLElement.prototype.focus = function (opts) {
			try {
				if (
					typeof document !== "undefined" &&
					!document.hasFocus() &&
					typeof navigator !== "undefined" &&
					navigator.userActivation &&
					!navigator.userActivation.isActive
				) {
					return;
				}
			} catch (_fErr) {}
			return origElemFocus.apply(this, arguments);
		};
	}
	var pending = new Map();
	var listeners = new Map();
	var reqCounter = 0;
	var disposed = false;
	var TARGET_ORIGIN = ${targetOrigin};
	var STORAGE_NAMESPACE = ${storageNamespaceJson};
	var TIMEOUT_MS = ${timeoutMs};
	var GENERATE_TIMEOUT_MS = Math.max(TIMEOUT_MS, 120000);
	var stContextRef = null;
	${storageShim}

	function sanitizeForPostMessage(val, depth, seen, budget) {
		var d = depth || 0;
		var state = budget || { nodes: 0 };
		state.nodes++;
		if (state.nodes > 20000) return undefined;
		if (val === null || val === undefined) return val;
		var t = typeof val;
		if (t === "string" || t === "number" || t === "boolean") return val;
		if (t === "function" || t === "symbol" || t === "bigint") return undefined;
		if (d > 12) return undefined;
		try {
			if (typeof val.then === "function") return undefined;
			if (typeof Node !== "undefined" && val instanceof Node) return undefined;
			if (val instanceof Date) return val.toISOString();
			if (val instanceof RegExp) return val.toString();
		} catch (_inspectErr) {
			return undefined;
		}
		var ancestors = seen || new Set();
		if (ancestors.has(val)) return undefined;
		if (Array.isArray(val)) {
			ancestors.add(val);
			try {
				var arr = [];
				var arrLen = 0;
				try { arrLen = val.length; } catch (_lenErr) { return []; }
				for (var i = 0; i < arrLen; i++) {
					if (state.nodes >= 20000) break;
					try {
						arr.push(sanitizeForPostMessage(val[i], d + 1, ancestors, state));
					} catch (_arrErr) {
						arr.push(undefined);
					}
				}
				return arr;
			} finally {
				ancestors.delete(val);
			}
		}
		if (t === "object") {
			ancestors.add(val);
			try {
				var out = {};
				var ks = [];
				try { ks = Object.keys(val); } catch (_e) { return {}; }
				for (var k = 0; k < ks.length; k++) {
					if (state.nodes >= 20000) break;
					var key = ks[k];
					try {
						var v = sanitizeForPostMessage(val[key], d + 1, ancestors, state);
						if (v !== undefined) out[key] = v;
					} catch (_e2) {}
				}
				return out;
			} finally {
				ancestors.delete(val);
			}
		}
		return undefined;
	}

	function callRpc(method, args) {
		if (disposed) {
			return Promise.reject(new Error("TavernHelper RPC bridge disposed"));
		}
		return new Promise(function (resolve, reject) {
			var id = "rpc-" + (++reqCounter) + "-" + Date.now();
			var effectiveTimeout = method === "generate" || method === "generateRaw" ? GENERATE_TIMEOUT_MS : TIMEOUT_MS;
			var timer = setTimeout(function () {
				pending.delete(id);
				reject(new Error("TavernHelper RPC timeout for " + method));
			}, effectiveTimeout);
			pending.set(id, { resolve: resolve, reject: reject, timer: timer });
			try {
				var safeArgs = sanitizeForPostMessage(args || [], 0);
				window.parent.postMessage({ __piStRpc: true, kind: "request", id: id, method: method, args: safeArgs }, TARGET_ORIGIN);
			} catch (err) {
				clearTimeout(timer);
				pending.delete(id);
				reject(err);
			}
		});
	}

	function onBridgeMessage(event) {
		if (disposed) return;
		var data = event && event.data;
		if (!data || data.__piStRpc !== true) return;
		if (data.kind === "storage_hydrate" && typeof window.__piStHydrateStorage === "function") {
			window.__piStHydrateStorage(data.entries, data.scope);
			return;
		}
		if (data.kind === "context_sync" && stContextRef) {
			if (Array.isArray(data.chatMessages)) {
				stContextRef.chat = data.chatMessages.slice();
			}
			if (typeof data.characterName === "string" && data.characterName) {
				stContextRef.name2 = data.characterName;
			}
			if (typeof data.userName === "string" && data.userName) {
				stContextRef.name1 = data.userName;
			}
			return;
		}
		if (data.kind === "global_available" && typeof data.name === "string") {
			handleRemoteGlobalAvailable(data.name, data.methods, data.snapshot);
			return;
		}
		if (data.kind === "global_removed" && typeof data.name === "string") {
			handleRemoteGlobalRemoved(data.name);
			return;
		}
		if (data.kind === "global_not_found" && typeof data.name === "string") {
			handleRemoteGlobalNotFound(data.name);
			return;
		}
		if (data.kind === "global_invoke" && typeof data.id === "string" && typeof data.name === "string") {
			handleGlobalInvoke(data.id, data.name, data.method, data.args);
			return;
		}
		if (data.kind === "global_call_result" && typeof data.id === "string") {
			handleGlobalCallResult(data.id, data.result, data.error);
			return;
		}
		if (data.kind === "response" && pending.has(data.id)) {
			var entry = pending.get(data.id);
			pending.delete(data.id);
			clearTimeout(entry.timer);
			if (data.error) {
				entry.reject(new Error(data.error.message || "RPC error"));
			} else {
				entry.resolve(data.result);
			}
			return;
		}
		if (data.kind === "event" && listeners.has(data.event)) {
			var list = listeners.get(data.event).slice();
			var eventArgs = Array.isArray(data.args) ? data.args : [];
			for (var i = 0; i < list.length; i++) {
				var item = list[i];
				if (item.once) {
					removeListener(data.event, item.fn);
				}
				try {
					item.fn.apply(null, eventArgs);
				} catch (_e) {}
			}
		}
	}

	window.addEventListener("message", onBridgeMessage);

	function addListener(event, fn, once) {
		var list = listeners.get(event);
		if (!list) {
			list = [];
			listeners.set(event, list);
			callRpc("__subscribeEvent", [event]).catch(function () {});
		}
		list.push({ fn: fn, once: !!once });
		var unsub = function () { removeListener(event, fn); };
		unsub.stop = unsub;
		return unsub;
	}

	function removeListener(event, fn) {
		var list = listeners.get(event);
		if (!list) return;
		var next = list.filter(function (item) { return item.fn !== fn; });
		if (next.length === 0) {
			listeners.delete(event);
			callRpc("__unsubscribeEvent", [event]).catch(function () {});
		} else {
			listeners.set(event, next);
		}
	}

	var helper = {
		eventOn: function (event, fn) { return addListener(event, fn, false); },
		eventOnce: function (event, fn) { return addListener(event, fn, true); },
		eventOff: function (event, fn) { removeListener(event, fn); },
		eventRemoveListener: function (event, fn) { removeListener(event, fn); },
		eventClearEvent: function (event) {
			listeners.delete(event);
			callRpc("__unsubscribeEvent", [event]).catch(function () {});
		},
		eventClearAll: function () {
			var keys = Array.from(listeners.keys());
			listeners.clear();
			for (var i = 0; i < keys.length; i++) {
				callRpc("__unsubscribeEvent", [keys[i]]).catch(function () {});
			}
		},
		eventOnButton: function (buttonName, fn) {
			var activeUnsub = null;
			var cancelled = false;
			callRpc("getButtonEvent", [buttonName]).then(function (evName) {
				if (cancelled || !evName) return;
				activeUnsub = addListener(evName, fn, false);
			}).catch(function () {});
			var unsubBtn = function () {
				cancelled = true;
				if (activeUnsub) activeUnsub();
			};
			unsubBtn.stop = unsubBtn;
			return unsubBtn;
		},
		errorCatched: function (fn) {
			if (typeof fn !== "function") return fn;
			return function () {
				try {
					var res = fn.apply(this, arguments);
					if (res && typeof res.catch === "function") {
						return res.catch(function (err) {
							if (window.toastr && window.toastr.error) window.toastr.error(err && err.message ? err.message : String(err));
							return undefined;
						});
					}
					return res;
				} catch (err) {
					if (window.toastr && window.toastr.error) window.toastr.error(err && err.message ? err.message : String(err));
					return undefined;
				}
			};
		}
	};

	var methods = ${rpcMethods};
	for (var i = 0; i < methods.length; i++) {
		(function (methodName) {
			helper[methodName] = function () {
				return callRpc(methodName, Array.prototype.slice.call(arguments));
			};
		})(methods[i]);
	}
	helper.setChatMessage = function (messageOrField, messageId, options) {
		if (typeof messageOrField === "object" && messageOrField !== null && !Array.isArray(messageOrField)) {
			var entry = Object.assign({ message_id: messageId !== undefined ? messageId : messageOrField.message_id }, messageOrField);
			return callRpc("setChatMessages", [[entry], options]);
		}
		return callRpc("setChatMessages", [[{ message_id: messageId, message: String(messageOrField == null ? "" : messageOrField) }], options]);
	};
	helper.updateVariablesWith = function (updater, option) {
		var scopeOpt = option || { type: "chat" };
		return callRpc("getVariables", [scopeOpt]).then(function (current) {
			var draft = window._ ? window._.cloneDeep(current || {}) : Object.assign({}, current || {});
			var next = typeof updater === "function" ? updater(draft) : draft;
			var resolved = next === undefined ? draft : next;
			return callRpc("replaceVariables", [resolved, scopeOpt]);
		});
	};
	var LOCAL_SCRIPT_ID = ${scriptIdJson};
	var LOCAL_SCRIPT_NAME = ${scriptNameJson};
	var LOCAL_IFRAME_NAME = ${iframeNameJson};
	var LOCAL_TAVERN_HELPER_VERSION = ${tavernHelperVersionJson};
	var INITIAL_CONTEXT_SNAPSHOT = ${contextSnapshotJson};
	if (LOCAL_SCRIPT_ID) {
		helper.getScriptId = function () { return LOCAL_SCRIPT_ID; };
	}
	if (LOCAL_SCRIPT_NAME) {
		helper.getScriptName = function () { return LOCAL_SCRIPT_NAME; };
	}
	if (LOCAL_IFRAME_NAME) {
		helper.getIframeName = function () { return LOCAL_IFRAME_NAME; };
	}
	helper.getTavernHelperVersion = function () { return LOCAL_TAVERN_HELPER_VERSION; };
	if (INITIAL_CONTEXT_SNAPSHOT && INITIAL_CONTEXT_SNAPSHOT.charWorldbooks) {
		helper.getCharWorldbookNames = function (target) {
			if (!target || target === "current") {
				return {
					primary: INITIAL_CONTEXT_SNAPSHOT.charWorldbooks.primary || null,
					additional: Array.isArray(INITIAL_CONTEXT_SNAPSHOT.charWorldbooks.additional)
						? INITIAL_CONTEXT_SNAPSHOT.charWorldbooks.additional.slice()
						: []
				};
			}
			return callRpc("getCharWorldbookNames", [target]);
		};
	}
	if (INITIAL_CONTEXT_SNAPSHOT && Array.isArray(INITIAL_CONTEXT_SNAPSHOT.worldbookNames)) {
		helper.getWorldbookNames = function () {
			return INITIAL_CONTEXT_SNAPSHOT.worldbookNames.slice();
		};
	}
	if (INITIAL_CONTEXT_SNAPSHOT && Array.isArray(INITIAL_CONTEXT_SNAPSHOT.globalWorldbookNames)) {
		helper.getGlobalWorldbookNames = function () {
			return INITIAL_CONTEXT_SNAPSHOT.globalWorldbookNames.slice();
		};
	}

	// ==================== initializeGlobal / waitGlobalInitialized (cross-iframe hub) ====================
	var initializedGlobals = new Map(), remoteGlobals = new Set();
	var fallbackGlobals = new Map();
	var globalWaiters = new Map();
	var globalCallPending = new Map();
	var globalCallSeq = 0;

	function extractGlobalDescriptor(value) {
		var methods = [];
		var snapshot = {};
		if (value && (typeof value === "object" || typeof value === "function")) {
			var seen = Object.create(null);
			var cur = value;
			var depth = 0;
			while (cur && cur !== Object.prototype && cur !== Function.prototype && depth < 4) {
				var names = [];
				try { names = Object.getOwnPropertyNames(cur); } catch (_e) { names = []; }
				for (var i = 0; i < names.length; i++) {
					var k = names[i];
					if (k === "constructor" || k === "__proto__" || k === "prototype" || seen[k]) continue;
					seen[k] = true;
					try {
						var v = value[k];
						if (typeof v === "function") {
							methods.push(k);
						} else if (v === null || typeof v === "string" || typeof v === "number" || typeof v === "boolean") {
							snapshot[k] = v;
						} else if (typeof v === "object") {
							try { snapshot[k] = JSON.parse(JSON.stringify(v)); } catch (_j) {}
						}
					} catch (_e2) {}
				}
				cur = Object.getPrototypeOf(cur);
				depth++;
			}
		}
		return { methods: methods, snapshot: snapshot };
	}

	function callRemoteGlobalMethod(globalName, methodName, args) {
		if (disposed) {
			return Promise.reject(new Error("TavernHelper RPC bridge disposed"));
		}
		return new Promise(function (resolve, reject) {
			var id = "gcall-" + (++globalCallSeq) + "-" + Date.now();
			var timer = setTimeout(function () {
				globalCallPending.delete(id);
				reject(new Error("Cross-iframe global call timeout: " + globalName + "." + methodName));
			}, TIMEOUT_MS);
			globalCallPending.set(id, { resolve: resolve, reject: reject, timer: timer });
			try {
				window.parent.postMessage({
					__piStRpc: true,
					kind: "global_call",
					id: id,
					name: globalName,
					method: methodName,
					args: sanitizeForPostMessage(args || [], 0)
				}, TARGET_ORIGIN);
			} catch (err) {
				clearTimeout(timer);
				globalCallPending.delete(id);
				reject(err);
			}
		});
	}

	function isForbiddenKey(key) {
		return key === "__proto__" || key === "constructor" || key === "prototype";
	}

	function splitPath(path) {
		if (Array.isArray(path)) {
			var arrSegs = [];
			for (var ai = 0; ai < path.length; ai++) {
				arrSegs.push(String(path[ai]));
			}
			return arrSegs;
		}
		var str = String(path == null ? "" : path).trim();
		if (str === "") return [];
		var segments = [];
		var i = 0;
		while (i < str.length) {
			if (str[i] === ".") {
				i++;
				continue;
			}
			if (str[i] === "[") {
				i++;
				var quote = str[i] === "'" || str[i] === '"' ? str[i] : null;
				var seg = "";
				if (quote) {
					i++;
					while (i < str.length && str[i] !== quote) {
						if (str[i] === "\\\\" && i + 1 < str.length) {
							i++;
						}
						seg += str[i++];
					}
					if (str[i] === quote) i++;
					while (i < str.length && str[i] !== "]") i++;
					if (str[i] === "]") i++;
				} else {
					while (i < str.length && str[i] !== "]") {
						seg += str[i++];
					}
					if (str[i] === "]") i++;
					seg = seg.trim();
				}
				if (seg.length > 0) segments.push(seg);
			} else {
				var plainSeg = "";
				while (i < str.length && str[i] !== "." && str[i] !== "[") {
					plainSeg += str[i++];
				}
				if (plainSeg.length > 0) segments.push(plainSeg);
			}
		}
		return segments;
	}

	function hasForbiddenSegment(segments) {
		for (var i = 0; i < segments.length; i++) {
			if (isForbiddenKey(segments[i])) return true;
		}
		return false;
	}

	function localGetMvuVariable(mvuData, path, defaultOrOpts) {
		var hasOpts = defaultOrOpts && typeof defaultOrOpts === "object" && !Array.isArray(defaultOrOpts) &&
			(Object.prototype.hasOwnProperty.call(defaultOrOpts, "default_value") || Object.prototype.hasOwnProperty.call(defaultOrOpts, "category"));
		var defVal = hasOpts ? defaultOrOpts.default_value : defaultOrOpts;
		var category = hasOpts && typeof defaultOrOpts.category === "string" ? defaultOrOpts.category : null;
		if (!mvuData || typeof mvuData !== "object" || !window._) return defVal;
		var segs = splitPath(path);
		if ((category && isForbiddenKey(category)) || hasForbiddenSegment(segs)) return defVal;
		if (category && Object.prototype.hasOwnProperty.call(mvuData, category) && mvuData[category] && typeof mvuData[category] === "object") {
			return window._.get(mvuData[category], path, defVal);
		}
		if (window._.has(mvuData, path)) {
			return window._.get(mvuData, path, defVal);
		}
		var firstSeg = segs.length > 0 ? segs[0] : "";
		if (firstSeg !== "stat_data" && Object.prototype.hasOwnProperty.call(mvuData, "stat_data") && mvuData.stat_data && typeof mvuData.stat_data === "object" && window._.has(mvuData.stat_data, path)) {
			return window._.get(mvuData.stat_data, path, defVal);
		}
		return defVal;
	}

	function prefixMvuPath(prefix, path) {
		if (Array.isArray(path)) {
			return path.length === 0 ? path : [prefix].concat(path);
		}
		if (typeof path === "string") {
			var trimmed = path.trim();
			if (!trimmed) return path;
			var encodedPrefix = /[.\\[\\]'"\\\\]/.test(prefix) ? "[" + JSON.stringify(prefix) + "]" : prefix;
			return trimmed.charAt(0) === "[" ? encodedPrefix + trimmed : encodedPrefix + "." + trimmed;
		}
		return path;
	}

	function localSetMvuVariableInPlace(mvuData, path, value, option) {
		var category = option && typeof option === "object" && typeof option.category === "string" ? option.category : null;
		var segs = splitPath(path);
		if ((category && isForbiddenKey(category)) || hasForbiddenSegment(segs)) return null;
		if (!mvuData || typeof mvuData !== "object" || !window._) return path;
		if (category && Object.prototype.hasOwnProperty.call(mvuData, category) && mvuData[category] && typeof mvuData[category] === "object") {
			window._.set(mvuData[category], path, value);
			return prefixMvuPath(category, path);
		} else if ((segs.length === 0 || segs[0] !== "stat_data") && Object.prototype.hasOwnProperty.call(mvuData, "stat_data") && mvuData.stat_data && typeof mvuData.stat_data === "object" && !window._.has(mvuData, path)) {
			window._.set(mvuData.stat_data, path, value);
			return prefixMvuPath("stat_data", path);
		} else {
			window._.set(mvuData, path, value);
			return path;
		}
	}

	function createRemoteGlobalProxy(globalName, methods, snapshot) {
		var target = Object.assign({}, snapshot && typeof snapshot === "object" ? snapshot : {});
		if (Array.isArray(methods)) {
			for (var i = 0; i < methods.length; i++) {
				(function (mName) {
					target[mName] = function () {
						return callRemoteGlobalMethod(globalName, mName, Array.prototype.slice.call(arguments));
					};
				})(methods[i]);
			}
		}
		if (globalName === "Mvu") {
			// MagVarUpdate contract: getMvuVariable is synchronous on local mvuData,
			// and setMvuVariable mutates local mvuData in-place before async remote persistence.
			target.getMvuVariable = function (mvuData, path, defaultOrOpts) {
				return localGetMvuVariable(mvuData, path, defaultOrOpts);
			};
			target.setMvuVariable = function (mvuData, path, value, option) {
				var resolvedPath = localSetMvuVariableInPlace(mvuData, path, value, option);
				if (resolvedPath === null) {
					return Promise.reject(new Error("Forbidden MVU category or path segment"));
				}
				return callRemoteGlobalMethod(globalName, "setMvuVariable", [mvuData, path, value, option]);
			};
		}
		if (typeof Proxy === "function") {
			return new Proxy(target, {
				get: function (obj, prop, receiver) {
					if (typeof prop === "symbol" || prop === "then" || prop === "toJSON") {
						return Reflect.get(obj, prop, receiver);
					}
					if (Object.prototype.hasOwnProperty.call(obj, prop)) {
						return obj[prop];
					}
					if (typeof prop === "string") {
						return function () {
							return callRemoteGlobalMethod(globalName, prop, Array.prototype.slice.call(arguments));
						};
					}
					return undefined;
				}
			});
		}
		return target;
	}

	function resolveGlobalWaiters(key, value) {
		var waiters = globalWaiters.get(key);
		if (!waiters) return;
		globalWaiters.delete(key);
		for (var w = 0; w < waiters.length; w++) {
			if (waiters[w].timer) clearTimeout(waiters[w].timer);
			if (waiters[w].fallbackTimer) clearTimeout(waiters[w].fallbackTimer);
			waiters[w].resolve(value);
		}
	}

	function handleRemoteGlobalAvailable(name, methods, snapshot) {
		var key = String(name);
		var proxy = createRemoteGlobalProxy(key, methods, snapshot);
		remoteGlobals.add(key); initializedGlobals.set(key, proxy);
		try { window[key] = proxy; } catch (_e) {}
		resolveGlobalWaiters(key, proxy);
	}
	function handleRemoteGlobalRemoved(name) { var key = String(name); if (!remoteGlobals.delete(key)) return; var prev = initializedGlobals.get(key); initializedGlobals.delete(key); try { if (window[key] === prev) delete window[key]; } catch (_e) {} }

	function handleRemoteGlobalNotFound(name) {
		var key = String(name);
		if (!initializedGlobals.has(key) && fallbackGlobals.has(key)) {
			resolveGlobalWaiters(key, fallbackGlobals.get(key));
		}
	}

	function handleGlobalInvoke(id, name, method, args) {
		var target = initializedGlobals.get(String(name));
		if (!target || typeof target[method] !== "function") {
			try {
				window.parent.postMessage({
					__piStRpc: true,
					kind: "global_invoke_result",
					id: id,
					error: { message: "Global method not found: " + name + "." + method }
				}, TARGET_ORIGIN);
			} catch (_e) {}
			return;
		}
		Promise.resolve().then(function () {
			return target[method].apply(target, Array.isArray(args) ? args : []);
		}).then(function (result) {
			try {
				window.parent.postMessage({
					__piStRpc: true,
					kind: "global_invoke_result",
					id: id,
					result: sanitizeForPostMessage(result, 0)
				}, TARGET_ORIGIN);
			} catch (err) {
				try {
					window.parent.postMessage({
						__piStRpc: true,
						kind: "global_invoke_result",
						id: id,
						error: { message: err && err.message ? err.message : String(err) }
					}, TARGET_ORIGIN);
				} catch (_e2) {}
			}
		}, function (err) {
			try {
				window.parent.postMessage({
					__piStRpc: true,
					kind: "global_invoke_result",
					id: id,
					error: { message: err && err.message ? err.message : String(err) }
				}, TARGET_ORIGIN);
			} catch (_e) {}
		});
	}

	function handleGlobalCallResult(id, result, error) {
		var entry = globalCallPending.get(id);
		if (!entry) return;
		globalCallPending.delete(id);
		clearTimeout(entry.timer);
		if (error) {
			entry.reject(new Error(error.message || "Cross-iframe global call failed"));
		} else {
			entry.resolve(result);
		}
	}

	function initializeGlobal(name, value) {
		var key = String(name);
		remoteGlobals.delete(key); initializedGlobals.set(key, value);
		try { window[key] = value; } catch (_e) {}
		resolveGlobalWaiters(key, value);
		try {
			var desc = extractGlobalDescriptor(value);
			window.parent.postMessage({
				__piStRpc: true,
				kind: "global_init",
				name: key,
				methods: desc.methods,
				snapshot: desc.snapshot
			}, TARGET_ORIGIN);
		} catch (_e) {}
		return value;
	}

	function waitGlobalInitialized(name, timeoutMs) {
		var key = String(name);
		if (initializedGlobals.has(key)) {
			return Promise.resolve(initializedGlobals.get(key));
		}
		return new Promise(function (resolve, reject) {
			var list = globalWaiters.get(key);
			if (!list) {
				list = [];
				globalWaiters.set(key, list);
			}
			var waiter = { resolve: resolve, reject: reject, timer: null, fallbackTimer: null };
			var removeWaiter = function () {
				var cur = globalWaiters.get(key);
				if (!cur) return;
				var filtered = cur.filter(function (item) { return item !== waiter; });
				if (filtered.length === 0) globalWaiters.delete(key);
				else globalWaiters.set(key, filtered);
			};
			if (typeof timeoutMs === "number" && timeoutMs > 0) {
				waiter.timer = setTimeout(function () {
					removeWaiter();
					if (fallbackGlobals.has(key)) {
						resolve(fallbackGlobals.get(key));
					} else {
						reject(new Error("waitGlobalInitialized timeout for " + key));
					}
				}, timeoutMs);
			}
			list.push(waiter);
			try {
				window.parent.postMessage({
					__piStRpc: true,
					kind: "global_wait",
					name: key
				}, TARGET_ORIGIN);
			} catch (_e) {}
		});
	}

	helper.initializeGlobal = initializeGlobal;
	helper.waitGlobalInitialized = waitGlobalInitialized;
	var readyTimer = null;
	function emitReady() {
		readyTimer = null;
		if (disposed) return;
		try {
			window.parent.postMessage({ __piStRpc: true, kind: "ready" }, TARGET_ORIGIN);
		} catch (_e) {
			// Ignore detached parent postMessage errors
		}
	}
	function scheduleReady() {
		if (disposed || readyTimer !== null) return;
		readyTimer = setTimeout(emitReady, 0);
	}
	function disposeBridge() {
		if (disposed) return;
		disposed = true;
		if (readyTimer !== null) {
			clearTimeout(readyTimer);
			readyTimer = null;
		}
		if (typeof window.removeEventListener === "function") {
			window.removeEventListener("message", onBridgeMessage);
			window.removeEventListener("pagehide", disposeBridge);
			window.removeEventListener("load", scheduleReady);
		}
		pending.forEach(function (entry) {
			clearTimeout(entry.timer);
			entry.reject(new Error("TavernHelper RPC bridge disposed"));
		});
		pending.clear();
		globalWaiters.forEach(function (waiters) {
			for (var w = 0; w < waiters.length; w++) {
				if (waiters[w].timer) clearTimeout(waiters[w].timer);
				if (waiters[w].fallbackTimer) clearTimeout(waiters[w].fallbackTimer);
				waiters[w].reject(new Error("TavernHelper RPC bridge disposed"));
			}
		});
		globalWaiters.clear();
		globalCallPending.forEach(function (entry) {
			clearTimeout(entry.timer);
			entry.reject(new Error("TavernHelper RPC bridge disposed"));
		});
		globalCallPending.clear();
		listeners.clear();
	}
	helper.dispose = disposeBridge;
	window.__piStDispose = disposeBridge;
	window.addEventListener("pagehide", disposeBridge);
	if (typeof document !== "undefined" && document.readyState === "complete") {
		scheduleReady();
	} else {
		window.addEventListener("load", scheduleReady, { once: true });
	}
	window.initializeGlobal = initializeGlobal;
	window.waitGlobalInitialized = waitGlobalInitialized;

	// ==================== window._ (lodash-lite subset) ====================
	if (!window._) {
		var MAX_LODASH_NODES = 10000;
		function isPlain(v) {
			return v !== null && typeof v === "object" && !Array.isArray(v);
		}
		function cloneDeepInternal(v, depth, ancestors, budget) {
			var state = budget || { nodes: 0 };
			if (state.nodes >= MAX_LODASH_NODES) return "[Truncated]";
			state.nodes++;
			if (v === null || typeof v !== "object") return v;
			var d = depth || 0;
			if (d >= 64) return "[MaxDepth]";
			var seen = ancestors || new Set();
			if (seen.has(v)) return "[Circular]";
			seen.add(v);
			try {
				if (Array.isArray(v)) {
					var arr = [];
					for (var i = 0; i < v.length; i++) {
						if (state.nodes >= MAX_LODASH_NODES) {
							arr.push("[Truncated]");
							break;
						}
						arr.push(cloneDeepInternal(v[i], d + 1, seen, state));
					}
					return arr;
				}
				var out = {};
				var keys = Object.keys(v);
				for (var k = 0; k < keys.length; k++) {
					if (isForbiddenKey(keys[k])) continue;
					if (state.nodes >= MAX_LODASH_NODES) {
						out["…"] = "[Truncated]";
						break;
					}
					out[keys[k]] = cloneDeepInternal(v[keys[k]], d + 1, seen, state);
				}
				return out;
			} finally {
				seen.delete(v);
			}
		}
		function cloneDeep(v) {
			return cloneDeepInternal(v, 0, new Set(), { nodes: 0 });
		}
		function lodashGet(obj, path, def) {
			var segs = splitPath(path);
			var cur = obj;
			for (var s = 0; s < segs.length; s++) {
				if (cur == null || typeof cur !== "object" || isForbiddenKey(segs[s]) || !Object.prototype.hasOwnProperty.call(cur, segs[s])) return def;
				cur = cur[segs[s]];
			}
			return cur === undefined ? def : cur;
		}
		function lodashHas(obj, path) {
			var segs = splitPath(path);
			if (segs.length === 0) return false;
			var cur = obj;
			for (var s = 0; s < segs.length; s++) {
				if (cur == null || typeof cur !== "object" || isForbiddenKey(segs[s]) || !Object.prototype.hasOwnProperty.call(cur, segs[s])) return false;
				cur = cur[segs[s]];
			}
			return true;
		}
		function lodashSet(obj, path, val) {
			if (obj == null || typeof obj !== "object") return obj;
			var segs = splitPath(path);
			if (segs.length === 0 || hasForbiddenSegment(segs)) return obj;
			var cur = obj;
			for (var s = 0; s < segs.length - 1; s++) {
				var seg = segs[s];
				if (!Object.prototype.hasOwnProperty.call(cur, seg) || cur[seg] == null || typeof cur[seg] !== "object") {
					cur[seg] = /^\\d+$/.test(segs[s + 1]) ? [] : {};
				}
				cur = cur[seg];
			}
			var last = segs[segs.length - 1];
			if (last && !isForbiddenKey(last)) cur[last] = val;
			return obj;
		}
		function lodashMergeInternal(target, sources, depth, ancestors, budget) {
			if (depth >= 64 || budget.nodes >= MAX_LODASH_NODES || target == null || typeof target !== "object" || ancestors.has(target)) return target;
			budget.nodes++;
			ancestors.add(target);
			try {
				for (var a = 0; a < sources.length; a++) {
					if (budget.nodes >= MAX_LODASH_NODES) break;
					var src = sources[a];
					if (!isPlain(src) || ancestors.has(src)) continue;
					ancestors.add(src);
					try {
						var keys = Object.keys(src);
						for (var k = 0; k < keys.length; k++) {
							if (budget.nodes >= MAX_LODASH_NODES) break;
							var key = keys[k];
							if (isForbiddenKey(key) || src[key] === undefined) continue;
							if (isPlain(src[key]) && Object.prototype.hasOwnProperty.call(target, key) && isPlain(target[key])) {
								lodashMergeInternal(target[key], [src[key]], depth + 1, ancestors, budget);
							} else {
								target[key] = cloneDeepInternal(src[key], depth + 1, ancestors, budget);
							}
						}
					} finally {
						ancestors.delete(src);
					}
				}
				return target;
			} finally {
				ancestors.delete(target);
			}
		}
		function lodashMerge(target) {
			return lodashMergeInternal(target, Array.prototype.slice.call(arguments, 1), 0, new Set(), { nodes: 0 });
		}
		function lodashIsEmpty(v) {
			if (v == null) return true;
			if (typeof v === "string" || Array.isArray(v)) return v.length === 0;
			if (typeof v === "object") return Object.keys(v).length === 0;
			return true;
		}
		function lodashClamp(n, lo, hi) {
			var num = Number(n);
			if (hi === undefined) return Math.min(num, Number(lo));
			return Math.min(Math.max(num, Number(lo)), Number(hi));
		}
		function lodashUniq(arr) {
			return Array.isArray(arr) ? Array.from(new Set(arr)) : [];
		}
		function lodashIsEqualInternal(a, b, depth, seen, budget) {
			budget.nodes++;
			if (budget.nodes > MAX_LODASH_NODES) return false;
			if (a === b) return true;
			if (a !== a && b !== b) return true;
			if (a == null || b == null || typeof a !== "object" || typeof b !== "object") return false;
			var d = depth || 0;
			if (d >= 64) return false;
			var visited = seen || new WeakMap();
			if (visited.get(a) === b) return true;
			visited.set(a, b);
			if (Array.isArray(a) !== Array.isArray(b)) return false;
			if (Array.isArray(a)) {
				if (a.length !== b.length) return false;
				for (var idx = 0; idx < a.length; idx++) if (!lodashIsEqualInternal(a[idx], b[idx], d + 1, visited, budget)) return false;
				return true;
			}
			var ka = Object.keys(a), kb = Object.keys(b);
			if (ka.length !== kb.length) return false;
			for (var idx2 = 0; idx2 < ka.length; idx2++) {
				var kk = ka[idx2];
				if (!Object.prototype.hasOwnProperty.call(b, kk) || !lodashIsEqualInternal(a[kk], b[kk], d + 1, visited, budget)) return false;
			}
			return true;
		}
		function lodashIsEqual(a, b) {
			return lodashIsEqualInternal(a, b, 0, new WeakMap(), { nodes: 0 });
		}
		var ESCAPE_HTML_MAP = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
		var UNESCAPE_HTML_MAP = { "&amp;": "&", "&lt;": "<", "&gt;": ">", "&quot;": '"', "&#39;": "'", "&#x27;": "'" };
		function lodashEscape(str) {
			return String(str == null ? "" : str).replace(/[&<>"']/g, function (ch) { return ESCAPE_HTML_MAP[ch] || ch; });
		}
		function lodashUnescape(str) {
			return String(str == null ? "" : str).replace(/&(?:amp|lt|gt|quot|#39|#x27);/g, function (ent) { return UNESCAPE_HTML_MAP[ent] || ent; });
		}
		function lodashUnset(obj, path) {
			if (obj == null || typeof obj !== "object") return true;
			var segs = splitPath(path);
			if (segs.length === 0) return true;
			if (hasForbiddenSegment(segs)) return false;
			var parent = segs.length === 1 ? obj : lodashGet(obj, segs.slice(0, -1));
			var last = segs[segs.length - 1];
			if (parent != null && typeof parent === "object" && !isForbiddenKey(last)) {
				delete parent[last];
			}
			return true;
		}
		function lodashPick(obj, keys) {
			var out = {};
			if (obj == null || typeof obj !== "object") return out;
			var list = Array.isArray(keys) ? keys : Array.prototype.slice.call(arguments, 1);
			for (var i = 0; i < list.length; i++) {
				var k = String(list[i]);
				if (!isForbiddenKey(k) && Object.prototype.hasOwnProperty.call(obj, k)) out[k] = obj[k];
			}
			return out;
		}
		function lodashOmit(obj, keys) {
			var out = {};
			if (obj == null || typeof obj !== "object") return out;
			var drop = new Set(Array.isArray(keys) ? keys.map(String) : Array.prototype.slice.call(arguments, 1).map(String));
			var all = Object.keys(obj);
			for (var i = 0; i < all.length; i++) {
				if (!isForbiddenKey(all[i]) && !drop.has(all[i])) out[all[i]] = obj[all[i]];
			}
			return out;
		}
		function lodashDebounce(fn, wait) {
			var timer = null;
			var debounced = function () {
				var ctx = this, args = arguments;
				if (timer) clearTimeout(timer);
				timer = setTimeout(function () { timer = null; fn.apply(ctx, args); }, Number(wait) || 0);
			};
			debounced.cancel = function () { if (timer) { clearTimeout(timer); timer = null; } };
			return debounced;
		}
		function lodashThrottle(fn, wait) {
			var last = 0, timer = null;
			var w = Number(wait) || 0;
			var throttled = function () {
				var ctx = this, args = arguments, now = Date.now();
				var rem = w - (now - last);
				if (rem <= 0) {
					if (timer) { clearTimeout(timer); timer = null; }
					last = now;
					fn.apply(ctx, args);
				} else if (!timer) {
					timer = setTimeout(function () { timer = null; last = Date.now(); fn.apply(ctx, args); }, rem);
				}
			};
			throttled.cancel = function () { if (timer) { clearTimeout(timer); timer = null; } };
			return throttled;
		}
		function lodashUpdate(obj, path, updater) {
			if (obj == null || typeof obj !== "object") return obj;
			var cur = lodashGet(obj, path);
			var next = typeof updater === "function" ? updater(cur) : updater;
			return lodashSet(obj, path, next);
		}
		function lodashDefaults(target) {
			if (target == null || typeof target !== "object") return target;
			for (var a = 1; a < arguments.length; a++) {
				var src = arguments[a];
				if (!src || typeof src !== "object") continue;
				var ks = Object.keys(src);
				for (var k = 0; k < ks.length; k++) {
					var key = ks[k];
					if (!isForbiddenKey(key) && (!Object.prototype.hasOwnProperty.call(target, key) || target[key] === undefined)) target[key] = src[key];
				}
			}
			return target;
		}
		function lodashDefaultsDeepInternal(target, sources, depth, ancestors, budget) {
			if (depth >= 64 || budget.nodes >= MAX_LODASH_NODES || target == null || typeof target !== "object" || ancestors.has(target)) return target;
			budget.nodes++;
			ancestors.add(target);
			try {
				for (var a = 0; a < sources.length; a++) {
					if (budget.nodes >= MAX_LODASH_NODES) break;
					var src = sources[a];
					if (!isPlain(src) || ancestors.has(src)) continue;
					ancestors.add(src);
					try {
						var ks = Object.keys(src);
						for (var k = 0; k < ks.length; k++) {
							if (budget.nodes >= MAX_LODASH_NODES) break;
							var key = ks[k];
							if (isForbiddenKey(key) || src[key] === undefined) continue;
							if (isPlain(src[key]) && Object.prototype.hasOwnProperty.call(target, key) && isPlain(target[key])) {
								lodashDefaultsDeepInternal(target[key], [src[key]], depth + 1, ancestors, budget);
							} else if (!Object.prototype.hasOwnProperty.call(target, key) || target[key] === undefined) {
								target[key] = cloneDeepInternal(src[key], depth + 1, ancestors, budget);
							}
						}
					} finally {
						ancestors.delete(src);
					}
				}
				return target;
			} finally {
				ancestors.delete(target);
			}
		}
		function lodashDefaultsDeep(target) {
			return lodashDefaultsDeepInternal(target, Array.prototype.slice.call(arguments, 1), 0, new Set(), { nodes: 0 });
		}
		var lodashMethods = {
			get: lodashGet, set: lodashSet, has: lodashHas, unset: lodashUnset, update: lodashUpdate,
			merge: lodashMerge, defaults: lodashDefaults, defaultsDeep: lodashDefaultsDeep,
			assign: Object.assign, cloneDeep: cloneDeep, isEmpty: lodashIsEmpty, clamp: lodashClamp,
			uniq: lodashUniq, isEqual: lodashIsEqual, escape: lodashEscape, unescape: lodashUnescape,
			pick: lodashPick, omit: lodashOmit, debounce: lodashDebounce, throttle: lodashThrottle,
			isPlainObject: isPlain,
			isString: function (v) { return typeof v === "string"; },
			isNumber: function (v) { return typeof v === "number"; },
			isBoolean: function (v) { return typeof v === "boolean"; },
			isArray: Array.isArray,
			isObject: function (v) { return v !== null && (typeof v === "object" || typeof v === "function"); },
			isFunction: function (v) { return typeof v === "function"; },
			isNil: function (v) { return v === null || v === undefined; },
			isNull: function (v) { return v === null; },
			isUndefined: function (v) { return v === undefined; },
			keys: function (o) { return o && typeof o === "object" ? Object.keys(o) : []; },
			values: function (o) { return o && typeof o === "object" ? Object.values(o) : []; },
			entries: function (o) { return o && typeof o === "object" ? Object.entries(o) : []; },
			map: function (col, fn) {
				var iter = typeof fn === "string" ? function (x) { return lodashGet(x, fn); } : fn;
				if (Array.isArray(col)) return col.map(iter);
				if (col && typeof col === "object") return Object.keys(col).map(function (k) { return iter(col[k], k, col); });
				return [];
			},
			filter: function (col, fn) {
				var iter = typeof fn === "string" ? function (x) { return Boolean(lodashGet(x, fn)); } : (typeof fn === "function" ? fn : Boolean);
				if (Array.isArray(col)) return col.filter(iter);
				if (col && typeof col === "object") return Object.keys(col).filter(function (k) { return iter(col[k], k, col); }).map(function (k) { return col[k]; });
				return [];
			},
			find: function (col, fn) {
				if (Array.isArray(col)) return col.find(fn);
				if (col && typeof col === "object") {
					var ks = Object.keys(col);
					for (var i = 0; i < ks.length; i++) if (fn(col[ks[i]], ks[i], col)) return col[ks[i]];
				}
				return undefined;
			},
			forEach: function (col, fn) {
				if (Array.isArray(col)) { col.forEach(fn); return col; }
				if (col && typeof col === "object") { Object.keys(col).forEach(function (k) { fn(col[k], k, col); }); }
				return col;
			},
			reduce: function (col, fn, acc) {
				if (Array.isArray(col)) return arguments.length >= 3 ? col.reduce(fn, acc) : col.reduce(fn);
				if (col && typeof col === "object") return Object.keys(col).reduce(function (a, k) { return fn(a, col[k], k, col); }, acc);
				return acc;
			},
			some: function (col, fn) { return Array.isArray(col) ? col.some(fn) : false; },
			every: function (col, fn) { return Array.isArray(col) ? col.every(fn) : true; },
			includes: function (col, val) {
				if (typeof col === "string" || Array.isArray(col)) return col.indexOf(val) !== -1;
				if (col && typeof col === "object") return Object.values(col).indexOf(val) !== -1;
				return false;
			},
			mapValues: function (o, fn) {
				var out = {};
				if (!o || typeof o !== "object") return out;
				var ks = Object.keys(o);
				for (var i = 0; i < ks.length; i++) out[ks[i]] = fn(o[ks[i]], ks[i], o);
				return out;
			},
			compact: function (arr) { return Array.isArray(arr) ? arr.filter(Boolean) : []; },
			flatten: function (arr) { return Array.isArray(arr) ? arr.flat() : []; },
			flatMap: function (col, fn) { return Array.isArray(col) ? col.flatMap(fn) : []; },
			first: function (arr) { return Array.isArray(arr) ? arr[0] : undefined; },
			head: function (arr) { return Array.isArray(arr) ? arr[0] : undefined; },
			last: function (arr) { return Array.isArray(arr) && arr.length > 0 ? arr[arr.length - 1] : undefined; },
			uniqBy: function (arr, fn) {
				if (!Array.isArray(arr)) return [];
				var seen = new Set();
				var out = [];
				var iter = typeof fn === "string" ? function (x) { return lodashGet(x, fn); } : fn;
				for (var i = 0; i < arr.length; i++) {
					var key = iter(arr[i]);
					if (!seen.has(key)) { seen.add(key); out.push(arr[i]); }
				}
				return out;
			},
			sortBy: function (arr, fn) {
				if (!Array.isArray(arr)) return [];
				var iter = typeof fn === "string" ? function (x) { return lodashGet(x, fn); } : (typeof fn === "function" ? fn : function (x) { return x; });
				return arr.slice().sort(function (a, b) {
					var ka = iter(a), kb = iter(b);
					return ka < kb ? -1 : ka > kb ? 1 : 0;
				});
			},
			noop: function () {},
			identity: function (x) { return x; },
			trim: function (s) { return String(s == null ? "" : s).trim(); },
			startsWith: function (s, t) { return String(s == null ? "" : s).startsWith(String(t)); },
			endsWith: function (s, t) { return String(s == null ? "" : s).endsWith(String(t)); }
		};
		function LodashWrapper(val) {
			this.__wrapped__ = val;
		}
		LodashWrapper.prototype.value = function () { return this.__wrapped__; };
		LodashWrapper.prototype.valueOf = function () { return this.__wrapped__; };
		LodashWrapper.prototype.toJSON = function () { return this.__wrapped__; };
		LodashWrapper.prototype.chain = function () { return this; };
		var methodNames = Object.keys(lodashMethods);
		for (var mi = 0; mi < methodNames.length; mi++) {
			(function (mName) {
				LodashWrapper.prototype[mName] = function () {
					var args = [this.__wrapped__].concat(Array.prototype.slice.call(arguments));
					return new LodashWrapper(lodashMethods[mName].apply(null, args));
				};
			})(methodNames[mi]);
		}
		function lodashFn(val) {
			return val instanceof LodashWrapper ? val : new LodashWrapper(val);
		}
		lodashFn.chain = function (val) { return new LodashWrapper(val); };
		Object.assign(lodashFn, lodashMethods);
		window._ = lodashFn;
	}

	// ==================== window.YAML (lightweight parse/stringify) ====================
	if (!window.YAML) {
		function yamlStringify(val, indent, ancestors, budget) {
			var depth = indent || 0;
			var seen = ancestors || new Set();
			var state = budget || { nodes: 0, chars: 0 };
			var pad = "";
			for (var p = 0; p < depth; p++) pad += "  ";
			if (val === null || val === undefined) {
				state.nodes++;
				state.chars += 4;
				return "null";
			}
			if (typeof val === "boolean" || typeof val === "number") {
				state.nodes++;
				state.chars += 8;
				return String(val);
			}
			if (typeof val === "string") {
				state.nodes++;
				if (state.chars >= 262144) return '"[Truncated]"';
				var encoded = /[\\n:#{}\\[\\],&*!|>'"%@\`]/.test(val) || val === "" ? JSON.stringify(val) : val;
				state.chars += encoded.length;
				return encoded;
			}
			if (typeof val !== "object") {
				state.nodes++;
				state.chars += 4;
				return "null";
			}
			if (seen.has(val)) return '"[Circular]"';
			if (depth >= 32) return '"[MaxDepth]"';
			if (state.nodes >= 10000 || state.chars >= 262144) return '"[Truncated]"';
			state.nodes++;
			seen.add(val);
			try {
				if (Array.isArray(val)) {
					if (val.length === 0) return "[]";
					var arrLines = [];
					for (var ai = 0; ai < val.length; ai++) {
						if (state.nodes >= 10000 || state.chars >= 262144) {
							arrLines.push(pad + '- "[Truncated]"');
							break;
						}
						state.chars += pad.length + 3;
						var item = val[ai];
						if (item !== null && typeof item === "object") {
							arrLines.push(pad + "-\\n" + yamlStringify(item, depth + 1, seen, state));
						} else {
							arrLines.push(pad + "- " + yamlStringify(item, depth + 1, seen, state));
						}
					}
					return arrLines.join("\\n");
				}
				var keys = Object.keys(val);
				if (keys.length === 0) return "{}";
				var objLines = [];
				for (var ki = 0; ki < keys.length; ki++) {
					if (state.nodes >= 10000 || state.chars >= 262144) {
						objLines.push(pad + '…: "[Truncated]"');
						break;
					}
					var k = keys[ki];
					state.chars += pad.length + k.length + 3;
					var v = val[k];
					if (v !== null && typeof v === "object") {
						objLines.push(pad + k + ":\\n" + yamlStringify(v, depth + 1, seen, state));
					} else {
						objLines.push(pad + k + ": " + yamlStringify(v, depth + 1, seen, state));
					}
				}
				return objLines.join("\\n");
			} finally {
				seen.delete(val);
			}
		}
		function parseYamlScalar(raw) {
			var s = raw.trim();
			if (s === "null" || s === "~" || s === "") return null;
			if (s === "true") return true;
			if (s === "false") return false;
			if (/^-?\\d+(?:\\.\\d+)?$/.test(s)) return Number(s);
			if ((s[0] === '"' && s[s.length - 1] === '"') || (s[0] === "'" && s[s.length - 1] === "'")) {
				return s.slice(1, -1);
			}
			return s;
		}
		function yamlParse(text) {
			var trimmed = String(text || "").trim();
			if (!trimmed) return null;
			if (trimmed[0] === "{" || trimmed[0] === "[") {
				try { return JSON.parse(trimmed); } catch (_e) {}
			}
			var lines = trimmed.split(/\\r?\\n/);
			var root = {};
			var stack = [{ indent: -1, container: root }];
			for (var li = 0; li < lines.length; li++) {
				var line = lines[li];
				if (!line.trim() || line.trim()[0] === "#") continue;
				var ind = line.search(/\\S/);
				var content = line.trim();
				while (stack.length > 1 && ind <= stack[stack.length - 1].indent) stack.pop();
				var parent = stack[stack.length - 1].container;
				if (content.indexOf("- ") === 0) {
					if (Array.isArray(parent)) parent.push(parseYamlScalar(content.slice(2)));
					continue;
				}
				var colon = content.indexOf(":");
				if (colon > 0) {
					var key = content.slice(0, colon).trim();
					var rest = content.slice(colon + 1).trim();
					if (isForbiddenKey(key)) {
						if (rest === "") {
							stack.push({ indent: ind, container: {} });
						}
						continue;
					}
					if (rest === "") {
						var nextLine = lines[li + 1] || "";
						var nextContainer = nextLine.trim().indexOf("- ") === 0 ? [] : {};
						parent[key] = nextContainer;
						stack.push({ indent: ind, container: nextContainer });
					} else {
						parent[key] = parseYamlScalar(rest);
					}
				}
			}
			return root;
		}
		window.YAML = { parse: yamlParse, stringify: function (v) { return yamlStringify(v, 0); } };
	}

	// ==================== window.toastr ====================
	if (!window.toastr) {
		window.toastr = {
			info: function (msg) { if (typeof console !== "undefined" && console.info) console.info("[toastr:info]", msg); },
			success: function (msg) { if (typeof console !== "undefined" && console.log) console.log("[toastr:success]", msg); },
			warning: function (msg) { if (typeof console !== "undefined" && console.warn) console.warn("[toastr:warning]", msg); },
			error: function (msg) { if (typeof console !== "undefined" && console.error) console.error("[toastr:error]", msg); }
		};
	}

	// ==================== window.EjsTemplate (RPC-backed) ====================
	if (!window.EjsTemplate) {
		function parseJsonSafe(str, fallback) {
			if (typeof str !== "string") return str === undefined ? fallback : str;
			try { return JSON.parse(str.trim()); } catch (_e) { return fallback; }
		}
		function applyJsonPatchLocal(target, ops) {
			var doc = window._.cloneDeep(target);
			if (!Array.isArray(ops)) return doc;
			for (var o = 0; o < ops.length; o++) {
				var op = ops[o];
				var segs = String(op.path || "").replace(/^\\//, "").split("/").filter(Boolean).map(function (p) { return p.replace(/~1/g, "/").replace(/~0/g, "~"); });
				if (hasForbiddenSegment(segs)) throw new Error("Forbidden JSON Patch path segment");
				if (op.op === "add" || op.op === "replace") {
					if (segs.length === 0) doc = window._.cloneDeep(op.value);
					else window._.set(doc, segs, window._.cloneDeep(op.value));
				} else if (op.op === "remove" && segs.length > 0) {
					var parent = segs.length === 1 ? doc : window._.get(doc, segs.slice(0, -1));
					var last = segs[segs.length - 1];
					if (Array.isArray(parent)) parent.splice(Number(last), 1);
					else if (parent && typeof parent === "object" && !isForbiddenKey(last)) delete parent[last];
				} else if (op.op === "copy" && typeof op.from === "string") {
					var fromSegs = op.from.replace(/^\\//, "").split("/").filter(Boolean).map(function (p) { return p.replace(/~1/g, "/").replace(/~0/g, "~"); });
					if (hasForbiddenSegment(fromSegs)) throw new Error("Forbidden JSON Patch path segment");
					window._.set(doc, segs, window._.cloneDeep(window._.get(doc, fromSegs)));
				} else if (op.op === "move" && typeof op.from === "string") {
					var fSegs = op.from.replace(/^\\//, "").split("/").filter(Boolean).map(function (p) { return p.replace(/~1/g, "/").replace(/~0/g, "~"); });
					if (hasForbiddenSegment(fSegs)) throw new Error("Forbidden JSON Patch path segment");
					var val = window._.get(doc, fSegs);
					var fParent = fSegs.length === 1 ? doc : window._.get(doc, fSegs.slice(0, -1));
					if (fParent && typeof fParent === "object" && !isForbiddenKey(fSegs[fSegs.length - 1])) delete fParent[fSegs[fSegs.length - 1]];
					window._.set(doc, segs, val);
				} else if (op.op === "test") {
					var actual = segs.length === 0 ? doc : window._.get(doc, segs);
					if (!window._.isEqual(actual, op.value)) throw new Error("JSON Patch test failed at " + op.path);
				}
			}
			return doc;
		}
		window.EjsTemplate = {
			evalTemplate: function (template, extraGlobals) {
				return callRpc("__evalEjsTemplate", [template, extraGlobals]);
			},
			allVariables: function (option) {
				return callRpc("getAllVariables", option ? [option] : []);
			},
			parseJSON: parseJsonSafe,
			jsonPatch: applyJsonPatchLocal
		};
	}

	// ==================== window.Mvu (fallback shim; superseded if external script registers Mvu) ====================
	if (!window.Mvu) {
		var mvuShim = {
			events: {
				VARIABLE_INITIALIZED: "mag_variable_initialized",
				VARIABLE_UPDATE_STARTED: "mag_variable_update_started",
				VARIABLE_UPDATE_ENDED: "mag_variable_update_ended",
				SINGLE_VARIABLE_UPDATED: "mag_single_variable_updated"
			},
			getMvuData: function (option) {
				if (option && option.type) {
					return callRpc("getVariables", [option]);
				}
				return callRpc("getAllVariables", option ? [option] : []);
			},
			replaceMvuData: function (data, option) {
				return callRpc("replaceVariables", [data, option || { type: "chat" }]);
			},
			getMvuVariable: function (mvuData, path, defaultOrOpts) {
				return localGetMvuVariable(mvuData, path, defaultOrOpts);
			},
			setMvuVariable: function (mvuData, path, value, option) {
				var resolvedPath = localSetMvuVariableInPlace(mvuData, path, value, option);
				if (resolvedPath === null) {
					return Promise.reject(new Error("Forbidden MVU category or path segment"));
				}
				return callRpc("setVariable", [resolvedPath, value, option && option.type ? option : { type: "chat" }]);
			}
		};
		fallbackGlobals.set("Mvu", mvuShim);
		window.Mvu = mvuShim;
	}

	// ==================== window.tavern_events, window.iframe_events & window.z ====================
	window.tavern_events = ${eventsJson};
	window.iframe_events = ${iframeEventsJson};
	${zodShim}
	if (typeof window.registerVariableSchema !== "function") {
		window.registerVariableSchema = function () {};
	}

	${jqueryShim}

	// ==================== window.SillyTavern (context & extension shim) ====================
	if (!window.SillyTavern) {
		var extensionNamesSnapshot = ${extensionNamesJson};
		var extensionSettingsSnapshot = ${extensionSettingsJson};
		var contextSnapshot = ${contextSnapshotJson};
		var stChatMetadata = {};
		var stEventTypes = Object.assign({
			MESSAGE_RECEIVED: "message_received",
			MESSAGE_SENT: "message_sent",
			MESSAGE_EDITED: "message_edited",
			MESSAGE_DELETED: "message_deleted",
			MESSAGE_UPDATED: "message_updated",
			MESSAGE_SWIPED: "message_swiped",
			CHAT_CHANGED: "chat_changed",
			GENERATION_STARTED: "generation_started",
			GENERATION_ENDED: "generation_ended",
			GENERATION_STOPPED: "generation_stopped",
			CHARACTER_MESSAGE_RENDERED: "character_message_rendered",
			USER_MESSAGE_RENDERED: "user_message_rendered"
		}, window.tavern_events || {});
		var stEventSource = {
			on: function (ev, fn) { return helper.eventOn(ev, fn); },
			once: function (ev, fn) { return helper.eventOnce(ev, fn); },
			off: function (ev, fn) { return helper.eventRemoveListener(ev, fn); },
			removeListener: function (ev, fn) { return helper.eventRemoveListener(ev, fn); },
			makeLast: function (ev, fn) { return helper.eventOn(ev, fn); },
			makeFirst: function (ev, fn) { return helper.eventOn(ev, fn); },
			emit: function (ev) {
				var args = Array.prototype.slice.call(arguments, 1);
				return helper.eventEmit.apply(helper, [ev].concat(args));
			}
		};
		var stCharacters = contextSnapshot.characterName
			? [{ name: contextSnapshot.characterName, avatar: (contextSnapshot.characterId || "character") + ".png", data: { name: contextSnapshot.characterName } }]
			: [];
		var stContext = {
			chat: Array.isArray(contextSnapshot.chatMessages) ? contextSnapshot.chatMessages.slice() : [],
			characters: stCharacters,
			characterId: stCharacters.length > 0 ? 0 : undefined,
			name1: contextSnapshot.userName || "User",
			name2: contextSnapshot.characterName || "Character",
			chatMetadata: stChatMetadata,
			eventSource: stEventSource,
			event_types: stEventTypes,
			extensionNames: extensionNamesSnapshot.slice(),
			extensionSettings: {
				prompt_template: { enabled: !!extensionSettingsSnapshot.prompt_template.enabled },
				"ST-Prompt-Template": { enabled: !!extensionSettingsSnapshot["ST-Prompt-Template"].enabled },
				"JS-Slash-Runner": { enabled: !!extensionSettingsSnapshot["JS-Slash-Runner"].enabled },
				tavern_helper: { enabled: !!extensionSettingsSnapshot.tavern_helper.enabled }
			},
			saveChat: function () { return Promise.resolve(); },
			saveSettingsDebounced: function () {},
			reloadCurrentChat: function () { return helper.reloadIframe(); },
			executeSlashCommandsWithOptions: function (cmd) { return helper.triggerSlashWithResult(cmd); },
			registerMacro: function (name, val) {
				return helper.registerMacroLike("{{" + name + "}}", typeof val === "function" ? val : String(val == null ? "" : val));
			},
			unregisterMacro: function (name) {
				return helper.unregisterMacroLike("{{" + name + "}}");
			},
			getCurrentChatId: function () {
				return contextSnapshot.chatId || "current";
			},
			getCurrentLocale: function () {
				return (typeof navigator !== "undefined" && navigator.language) || "en-US";
			},
			getRequestHeaders: function () {
				return { "Content-Type": "application/json" };
			},
			getCharacterCardFields: function () {
				return { description: "", personality: "", scenario: "", system: "", jailbreak: "", persona: "", mesExamples: "" };
			},
			getChatCompletionModel: function () {
				return "";
			},
			chatCompletionSettings: {},
			loadWorldInfo: function (name) {
				return Promise.resolve(helper.getWorldbook(name)).then(function (list) {
					var entries = {};
					if (Array.isArray(list)) {
						for (var i = 0; i < list.length; i++) {
							var e = list[i];
							if (!e) continue;
							var uid = e.uid !== undefined ? e.uid : i;
							entries[String(uid)] = {
								uid: uid,
								key: Array.isArray(e.strategy && e.strategy.keys) ? e.strategy.keys : (Array.isArray(e.keys) ? e.keys : []),
								comment: e.name || e.comment || "",
								content: e.content || "",
								disable: e.enabled === false,
								constant: Boolean(e.constant || (e.strategy && e.strategy.type === "constant")),
								order: typeof e.insertionOrder === "number" ? e.insertionOrder : (e.position && typeof e.position.order === "number" ? e.position.order : 100)
							};
						}
					}
					return { entries: entries };
				});
			},
			callGenericPopup: function () {
				return Promise.resolve(0);
			},
			POPUP_RESULT: { AFFIRMATIVE: 1, NEGATIVE: 0, CANCELLED: null },
			POPUP_TYPE: { TEXT: 1, CONFIRM: 2, INPUT: 3, DISPLAY: 4, CROP: 5 },
			ToolManager: {
				registerFunctionTool: function () {},
				unregisterFunctionTool: function () {},
				isToolCallingSupported: function () { return false; }
			},
			unregisterFunctionTool: function () {}
		};
		stContext.getContext = function () {
			return stContext;
		};
		stContextRef = stContext;
		window.SillyTavern = stContext;
	}

	helper.builtin = {
		toastr: window.toastr,
		lodash: window._,
		YAML: window.YAML,
		jQuery: window.jQuery,
		SillyTavern: window.SillyTavern
	};

	// Auto-resize height reporting for rendered HTML/iframe widgets
	function reportIframeHeight() {
		if (disposed || typeof document === "undefined") return;
		try {
			var body = document.body;
			var docEl = document.documentElement;
			var h = Math.max(body ? body.scrollHeight : 0, docEl ? docEl.scrollHeight : 0);
			if (h > 0) {
				window.parent.postMessage({ __piStRpc: true, kind: "resize", height: h }, TARGET_ORIGIN);
			}
		} catch (_e) {}
	}
	if (typeof window !== "undefined") {
		window.addEventListener("load", function () {
			reportIframeHeight();
			setTimeout(reportIframeHeight, 120);
			if (typeof ResizeObserver === "function" && document.body) {
				try {
					var ro = new ResizeObserver(reportIframeHeight);
					ro.observe(document.body);
				} catch (_e) {}
			}
		}, { once: true });
	}

	window.TavernHelper = helper;
	var globalAliases = [
		"getVariables", "getAllVariables", "getLastValidVariable", "replaceVariables", "insertOrAssignVariables", "insertVariables", "updateVariablesWith", "deleteVariable",
		"eventOn", "eventOnce", "eventOff", "eventEmit", "eventRemoveListener", "eventClearEvent", "eventClearAll", "eventOnButton",
		"triggerSlash", "triggerSlashWithResult", "substitudeMacros", "substituteMacros", "registerMacroLike", "unregisterMacroLike",
		"getChatMessages", "setChatMessages", "setChatMessage", "createChatMessages", "deleteChatMessages", "rotateChatMessages", "getLastMessageId", "getCurrentMessageId", "formatAsTavernRegexedString",
		"getTavernRegexes", "replaceTavernRegexes", "isCharacterTavernRegexesEnabled",
		"getScriptButtons", "replaceScriptButtons", "appendInexistentScriptButtons", "getScriptName", "getScriptId", "getIframeName", "getButtonEvent",
		"injectPrompts", "uninjectPrompts", "getInjectedPrompts",
		"getWorldbookNames", "getGlobalWorldbookNames", "getCharWorldbookNames", "getWorldbook", "createWorldbook", "deleteWorldbook", "replaceWorldbook", "createWorldbookEntries", "deleteWorldbookEntries", "getLorebookEntries", "setLorebookEntries",
		"getCharacter", "getPreset", "getPresetNames",
		"playAudio", "pauseAudio", "stopAudio", "getAudioList", "insertAudioList", "replaceAudioList", "getAudioSettings", "setAudioSettings",
		"createWorker", "postWorkerMessage", "terminateWorker",
		"getExtensionType", "isInstalledExtension", "getTavernHelperVersion", "importRawCharacter", "reloadIframe", "errorCatched",
		"generate", "generateRaw"
	];
	for (var j = 0; j < globalAliases.length; j++) {
		var alias = globalAliases[j];
		if (typeof helper[alias] === "function") {
			window[alias] = helper[alias];
		}
	}
})();`;
}

function isAsciiWhitespace(code: number): boolean {
	return code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0c || code === 0x0d;
}

function isTagNameDelimiter(ch: string | undefined): boolean {
	if (!ch) return true;
	const code = ch.charCodeAt(0);
	return isAsciiWhitespace(code) || ch === "/" || ch === ">";
}

function skipWhitespaceAndComments(html: string, start: number): number {
	let pos = start;
	while (pos < html.length) {
		while (pos < html.length && (isAsciiWhitespace(html.charCodeAt(pos)) || html.charCodeAt(pos) === 0xfeff)) {
			pos++;
		}
		if (html.startsWith("<!--", pos)) {
			// HTML5 abrupt-closing-of-empty-comment tokens: <!--> and <!--->
			if (html.startsWith("<!-->", pos)) {
				pos += 5;
				continue;
			}
			if (html.startsWith("<!--->", pos)) {
				pos += 6;
				continue;
			}
			const endNormal = html.indexOf("-->", pos + 4);
			const endBang = html.indexOf("--!>", pos + 4);
			if (endNormal === -1 && endBang === -1) return -1;
			if (endBang !== -1 && (endNormal === -1 || endBang < endNormal)) {
				pos = endBang + 4;
			} else {
				pos = endNormal + 3;
			}
			continue;
		}
		break;
	}
	return pos;
}

type OpenTagAttrState =
	| "before_attr_name"
	| "attr_name"
	| "after_attr_name"
	| "before_attr_value"
	| "attr_value_double"
	| "attr_value_single"
	| "attr_value_unquoted";

function matchOpenTagEnd(html: string, start: number, tagName: string): number {
	if (html.charCodeAt(start) !== 0x3c) return -1;
	const nameEnd = start + 1 + tagName.length;
	if (html.slice(start + 1, nameEnd).toLowerCase() !== tagName) return -1;
	if (!isTagNameDelimiter(html[nameEnd])) return -1;

	let pos = nameEnd;
	let state: OpenTagAttrState = "before_attr_name";
	while (pos < html.length) {
		const code = html.charCodeAt(pos);
		switch (state) {
			case "before_attr_name":
				if (isAsciiWhitespace(code) || code === 0x2f) {
					// whitespace or '/'
				} else if (code === 0x3e) {
					return pos + 1;
				} else {
					state = "attr_name";
				}
				break;
			case "attr_name":
				if (isAsciiWhitespace(code)) {
					state = "after_attr_name";
				} else if (code === 0x2f) {
					state = "before_attr_name";
				} else if (code === 0x3d) {
					state = "before_attr_value";
				} else if (code === 0x3e) {
					return pos + 1;
				}
				break;
			case "after_attr_name":
				if (isAsciiWhitespace(code)) {
					// stay in after_attr_name
				} else if (code === 0x2f) {
					state = "before_attr_name";
				} else if (code === 0x3d) {
					state = "before_attr_value";
				} else if (code === 0x3e) {
					return pos + 1;
				} else {
					state = "attr_name";
				}
				break;
			case "before_attr_value":
				if (isAsciiWhitespace(code)) {
					// stay in before_attr_value
				} else if (code === 0x22) {
					state = "attr_value_double";
				} else if (code === 0x27) {
					state = "attr_value_single";
				} else if (code === 0x3e) {
					return pos + 1;
				} else {
					state = "attr_value_unquoted";
				}
				break;
			case "attr_value_double":
				if (code === 0x22) {
					state = "before_attr_name";
				}
				break;
			case "attr_value_single":
				if (code === 0x27) {
					state = "before_attr_name";
				}
				break;
			case "attr_value_unquoted":
				if (isAsciiWhitespace(code)) {
					state = "before_attr_name";
				} else if (code === 0x3e) {
					return pos + 1;
				}
				break;
		}
		pos++;
	}
	return -1;
}

function findPrologueHeadInsertion(html: string): { kind: "after_head" | "after_html" | "wrap"; index: number } {
	let pos = skipWhitespaceAndComments(html, 0);
	if (pos === -1) return { kind: "wrap", index: 0 };

	if (html.slice(pos, pos + 9).toLowerCase() === "<!doctype") {
		const doctypeEnd = html.indexOf(">", pos + 9);
		if (doctypeEnd === -1) return { kind: "wrap", index: 0 };
		pos = skipWhitespaceAndComments(html, doctypeEnd + 1);
		if (pos === -1) return { kind: "wrap", index: 0 };
	}

	const afterHtml = matchOpenTagEnd(html, pos, "html");
	if (afterHtml !== -1) {
		const afterHtmlSkipped = skipWhitespaceAndComments(html, afterHtml);
		if (afterHtmlSkipped !== -1) {
			const afterHead = matchOpenTagEnd(html, afterHtmlSkipped, "head");
			if (afterHead !== -1) {
				return { kind: "after_head", index: afterHead };
			}
		}
		return { kind: "after_html", index: afterHtml };
	}

	const afterHead = matchOpenTagEnd(html, pos, "head");
	if (afterHead !== -1) {
		return { kind: "after_head", index: afterHead };
	}

	return { kind: "wrap", index: 0 };
}

/**
 * Wraps an HTML document/fragment with the inline `TavernHelper` client shim `<script>`
 * so it can be safely rendered inside `<iframe sandbox="allow-scripts" srcdoc="...">`.
 */
/**
 * Builds the `<script>` tag that loads Vue 3 in the iframe's own realm.
 * When `vendorBaseUrl` is a valid `http:`/`https:` origin, resolves `/vendor/vue.global.prod.js`
 * against that origin so opaque-origin `srcdoc` iframes can load it without `allow-same-origin`.
 */
export function buildVendorVueScriptTag(vendorBaseUrl?: string): string {
	if (vendorBaseUrl) {
		try {
			const parsed = new URL(vendorBaseUrl);
			if (parsed.protocol === "http:" || parsed.protocol === "https:") {
				return `<script src="${parsed.origin}/vendor/vue.global.prod.js"></script>`;
			}
		} catch {
			// Fall back to relative path when vendorBaseUrl is not a valid absolute URL
		}
	}
	return '<script src="/vendor/vue.global.prod.js"></script>';
}

export function wrapIframeHtml(html: string, options: IframeClientShimOptions = {}): string {
	const scriptTag = `<script>${generateIframeClientShim(options)}</script>${buildVendorVueScriptTag(options.vendorBaseUrl)}`;
	const insertion = findPrologueHeadInsertion(html);
	if (insertion.kind === "after_head") {
		return `${html.slice(0, insertion.index)}\n${scriptTag}${html.slice(insertion.index)}`;
	}
	if (insertion.kind === "after_html") {
		return `${html.slice(0, insertion.index)}<head>${scriptTag}</head>${html.slice(insertion.index)}`;
	}
	return `<!DOCTYPE html><html><head><meta charset="utf-8">${scriptTag}</head><body>${html}</body></html>`;
}

export interface ExtractedIframeBlock {
	id: string;
	source: "fenced_html" | "raw_html" | "decorator_iframe";
	html: string;
	iframeOptions?: string;
}

export interface ExtractIframeBlocksResult {
	blocks: ExtractedIframeBlock[];
	textWithPlaceholders: string;
}

const RAW_HTML_DOC_RE = /(?:<!DOCTYPE\s+html[^>]*>\s*)?<html\b[^>]*>[\s\S]*?<\/html>/gi;
const INTERACTIVE_HTML_HINT_RE = /<(?:!doctype|html|head|body|script|style|canvas|svg|iframe)\b/i;
const BARE_FENCE_HTML_DOC_RE = /^\s*(?:<!doctype\s+html\b|<html\b|<head\b|<body\b)/i;

/**
 * Detects JS-Slash-Runner `<html>...</html>`, fenced `` ```html ... ``` ``, and `@@iframe`
 * frontend blocks in assistant messages so the web UI can render them in isolated iframes.
 */
export function extractIframeBlocks(content: string): ExtractIframeBlocksResult {
	const blocks: ExtractedIframeBlock[] = [];
	let counter = 0;

	// 1. Check if entire block is marked with @@iframe decorator
	const dec = parseDecorators(content);
	if (dec.iframe) {
		counter++;
		const id = `iframe-block-${counter}`;
		blocks.push({
			id,
			source: "decorator_iframe",
			html: dec.cleanContent.trim(),
			...(dec.iframeOptions ? { iframeOptions: dec.iframeOptions } : {}),
		});
		return {
			blocks,
			textWithPlaceholders: `<!--PI_ST_IFRAME:${id}-->`,
		};
	}

	// 2. Scan fenced code blocks with a line-anchored CommonMark-style balanced scanner.
	// Extract eligible html/htm/bare-HTML fenced blocks into iframe placeholders, and mask all
	// remaining non-HTML (or unclosed/non-interactive) fenced blocks so Steps 3 & 4 never extract
	// inert HTML examples inside markdown/txt/js/4-backtick fences.
	const maskedFences: string[] = [];
	let fenceSentinel = "\uE010PI_ST_FENCE_";
	while (content.includes(fenceSentinel)) {
		fenceSentinel += "_";
	}
	const maskFence = (raw: string): string => {
		const idx = maskedFences.length;
		maskedFences.push(raw);
		return `${fenceSentinel}${idx}\uE011`;
	};
	const restoreMaskedFences = (value: string): string => {
		if (maskedFences.length === 0 || !value.includes(fenceSentinel)) return value;
		let result = value;
		for (let i = 0; i < maskedFences.length; i++) {
			result = result.replace(`${fenceSentinel}${i}\uE011`, () => maskedFences[i]);
		}
		return result;
	};

	let working = replaceFencedCodeBlocks(
		content,
		(block) => {
			const infoTrimmed = block.infoString.replace(/^\uFEFF/, "").trim();
			let langLower = "";
			let effectiveInner = block.inner;

			const infoFirstTagPos = skipWhitespaceAndComments(infoTrimmed, 0);
			const infoFromFirstTag = infoFirstTagPos >= 0 ? infoTrimmed.slice(infoFirstTagPos) : infoTrimmed;
			if (infoTrimmed.startsWith("<!--") || BARE_FENCE_HTML_DOC_RE.test(infoFromFirstTag)) {
				// Inline opening HTML or leading HTML comment right after fence markers
				// (e.g. ```<!DOCTYPE html> or ``` <!-- comment -->\n<!DOCTYPE html>)
				effectiveInner = effectiveInner ? `${infoTrimmed}\n${effectiveInner}` : infoTrimmed;
			} else if (infoTrimmed.length > 0) {
				const wsMatch = /\s+/.exec(infoTrimmed);
				if (wsMatch) {
					langLower = infoTrimmed.slice(0, wsMatch.index).toLowerCase();
					const remainder = infoTrimmed.slice(wsMatch.index + wsMatch[0].length).trim();
					if (remainder.startsWith("<")) {
						effectiveInner = effectiveInner ? `${remainder}\n${effectiveInner}` : remainder;
					}
				} else {
					langLower = infoTrimmed.toLowerCase();
				}
			}

			const isExplicitHtml =
				langLower === "html" || langLower === "htm" || langLower === "html5" || langLower === "text/html";
			const isPlainTextFence =
				langLower === "text" || langLower === "txt" || langLower === "plaintext" || langLower === "plain";
			if (langLower.length > 0 && !isExplicitHtml && !isPlainTextFence) {
				return maskFence(block.fullMatch);
			}

			const trimmed = effectiveInner.replace(/^\uFEFF/, "").trim();
			const firstTagPos = skipWhitespaceAndComments(trimmed, 0);
			const contentFromFirstTag = firstTagPos >= 0 ? trimmed.slice(firstTagPos) : trimmed;
			const startsWithHtmlDoc = BARE_FENCE_HTML_DOC_RE.test(contentFromFirstTag);
			const hasHtmlDocClose =
				/<\/html\s*>/i.test(trimmed) ||
				(/^<!doctype\s+html\b/i.test(contentFromFirstTag) && /<\/body\s*>/i.test(trimmed));
			const isCompleteHtmlDoc = startsWithHtmlDoc && hasHtmlDocClose;

			if (!block.closed) {
				if (!isCompleteHtmlDoc) {
					return maskFence(block.fullMatch);
				}
				const closeHtmlMatch = /<\/html\s*>/i.exec(trimmed);
				const htmlDoc = closeHtmlMatch ? trimmed.slice(0, closeHtmlMatch.index + closeHtmlMatch[0].length) : trimmed;
				const trailing = closeHtmlMatch ? trimmed.slice(closeHtmlMatch.index + closeHtmlMatch[0].length) : "";
				counter++;
				const id = `iframe-block-${counter}`;
				blocks.push({
					id,
					source: "fenced_html",
					html: htmlDoc,
				});
				return trailing.trim().length > 0
					? `<!--PI_ST_IFRAME:${id}-->\n${trailing.trim()}`
					: `<!--PI_ST_IFRAME:${id}-->`;
			}

			if (
				isExplicitHtml
					? !INTERACTIVE_HTML_HINT_RE.test(trimmed)
					: isPlainTextFence
						? !isCompleteHtmlDoc
						: !startsWithHtmlDoc
			) {
				return maskFence(block.fullMatch);
			}
			counter++;
			const id = `iframe-block-${counter}`;
			blocks.push({
				id,
				source: "fenced_html",
				html: trimmed,
			});
			return `<!--PI_ST_IFRAME:${id}-->`;
		},
		{ htmlAware: true },
	);

	const preRawBlockCount = blocks.length;

	// 3. Extract raw <!DOCTYPE html>...</html> or <html>...</html> blocks
	working = working.replace(RAW_HTML_DOC_RE, (fullMatch) => {
		counter++;
		const id = `iframe-block-${counter}`;
		blocks.push({
			id,
			source: "raw_html",
			html: fullMatch.trim(),
		});
		return `<!--PI_ST_IFRAME:${id}-->`;
	});

	// 4. Extract standalone styled/interactive HTML fragments (e.g. regex-generated `<style>...</style><div...>...</div>`)
	working = extractStyledHtmlFragments(working, (fragmentHtml) => {
		counter++;
		const id = `iframe-block-${counter}`;
		blocks.push({
			id,
			source: "raw_html",
			html: fragmentHtml,
		});
		return `<!--PI_ST_IFRAME:${id}-->`;
	});

	// Restore masked non-HTML fences in both textWithPlaceholders and any Step-3/Step-4 extracted HTML blocks.
	working = restoreMaskedFences(working);
	for (let i = preRawBlockCount; i < blocks.length; i++) {
		blocks[i].html = restoreMaskedFences(blocks[i].html);
	}

	return {
		blocks,
		textWithPlaceholders: working,
	};
}
