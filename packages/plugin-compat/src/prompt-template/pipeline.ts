import {
	assertValidVariableScope,
	type CharacterCard,
	type ChatMessage,
	createScopedVariables,
	type EventBus,
	type Lorebook,
	type LorebookEntry,
	type Preset,
	type PromptBlock,
	type ScopedVariables,
	type VariableMap,
	type VariableScope,
} from "@pi-sillytavern/core";
import {
	type CompiledPrompt,
	canonicalizeMessages,
	type DynamicInjection,
	estimateMessagesTokens,
	type PromptCompileInput,
	PromptCompiler,
	type PromptTier,
	resolvePresetBlockDepth,
	sha256Hex,
} from "@pi-sillytavern/prompt-engine";
import { parse as parseYaml } from "yaml";
import {
	applyInjectDirectives,
	type InjectDirective,
	type ParsedDecorators,
	parseDecorators,
	parseInjectDirectives,
} from "./decorators.ts";
import {
	containsEjsTags,
	createPreparedEjsSandbox,
	type EjsEvalContext,
	type PreparedEjsSandbox,
	type TemplatePromptInjection,
} from "./ejs-engine.ts";
import { isPlainObject, cloneDeep as sandboxCloneDeep } from "./lodash-lite.ts";
import { buildLorebookActivationPlan } from "./lorebook-gating.ts";
import { expandVariableMacros } from "./variable-macros.ts";

/**
 * Host-side deep clone for trusted host-owned variable bags. Uses native `structuredClone`
 * to avoid hitting the 10k-node untrusted EJS sandbox cap, falling back to `sandboxCloneDeep`
 * if non-cloneable values exist.
 */
function hostCloneDeep<T>(value: T): T {
	try {
		return structuredClone(value);
	} catch {
		return sandboxCloneDeep(value);
	}
}

export type SpecialEntryKind =
	| { kind: "initial_variables" }
	| { kind: "generate_before" }
	| { kind: "generate_after" }
	| { kind: "generate_index"; index: number }
	| { kind: "generate_regex" }
	| { kind: "render_before" }
	| { kind: "render_after" }
	| { kind: "normal" };

const INITIAL_VARS_RE = /^\[InitialVariables\]$/i;
const GENERATE_BEFORE_RE = /^\[GENERATE:BEFORE\]$/i;
const GENERATE_AFTER_RE = /^\[GENERATE:AFTER\]$/i;
const GENERATE_REGEX_RE = /^\[GENERATE:REGEX\]$/i;
const GENERATE_INDEX_RE = /^\[GENERATE:(-?\d+)\]$/i;
const RENDER_BEFORE_RE = /^\[RENDER:BEFORE\]$/i;
const RENDER_AFTER_RE = /^\[RENDER:AFTER\]$/i;

/**
 * Classifies special ST-Prompt-Template entry titles (`[InitialVariables]`, `[GENERATE:*]`, `[RENDER:*]`).
 */
export function classifySpecialEntryTitle(title: string): SpecialEntryKind {
	const trimmed = title.trim();
	if (INITIAL_VARS_RE.test(trimmed)) return { kind: "initial_variables" };
	if (GENERATE_BEFORE_RE.test(trimmed)) return { kind: "generate_before" };
	if (GENERATE_AFTER_RE.test(trimmed)) return { kind: "generate_after" };
	if (GENERATE_REGEX_RE.test(trimmed)) return { kind: "generate_regex" };
	const idxMatch = GENERATE_INDEX_RE.exec(trimmed);
	if (idxMatch) return { kind: "generate_index", index: Number.parseInt(idxMatch[1], 10) };
	if (RENDER_BEFORE_RE.test(trimmed)) return { kind: "render_before" };
	if (RENDER_AFTER_RE.test(trimmed)) return { kind: "render_after" };
	return { kind: "normal" };
}

