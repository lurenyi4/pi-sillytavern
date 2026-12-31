import { type LuaEngine, LuaFactory, LuaLibraries, LuaTimeoutError } from "wasmoon";
import { type CbsContext, evaluateCbs } from "./cbs.ts";

export type LuaEditType = "editDisplay" | "editInput" | "editOutput" | "editRequest";

export interface TriggerChatMessage {
	role: "user" | "char" | "assistant" | "system";
	data: string;
	time?: number;
}

export interface TriggerLorebookEntry {
	key: string;
	secondkey?: string;
	comment: string;
	content: string;
	insertorder: number;
	alwaysActive: boolean;
	selective: boolean;
	useRegex?: boolean;
	enabled?: boolean;
}

export interface LuaAlertRecord {
	type: "normal" | "error" | "input" | "select";
	message: string;
}

/**
 * Host runtime interface bound into the sandboxed RisuAI Lua 5.4 VM.
 */
export interface TriggerRuntimeHost {
	getChatVar(key: string): string;
	setChatVar(key: string, value: string): void;
	getState?(key: string): unknown;
	setState?(key: string, value: unknown): void;
	getGlobalVar?(key: string): string;
	setGlobalVar?(key: string, value: string): void;

	getChat(index: number): TriggerChatMessage | null;
	setChat(index: number, data: string): void;
	setChatRole(index: number, role: string): void;
	addChat(role: string, data: string): void;
	insertChat(index: number, role: string, data: string): void;
	removeChat(index: number): void;
	cutChat(start: number, end: number): void;
	getChatLength(): number;
	getFullChat(): TriggerChatMessage[];
	setFullChat(chat: TriggerChatMessage[]): void;
	getCharacterLastMessage?(): string;
	getUserLastMessage?(): string;

	getName(): string;
	setName?(name: string): void;
	getDescription(): string;
	getPersonaName(): string;
	getPersonaDescription(): string;

	getLoreBooks?(search?: string): TriggerLorebookEntry[];
	loadLoreBooks?(reserve?: number): Array<{ data: string; role: string }>;
	upsertLocalLoreBook?(
		name: string,
		content: string,
		options?: {
			alwaysActive?: boolean;
			insertOrder?: number;
			key?: string;
			secondKey?: string;
			regex?: boolean;
		},
	): void;

	getCbsContext?(): Partial<CbsContext>;
	alertNormal?(message: string): void;
	alertError?(message: string): void;
	alertInput?(message: string): string | Promise<string>;
	stopChat?(): void;
	log?(...args: unknown[]): void;
	runCommand?(command: string): void | Promise<void>;
}

export interface RisuLuaEngineOptions {
	/** Maximum execution time in milliseconds per Lua invocation (default: 5000). */
	timeoutMs?: number;
	/** Default triggerId passed to RisuAI lifecycle callbacks (default: "trigger"). */
	triggerId?: string;
}

const DEFAULT_TIMEOUT_MS = 5000;
const sharedLuaFactory = new LuaFactory();
const FORBIDDEN_PROTO_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function isForbiddenProtoKey(key: string): boolean {
	return FORBIDDEN_PROTO_KEYS.has(key);
}

/**
 * Recursively clones plain JS arrays and objects crossing the Lua <-> JS boundary
 * while stripping prototype-pollution keys (`__proto__`, `constructor`, `prototype`)
 * and discarding any prototype-hijacked chains.
 */
function sanitizeLuaValue(value: unknown, seen = new WeakMap<object, unknown>()): unknown {
	if (value === null || typeof value !== "object") {
		return value;
	}
	const cached = seen.get(value);
	if (cached !== undefined) {
		return cached;
	}
	if (Array.isArray(value)) {
		const out: unknown[] = [];
		seen.set(value, out);
		for (let i = 0; i < value.length; i++) {
			out.push(sanitizeLuaValue(value[i], seen));
		}
		return out;
	}
	const out: Record<string, unknown> = {};
	seen.set(value, out);
	for (const key of Object.keys(value)) {
		if (FORBIDDEN_PROTO_KEYS.has(key)) continue;
		out[key] = sanitizeLuaValue((value as Record<string, unknown>)[key], seen);
	}
	return out;
}

