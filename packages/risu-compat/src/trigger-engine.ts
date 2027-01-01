import { createHash } from "node:crypto";
import type {
	TriggerChatIndexCondition,
	TriggerCondition,
	TriggerConditionOperator,
	TriggerEffect,
	TriggerExistsCondition,
	TriggerScript,
	TriggerScriptType,
	TriggerVarCondition,
} from "@pi-sillytavern/core";
import { evaluateCbs } from "./cbs.ts";
import { type LuaAlertRecord, type LuaEditType, RisuLuaEngine, type TriggerRuntimeHost } from "./lua-engine.ts";
import { createSafeRegExp, MAX_REGEX_INPUT_LENGTH, testSafeRegExpWithTimeout } from "./safe-regex.ts";

export type TriggerRunMode = "start" | "input" | "output" | "manual" | "display" | "request";

export interface TriggerPromptInjection {
	role: "system" | "user" | "assistant";
	content: string;
	/** Always routed to Tier 2 so Tier 0/1 prompt caches remain immutable. */
	tier: 2;
	source: string;
	requestedLocation?: string;
}

export interface TriggerRunOptions {
	/** Optional trigger comment/name filter for manual triggers. */
	triggerName?: string;
	/** Optional data payload passed to `onButtonClick(triggerId, data)` for manual triggers. */
	data?: string;
	/** Optional AbortSignal to cancel trigger execution promptly. */
	signal?: AbortSignal;
}

export interface TriggerRunResult {
	stopped: boolean;
	promptInjections: TriggerPromptInjection[];
	alerts: LuaAlertRecord[];
	logs: string[];
	commands: string[];
	warnings: string[];
}

export interface TriggerEngineOptions {
	/** Timeout in ms for each Lua invocation (default: 5000). */
	luaTimeoutMs?: number;
	/** Maximum nested `runtrigger` recursion depth (default: 8). */
	maxRecursionDepth?: number;
	/** Maximum iterations for Trigger V2 `v2Loop` / `v2LoopNTimes` to prevent infinite loops (default: 1000). */
	maxLoopIterations?: number;
	/** Maximum cumulative effect steps and loop iterations across a single `runTriggers` call (default: max(maxLoopIterations * 10, 10_000)). */
	maxTotalSteps?: number;
	/** Maximum chat messages added by `v2AddChat` / `impersonate` in a single `runTriggers` call (default: 200). */
	maxChatAdditions?: number;
}

interface TriggerExecutionBudget {
	totalSteps: number;
	maxTotalSteps: number;
	chatAdditions: number;
	maxChatAdditions: number;
	limitWarned: boolean;
	abortedWarned: boolean;
	chatAddWarned: boolean;
	signal?: AbortSignal;
}

const VALID_TRIGGER_TYPES = new Set<TriggerScriptType>([
	"start",
	"manual",
	"after",
	"output",
	"input",
	"display",
	"request",
]);

function asRecord(value: unknown): Record<string, unknown> | undefined {
	if (typeof value === "object" && value !== null && !Array.isArray(value)) {
		return value as Record<string, unknown>;
	}
	return undefined;
}

/**
 * Normalizes raw RisuAI `triggerscript` / `triggers` / `.risum` `trigger` arrays into typed `TriggerScript[]`.
 */
export function normalizeTriggerScripts(raw: unknown): TriggerScript[] {
	if (!Array.isArray(raw)) return [];
	const out: TriggerScript[] = [];

	for (const item of raw) {
		const rec = asRecord(item);
		if (!rec) continue;

		const rawType = typeof rec.type === "string" ? rec.type.toLowerCase() : "start";
		const type: TriggerScriptType = VALID_TRIGGER_TYPES.has(rawType as TriggerScriptType)
			? (rawType as TriggerScriptType)
			: "start";

		const comment = typeof rec.comment === "string" ? rec.comment : "";
		const conditions: TriggerCondition[] = Array.isArray(rec.conditions)
			? rec.conditions.filter((c): c is TriggerCondition => typeof c === "object" && c !== null)
			: [];
		const effect: TriggerEffect[] = Array.isArray(rec.effect)
			? rec.effect.filter((e): e is TriggerEffect => typeof e === "object" && e !== null)
			: [];

		out.push({
			comment,
			type,
			conditions,
			effect,
			...(typeof rec.lowLevelAccess === "boolean" ? { lowLevelAccess: rec.lowLevelAccess } : {}),
		});
	}

	return out;
}