function stripInitialVarsCodeFence(trimmed: string): string {
	if (!trimmed.startsWith("```") || !trimmed.endsWith("```") || trimmed.length < 7) {
		return trimmed;
	}
	const firstNewline = trimmed.indexOf("\n");
	if (firstNewline === -1) {
		return trimmed;
	}
	const headerEnd = firstNewline > 3 && trimmed[firstNewline - 1] === "\r" ? firstNewline - 1 : firstNewline;
	const header = trimmed.slice(3, headerEnd).trim().toLowerCase();
	if (header !== "" && header !== "json" && header !== "yaml" && header !== "yml") {
		return trimmed;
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
 * Parses `[InitialVariables]` content in either JSON or YAML format.
 */
export function parseInitialVariablesContent(content: string): VariableMap {
	const cleaned = parseDecorators(content).cleanContent.trim();
	if (!cleaned) return {};

	// Strip optional fenced ```json or ```yaml code blocks in linear time
	const body = stripInitialVarsCodeFence(cleaned);
	if (!body) return {};

	let parsed: unknown;
	if (body.startsWith("{")) {
		try {
			parsed = JSON.parse(body);
		} catch {
			parsed = parseYaml(body);
		}
	} else {
		parsed = parseYaml(body);
	}

	if (!isPlainObject(parsed)) {
		throw new Error("[InitialVariables] content must parse to a key-value object");
	}
	return parsed;
}

const MAX_INITIAL_VAR_MERGE_DEPTH = 64;
const MAX_INITIAL_VAR_MERGE_NODES = 50_000;

function mergeMissingDeep(
	target: VariableMap,
	source: VariableMap,
	overwrite: boolean,
	depth = 0,
	active: WeakSet<object> = new WeakSet<object>(),
	budget: { nodes: number } = { nodes: 0 },
): boolean {
	if (depth >= MAX_INITIAL_VAR_MERGE_DEPTH || budget.nodes >= MAX_INITIAL_VAR_MERGE_NODES) {
		return false;
	}
	if (active.has(source) || active.has(target)) {
		return false;
	}
	active.add(source);
	active.add(target);
	let changed = false;
	try {
		for (const [key, value] of Object.entries(source)) {
			if (budget.nodes >= MAX_INITIAL_VAR_MERGE_NODES) break;
			budget.nodes++;
			if (key === "__proto__" || key === "constructor" || key === "prototype") continue;
			const existing = Object.hasOwn(target, key) ? target[key] : undefined;
			if (existing === undefined || overwrite) {
				target[key] = hostCloneDeep(value);
				changed = true;
			} else if (isPlainObject(existing) && isPlainObject(value)) {
				if (mergeMissingDeep(existing, value, overwrite, depth + 1, active, budget)) {
					changed = true;
				}
			}
		}
	} finally {
		active.delete(source);
		active.delete(target);
	}
	return changed;
}

export interface SeedInitialVariablesOptions {
	scope?: VariableScope;
	overwrite?: boolean;
}

/**
 * Scans lorebooks and prompt blocks for `[InitialVariables]` entries and seeds missing keys
 * into the target variable scope (default: `"chat"`).
 */
export function seedInitialVariables(
	sources: { lorebooks?: Lorebook[]; promptBlocks?: PromptBlock[] },
	variables: ScopedVariables,
	options: SeedInitialVariablesOptions = {},
): { seededKeys: string[]; changed: boolean } {
	const scope = assertValidVariableScope(options.scope ?? "chat");
	const overwrite = options.overwrite ?? false;
	const targetBag = variables[scope];
	const seededKeys: string[] = [];
	let changed = false;

	const applyRaw = (rawContent: string) => {
		const parsed = parseInitialVariablesContent(rawContent);
		for (const key of Object.keys(parsed)) {
			if (!Object.hasOwn(targetBag, key) || overwrite) {
				seededKeys.push(key);
			}
		}
		if (mergeMissingDeep(targetBag, parsed, overwrite)) {
			changed = true;
		}
	};

	if (sources.lorebooks) {
		for (const book of sources.lorebooks) {
			if (book.enabled === false) continue;
			for (const entry of book.entries) {
				if (!entry.enabled) continue;
				if (classifySpecialEntryTitle(entry.comment).kind === "initial_variables") {
					applyRaw(entry.content);
				}
			}
		}
	}

	if (sources.promptBlocks) {
		for (const block of sources.promptBlocks) {
			if (!block.enabled) continue;
			if (classifySpecialEntryTitle(block.name).kind === "initial_variables") {
				applyRaw(block.content);
			}
		}
	}

	return { seededKeys, changed };
}

export interface RenderMessageResult {
	content: string;
	isIframe: boolean;
	iframeOptions?: string;
	warnings: string[];
}

export interface PromptTemplatePluginOptions {
	/** Reference to active character card (or getter). */
	getCharacter?: () => CharacterCard | undefined;
	/** Reference to active lorebooks (or getter). */
	getLorebooks?: () => Lorebook[];
	/** Reference to active preset (or getter). */
	getPreset?: () => Preset | undefined;
	/** Optional shared EventBus for emitting cross-plugin prompt-template hooks. */
	eventBus?: EventBus;
	/** User display name for template scope. */
	userName?: string;
	/** EJS sandbox execution timeout in milliseconds (default: 2000). */
	timeoutMs?: number;
}

export type PrepareContextHook = (context: {
	sessionId?: string;
	runType: string;
	isVisual: boolean;
	isDryRun: boolean;
	variables: ScopedVariables;
	globals: Record<string, unknown>;
}) => void | Promise<void>;

export type TemplateEvalHook = (payload: {
	sessionId?: string;
	label: string;
	stage: "generate" | "render";
	content: string;
}) => void | Promise<void>;

export type RenderLifecycleHook = (payload: {
	content: string;
	meta: RenderMessageMeta;
	variables: ScopedVariables;
}) => void | Promise<void>;

interface EvaluatedTemplateBlock {
	content: string;
	decorators: ParsedDecorators;
	directives: InjectDirective[];
	tier: PromptTier;
	usedDynamicFeatures: boolean;
	warnings: string[];
}

export interface RenderMessageContext {
	variables?: ScopedVariables;
	character?: CharacterCard;
	lorebooks?: Lorebook[];
	preset?: Preset;
	/** Optional chat message history exposed to `[RENDER:*]` hooks via `getChatMessage*` / `last*Message*`. */
	messages?: readonly ChatMessage[];
	/** Optional chat session identifier exposed as `chatId`. */
	chatId?: string;
	/** Opt-in flag for explicitly trusted template bodies. Defaults to false. */
	trustMessageTemplates?: boolean;
}

export interface RenderMessageMeta {
	/** Optional 0-based index of the message being rendered. */
	messageIndex?: number;
	/** Optional active swipe index for the message being rendered. */
	swipeId?: number;
	/** Optional list of swipe variants for the message being rendered. */
	swipes?: readonly string[];
	/** Optional per-message variable bag for isolated display rendering. */
	messageVariables?: VariableMap;
}

export interface PreparedRenderContext {
	readonly variables: ScopedVariables;
	readonly messages?: readonly ChatMessage[];
	readonly trustMessageTemplates: boolean;
	readonly renderBeforeHooks: ReadonlyArray<{ label: string; content: string; decorators: ParsedDecorators }>;
	readonly renderAfterHooks: ReadonlyArray<{ label: string; content: string; decorators: ParsedDecorators }>;
	readonly sandbox: PreparedEjsSandbox | null;
}

/**
 * Evaluates a single entry/block's `@@` decorators, `@@if` conditions, EJS tags, and `@INJECT` directives
 * while enforcing pi-sillytavern's cache-first Tier 0 / Tier 2 classification rules.
 */
async function evaluateEntryOrBlock(
	label: string,
	rawContent: string,
	defaultTier: PromptTier,
	sandbox: PreparedEjsSandbox,
	variables: ScopedVariables | undefined,
	preParsedDecorators?: ParsedDecorators,
	extraGlobals?: Record<string, unknown>,
): Promise<{ active: boolean; evaluated?: EvaluatedTemplateBlock }> {
	const decorators = preParsedDecorators ?? parseDecorators(rawContent);
	const warnings: string[] = [];

	if (decorators.dontActivate) {
		return { active: false };
	}

	let conditionUsedDynamic = false;
	for (const cond of decorators.conditions) {
		const condResult = await sandbox.evaluateExpression(cond, extraGlobals);
		if (condResult.usedDynamicFeatures) {
			conditionUsedDynamic = true;
		}
		if (!condResult.value) {
			return { active: false };
		}
	}

	const ejsResult = await sandbox.evaluateEjs(decorators.cleanContent, extraGlobals);
	const varMacroResult = variables
		? expandVariableMacros(ejsResult.output, variables)
		: { text: ejsResult.output, accessedScopes: [], usedMutableScope: false };
	const { directives, contentWithoutDirectives } = parseInjectDirectives(varMacroResult.text);

	const usedDynamicFeatures =
		ejsResult.usedDynamicFeatures || conditionUsedDynamic || directives.length > 0 || varMacroResult.usedMutableScope;

	let tier: PromptTier = defaultTier;
	if (decorators.cacheTier !== undefined) {
		tier = decorators.cacheTier;
		if (tier === 0 && usedDynamicFeatures) {
			warnings.push(
				`Cache warning: "${label}" forced into Tier 0 via @@cache_tier 0, but it uses dynamic EJS variables or prompt injections. This may break Gemini/DeepSeek KV prefix caching.`,
			);
		}
	} else if (usedDynamicFeatures) {
		tier = 2;
	}

	return {
		active: true,
		evaluated: {
			content: contentWithoutDirectives,
			decorators,
			directives,
			tier,
			usedDynamicFeatures,
			warnings,
		},
	};
}

/**
 * Cache-first `ST-Prompt-Template` plugin integrating with `@pi-sillytavern/core`'s `EventBus`
 * and `@pi-sillytavern/prompt-engine`'s `PromptCompiler`.
 */
export class PromptTemplatePlugin {
	private readonly options: PromptTemplatePluginOptions;
	private readonly compiler = new PromptCompiler();
	private eventBus?: EventBus;
	private readonly prepareContextHooks = new Set<PrepareContextHook>();
	private readonly beforeEvalHooks = new Set<TemplateEvalHook>();
	private readonly afterEvalHooks = new Set<TemplateEvalHook>();
	private readonly beforeRenderHooks = new Set<RenderLifecycleHook>();
	private readonly afterRenderHooks = new Set<RenderLifecycleHook>();

	constructor(options: PromptTemplatePluginOptions = {}) {
		this.options = options;
		this.eventBus = options.eventBus;
	}

	onPrepareContext(hook: PrepareContextHook): () => void {
		this.prepareContextHooks.add(hook);
		return () => {
			this.prepareContextHooks.delete(hook);
		};
	}

	beforeEval(hook: TemplateEvalHook): () => void {
		this.beforeEvalHooks.add(hook);
		return () => {
			this.beforeEvalHooks.delete(hook);
		};
	}

	afterEval(hook: TemplateEvalHook): () => void {
		this.afterEvalHooks.add(hook);
		return () => {
			this.afterEvalHooks.delete(hook);
		};
	}

	beforeRender(hook: RenderLifecycleHook): () => void {
		this.beforeRenderHooks.add(hook);
		return () => {
			this.beforeRenderHooks.delete(hook);
		};
	}

	afterRender(hook: RenderLifecycleHook): () => void {
		this.afterRenderHooks.add(hook);
		return () => {
			this.afterRenderHooks.delete(hook);
		};
	}

	private async runPrepareContextHooks(payload: {
		sessionId?: string;
		runType: string;
		isVisual: boolean;
		isDryRun: boolean;
		variables: ScopedVariables;
		globals: Record<string, unknown>;
	}): Promise<void> {
		for (const hook of this.prepareContextHooks) {
			await hook(payload);
		}
		if (this.eventBus) {
			await this.eventBus.emit("PROMPT_TEMPLATE_PREPARE_CONTEXT", payload);
		}
	}

	private async runBeforeEvalHooks(payload: {
		sessionId?: string;
		label: string;
		stage: "generate" | "render";
		content: string;
	}): Promise<void> {
		for (const hook of this.beforeEvalHooks) {
			await hook(payload);
		}
		if (this.eventBus) {
			await this.eventBus.emit("PROMPT_TEMPLATE_BEFORE_EVAL", payload);
		}
	}

	private async runAfterEvalHooks(payload: {
		sessionId?: string;
		label: string;
		stage: "generate" | "render";
		content: string;
	}): Promise<void> {
		for (const hook of this.afterEvalHooks) {
			await hook(payload);
		}
		if (this.eventBus) {
			await this.eventBus.emit("PROMPT_TEMPLATE_AFTER_EVAL", payload);
		}
	}

	/**
	 * Registers lifecycle hooks (`BEFORE_PROMPT_BUILD`, `AFTER_PROMPT_BUILD`, `MESSAGE_RENDERED`)
	 * onto `@pi-sillytavern/core`'s `EventBus`. Returns an `unregister()` callback.
	 */
	register(eventBus: EventBus): () => void {
		this.eventBus = eventBus;
		const offBefore = eventBus.on("BEFORE_PROMPT_BUILD", async (payload) => {
			const character = this.options.getCharacter?.();
			const preset = this.options.getPreset?.();
			const lorebooks = this.collectAllLorebooks(character, this.options.getLorebooks?.());

			// 1. Seed [InitialVariables] if any keys are absent
			seedInitialVariables({ lorebooks, promptBlocks: preset?.promptBlocks }, payload.variables);

			// 2. Execute [GENERATE:BEFORE], [GENERATE:<index>], [GENERATE:AFTER], [GENERATE:REGEX]
			const injections: TemplatePromptInjection[] = [];
			const globals: Record<string, unknown> = {
				userInput: payload.userInput ?? "",
			};
			await this.runPrepareContextHooks({
				sessionId: payload.sessionId,
				runType: "generate",
				isVisual: false,
				isDryRun: false,
				variables: payload.variables,
				globals,
			});
			const evalCtx: EjsEvalContext = {
				variables: payload.variables,
				character,
				preset,
				lorebooks,
				userName: this.options.userName,
				chatId: payload.sessionId,
				runType: "generate",
				isVisual: false,
				isDryRun: false,
				injections,
				timeoutMs: this.options.timeoutMs,
				globals,
			};

			const hooks = this.collectGenerateHooks(lorebooks, preset?.promptBlocks);
			if (hooks.length > 0) {
				const sandbox = createPreparedEjsSandbox(evalCtx);
				for (const hook of hooks) {
					const beforePayload = {
						sessionId: payload.sessionId,
						label: hook.label,
						stage: "generate" as const,
						content: hook.content,
					};
					await this.runBeforeEvalHooks(beforePayload);
					const effectiveDecorators = beforePayload.content === hook.content ? hook.decorators : undefined;
					const res = await evaluateEntryOrBlock(
						hook.label,
						beforePayload.content,
						2,
						sandbox,
						payload.variables,
						effectiveDecorators,
					);
					if (!res.active || !res.evaluated) continue;
					const afterPayload = {
						sessionId: payload.sessionId,
						label: hook.label,
						stage: "generate" as const,
						content: res.evaluated.content,
					};
					await this.runAfterEvalHooks(afterPayload);
					res.evaluated.content = afterPayload.content;
					if (res.evaluated.content.trim()) {
						payload.dynamicInjections.push({
							role: hook.role,
							content: res.evaluated.content,
							source: `prompt-template.${hook.label}`,
						});
					}
					for (const dir of res.evaluated.directives) {
						if (dir.content.trim()) {
							payload.dynamicInjections.push({
								role: dir.role,
								content: dir.content,
								source: `prompt-template.inject.${hook.label}`,
							});
						}
					}
				}
			}

			// Push all injectPrompt() calls into Tier 2 dynamicInjections
			for (const inj of injections) {
				if (inj.content.trim()) {
					payload.dynamicInjections.push({
						role: inj.role,
						content: inj.content,
						source: `prompt-template.injectPrompt.${inj.id}`,
					});
				}
			}
		});

		const offAfter = eventBus.on("AFTER_PROMPT_BUILD", async (_payload) => {
			// Hook point available for telemetry / post-build inspection
		});

		const offRender = eventBus.on("MESSAGE_RENDERED", async (payload) => {
			const character = this.options.getCharacter?.();
			const preset = this.options.getPreset?.();
			const lorebooks = this.collectAllLorebooks(character, this.options.getLorebooks?.());

			const result = await this.renderMessage(payload.renderedContent, {
				character,
				lorebooks,
				preset,
			});
			payload.renderedContent = result.content;
		});

		return () => {
			offBefore();
			offAfter();
			offRender();
		};
	}

	/**
	 * Compiles a prompt through `PromptCompiler` with full ST-Prompt-Template processing:
	 * - `[InitialVariables]` seeding (JSON/YAML)
	 * - `[GENERATE:BEFORE]`, `[GENERATE:<index>]`, `[GENERATE:AFTER]`, `[GENERATE:REGEX]`
	 * - `@@` decorators (`@@if`, `@@activate`, `@@dont_activate`, `@@cache_tier`, etc.)
	 * - `@INJECT` directives
	 * - Cache-tier safety: static blocks stay in Tier 0; dynamic EJS blocks move to Tier 2.
	 */
	async compileWithTemplates(
		input: PromptCompileInput & { runType?: string; isDryRun?: boolean; chatId?: string },
	): Promise<CompiledPrompt> {
		const variables = input.variables ?? createScopedVariables();
		const skipEmbedded = input.options?.skipEmbeddedCharacterBook === true;
		const allLorebooks = this.collectAllLorebooks(skipEmbedded ? undefined : input.character, input.lorebooks);
		const injections: TemplatePromptInjection[] = [];
		const allDirectives: InjectDirective[] = [];
		const pluginWarnings: string[] = [];

		// 1. Seed [InitialVariables]
		seedInitialVariables({ lorebooks: allLorebooks, promptBlocks: input.preset?.promptBlocks }, variables);

		const runType = input.runType ?? "generate";
		const isDryRun = Boolean(input.isDryRun);
		const globals: Record<string, unknown> = {
			userInput: input.userInput ?? "",
		};
		await this.runPrepareContextHooks({
			sessionId: input.chatId,
			runType,
			isVisual: false,
			isDryRun,
			variables,
			globals,
		});

		const evalCharacter =
			skipEmbedded && input.character ? { ...input.character, characterBook: undefined } : input.character;
		const evalCtx: EjsEvalContext = {
			variables,
			character: evalCharacter,
			preset: input.preset,
			lorebooks: allLorebooks,
			skipEmbeddedCharacterBook: skipEmbedded,
			userName: this.options.userName,
			chatId: input.chatId,
			messages: input.history,
			runType,
			isVisual: false,
			isDryRun,
			injections,
			timeoutMs: this.options.timeoutMs,
			globals,
		};

		const sandbox = createPreparedEjsSandbox(evalCtx);

		// 2. Collect all [GENERATE:*] hooks in a single pass and run [GENERATE:BEFORE] hooks first
		const { before: beforeHooks, after: afterHooks } = this.collectGenerateHooksSplit(
			allLorebooks,
			input.preset?.promptBlocks,
		);
		const hookDynamicInjections: DynamicInjection[] = [...(input.dynamicInjections ?? [])];

		for (const hook of beforeHooks) {
			const beforePayload = {
				sessionId: input.chatId,
				label: hook.label,
				stage: "generate" as const,
				content: hook.content,
			};
			await this.runBeforeEvalHooks(beforePayload);
			const effectiveDecorators = beforePayload.content === hook.content ? hook.decorators : undefined;
			const res = await evaluateEntryOrBlock(
				hook.label,
				beforePayload.content,
				2,
				sandbox,
				variables,
				effectiveDecorators,
			);
			if (!res.active || !res.evaluated) continue;
			const afterPayload = {
				sessionId: input.chatId,
				label: hook.label,
				stage: "generate" as const,
				content: res.evaluated.content,
			};
			await this.runAfterEvalHooks(afterPayload);
			res.evaluated.content = afterPayload.content;
			pluginWarnings.push(...res.evaluated.warnings);
			allDirectives.push(...res.evaluated.directives);
			if (res.evaluated.content.trim()) {
				hookDynamicInjections.push({
					role: hook.role,
					content: res.evaluated.content,
					source: `prompt-template.${hook.label}`,
				});
			}
		}

		// 3. Process preset prompt blocks (classify Tier 0 vs Tier 2 cleanly)
		let processedPreset: Preset | undefined = input.preset;
		if (input.preset) {
			const processedBlocks: PromptBlock[] = [];
			for (const block of input.preset.promptBlocks) {
				if (!block.enabled) continue;
				const special = classifySpecialEntryTitle(block.name);
				if (special.kind !== "normal") continue;

				const decorators = parseDecorators(block.content);
				if (
					decorators.generateBefore ||
					decorators.generateAfter ||
					decorators.renderBefore ||
					decorators.renderAfter
				) {
					continue;
				}

				const defaultTier: PromptTier = block.tier === 2 || resolvePresetBlockDepth(block) !== undefined ? 2 : 0;
				const res = await evaluateEntryOrBlock(
					block.name || block.identifier,
					block.content,
					defaultTier,
					sandbox,
					variables,
					decorators,
				);
				if (!res.active || !res.evaluated) continue;

				pluginWarnings.push(...res.evaluated.warnings);
				allDirectives.push(...res.evaluated.directives);

				if (res.evaluated.content.trim()) {
					processedBlocks.push({
						...block,
						content: res.evaluated.content,
						tier: res.evaluated.tier === 0 ? 0 : 2,
					});
				}
			}
			processedPreset = {
				...input.preset,
				promptBlocks: processedBlocks,
			};
		}

		// 4. Gate lorebooks on activation/keyword matching BEFORE evaluating decorators & EJS
		const activationPlan = buildLorebookActivationPlan({
			lorebooks: allLorebooks,
			history: input.history,
			userInput: input.userInput,
			stripReasoningTagsFromHistory: input.options?.stripReasoningTagsFromHistory,
			tokenEstimator: input.options?.tokenEstimator,
			classifyTitle: classifySpecialEntryTitle,
		});

		const processLorebook = async (book: Lorebook): Promise<Lorebook> => {
			if (book.enabled === false) {
				return { ...book, entries: [] };
			}
			const processedEntries: LorebookEntry[] = [];
			for (const entry of book.entries) {
				if (!activationPlan.activatedEntries.has(entry)) continue;
				const decorators = activationPlan.parsedDecorators.get(entry) ?? parseDecorators(entry.content);

				const defaultTier: PromptTier = entry.constant ? 0 : 2;
				const res = await evaluateEntryOrBlock(
					entry.comment || entry.uid,
					entry.content,
					defaultTier,
					sandbox,
					variables,
					decorators,
				);
				if (!res.active || !res.evaluated) continue;

				pluginWarnings.push(...res.evaluated.warnings);
				allDirectives.push(...res.evaluated.directives);

				// If a constant entry used dynamic EJS (and wasn't forced to Tier 0), route it to Tier 2
				// via dynamicInjections so Tier 0 prefix hash stays 100% immutable!
				if (res.evaluated.tier === 2 && (entry.constant || decorators.activate)) {
					if (res.evaluated.content.trim()) {
						hookDynamicInjections.push({
							role: entry.role ?? "system",
							content: res.evaluated.content,
							source: `lorebook.dynamic-ejs.${entry.uid}`,
						});
					}
					continue;
				}

				if (res.evaluated.content.trim()) {
					processedEntries.push({
						...entry,
						enabled: true,
						constant: res.evaluated.tier === 0 ? true : entry.constant,
						content: res.evaluated.content,
					});
				}
			}
			return { ...book, entries: processedEntries };
		};

		const processedCharacter: CharacterCard =
			!skipEmbedded && input.character.characterBook
				? {
						...input.character,
						characterBook:
							input.character.characterBook.enabled === false
								? input.character.characterBook
								: await processLorebook(input.character.characterBook),
					}
				: input.character;

		let processedLorebooks: Lorebook[] | undefined;
		if (input.lorebooks) {
			processedLorebooks = [];
			for (const book of input.lorebooks) {
				if (book.enabled === false) continue;
				processedLorebooks.push(await processLorebook(book));
			}
		}

		// 5. Run [GENERATE:<index>], [GENERATE:AFTER], [GENERATE:REGEX] hooks
		for (const hook of afterHooks) {
			const beforePayload = {
				sessionId: input.chatId,
				label: hook.label,
				stage: "generate" as const,
				content: hook.content,
			};
			await this.runBeforeEvalHooks(beforePayload);
			const effectiveDecorators = beforePayload.content === hook.content ? hook.decorators : undefined;
			const res = await evaluateEntryOrBlock(
				hook.label,
				beforePayload.content,
				2,
				sandbox,
				variables,
				effectiveDecorators,
			);
			if (!res.active || !res.evaluated) continue;
			const afterPayload = {
				sessionId: input.chatId,
				label: hook.label,
				stage: "generate" as const,
				content: res.evaluated.content,
			};
			await this.runAfterEvalHooks(afterPayload);
			res.evaluated.content = afterPayload.content;
			pluginWarnings.push(...res.evaluated.warnings);
			allDirectives.push(...res.evaluated.directives);
			if (res.evaluated.content.trim()) {
				hookDynamicInjections.push({
					role: hook.role,
					content: res.evaluated.content,
					source: `prompt-template.${hook.label}`,
				});
			}
		}

		// 6. Add injectPrompt() outputs (sorted by order)
		const sortedInjections = [...injections].sort((a, b) => a.order - b.order);
		for (const inj of sortedInjections) {
			if (!inj.content.trim()) continue;
			if (inj.tier === 0) {
				pluginWarnings.push(
					`Cache warning: injectPrompt("${inj.id}") requested tier 0; dynamic injections are kept in Tier 2 to preserve prefix cache.`,
				);
			}
			hookDynamicInjections.push({
				role: inj.role,
				content: inj.content,
				source: `injectPrompt.${inj.id}`,
			});
		}

		// 7. Compile via PromptCompiler
		const compiled = this.compiler.compile({
			...input,
			character: processedCharacter,
			preset: processedPreset,
			lorebooks: processedLorebooks,
			variables,
			dynamicInjections: hookDynamicInjections,
		});

		// 8. Apply @INJECT directives (post-compile), preserve wire-faithful allMessages order,
		// and recompute all canonical strings, hashes, and token counts from the contiguous prefix
		// before the first Tier 2 block so provider formatters and cache analyzers stay consistent.
		if (allDirectives.length > 0) {
			const applied = applyInjectDirectives(compiled.allMessages, allDirectives);
			pluginWarnings.push(...applied.warnings);
			const safeFallbacks = applied.fallbackTier2Injections.map((b) => (b.tier === 2 ? b : { ...b, tier: 2 as const }));
			const orderedAllMessages = [...applied.blocks, ...safeFallbacks];
			const estimator = input.options?.tokenEstimator;

			const tier0Blocks = orderedAllMessages.filter((b) => b.tier === 0);
			const tier1Messages = orderedAllMessages.filter((b) => b.tier === 1);
			const tier2Blocks = orderedAllMessages.filter((b) => b.tier === 2);

			const tier0Canonical = canonicalizeMessages(tier0Blocks);
			const tier0PrefixHash = sha256Hex(tier0Canonical);
			const tier0Tokens = estimateMessagesTokens(tier0Blocks, estimator);

			const tier1Canonical = canonicalizeMessages(tier1Messages);
			const tier1HistoryHash = sha256Hex(tier1Canonical);
			const tier1Tokens = estimateMessagesTokens(tier1Messages, estimator);

			const firstTier2Index = orderedAllMessages.findIndex((b) => b.tier === 2);
			const stablePrefixEndIndex = firstTier2Index === -1 ? orderedAllMessages.length : firstTier2Index;
			const stablePrefixMessages = orderedAllMessages.slice(0, stablePrefixEndIndex);
			const stablePrefixCanonical = canonicalizeMessages(stablePrefixMessages);
			const stablePrefixHash = sha256Hex(stablePrefixCanonical);
			const cacheablePrefixTokens = estimateMessagesTokens(stablePrefixMessages, estimator);

			const tier2Tokens = estimateMessagesTokens(tier2Blocks, estimator);
			const fullCanonical = canonicalizeMessages(orderedAllMessages);

			compiled.tier0 = {
				blocks: tier0Blocks,
				canonicalText: tier0Canonical,
				prefixHash: tier0PrefixHash,
				estimatedTokens: tier0Tokens,
			};
			compiled.tier1 = {
				...compiled.tier1,
				messages: tier1Messages,
				canonicalText: tier1Canonical,
				historyHash: tier1HistoryHash,
				combinedPrefixHash: stablePrefixHash,
				estimatedTokens: tier1Tokens,
			};
			compiled.tier2 = {
				...compiled.tier2,
				blocks: tier2Blocks,
				estimatedTokens: tier2Tokens,
			};
			compiled.allMessages = orderedAllMessages;
			compiled.stablePrefixEndIndex = stablePrefixEndIndex;
			compiled.stablePrefixCanonical = stablePrefixCanonical;
			compiled.stablePrefixHash = stablePrefixHash;
			compiled.fullCanonical = fullCanonical;
			compiled.cacheablePrefixTokens = cacheablePrefixTokens;
			compiled.totalEstimatedTokens = tier0Tokens + tier1Tokens + tier2Tokens;
		}

		compiled.warnings.push(...pluginWarnings);
		return compiled;
	}

	/**
	 * Pre-collects `[RENDER:BEFORE]` / `[RENDER:AFTER]` hooks and builds a reusable EJS sandbox
	 * once for rendering multiple messages in a chat view.
	 */
	prepareRenderContext(context: RenderMessageContext = {}): PreparedRenderContext {
		const variables = context.variables ?? createScopedVariables();
		const allLorebooks = this.collectAllLorebooks(context.character, context.lorebooks);
		const trustMessageTemplates = context.trustMessageTemplates === true;
		const { before: renderBeforeHooks, after: renderAfterHooks } = this.collectRenderHooksSplit(
			allLorebooks,
			context.preset?.promptBlocks,
		);

		const needsSandbox = renderBeforeHooks.length > 0 || renderAfterHooks.length > 0 || trustMessageTemplates;
		const sandbox = needsSandbox
			? createPreparedEjsSandbox({
					variables,
					character: context.character,
					preset: context.preset,
					lorebooks: allLorebooks,
					userName: this.options.userName,
					chatId: context.chatId,
					messages: context.messages,
					runType: "render",
					isVisual: true,
					isDryRun: false,
					timeoutMs: this.options.timeoutMs,
				})
			: null;

		return {
			variables,
			messages: context.messages,
			trustMessageTemplates,
			renderBeforeHooks,
			renderAfterHooks,
			sandbox,
		};
	}

	/**
	 * Renders a single message using a pre-built `PreparedRenderContext` without re-scanning lorebooks
	 * or rebuilding the EJS sandbox.
	 */
	async renderPreparedMessage(
		prepared: PreparedRenderContext,
		content: string,
		meta: RenderMessageMeta = {},
	): Promise<RenderMessageResult> {
		if (!prepared.sandbox && this.beforeRenderHooks.size === 0 && this.afterRenderHooks.size === 0) {
			return { content, isIframe: false, warnings: [] };
		}

		let scopedMessageVars: VariableMap | undefined;
		if (meta.messageVariables !== undefined) {
			scopedMessageVars = hostCloneDeep(meta.messageVariables);
		} else if (
			meta.messageIndex !== undefined &&
			prepared.messages &&
			meta.messageIndex >= 0 &&
			meta.messageIndex < prepared.messages.length
		) {
			const targetMsg = prepared.messages[meta.messageIndex];
			const activeSwipe =
				targetMsg.swipes.length > 0 && targetMsg.swipeId >= 0 && targetMsg.swipeId < targetMsg.swipes.length
					? targetMsg.swipes[targetMsg.swipeId]
					: undefined;
			const rawMsgVars = activeSwipe?.variables ?? targetMsg.variables;
			scopedMessageVars = rawMsgVars && isPlainObject(rawMsgVars) ? hostCloneDeep(rawMsgVars) : {};
		}

		const prevMessageVars = prepared.variables.message;
		if (scopedMessageVars !== undefined) {
			prepared.variables.message = scopedMessageVars;
		}

		try {
			const warnings: string[] = [];
			let current = content;
			let isIframe = false;
			let iframeOptions: string | undefined;

			if (this.beforeRenderHooks.size > 0) {
				const renderPayload = { content: current, meta, variables: prepared.variables };
				for (const hook of this.beforeRenderHooks) {
					await hook(renderPayload);
				}
				current = renderPayload.content;
			}

			if (!prepared.sandbox) {
				if (this.afterRenderHooks.size > 0) {
					const renderPayload = { content: current, meta, variables: prepared.variables };
					for (const hook of this.afterRenderHooks) {
						await hook(renderPayload);
					}
					current = renderPayload.content;
				}
				return { content: current, isIframe: false, warnings };
			}

			if (prepared.trustMessageTemplates) {
				const messageDecorators = parseDecorators(current);
				if (messageDecorators.iframe) {
					isIframe = true;
					iframeOptions = messageDecorators.iframeOptions;
					current = messageDecorators.cleanContent;
				}
			}

			const buildGlobals = (): Record<string, unknown> => ({
				message: current,
				...(meta.messageIndex !== undefined ? { messageIndex: meta.messageIndex } : {}),
				...(meta.swipeId !== undefined ? { swipeId: meta.swipeId } : {}),
				...(meta.swipes !== undefined ? { swipes: [...meta.swipes] } : {}),
			});

			for (const hook of prepared.renderBeforeHooks) {
				const res = await evaluateEntryOrBlock(
					hook.label,
					hook.content,
					2,
					prepared.sandbox,
					prepared.variables,
					hook.decorators,
					buildGlobals(),
				);
				if (!res.active || !res.evaluated) continue;
				if (res.evaluated.decorators.iframe) {
					isIframe = true;
					iframeOptions = res.evaluated.decorators.iframeOptions ?? iframeOptions;
				}
				if (res.evaluated.content.trim()) {
					current = `${res.evaluated.content}\n${current}`;
				}
			}

			// Never execute EJS or MVU macros embedded in untrusted chat/model message bodies by default.
			if (prepared.trustMessageTemplates) {
				if (containsEjsTags(current)) {
					const res = await prepared.sandbox.evaluateEjs(current, buildGlobals());
					current = res.output;
				}
				current = expandVariableMacros(current, prepared.variables).text;
			}

			for (const hook of prepared.renderAfterHooks) {
				const res = await evaluateEntryOrBlock(
					hook.label,
					hook.content,
					2,
					prepared.sandbox,
					prepared.variables,
					hook.decorators,
					buildGlobals(),
				);
				if (!res.active || !res.evaluated) continue;
				if (res.evaluated.decorators.iframe) {
					isIframe = true;
					iframeOptions = res.evaluated.decorators.iframeOptions ?? iframeOptions;
				}
				if (res.evaluated.content.trim()) {
					current = `${current}\n${res.evaluated.content}`;
				}
			}

			if (this.afterRenderHooks.size > 0) {
				const renderPayload = { content: current, meta, variables: prepared.variables };
				for (const hook of this.afterRenderHooks) {
					await hook(renderPayload);
				}
				current = renderPayload.content;
			}

			return {
				content: current,
				isIframe,
				...(iframeOptions ? { iframeOptions } : {}),
				warnings,
			};
		} finally {
			if (scopedMessageVars !== undefined) {
				prepared.variables.message = prevMessageVars;
			}
		}
	}

	/**
	 * Runs `[RENDER:BEFORE]` and `[RENDER:AFTER]` hooks when rendering a message for UI display.
	 *
	 * Ordinary user/assistant chat message bodies are treated as untrusted data by default:
	 * server-side EJS tags, MVU variable macros, and `@@iframe` decorators inside message bodies
	 * are NOT executed unless `context.trustMessageTemplates === true`.
	 */
	async renderMessage(
		content: string,
		context: RenderMessageContext & RenderMessageMeta = {},
	): Promise<RenderMessageResult> {
		const prepared = this.prepareRenderContext(context);
		return this.renderPreparedMessage(prepared, content, {
			messageIndex: context.messageIndex,
			swipeId: context.swipeId,
			swipes: context.swipes,
			messageVariables: context.messageVariables,
		});
	}

	private collectAllLorebooks(character?: CharacterCard, external?: Lorebook[]): Lorebook[] {
		const list: Lorebook[] = [];
		const seenRefs = new Set<Lorebook>();
		const seenIds = new Set<string>();
		const add = (book: Lorebook) => {
			if (book.enabled === false) return;
			if (seenRefs.has(book)) return;
			if (book.id && seenIds.has(book.id)) return;
			seenRefs.add(book);
			if (book.id) seenIds.add(book.id);
			list.push(book);
		};
		if (character?.characterBook) {
			add(character.characterBook);
		}
		if (external) {
			for (const book of external) {
				add(book);
			}
		}
		return list;
	}

	private collectGenerateHooks(
		lorebooks: Lorebook[],
		promptBlocks?: PromptBlock[],
	): Array<{
		label: string;
		content: string;
		role: "system" | "user" | "assistant";
		order: number;
		decorators: ParsedDecorators;
	}> {
		const { before, after } = this.collectGenerateHooksSplit(lorebooks, promptBlocks);
		return [...before, ...after];
	}

	private collectGenerateHooksSplit(
		lorebooks: Lorebook[],
		promptBlocks: PromptBlock[] | undefined,
	): {
		before: Array<{
			label: string;
			content: string;
			role: "system" | "user" | "assistant";
			order: number;
			decorators: ParsedDecorators;
		}>;
		after: Array<{
			label: string;
			content: string;
			role: "system" | "user" | "assistant";
			order: number;
			decorators: ParsedDecorators;
		}>;
	} {
		const before: Array<{
			label: string;
			content: string;
			role: "system" | "user" | "assistant";
			order: number;
			decorators: ParsedDecorators;
		}> = [];
		const after: Array<{
			label: string;
			content: string;
			role: "system" | "user" | "assistant";
			order: number;
			decorators: ParsedDecorators;
		}> = [];

		const consider = (label: string, content: string, role: "system" | "user" | "assistant", enabled: boolean) => {
			const special = classifySpecialEntryTitle(label);
			const hasDecoratorHint = content.includes("@@");
			if (
				!hasDecoratorHint &&
				special.kind !== "generate_before" &&
				special.kind !== "generate_after" &&
				special.kind !== "generate_index" &&
				special.kind !== "generate_regex"
			) {
				return;
			}
			const dec = parseDecorators(content);
			if (!enabled && !dec.alwaysEnabled && !dec.activate) return;

			if (special.kind === "generate_before" || dec.generateBefore) {
				before.push({ label, content, role, order: -1000, decorators: dec });
			}
			if (special.kind === "generate_index") {
				after.push({ label, content, role, order: special.index, decorators: dec });
			} else if (special.kind === "generate_after" || dec.generateAfter) {
				after.push({ label, content, role, order: 1000, decorators: dec });
			} else if (special.kind === "generate_regex") {
				after.push({ label, content, role, order: 2000, decorators: dec });
			}
		};

		for (const book of lorebooks) {
			if (book.enabled === false) continue;
			for (const entry of book.entries) {
				consider(entry.comment || entry.uid, entry.content, entry.role ?? "system", entry.enabled);
			}
		}
		if (promptBlocks) {
			for (const block of promptBlocks) {
				consider(block.name || block.identifier, block.content, block.role, block.enabled);
			}
		}

		before.sort((a, b) => a.order - b.order);
		after.sort((a, b) => a.order - b.order);
		return { before, after };
	}

	private collectRenderHooksSplit(
		lorebooks: Lorebook[],
		promptBlocks: PromptBlock[] | undefined,
	): {
		before: Array<{ label: string; content: string; decorators: ParsedDecorators }>;
		after: Array<{ label: string; content: string; decorators: ParsedDecorators }>;
	} {
		const before: Array<{ label: string; content: string; decorators: ParsedDecorators }> = [];
		const after: Array<{ label: string; content: string; decorators: ParsedDecorators }> = [];

		const consider = (label: string, content: string, enabled: boolean) => {
			const special = classifySpecialEntryTitle(label);
			const hasDecoratorHint = content.includes("@@");
			if (!hasDecoratorHint && special.kind !== "render_before" && special.kind !== "render_after") {
				return;
			}
			const dec = parseDecorators(content);
			if (!enabled && !dec.alwaysEnabled && !dec.activate) return;
			if (special.kind === "render_before" || dec.renderBefore) {
				before.push({ label, content, decorators: dec });
			}
			if (special.kind === "render_after" || dec.renderAfter) {
				after.push({ label, content, decorators: dec });
			}
		};

		for (const book of lorebooks) {
			if (book.enabled === false) continue;
			for (const entry of book.entries) {
				consider(entry.comment || entry.uid, entry.content, entry.enabled);
			}
		}
		if (promptBlocks) {
			for (const block of promptBlocks) {
				consider(block.name || block.identifier, block.content, block.enabled);
			}
		}
		return { before, after };
	}
}