const SANDBOX_BOOTSTRAP_LUA = `
io = nil
package = nil
require = nil
dofile = nil
loadfile = nil
debug = nil
collectgarbage = nil

if os then
	os.execute = nil
	os.remove = nil
	os.rename = nil
	os.exit = nil
	os.getenv = nil
	os.tmpname = nil
	os.setlocale = nil
end

__risu_edit_listeners = {
	editDisplay = {},
	editInput = {},
	editOutput = {},
	editRequest = {},
}

function listenEdit(editType, callback)
	if type(editType) ~= "string" or type(callback) ~= "function" then
		return
	end
	local list = __risu_edit_listeners[editType]
	if list then
		table.insert(list, callback)
	end
end

function async(fn)
	if type(fn) ~= "function" then
		return fn
	end
	return function(...)
		return fn(...)
	end
end

function await(val)
	if __risu_is_promise(val) then
		return val:await()
	end
	return val
end

function __risu_invoke_global(fnName, ...)
	local fn = _G[fnName]
	if type(fn) == "function" then
		return fn(...)
	end
	return nil
end

function __risu_run_edit_hooks(editType, triggerId, data)
	local list = __risu_edit_listeners[editType]
	if not list or #list == 0 then
		return data
	end
	local current = data
	for i = 1, #list do
		local cb = list[i]
		local res = cb(triggerId, current)
		if res ~= nil then
			current = res
		end
	end
	return current
end
`;

function normalizeRoleToLua(role: string): "user" | "char" | "system" {
	if (role === "assistant" || role === "char" || role === "model") return "char";
	if (role === "system") return "system";
	return "user";
}

function toLuaChatObject(msg: TriggerChatMessage | null): { role: string; data: string; time?: number } | undefined {
	if (!msg) return undefined;
	return {
		role: normalizeRoleToLua(msg.role),
		data: msg.data,
		...(msg.time !== undefined ? { time: msg.time } : {}),
	};
}

function fromLuaChatTable(raw: unknown): TriggerChatMessage[] {
	if (!raw || typeof raw !== "object") return [];
	const items: unknown[] = Array.isArray(raw)
		? raw
		: Object.keys(raw as Record<string, unknown>)
				.sort((a, b) => Number(a) - Number(b))
				.map((k) => (raw as Record<string, unknown>)[k]);

	const result: TriggerChatMessage[] = [];
	for (const item of items) {
		if (!item || typeof item !== "object") continue;
		const rec = item as Record<string, unknown>;
		const rawRole = typeof rec.role === "string" ? rec.role : "user";
		const role: TriggerChatMessage["role"] =
			rawRole === "char" || rawRole === "assistant" || rawRole === "model"
				? "char"
				: rawRole === "system"
					? "system"
					: "user";
		const data = typeof rec.data === "string" ? rec.data : typeof rec.content === "string" ? rec.content : "";
		const time = typeof rec.time === "number" ? rec.time : undefined;
		result.push({ role, data, ...(time !== undefined ? { time } : {}) });
	}
	return result;
}

function toCbsVariableRecord(source: Record<string, unknown>): Record<string, string | number | boolean> {
	const out: Record<string, string | number | boolean> = {};
	for (const [k, v] of Object.entries(source)) {
		if (typeof v === "string" || typeof v === "number" || typeof v === "boolean") {
			out[k] = v;
		} else if (v !== null && v !== undefined) {
			out[k] = JSON.stringify(v);
		}
	}
	return out;
}

function closeLuaEngine(engine: LuaEngine | null): void {
	if (!engine) return;
	try {
		if (!engine.global.isClosed()) {
			engine.global.close();
		}
	} catch {
		// Ignore double-close errors
	}
}

/**
 * Sandboxed `wasmoon` Lua 5.4 runtime implementing the RisuAI Trigger Lua API.
 */
export class RisuLuaEngine {
	private engine: LuaEngine | null = null;
	private disposed = false;
	private currentHost: TriggerRuntimeHost | null = null;
	private execChain: Promise<void> = Promise.resolve();
	private activeOps = 0;
	private readonly timeoutMs: number;
	private readonly triggerId: string;
	private readonly logs: string[] = [];
	private readonly alerts: LuaAlertRecord[] = [];
	private stopped = false;

	constructor(options: RisuLuaEngineOptions = {}) {
		this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
		this.triggerId = options.triggerId ?? "trigger";
	}

	private closeEngineNow(): void {
		const engine = this.engine;
		this.engine = null;
		this.currentHost = null;
		closeLuaEngine(engine);
	}