function isTruthyValue(value: string): boolean {
	const trimmed = value.trim().toLowerCase();
	return trimmed !== "" && trimmed !== "0" && trimmed !== "false" && trimmed !== "null" && trimmed !== "undefined";
}

function toFiniteNumber(value: string): number {
	const n = Number(value.trim());
	return Number.isFinite(n) ? n : 0;
}

function compareValues(left: string, right: string, operator: TriggerConditionOperator): boolean {
	switch (operator) {
		case "=":
			return left.trim() === right.trim();
		case "!=":
			return left.trim() !== right.trim();
		case ">":
			return toFiniteNumber(left) > toFiniteNumber(right);
		case "<":
			return toFiniteNumber(left) < toFiniteNumber(right);
		case ">=":
			return toFiniteNumber(left) >= toFiniteNumber(right);
		case "<=":
			return toFiniteNumber(left) <= toFiniteNumber(right);
		case "null": {
			const trimmed = left.trim().toLowerCase();
			return trimmed === "" || trimmed === "null" || trimmed === "undefined";
		}
		case "truthy":
			return isTruthyValue(left);
		default:
			return false;
	}
}

function evalTextWithCbs(text: string, host: TriggerRuntimeHost): string {
	if (!text.includes("{{")) return text;
	const extra = host.getCbsContext?.() ?? {};
	const res = evaluateCbs(text, {
		char: host.getName(),
		user: host.getPersonaName(),
		persona: host.getPersonaDescription(),
		description: host.getDescription(),
		...extra,
	});
	for (const [k, v] of Object.entries(res.variables)) {
		if (host.getChatVar(k) !== v) {
			host.setChatVar(k, v);
		}
	}
	return res.text;
}

function extractLuaCodeFromEffect(effect: TriggerEffect): string | null {
	if (effect.type === "triggerlua" || effect.type === "triggercode") {
		const code = (effect as { code?: unknown }).code;
		return typeof code === "string" && code.trim().length > 0 ? code : null;
	}
	if (effect.type === "v2Header") {
		const code = (effect as { code?: unknown }).code;
		return typeof code === "string" && code.trim().length > 0 ? code : null;
	}
	return null;
}

function scriptHasLuaEffect(script: TriggerScript): boolean {
	return script.effect.some((e) => extractLuaCodeFromEffect(e) !== null);
}

function modeMatchesV1Type(mode: TriggerRunMode, scriptType: TriggerScriptType): boolean {
	if (mode === "output" && scriptType === "after") return true;
	return scriptType === mode;
}

function modeToLuaLifecycle(mode: TriggerRunMode): "onStart" | "onInput" | "onOutput" | "onButtonClick" | null {
	switch (mode) {
		case "start":
			return "onStart";
		case "input":
			return "onInput";
		case "output":
			return "onOutput";
		case "manual":
			return "onButtonClick";
		default:
			return null;
	}
}

function hashScriptKey(index: number, code: string): string {
	const digest = createHash("sha256").update(code).digest("hex").slice(0, 16);
	return `${index}:${digest}`;
}

/**
 * Executes RisuAI Trigger V1 (structured conditions & effects) and Trigger V2 / Lua (`wasmoon`) scripts.
 * Enforces cache-first guarantees: all prompt injections are routed to Tier 2.
 */
export class TriggerEngine {
	private readonly luaTimeoutMs: number;
	private readonly maxRecursionDepth: number;
	private readonly maxLoopIterations: number;
	private readonly maxTotalSteps: number;
	private readonly maxChatAdditions: number;
	private readonly luaEngines = new Map<string, RisuLuaEngine>();
	private readonly loadingLuaEngines = new Map<string, Promise<RisuLuaEngine>>();
	private readonly inFlightLuaEngines = new Set<RisuLuaEngine>();
	private disposed = false;

	constructor(options: TriggerEngineOptions = {}) {
		this.luaTimeoutMs = options.luaTimeoutMs ?? 5000;
		this.maxRecursionDepth = options.maxRecursionDepth ?? 8;
		this.maxLoopIterations = options.maxLoopIterations ?? 1000;
		this.maxTotalSteps = options.maxTotalSteps ?? Math.max(this.maxLoopIterations * 10, 10_000);
		this.maxChatAdditions = options.maxChatAdditions ?? 200;
	}