	private runExclusive<T>(fn: () => Promise<T>): Promise<T> {
		const run = async (): Promise<T> => {
			this.activeOps += 1;
			try {
				return await fn();
			} finally {
				this.activeOps -= 1;
				if (this.disposed && this.activeOps === 0) {
					this.closeEngineNow();
				}
			}
		};
		const next = this.execChain.then(run, run);
		this.execChain = next.then(
			() => undefined,
			() => undefined,
		);
		return next;
	}

	get isDisposed(): boolean {
		return this.disposed;
	}

	getLogs(): string[] {
		return [...this.logs];
	}

	getAlerts(): LuaAlertRecord[] {
		return [...this.alerts];
	}

	wasStopped(): boolean {
		return this.stopped;
	}

	resetRunState(): void {
		this.logs.length = 0;
		this.alerts.length = 0;
		this.stopped = false;
	}

	/**
	 * Initializes the sandboxed Lua 5.4 WASM VM and binds RisuAI API globals.
	 */
	async init(host: TriggerRuntimeHost): Promise<void> {
		return this.runExclusive(() => this.initUnlocked(host));
	}

	private async initUnlocked(host: TriggerRuntimeHost): Promise<void> {
		if (this.disposed) {
			throw new Error("RisuLuaEngine has been disposed");
		}
		this.currentHost = host;
		if (this.engine) {
			return;
		}

		const engine = await sharedLuaFactory.createEngine({
			openStandardLibs: false,
			enableProxy: false,
			functionTimeout: this.timeoutMs,
		});

		try {
			if (this.disposed) {
				throw new Error("RisuLuaEngine has been disposed");
			}

			// Load only safe Lua 5.4 standard libraries (explicitly excluding io, package, debug)
			engine.global.loadLibrary(LuaLibraries.Base);
			engine.global.loadLibrary(LuaLibraries.Coroutine);
			engine.global.loadLibrary(LuaLibraries.Table);
			engine.global.loadLibrary(LuaLibraries.String);
			engine.global.loadLibrary(LuaLibraries.UTF8);
			engine.global.loadLibrary(LuaLibraries.Math);
			engine.global.loadLibrary(LuaLibraries.OS);

			this.bindHostApi(engine);
			await this.executeInThreadOn(engine, SANDBOX_BOOTSTRAP_LUA);

			if (this.disposed) {
				throw new Error("RisuLuaEngine has been disposed");
			}

			this.engine = engine;
		} catch (error) {
			closeLuaEngine(engine);
			throw error;
		}
	}

	/**
	 * Updates the active host reference (e.g., when switching to a read-only display host).
	 */
	setHost(host: TriggerRuntimeHost): void {
		this.currentHost = host;
	}

	/**
	 * Loads and executes a Lua script chunk inside the sandbox with timeout protection.
	 */
	async loadScript(code: string, host?: TriggerRuntimeHost): Promise<unknown> {
		return this.runExclusive(async () => {
			if (this.disposed) {
				throw new Error("RisuLuaEngine has been disposed");
			}
			if (host) {
				await this.initUnlocked(host);
			} else if (!this.engine) {
				throw new Error("RisuLuaEngine must be initialized with a host before loadScript()");
			}
			return this.executeInThread(code);
		});
	}

	/**
	 * Calls a global Lua lifecycle function (e.g. `onStart`, `onInput`, `onOutput`, `onButtonClick`).
	 */
	async callLifecycle(
		fnName: "onStart" | "onInput" | "onOutput" | "onButtonClick",
		host: TriggerRuntimeHost,
		...extraArgs: unknown[]
	): Promise<unknown> {
		return this.runExclusive(() => this.callLifecycleUnlocked(fnName, host, ...extraArgs));
	}

	/**
	 * Atomically resets run state, invokes a lifecycle function (if provided), and snapshots logs/alerts/stopped
	 * under the per-engine mutex so concurrent trigger executions cannot clobber each other's run state.
	 */
	async runLifecycleWithState(
		fnName: "onStart" | "onInput" | "onOutput" | "onButtonClick" | undefined,
		host: TriggerRuntimeHost,
		...extraArgs: unknown[]
	): Promise<{ result: unknown; logs: string[]; alerts: LuaAlertRecord[]; stopped: boolean }> {
		return this.runExclusive(async () => {
			if (this.disposed) {
				throw new Error("RisuLuaEngine has been disposed");
			}
			this.resetRunState();
			const result = fnName ? await this.callLifecycleUnlocked(fnName, host, ...extraArgs) : undefined;
			return {
				result,
				logs: [...this.logs],
				alerts: [...this.alerts],
				stopped: this.stopped,
			};
		});
	}