	get isDisposed(): boolean {
		return this.disposed;
	}

	/**
	 * Ensures all Lua trigger scripts in `scripts` are loaded into their sandboxed VMs
	 * (registering any `listenEdit` callbacks) without invoking lifecycle entrypoints.
	 */
	async ensureLuaScriptsLoaded(scripts: readonly TriggerScript[], host: TriggerRuntimeHost): Promise<void> {
		for (let i = 0; i < scripts.length; i++) {
			const script = scripts[i];
			for (let j = 0; j < script.effect.length; j++) {
				const code = extractLuaCodeFromEffect(script.effect[j]);
				if (!code) continue;
				const key = hashScriptKey(i * 1000 + j, code);
				await this.getOrLoadLuaEngine(key, code, script.comment || `trigger-${i}`, host);
			}
		}
	}

	/**
	 * Runs all matching Trigger V1 and Trigger V2/Lua scripts for the given lifecycle mode.
	 */
	async runTriggers(
		mode: TriggerRunMode,
		scripts: readonly TriggerScript[],
		host: TriggerRuntimeHost,
		options: TriggerRunOptions = {},
	): Promise<TriggerRunResult> {
		const result: TriggerRunResult = {
			stopped: false,
			promptInjections: [],
			alerts: [],
			logs: [],
			commands: [],
			warnings: [],
		};

		if (scripts.length === 0) {
			return result;
		}

		const budget: TriggerExecutionBudget = {
			totalSteps: 0,
			maxTotalSteps: this.maxTotalSteps,
			chatAdditions: 0,
			maxChatAdditions: this.maxChatAdditions,
			limitWarned: false,
			abortedWarned: false,
			chatAddWarned: false,
			signal: options.signal,
		};

		if (budget.signal?.aborted) {
			result.stopped = true;
			budget.abortedWarned = true;
			result.warnings.push("Trigger execution aborted via AbortSignal.");
			return result;
		}

		for (let i = 0; i < scripts.length; i++) {
			if (result.stopped) break;
			if (budget.signal?.aborted) {
				result.stopped = true;
				if (!budget.abortedWarned) {
					budget.abortedWarned = true;
					result.warnings.push("Trigger execution aborted via AbortSignal.");
				}
				break;
			}
			const script = scripts[i];
			const hasLua = scriptHasLuaEffect(script);

			if (mode === "manual" && options.triggerName) {
				const nameMatches = script.comment.trim() === options.triggerName.trim();
				if (!nameMatches && !hasLua) continue;
			} else if (!hasLua && !modeMatchesV1Type(mode, script.type)) {
				continue;
			}

			if (!this.evaluateConditions(script.conditions, host)) {
				continue;
			}

			await this.executeEffects(script, i, mode, scripts, host, options, result, 0, budget);
		}

		return result;
	}

	/**
	 * Runs all Lua `listenEdit(editType, callback)` hooks registered by `scripts`.
	 * For `"editDisplay"`, callers should pass a read-only or cloned host to prevent history mutation.
	 */
	async runEditHooks(
		editType: LuaEditType,
		text: string,
		scripts: readonly TriggerScript[],
		host: TriggerRuntimeHost,
	): Promise<{ text: string; warnings: string[] }> {
		const warnings: string[] = [];
		let current = text;

		for (let i = 0; i < scripts.length; i++) {
			const script = scripts[i];
			for (let j = 0; j < script.effect.length; j++) {
				const code = extractLuaCodeFromEffect(script.effect[j]);
				if (!code) continue;
				const key = hashScriptKey(i * 1000 + j, code);
				const luaEngine = await this.getOrLoadLuaEngine(key, code, script.comment || `trigger-${i}`, host);
				const next = await luaEngine.runEditHooks<string>(editType, current, host);
				if (typeof next === "string") {
					current = next;
				}
			}
		}

		return { text: current, warnings };
	}

	/**
	 * Disposes all cached and in-flight `RisuLuaEngine` WASM instances cleanly.
	 */
	dispose(): void {
		this.disposed = true;
		for (const engine of this.luaEngines.values()) {
			engine.dispose();
		}
		for (const engine of this.inFlightLuaEngines) {
			engine.dispose();
		}
		this.luaEngines.clear();
		this.inFlightLuaEngines.clear();
		this.loadingLuaEngines.clear();
	}