	private async callLifecycleUnlocked(
		fnName: "onStart" | "onInput" | "onOutput" | "onButtonClick",
		host: TriggerRuntimeHost,
		...extraArgs: unknown[]
	): Promise<unknown> {
		await this.initUnlocked(host);
		const engine = this.engine!;
		engine.global.set("__risu_call_fn", fnName);
		engine.global.set("__risu_call_args", [this.triggerId, ...extraArgs]);
		try {
			return await this.executeInThread("return __risu_invoke_global(__risu_call_fn, table.unpack(__risu_call_args))");
		} finally {
			engine.global.set("__risu_call_fn", undefined);
			engine.global.set("__risu_call_args", undefined);
		}
	}

	/**
	 * Runs all `listenEdit(editType, callback)` handlers registered by the loaded Lua script.
	 */
	async runEditHooks<T = string>(editType: LuaEditType, data: T, host: TriggerRuntimeHost): Promise<T> {
		return this.runExclusive(async () => {
			await this.initUnlocked(host);
			const engine = this.engine!;
			engine.global.set("__risu_edit_type", editType);
			engine.global.set("__risu_edit_id", this.triggerId);
			engine.global.set("__risu_edit_data", data);
			try {
				const res = await this.executeInThread(
					"return __risu_run_edit_hooks(__risu_edit_type, __risu_edit_id, __risu_edit_data)",
				);
				return (res === undefined || res === null ? data : res) as T;
			} finally {
				engine.global.set("__risu_edit_type", undefined);
				engine.global.set("__risu_edit_id", undefined);
				engine.global.set("__risu_edit_data", undefined);
			}
		});
	}

	/**
	 * Evaluates an arbitrary Lua expression or snippet inside the sandbox (useful for testing/inspection).
	 */
	async eval(code: string, host?: TriggerRuntimeHost): Promise<unknown> {
		return this.runExclusive(async () => {
			if (this.disposed) {
				throw new Error("RisuLuaEngine has been disposed");
			}
			if (host) {
				await this.initUnlocked(host);
			} else if (!this.engine) {
				throw new Error("RisuLuaEngine is not initialized");
			}
			return this.executeInThread(code);
		});
	}

	/**
	 * Closes the underlying `wasmoon` WASM Lua VM and releases all native memory.
	 * If an exclusive Lua operation is currently in flight, marks the engine disposed immediately
	 * and defers closing the WASM VM until the active operation finishes cleanly.
	 */
	dispose(): void {
		if (this.disposed) return;
		this.disposed = true;
		if (this.activeOps === 0) {
			this.closeEngineNow();
		}
	}

	private async executeInThread(code: string): Promise<unknown> {
		const engine = this.engine;
		if (!engine || this.disposed) {
			throw new Error("RisuLuaEngine is not initialized or already disposed");
		}
		return this.executeInThreadOn(engine, code);
	}

	private async executeInThreadOn(engine: LuaEngine, code: string): Promise<unknown> {
		const thread = engine.global.newThread();
		try {
			thread.loadString(code);
			const result = await thread.run(0, { timeout: this.timeoutMs });
			return sanitizeLuaValue(result[0]);
		} catch (error) {
			if (error instanceof LuaTimeoutError || (error instanceof Error && /timeout/i.test(error.message))) {
				throw new Error(`Lua script execution timed out after ${this.timeoutMs}ms`);
			}
			throw error;
		} finally {
			try {
				thread.close();
			} catch {
				// Ignore thread cleanup errors
			}
		}
	}

	private getHost(): TriggerRuntimeHost {
		if (!this.currentHost) {
			throw new Error("No TriggerRuntimeHost bound to RisuLuaEngine");
		}
		return this.currentHost;
	}