	private async getOrLoadLuaEngine(
		key: string,
		code: string,
		triggerId: string,
		host: TriggerRuntimeHost,
	): Promise<RisuLuaEngine> {
		if (this.disposed) {
			throw new Error("TriggerEngine has been disposed");
		}
		const existing = this.luaEngines.get(key);
		if (existing && !existing.isDisposed) {
			return existing;
		}
		const pending = this.loadingLuaEngines.get(key);
		if (pending) {
			return pending;
		}
		let loadPromise: Promise<RisuLuaEngine> | undefined;
		loadPromise = (async () => {
			const engine = new RisuLuaEngine({
				timeoutMs: this.luaTimeoutMs,
				triggerId,
			});
			this.inFlightLuaEngines.add(engine);
			try {
				await engine.loadScript(code, host);
				if (this.disposed) {
					engine.dispose();
					throw new Error("TriggerEngine has been disposed");
				}
				this.luaEngines.set(key, engine);
				return engine;
			} catch (err) {
				engine.dispose();
				throw err;
			} finally {
				this.inFlightLuaEngines.delete(engine);
				if (loadPromise && this.loadingLuaEngines.get(key) === loadPromise) {
					this.loadingLuaEngines.delete(key);
				}
			}
		})();
		this.loadingLuaEngines.set(key, loadPromise);
		return loadPromise;
	}

	private evaluateConditions(conditions: readonly TriggerCondition[], host: TriggerRuntimeHost): boolean {
		for (const cond of conditions) {
			if (cond.type === "var" || cond.type === "value") {
				const vc = cond as TriggerVarCondition;
				const currentVal = host.getChatVar(vc.var);
				const expectedVal = evalTextWithCbs(vc.value ?? "", host);
				if (!compareValues(currentVal, expectedVal, vc.operator ?? "=")) {
					return false;
				}
			} else if (cond.type === "chatindex") {
				const cc = cond as TriggerChatIndexCondition;
				const chatLen = String(host.getChatLength());
				const expectedVal = evalTextWithCbs(cc.value ?? "0", host);
				if (!compareValues(chatLen, expectedVal, cc.operator ?? "=")) {
					return false;
				}
			} else if (cond.type === "exists") {
				const ec = cond as TriggerExistsCondition;
				const messages = host.getFullChat();
				const depth = typeof ec.depth === "number" && ec.depth > 0 ? ec.depth : messages.length;
				const windowMsgs = messages.slice(-depth);
				const target = evalTextWithCbs(ec.value ?? "", host);
				const mode = ec.type2 ?? "loose";

				let matched = false;
				for (const msg of windowMsgs) {
					if (mode === "strict") {
						if (msg.data.includes(target)) {
							matched = true;
							break;
						}
					} else if (mode === "regex") {
						if (msg.data.length <= MAX_REGEX_INPUT_LENGTH) {
							try {
								const rx = createSafeRegExp(target, "i");
								if (testSafeRegExpWithTimeout(rx, msg.data)) {
									matched = true;
									break;
								}
							} catch {
								// Invalid, unsafe, or timed-out regex evaluates to false
							}
						}
					} else {
						// loose: case-insensitive substring
						if (msg.data.toLowerCase().includes(target.toLowerCase())) {
							matched = true;
							break;
						}
					}
				}
				if (!matched) return false;
			}
		}
		return true;
	}

	private resolveV2Value(rawVal: unknown, valueType: unknown, host: TriggerRuntimeHost): string {
		const str = typeof rawVal === "string" ? rawVal : rawVal === undefined || rawVal === null ? "" : String(rawVal);
		if (valueType === "var") {
			return host.getChatVar(str);
		}
		return evalTextWithCbs(str, host);
	}

	private evalV2Condition(eff: Record<string, unknown>, host: TriggerRuntimeHost): boolean {
		const isAdvanced = eff.type === "v2IfAdvanced";
		const sourceType = eff.sourceType ?? (isAdvanced ? "var" : "var");
		const targetType = eff.targetType ?? eff.valueType ?? "value";
		const left = this.resolveV2Value(eff.source ?? eff.var ?? "", sourceType, host);
		const right = this.resolveV2Value(eff.target ?? eff.value ?? "", targetType, host);
		const op =
			typeof eff.condition === "string" ? eff.condition : typeof eff.operator === "string" ? eff.operator : "=";

		switch (op) {
			case "=":
			case "==":
			case "equal":
				return left.trim() === right.trim();
			case "!=":
			case "not_equal":
				return left.trim() !== right.trim();
			case ">":
			case "greater":
				return toFiniteNumber(left) > toFiniteNumber(right);
			case "<":
			case "less":
				return toFiniteNumber(left) < toFiniteNumber(right);
			case ">=":
			case "greater_equal":
				return toFiniteNumber(left) >= toFiniteNumber(right);
			case "<=":
			case "less_equal":
				return toFiniteNumber(left) <= toFiniteNumber(right);
			case "similar":
			case "in":
				return left.toLowerCase().includes(right.toLowerCase());
			case "not_in":
				return !left.toLowerCase().includes(right.toLowerCase());
			case "null": {
				const trimmed = left.trim().toLowerCase();
				return trimmed === "" || trimmed === "null" || trimmed === "undefined";
			}
			case "truthy":
				return isTruthyValue(left);
			default:
				return compareValues(left, right, op as TriggerConditionOperator);
		}
	}

	private getEffectIndent(eff: TriggerEffect): number {
		const indent = (eff as { indent?: unknown }).indent;
		return typeof indent === "number" && Number.isFinite(indent) ? indent : 0;
	}

	/**
	 * Finds the exclusive end index of an indented V2 block starting at `blockStart`
	 * (all consecutive effects with `indent > parentIndent`, stopping at `v2EndIndent` at `indent <= parentIndent`).
	 */
	private findV2BlockEnd(effects: readonly TriggerEffect[], blockStart: number, parentIndent: number): number {
		let k = blockStart;
		while (k < effects.length) {
			const e = effects[k];
			const ind = this.getEffectIndent(e);
			if (e.type === "v2EndIndent" && ind <= parentIndent) {
				return k;
			}
			if (ind <= parentIndent) {
				return k;
			}
			k++;
		}
		return k;
	}

	private consumeStep(budget: TriggerExecutionBudget, result: TriggerRunResult, scriptLabel: string): boolean {
		if (budget.signal?.aborted) {
			result.stopped = true;
			if (!budget.abortedWarned) {
				budget.abortedWarned = true;
				result.warnings.push(`Trigger "${scriptLabel}" aborted via AbortSignal.`);
			}
			return false;
		}
		if (budget.totalSteps >= budget.maxTotalSteps) {
			result.stopped = true;
			if (!budget.limitWarned) {
				budget.limitWarned = true;
				result.warnings.push(
					`Trigger "${scriptLabel}" exceeded cumulative execution step cap (${budget.maxTotalSteps}).`,
				);
			}
			return false;
		}
		budget.totalSteps++;
		return true;
	}

	private consumeChatAddition(budget: TriggerExecutionBudget, result: TriggerRunResult, scriptLabel: string): boolean {
		if (budget.chatAdditions >= budget.maxChatAdditions) {
			result.stopped = true;
			if (!budget.chatAddWarned) {
				budget.chatAddWarned = true;
				result.warnings.push(
					`Trigger "${scriptLabel}" exceeded chat message addition cap (${budget.maxChatAdditions}).`,
				);
			}
			return false;
		}
		budget.chatAdditions++;
		return true;
	}