	private bindHostApi(engine: LuaEngine): void {
		const g = engine.global;

		// Internal helper for await()
		g.set("__risu_is_promise", (val: unknown): boolean => {
			return (
				val !== null &&
				(typeof val === "object" || typeof val === "function") &&
				typeof (val as PromiseLike<unknown>).then === "function"
			);
		});

		// JSON helper table
		g.set("json", {
			encode: (val: unknown): string => JSON.stringify(sanitizeLuaValue(val)),
			decode: (str: string): unknown => sanitizeLuaValue(JSON.parse(str)),
		});

		// ---- Variables & State ----
		g.set("getChatVar", (_triggerId: string, key: string): string => {
			if (typeof key !== "string" || isForbiddenProtoKey(key)) return "";
			return this.getHost().getChatVar(key) ?? "";
		});

		g.set("setChatVar", (_triggerId: string, key: string, value: unknown): void => {
			if (typeof key !== "string" || isForbiddenProtoKey(key)) return;
			this.getHost().setChatVar(key, value === undefined || value === null ? "" : String(value));
		});

		g.set("getState", (_triggerId: string, key: string): unknown => {
			if (typeof key !== "string" || isForbiddenProtoKey(key)) return undefined;
			const host = this.getHost();
			if (host.getState) {
				const v = host.getState(key);
				return v === null ? undefined : sanitizeLuaValue(v);
			}
			const raw = host.getChatVar(key);
			if (!raw) return undefined;
			try {
				const parsed = JSON.parse(raw) as unknown;
				return parsed === null ? undefined : sanitizeLuaValue(parsed);
			} catch {
				return raw;
			}
		});

		g.set("setState", (_triggerId: string, key: string, value: unknown): void => {
			if (typeof key !== "string" || isForbiddenProtoKey(key)) return;
			const safeValue = sanitizeLuaValue(value);
			const host = this.getHost();
			if (host.setState) {
				host.setState(key, safeValue);
				return;
			}
			host.setChatVar(key, JSON.stringify(safeValue ?? null));
		});

		g.set("getGlobalVar", (_triggerId: string, key: string): string => {
			if (typeof key !== "string" || isForbiddenProtoKey(key)) return "";
			return this.getHost().getGlobalVar?.(key) ?? "";
		});

		g.set("setGlobalVar", (_triggerId: string, key: string, value: unknown): void => {
			if (typeof key !== "string" || isForbiddenProtoKey(key)) return;
			this.getHost().setGlobalVar?.(key, value === undefined || value === null ? "" : String(value));
		});

		// ---- Chat Inspection & Mutation ----
		g.set("getChat", (_triggerId: string, index: number) => {
			const idx = typeof index === "number" ? Math.trunc(index) : 0;
			return toLuaChatObject(this.getHost().getChat(idx));
		});

		g.set("setChat", (_triggerId: string, index: number, data: unknown): void => {
			const idx = typeof index === "number" ? Math.trunc(index) : 0;
			this.getHost().setChat(idx, data === undefined || data === null ? "" : String(data));
		});

		g.set("setChatRole", (_triggerId: string, index: number, role: string): void => {
			const idx = typeof index === "number" ? Math.trunc(index) : 0;
			this.getHost().setChatRole(idx, typeof role === "string" ? role : "char");
		});

		g.set("addChat", (_triggerId: string, role: string, data: unknown): void => {
			this.getHost().addChat(
				typeof role === "string" ? role : "char",
				data === undefined || data === null ? "" : String(data),
			);
		});

		g.set("insertChat", (_triggerId: string, index: number, role: string, data: unknown): void => {
			const idx = typeof index === "number" ? Math.trunc(index) : 0;
			this.getHost().insertChat(
				idx,
				typeof role === "string" ? role : "char",
				data === undefined || data === null ? "" : String(data),
			);
		});

		g.set("removeChat", (_triggerId: string, index: number): void => {
			const idx = typeof index === "number" ? Math.trunc(index) : 0;
			this.getHost().removeChat(idx);
		});

		g.set("cutChat", (_triggerId: string, start: number, end: number): void => {
			const s = typeof start === "number" ? Math.trunc(start) : 0;
			const e = typeof end === "number" ? Math.trunc(end) : this.getHost().getChatLength();
			this.getHost().cutChat(s, e);
		});

		g.set("getChatLength", (_triggerId: string): number => {
			return this.getHost().getChatLength();
		});

		g.set("getFullChat", (_triggerId: string) => {
			return this.getHost()
				.getFullChat()
				.map((m) => toLuaChatObject(m)!);
		});

		g.set("setFullChat", (_triggerId: string, chatTable: unknown): void => {
			this.getHost().setFullChat(fromLuaChatTable(chatTable));
		});

		g.set("getCharacterLastMessage", (_triggerId: string): string => {
			const host = this.getHost();
			if (host.getCharacterLastMessage) {
				return host.getCharacterLastMessage();
			}
			const messages = host.getFullChat();
			for (let i = messages.length - 1; i >= 0; i--) {
				if (messages[i].role === "char" || messages[i].role === "assistant") {
					return messages[i].data;
				}
			}
			return "";
		});

		g.set("getUserLastMessage", (_triggerId: string): string => {
			const host = this.getHost();
			if (host.getUserLastMessage) {
				return host.getUserLastMessage();
			}
			const messages = host.getFullChat();
			for (let i = messages.length - 1; i >= 0; i--) {
				if (messages[i].role === "user") {
					return messages[i].data;
				}
			}
			return "";
		});

		// ---- Character / Persona / Lorebook ----
		g.set("getName", (_triggerId: string): string => this.getHost().getName());

		g.set("setName", (_triggerId: string, name: string): void => {
			if (typeof name === "string") {
				this.getHost().setName?.(name);
			}
		});

		g.set("getDescription", (_triggerId: string): string => this.getHost().getDescription());

		g.set("getPersonaName", (_triggerId: string): string => this.getHost().getPersonaName());

		g.set("getPersonaDescription", (_triggerId: string): string => this.getHost().getPersonaDescription());

		g.set("getLoreBooks", (_triggerId: string, search?: string): TriggerLorebookEntry[] => {
			return this.getHost().getLoreBooks?.(typeof search === "string" ? search : undefined) ?? [];
		});

		g.set("loadLoreBooks", (_triggerId: string, reserve?: number) => {
			return this.getHost().loadLoreBooks?.(typeof reserve === "number" ? reserve : undefined) ?? [];
		});

		g.set(
			"upsertLocalLoreBook",
			(
				_triggerId: string,
				name: string,
				content: string,
				options?: {
					alwaysActive?: boolean;
					insertOrder?: number;
					key?: string;
					secondKey?: string;
					regex?: boolean;
				},
			): void => {
				if (typeof name !== "string") return;
				const safeOptions =
					options && typeof options === "object"
						? {
								...(typeof options.alwaysActive === "boolean" ? { alwaysActive: options.alwaysActive } : {}),
								...(typeof options.insertOrder === "number" ? { insertOrder: options.insertOrder } : {}),
								...(typeof options.key === "string" ? { key: options.key } : {}),
								...(typeof options.secondKey === "string" ? { secondKey: options.secondKey } : {}),
								...(typeof options.regex === "boolean" ? { regex: options.regex } : {}),
							}
						: undefined;
				this.getHost().upsertLocalLoreBook?.(name, typeof content === "string" ? content : "", safeOptions);
			},
		);

		// ---- CBS & Utilities ----
		g.set("cbs", (text: string): string => {
			if (typeof text !== "string") return "";
			const host = this.getHost();
			const extraCtx = host.getCbsContext?.() ?? {};
			const fullChat = host.getFullChat();
			const lastMsg = fullChat.length > 0 ? fullChat[fullChat.length - 1].data : "";
			const res = evaluateCbs(text, {
				char: host.getName(),
				user: host.getPersonaName(),
				persona: host.getPersonaDescription(),
				description: host.getDescription(),
				lastMessage: lastMsg,
				...extraCtx,
			});
			// Sync any {{setvar::...}} changes back into host
			for (const [k, v] of Object.entries(res.variables)) {
				if (host.getChatVar(k) !== v) {
					host.setChatVar(k, v);
				}
			}
			return res.text;
		});

		g.set("log", (...args: unknown[]): void => {
			const safeArgs = args.map((a) => sanitizeLuaValue(a));
			const formatted = safeArgs
				.map((a) => (typeof a === "string" ? a : a === undefined ? "nil" : JSON.stringify(a)))
				.join(" ");
			this.logs.push(formatted);
			this.getHost().log?.(...safeArgs);
		});

		g.set("print", (...args: unknown[]): void => {
			const safeArgs = args.map((a) => sanitizeLuaValue(a));
			const formatted = safeArgs
				.map((a) => (typeof a === "string" ? a : a === undefined ? "nil" : JSON.stringify(a)))
				.join("\t");
			this.logs.push(formatted);
			this.getHost().log?.(...safeArgs);
		});

		g.set("alertNormal", (_triggerId: string, msg: unknown): void => {
			const text = msg === undefined || msg === null ? "" : String(msg);
			this.alerts.push({ type: "normal", message: text });
			this.getHost().alertNormal?.(text);
		});

		g.set("alertError", (_triggerId: string, msg: unknown): void => {
			const text = msg === undefined || msg === null ? "" : String(msg);
			this.alerts.push({ type: "error", message: text });
			this.getHost().alertError?.(text);
		});

		g.set("alertInput", (_triggerId: string, msg: unknown): string | Promise<string> => {
			const text = msg === undefined || msg === null ? "" : String(msg);
			this.alerts.push({ type: "input", message: text });
			const host = this.getHost();
			if (host.alertInput) {
				return host.alertInput(text);
			}
			return "";
		});

		g.set("stopChat", (_triggerId: string): void => {
			this.stopped = true;
			this.getHost().stopChat?.();
		});
	}
}

export interface InMemoryTriggerHostOptions {
	name?: string;
	description?: string;
	personaName?: string;
	personaDescription?: string;
	chat?: TriggerChatMessage[];
	chatVars?: Record<string, string>;
	state?: Record<string, unknown>;
	globalVars?: Record<string, string>;
	lorebooks?: TriggerLorebookEntry[];
	onAlertInput?: (message: string) => string | Promise<string>;
}

/**
 * Self-contained in-memory `TriggerRuntimeHost` useful for tests and standalone trigger execution.
 */
export class InMemoryTriggerHost implements TriggerRuntimeHost {
	name: string;
	description: string;
	personaName: string;
	personaDescription: string;
	chat: TriggerChatMessage[];
	chatVars: Record<string, string>;
	state: Record<string, unknown>;
	globalVars: Record<string, string>;
	lorebooks: TriggerLorebookEntry[];
	readonly logs: unknown[][] = [];
	readonly alerts: LuaAlertRecord[] = [];
	readonly commands: string[] = [];
	stopped = false;
	private readonly onAlertInput?: (message: string) => string | Promise<string>;

	constructor(options: InMemoryTriggerHostOptions = {}) {
		this.name = options.name ?? "Character";
		this.description = options.description ?? "";
		this.personaName = options.personaName ?? "User";
		this.personaDescription = options.personaDescription ?? "";
		this.chat = options.chat ? options.chat.map((m) => ({ ...m })) : [];
		this.chatVars = { ...(options.chatVars ?? {}) };
		this.state = { ...(options.state ?? {}) };
		this.globalVars = { ...(options.globalVars ?? {}) };
		this.lorebooks = options.lorebooks ? options.lorebooks.map((e) => ({ ...e })) : [];
		this.onAlertInput = options.onAlertInput;
	}