	private async executeEffectList(
		effects: readonly TriggerEffect[],
		script: TriggerScript,
		scriptIndex: number,
		mode: TriggerRunMode,
		allScripts: readonly TriggerScript[],
		host: TriggerRuntimeHost,
		options: TriggerRunOptions,
		result: TriggerRunResult,
		depth: number,
		budget: TriggerExecutionBudget,
	): Promise<{ brokeLoop: boolean }> {
		let lastIfPassed: boolean | undefined;
		const scriptLabel = script.comment || `#${scriptIndex}`;

		for (let j = 0; j < effects.length; j++) {
			if (result.stopped) break;
			if (!this.consumeStep(budget, result, scriptLabel)) break;
			const eff = effects[j];
			const effRec = eff as Record<string, unknown>;

			// Lua / V2 code effects
			const luaCode = extractLuaCodeFromEffect(eff);
			if (luaCode !== null) {
				const key = hashScriptKey(scriptIndex * 1000 + j, luaCode);
				const luaEngine = await this.getOrLoadLuaEngine(key, luaCode, script.comment || `trigger-${scriptIndex}`, host);

				const lifecycle = modeToLuaLifecycle(mode);
				const runOutcome =
					lifecycle === "onButtonClick"
						? await luaEngine.runLifecycleWithState(lifecycle, host, options.data ?? options.triggerName ?? "")
						: await luaEngine.runLifecycleWithState(lifecycle ?? undefined, host);

				result.logs.push(...runOutcome.logs);
				result.alerts.push(...runOutcome.alerts);
				if (runOutcome.stopped) {
					result.stopped = true;
				}
				continue;
			}

			switch (eff.type) {
				case "v2Header":
				case "v2EndIndent":
					// Visual V2 header (without Lua code) or block end marker
					break;

				case "v2BreakLoop":
					return { brokeLoop: true };

				case "v2SetVar": {
					const varName =
						typeof effRec.destination === "string"
							? effRec.destination
							: typeof effRec.var === "string"
								? effRec.var
								: typeof effRec.varName === "string"
									? effRec.varName
									: "";
					if (!varName) break;
					const rawVal = this.resolveV2Value(effRec.value ?? "", effRec.valueType ?? "value", host);
					const op = typeof effRec.operator === "string" ? effRec.operator : "=";
					if (op === "=") {
						host.setChatVar(varName, rawVal);
					} else {
						const cur = toFiniteNumber(host.getChatVar(varName));
						const rhs = toFiniteNumber(rawVal);
						let next = cur;
						if (op === "+=") next = cur + rhs;
						else if (op === "-=") next = cur - rhs;
						else if (op === "*=") next = cur * rhs;
						else if (op === "/=") next = rhs !== 0 ? cur / rhs : cur;
						else if (op === "%=") next = rhs !== 0 ? cur % rhs : cur;
						host.setChatVar(varName, String(next));
					}
					break;
				}

				case "v2If":
				case "v2IfAdvanced": {
					const passed = this.evalV2Condition(effRec, host);
					lastIfPassed = passed;

					// Support nested `effects` array directly on the node
					if (Array.isArray(effRec.effects)) {
						if (passed) {
							const sub = await this.executeEffectList(
								effRec.effects as TriggerEffect[],
								script,
								scriptIndex,
								mode,
								allScripts,
								host,
								options,
								result,
								depth,
								budget,
							);
							if (sub.brokeLoop) return sub;
						} else if (Array.isArray(effRec.elseEffects)) {
							const sub = await this.executeEffectList(
								effRec.elseEffects as TriggerEffect[],
								script,
								scriptIndex,
								mode,
								allScripts,
								host,
								options,
								result,
								depth,
								budget,
							);
							if (sub.brokeLoop) return sub;
						}
						break;
					}

					// Support explicit indexed jump (`targetIndex` / `jumpIndex`) when condition is false
					const jumpTarget =
						typeof effRec.jumpIndex === "number"
							? effRec.jumpIndex
							: typeof effRec.targetIndex === "number"
								? effRec.targetIndex
								: undefined;
					if (!passed && jumpTarget !== undefined && jumpTarget > j) {
						j = jumpTarget - 1;
						break;
					}

					// Standard RisuAI V2 indent-based block execution
					const parentIndent = this.getEffectIndent(eff);
					const blockEnd = this.findV2BlockEnd(effects, j + 1, parentIndent);
					if (!passed) {
						j = blockEnd - 1;
					}
					break;
				}

				case "v2Else": {
					const parentIndent = this.getEffectIndent(eff);
					const blockEnd = this.findV2BlockEnd(effects, j + 1, parentIndent);
					if (lastIfPassed === true) {
						j = blockEnd - 1;
					}
					lastIfPassed = undefined;
					break;
				}

				case "v2Loop":
				case "v2LoopNTimes": {
					const isNTimes = eff.type === "v2LoopNTimes" || effRec.value !== undefined || effRec.count !== undefined;
					const requestedCount = isNTimes
						? Math.max(
								0,
								Math.trunc(
									toFiniteNumber(
										this.resolveV2Value(effRec.value ?? effRec.count ?? "0", effRec.valueType ?? "value", host),
									),
								),
							)
						: this.maxLoopIterations;

					let bodyEffects: TriggerEffect[];
					let nextJ = j;
					if (Array.isArray(effRec.effects)) {
						bodyEffects = effRec.effects as TriggerEffect[];
					} else {
						const parentIndent = this.getEffectIndent(eff);
						const blockEnd = this.findV2BlockEnd(effects, j + 1, parentIndent);
						bodyEffects = effects.slice(j + 1, blockEnd) as TriggerEffect[];
						nextJ = blockEnd - 1;
					}

					const cap = Math.min(requestedCount, this.maxLoopIterations);
					let iter = 0;
					for (; iter < cap; iter++) {
						if (result.stopped) break;
						if (!this.consumeStep(budget, result, scriptLabel)) break;
						// If conditional v2Loop (has source/condition), re-evaluate condition each iteration
						if (!isNTimes && (effRec.condition !== undefined || effRec.source !== undefined)) {
							if (!this.evalV2Condition(effRec, host)) break;
						}
						const sub = await this.executeEffectList(
							bodyEffects,
							script,
							scriptIndex,
							mode,
							allScripts,
							host,
							options,
							result,
							depth,
							budget,
						);
						if (sub.brokeLoop) break;
					}
					if (
						!result.stopped &&
						((isNTimes && requestedCount > this.maxLoopIterations) || (!isNTimes && iter >= this.maxLoopIterations))
					) {
						result.warnings.push(
							`Trigger "${scriptLabel}" v2Loop hit safety iteration cap (${this.maxLoopIterations}).`,
						);
					}
					j = nextJ;
					break;
				}

				case "v2ModifyChat": {
					const idxStr = this.resolveV2Value(effRec.index ?? "-1", effRec.indexType ?? "value", host);
					const content = this.resolveV2Value(effRec.value ?? "", effRec.valueType ?? "value", host);
					host.setChat(Math.trunc(toFiniteNumber(idxStr)), content);
					break;
				}

				case "v2AddChat": {
					if (!this.consumeChatAddition(budget, result, scriptLabel)) break;
					const role = typeof effRec.role === "string" ? effRec.role : "char";
					const content = this.resolveV2Value(effRec.value ?? "", effRec.valueType ?? "value", host);
					host.addChat(role, content);
					break;
				}

				case "v2DeleteChat": {
					const idxStr = this.resolveV2Value(effRec.index ?? "-1", effRec.indexType ?? "value", host);
					host.removeChat(Math.trunc(toFiniteNumber(idxStr)));
					break;
				}

				case "v2StopPromptSending": {
					result.stopped = true;
					host.stopChat?.();
					break;
				}

				case "v2RunTrigger": {
					if (depth >= this.maxRecursionDepth) {
						result.warnings.push(`Trigger recursion depth limit (${this.maxRecursionDepth}) reached.`);
						break;
					}
					const targetName = this.resolveV2Value(
						effRec.target ?? effRec.value ?? "",
						effRec.targetType ?? "value",
						host,
					).trim();
					if (!targetName) break;
					const targetIdx = allScripts.findIndex((s) => s.comment.trim() === targetName);
					if (targetIdx !== -1) {
						const targetScript = allScripts[targetIdx];
						if (this.evaluateConditions(targetScript.conditions, host)) {
							await this.executeEffects(
								targetScript,
								targetIdx,
								mode,
								allScripts,
								host,
								options,
								result,
								depth + 1,
								budget,
							);
						}
					}
					break;
				}

				case "v2ConsoleLog": {
					const msg = this.resolveV2Value(
						effRec.source ?? effRec.value ?? "",
						effRec.sourceType ?? effRec.valueType ?? "value",
						host,
					);
					result.logs.push(msg);
					host.log?.(msg);
					break;
				}

				case "setvar": {
					const varName = typeof eff.var === "string" ? eff.var : "";
					if (!varName) break;
					const rawVal = evalTextWithCbs(typeof eff.value === "string" ? eff.value : "", host);
					const op = eff.operator ?? "=";
					if (op === "=") {
						host.setChatVar(varName, rawVal);
					} else {
						const cur = toFiniteNumber(host.getChatVar(varName));
						const rhs = toFiniteNumber(rawVal);
						let next = cur;
						if (op === "+=") next = cur + rhs;
						else if (op === "-=") next = cur - rhs;
						else if (op === "*=") next = cur * rhs;
						else if (op === "/=") next = rhs !== 0 ? cur / rhs : cur;
						host.setChatVar(varName, String(next));
					}
					break;
				}

				case "systemprompt": {
					const content = evalTextWithCbs(typeof eff.value === "string" ? eff.value : "", host);
					if (!content.trim()) break;
					const location = typeof eff.location === "string" ? eff.location : "promptend";
					if (location === "start") {
						result.warnings.push(
							`Trigger "${script.comment || `#${scriptIndex}`}" requested systemprompt at "start"; routed to Tier 2 to preserve Tier 0 prompt cache.`,
						);
					}
					result.promptInjections.push({
						role: "system",
						content,
						tier: 2,
						source: `risu-trigger.${script.comment || scriptIndex}`,
						requestedLocation: location,
					});
					break;
				}

				case "impersonate": {
					if (!this.consumeChatAddition(budget, result, scriptLabel)) break;
					const role = typeof eff.role === "string" ? eff.role : "char";
					const content = evalTextWithCbs(typeof eff.value === "string" ? eff.value : "", host);
					host.addChat(role, content);
					break;
				}

				case "command": {
					const cmd = evalTextWithCbs(typeof eff.value === "string" ? eff.value : "", host);
					if (cmd.trim()) {
						result.commands.push(cmd);
						await host.runCommand?.(cmd);
					}
					break;
				}

				case "stop": {
					result.stopped = true;
					host.stopChat?.();
					break;
				}

				case "runtrigger": {
					if (depth >= this.maxRecursionDepth) {
						result.warnings.push(`Trigger recursion depth limit (${this.maxRecursionDepth}) reached.`);
						break;
					}
					const targetName = evalTextWithCbs(typeof eff.value === "string" ? eff.value : "", host).trim();
					if (!targetName) break;
					const targetIdx = allScripts.findIndex((s) => s.comment.trim() === targetName);
					if (targetIdx !== -1) {
						const targetScript = allScripts[targetIdx];
						if (this.evaluateConditions(targetScript.conditions, host)) {
							await this.executeEffects(
								targetScript,
								targetIdx,
								mode,
								allScripts,
								host,
								options,
								result,
								depth + 1,
								budget,
							);
						}
					}
					break;
				}

				case "cutchat": {
					const startStr = evalTextWithCbs(typeof eff.start === "string" ? eff.start : "0", host);
					const endStr = evalTextWithCbs(typeof eff.end === "string" ? eff.end : String(host.getChatLength()), host);
					host.cutChat(Math.trunc(toFiniteNumber(startStr)), Math.trunc(toFiniteNumber(endStr)));
					break;
				}

				case "modifychat": {
					const idxStr = evalTextWithCbs(typeof eff.index === "string" ? eff.index : "-1", host);
					const content = evalTextWithCbs(typeof eff.value === "string" ? eff.value : "", host);
					host.setChat(Math.trunc(toFiniteNumber(idxStr)), content);
					break;
				}

				case "showalert": {
					const alertType =
						eff.alertType === "error" || eff.alertType === "input" || eff.alertType === "select"
							? eff.alertType
							: "normal";
					const message = evalTextWithCbs(typeof eff.value === "string" ? eff.value : "", host);
					result.alerts.push({ type: alertType, message });
					if (alertType === "error") {
						host.alertError?.(message);
					} else if (alertType === "input") {
						const ans = (await host.alertInput?.(message)) ?? "";
						const inputVar = typeof eff.inputVar === "string" ? eff.inputVar : "";
						if (inputVar) {
							host.setChatVar(inputVar, ans);
						}
					} else {
						host.alertNormal?.(message);
					}
					break;
				}

				default:
					break;
			}
		}

		return { brokeLoop: false };
	}

	private async executeEffects(
		script: TriggerScript,
		scriptIndex: number,
		mode: TriggerRunMode,
		allScripts: readonly TriggerScript[],
		host: TriggerRuntimeHost,
		options: TriggerRunOptions,
		result: TriggerRunResult,
		depth: number,
		budget: TriggerExecutionBudget,
	): Promise<void> {
		await this.executeEffectList(
			script.effect,
			script,
			scriptIndex,
			mode,
			allScripts,
			host,
			options,
			result,
			depth,
			budget,
		);
	}
}