	private resolveIndex(index: number): number {
		if (index < 0) {
			return this.chat.length + index;
		}
		return index;
	}

	getChatVar(key: string): string {
		if (isForbiddenProtoKey(key) || !Object.hasOwn(this.chatVars, key)) return "";
		return this.chatVars[key] ?? "";
	}

	setChatVar(key: string, value: string): void {
		if (isForbiddenProtoKey(key)) return;
		this.chatVars[key] = value;
	}

	getState(key: string): unknown {
		if (isForbiddenProtoKey(key)) return undefined;
		if (Object.hasOwn(this.state, key)) {
			return structuredClone(this.state[key]);
		}
		const raw = Object.hasOwn(this.chatVars, key) ? this.chatVars[key] : undefined;
		if (!raw) return undefined;
		try {
			return JSON.parse(raw) as unknown;
		} catch {
			return raw;
		}
	}

	setState(key: string, value: unknown): void {
		if (isForbiddenProtoKey(key)) return;
		this.state[key] = structuredClone(value);
		this.chatVars[key] = JSON.stringify(value ?? null);
	}

	getGlobalVar(key: string): string {
		if (isForbiddenProtoKey(key) || !Object.hasOwn(this.globalVars, key)) return "";
		return this.globalVars[key] ?? "";
	}

	setGlobalVar(key: string, value: string): void {
		if (isForbiddenProtoKey(key)) return;
		this.globalVars[key] = value;
	}

	getChat(index: number): TriggerChatMessage | null {
		const resolved = this.resolveIndex(index);
		if (resolved < 0 || resolved >= this.chat.length) return null;
		return { ...this.chat[resolved] };
	}

	setChat(index: number, data: string): void {
		const resolved = this.resolveIndex(index);
		if (resolved >= 0 && resolved < this.chat.length) {
			this.chat[resolved] = { ...this.chat[resolved], data };
		}
	}

	setChatRole(index: number, role: string): void {
		const resolved = this.resolveIndex(index);
		if (resolved >= 0 && resolved < this.chat.length) {
			const normalized: TriggerChatMessage["role"] =
				role === "char" || role === "assistant" ? "char" : role === "system" ? "system" : "user";
			this.chat[resolved] = { ...this.chat[resolved], role: normalized };
		}
	}

	addChat(role: string, data: string): void {
		const normalized: TriggerChatMessage["role"] =
			role === "char" || role === "assistant" ? "char" : role === "system" ? "system" : "user";
		this.chat.push({ role: normalized, data, time: Date.now() });
	}

	insertChat(index: number, role: string, data: string): void {
		const normalized: TriggerChatMessage["role"] =
			role === "char" || role === "assistant" ? "char" : role === "system" ? "system" : "user";
		const resolved = index < 0 ? Math.max(0, this.chat.length + index) : Math.min(this.chat.length, index);
		this.chat.splice(resolved, 0, { role: normalized, data, time: Date.now() });
	}

	removeChat(index: number): void {
		const resolved = this.resolveIndex(index);
		if (resolved >= 0 && resolved < this.chat.length) {
			this.chat.splice(resolved, 1);
		}
	}

	cutChat(start: number, end: number): void {
		const s = Math.max(0, start < 0 ? this.chat.length + start : start);
		const e = Math.min(this.chat.length, end < 0 ? this.chat.length + end : end);
		this.chat = this.chat.slice(s, e);
	}

	getChatLength(): number {
		return this.chat.length;
	}

	getFullChat(): TriggerChatMessage[] {
		return this.chat.map((m) => ({ ...m }));
	}

	setFullChat(chat: TriggerChatMessage[]): void {
		this.chat = chat.map((m) => ({ ...m }));
	}

	getName(): string {
		return this.name;
	}

	setName(name: string): void {
		this.name = name;
	}

	getDescription(): string {
		return this.description;
	}

	getPersonaName(): string {
		return this.personaName;
	}

	getPersonaDescription(): string {
		return this.personaDescription;
	}

	getLoreBooks(search?: string): TriggerLorebookEntry[] {
		if (!search) return this.lorebooks.map((e) => ({ ...e }));
		const q = search.toLowerCase();
		return this.lorebooks
			.filter(
				(e) =>
					e.comment.toLowerCase().includes(q) || e.key.toLowerCase().includes(q) || e.content.toLowerCase().includes(q),
			)
			.map((e) => ({ ...e }));
	}

	loadLoreBooks(_reserve?: number): Array<{ data: string; role: string }> {
		const historyText = this.chat.map((m) => m.data.toLowerCase()).join("\n");
		return this.lorebooks
			.filter((e) => {
				if (e.enabled === false) return false;
				if (e.alwaysActive) return true;
				const keys = e.key
					.split(",")
					.map((k) => k.trim().toLowerCase())
					.filter(Boolean);
				return keys.some((k) => historyText.includes(k));
			})
			.sort((a, b) => a.insertorder - b.insertorder)
			.map((e) => ({ data: e.content, role: "system" }));
	}

	upsertLocalLoreBook(
		name: string,
		content: string,
		options?: {
			alwaysActive?: boolean;
			insertOrder?: number;
			key?: string;
			secondKey?: string;
			regex?: boolean;
		},
	): void {
		const existing = this.lorebooks.find((e) => e.comment === name);
		if (existing) {
			existing.content = content;
			if (options?.alwaysActive !== undefined) existing.alwaysActive = options.alwaysActive;
			if (options?.insertOrder !== undefined) existing.insertorder = options.insertOrder;
			if (options?.key !== undefined) existing.key = options.key;
			if (options?.secondKey !== undefined) existing.secondkey = options.secondKey;
			if (options?.regex !== undefined) existing.useRegex = options.regex;
			return;
		}
		this.lorebooks.push({
			comment: name,
			content,
			key: options?.key ?? name,
			secondkey: options?.secondKey ?? "",
			insertorder: options?.insertOrder ?? 100,
			alwaysActive: options?.alwaysActive ?? false,
			selective: Boolean(options?.secondKey),
			useRegex: options?.regex ?? false,
			enabled: true,
		});
	}

	getCbsContext(): Partial<CbsContext> {
		return {
			variables: toCbsVariableRecord(this.chatVars),
			globalVariables: toCbsVariableRecord(this.globalVars),
		};
	}

	alertNormal(message: string): void {
		this.alerts.push({ type: "normal", message });
	}

	alertError(message: string): void {
		this.alerts.push({ type: "error", message });
	}

	alertInput(message: string): string | Promise<string> {
		this.alerts.push({ type: "input", message });
		return this.onAlertInput ? this.onAlertInput(message) : "";
	}

	stopChat(): void {
		this.stopped = true;
	}

	log(...args: unknown[]): void {
		this.logs.push(args);
	}

	runCommand(command: string): void {
		this.commands.push(command);
	}
}
