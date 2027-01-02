import type {
	CharacterCard,
	ChatMessage,
	ChatSession,
	EventBus,
	Lorebook,
	Preset,
	RegexScript,
	ScopedVariables,
	TriggerScript,
} from "@pi-sillytavern/core";
import {
	containsEjsTags,
	createPreparedEjsSandbox,
	expandVariableMacros,
	type GenerateRawConfig,
	type PreparedEjsSandbox,
	PromptTemplatePlugin,
	type SlashRunnerPromptInjection,
	seedInitialVariables,
} from "@pi-sillytavern/plugin-compat";
import {
	type CompiledPrompt,
	canonicalizeMessages,
	type DynamicInjection,
	estimateMessagesTokens,
	type PromptMessage,
	sha256Hex,
} from "@pi-sillytavern/prompt-engine";
import {
	applyRegexScripts,
	evaluateCbs,
	type TriggerEngine,
	type TriggerRuntimeHost,
} from "@pi-sillytavern/risu-compat";
import {
	applyPromptOnlyHistoryRegex,
	applyTier2PostProcessing,
	getActiveChatMessageText,
	reconcileCompiledAfterTier2PostProcessing,
	type Tier2PostProcessOptions,
} from "./compat-prompt-helpers.ts";
import { seedRisuDefaultVariables, toCbsVariables } from "./risu-helpers.ts";

export { applyTier2PostProcessing, type Tier2PostProcessOptions };

export interface CompatPromptSessionContext {
	character: CharacterCard;
	preset?: Preset;
	lorebooks: Lorebook[];
	regexScripts: RegexScript[];
	triggerScripts: TriggerScript[];
	variables: ScopedVariables;
	activeUserName: string;
	activeUserPersona: string;
}

export interface CompileCompatPromptInput {
	session: ChatSession;
	context: CompatPromptSessionContext;
	history: ChatMessage[];
	userInput?: string;
	runType: string;
	eventBus: EventBus;
	persistedDynamicInjections?: readonly SlashRunnerPromptInjection[];
	extraDynamicInjections?: readonly DynamicInjection[];
	steeringInstruction?: string;
	previousCheckpointIndex?: number;
	previousCheckpointMessageId?: string;
	maxContextTokens?: number;
	triggerEngine?: TriggerEngine;
	createReadOnlyTriggerHost?: () => TriggerRuntimeHost;
	skipEditRequestHooks?: boolean;
	onEnterEditRequest?: () => void;
	onExitEditRequest?: () => void;
}

export interface CompileCompatRawPromptInput {
	session: ChatSession;
	context: CompatPromptSessionContext;
	rawConfig: GenerateRawConfig;
	extraInjections?: readonly DynamicInjection[];
	triggerEngine?: TriggerEngine;
	createReadOnlyTriggerHost?: () => TriggerRuntimeHost;
	skipEditRequestHooks?: boolean;
	onEnterEditRequest?: () => void;
	onExitEditRequest?: () => void;
}

/**
 * Shared server-side compatibility prompt pipeline for both main turn generation
 * and `TavernHelper.generate` (`normal` mode).
 */
export async function compileCompatPrompt(input: CompileCompatPromptInput): Promise<{
	compiled: CompiledPrompt;
	cbsCharacter: CharacterCard;
	seeded: boolean;
	cbsWarnings: string[];
	triggerWarnings: string[];
}> {
	const { session, context } = input;
	const { character, preset, lorebooks, variables, activeUserName, activeUserPersona } = context;

	// 1. Seed [InitialVariables] and character.extensions.risuai.defaultVariables if needed
	const allLorebooks = [...lorebooks];
	const seededResult = seedInitialVariables({ lorebooks: allLorebooks, promptBlocks: preset?.promptBlocks }, variables);
	const seededRisuDefaults = seedRisuDefaultVariables(character, variables);
	const seeded = seededResult.changed || seededRisuDefaults;
	if (seeded) {
		session.variables = { ...variables.chat };
	}

	// 2. Evaluate CBS macros on Tier 0 character fields in deterministicMode without reading live mutable chat vars
	const cbsWarnings: string[] = [];
	const frozenSessionDate =
		Number.isFinite(session.createdAt) && session.createdAt > 0 ? new Date(session.createdAt) : undefined;
	const evalTier0Field = (label: string, text: string): string => {
		if (!text?.includes("{{")) return text;
		const res = evaluateCbs(text, {
			char: character.name,
			user: activeUserName,
			description: character.description,
			personality: character.personality,
			scenario: character.scenario,
			...(frozenSessionDate ? { now: frozenSessionDate } : {}),
			deterministicMode: true,
		});
		if (!res.isCacheSafe && res.usedVolatileMacros.length > 0) {
			cbsWarnings.push(
				`Tier 0 CBS warning (${label}): stabilized volatile macro(s): ${res.usedVolatileMacros.join(", ")}`,
			);
		}
		return res.text;
	};

	let evaluatedExtensions = character.extensions;
	const rawDepthPrompt =
		character.extensions && typeof character.extensions === "object" && !Array.isArray(character.extensions)
			? (character.extensions as Record<string, unknown>).depth_prompt
			: undefined;
	if (
		rawDepthPrompt &&
		typeof rawDepthPrompt === "object" &&
		!Array.isArray(rawDepthPrompt) &&
		typeof (rawDepthPrompt as Record<string, unknown>).prompt === "string"
	) {
		const dpRec = rawDepthPrompt as Record<string, unknown>;
		let dpText = expandVariableMacros(dpRec.prompt as string, variables).text;
		if (dpText.includes("{{")) {
			dpText = evaluateCbs(dpText, {
				char: character.name,
				user: activeUserName,
				description: character.description,
				personality: character.personality,
				scenario: character.scenario,
				variables: toCbsVariables(variables.chat),
				globalVariables: toCbsVariables(variables.global),
			}).text;
		}
		evaluatedExtensions = {
			...character.extensions,
			depth_prompt: {
				...dpRec,
				prompt: dpText,
			},
		};
	}

	const cbsCharacter: CharacterCard = {
		...character,
		systemPrompt: evalTier0Field("systemPrompt", character.systemPrompt),
		description: evalTier0Field("description", character.description),
		personality: evalTier0Field("personality", character.personality),
		scenario: evalTier0Field("scenario", character.scenario),
		mesExample: evalTier0Field("mesExample", character.mesExample),
		extensions: evaluatedExtensions,
	};

	// 3. Assemble dynamic injections (persisted injections, caller/trigger injections, userPersona)
	const dynamicInjections: DynamicInjection[] = [];
	const validPositions = new Set(["in_chat", "none", "before_prompt", "after_prompt"]);
	for (const inj of input.persistedDynamicInjections ?? []) {
		if (inj.content.trim().length === 0) continue;
		dynamicInjections.push({
			role: inj.role,
			content: inj.content,
			source: `tavern-helper.inject.${inj.id}`,
			...(validPositions.has(inj.position) ? { position: inj.position as DynamicInjection["position"] } : {}),
			...(typeof inj.depth === "number" ? { depth: inj.depth } : {}),
			...(inj.should_scan ? { shouldScan: true } : {}),
		});
	}
	if (input.extraDynamicInjections) {
		dynamicInjections.push(...input.extraDynamicInjections);
	}
	if (activeUserPersona) {
		dynamicInjections.push({
			role: "system",
			content: `[User Persona — ${activeUserName}]\n${activeUserPersona}`,
			source: "user.persona",
		});
	}

	// 4. Compile 3-Tier Prompt via PromptTemplatePlugin
	const templatePlugin = new PromptTemplatePlugin({
		userName: activeUserName,
		eventBus: input.eventBus,
		getCharacter: () => cbsCharacter,
		getPreset: () => preset,
		getLorebooks: () => allLorebooks,
	});

	const worldInfoRegexScripts = context.regexScripts.filter(
		(script) => !script.disabled && script.placement.includes("world_info"),
	);
	const transformLorebookContent =
		worldInfoRegexScripts.length > 0
			? (content: string): string =>
					applyRegexScripts(content, worldInfoRegexScripts, {
						placement: "world_info",
						isPrompt: true,
						cbsContext: {
							char: cbsCharacter.name,
							user: activeUserName,
							variables: toCbsVariables(variables.chat),
							globalVariables: toCbsVariables(variables.global),
						},
					})
			: undefined;

	const compileOptions: {
		previousCheckpointIndex?: number;
		previousCheckpointMessageId?: string;
		maxContextTokens?: number;
		skipEmbeddedCharacterBook: boolean;
		transformLorebookContent?: (content: string) => string;
	} = {
		skipEmbeddedCharacterBook: true,
	};
	if (input.previousCheckpointIndex !== undefined) {
		compileOptions.previousCheckpointIndex = input.previousCheckpointIndex;
	}
	if (input.previousCheckpointMessageId !== undefined) {
		compileOptions.previousCheckpointMessageId = input.previousCheckpointMessageId;
	}
	if (input.maxContextTokens !== undefined) {
		compileOptions.maxContextTokens = input.maxContextTokens;
	}
	if (transformLorebookContent) {
		compileOptions.transformLorebookContent = transformLorebookContent;
	}

	const { promptHistory, promptUserInput } = applyPromptOnlyHistoryRegex({
		history: input.history,
		userInput: input.userInput,
		regexScripts: context.regexScripts,
		characterName: cbsCharacter.name,
		activeUserName,
		variables,
	});

	const compiled = await templatePlugin.compileWithTemplates({
		character: cbsCharacter,
		preset,
		lorebooks: allLorebooks,
		history: promptHistory,
		userInput: promptUserInput,
		variables,
		chatId: session.id,
		runType: input.runType,
		sessionGuide: session.guide?.trim() || undefined,
		steeringInstruction: input.steeringInstruction,
		dynamicInjections: dynamicInjections.length > 0 ? dynamicInjections : undefined,
		postHistoryInstructions: preset?.postHistoryInstructions || cbsCharacter.postHistoryInstructions || undefined,
		options: compileOptions,
	});

	session.variables = { ...variables.chat };

	// 5. Apply editprocess regex scripts and Lua editRequest hooks to Tier 2 blocks only,
	// then recompute fullCanonical / Tier 2 tokens / compaction telemetry while keeping Tier 0 + Tier 1 intact.
	const triggerWarnings = await applyTier2PostProcessing({
		blocks: compiled.tier2.blocks,
		characterName: cbsCharacter.name,
		activeUserName,
		variables,
		regexScripts: context.regexScripts,
		triggerScripts: context.triggerScripts,
		triggerEngine: input.triggerEngine,
		createReadOnlyTriggerHost: input.createReadOnlyTriggerHost,
		skipEditRequestHooks: input.skipEditRequestHooks,
		onEnterEditRequest: input.onEnterEditRequest,
		onExitEditRequest: input.onExitEditRequest,
	});
	reconcileCompiledAfterTier2PostProcessing(compiled, input.maxContextTokens);

	return {
		compiled,
		cbsCharacter,
		seeded,
		cbsWarnings,
		triggerWarnings,
	};
}

/**
 * Shared server-side compatibility prompt pipeline for `TavernHelper.generateRaw` (`raw` mode).
 * Preserves the caller-defined `ordered_prompts` layout without injecting character/preset boilerplate,
 * while evaluating EJS templates, MVU variable macros, and CBS macros against live scoped variables
 * and applying `editprocess` regex scripts and guarded `editRequest` hooks.
 */
export async function compileCompatRawPrompt(input: CompileCompatRawPromptInput): Promise<{
	compiled: CompiledPrompt;
	triggerWarnings: string[];
}> {
	const { session, context, rawConfig } = input;
	const { character, preset, lorebooks, variables, activeUserName } = context;

	const allLorebooks = [...lorebooks];
	const seededResult = seedInitialVariables({ lorebooks: allLorebooks, promptBlocks: preset?.promptBlocks }, variables);
	const seededRisuDefaults = seedRisuDefaultVariables(character, variables);
	if (seededResult.changed || seededRisuDefaults) {
		session.variables = { ...variables.chat };
	}

	const { promptHistory: rawPromptHistory, promptUserInput: rawPromptUserInput } = applyPromptOnlyHistoryRegex({
		history: session.messages,
		userInput: rawConfig.user_input,
		regexScripts: context.regexScripts,
		characterName: character.name,
		activeUserName,
		variables,
	});

	const rawBlocks: PromptMessage[] = [];
	let includedUserInput = false;
	if (Array.isArray(rawConfig.ordered_prompts) && rawConfig.ordered_prompts.length > 0) {
		for (let idx = 0; idx < rawConfig.ordered_prompts.length; idx++) {
			const item = rawConfig.ordered_prompts[idx];
			if (typeof item === "string") {
				if (item === "user_input") {
					if (rawPromptUserInput?.trim()) {
						rawBlocks.push({
							role: "user",
							content: rawPromptUserInput,
							tier: 2,
							source: "tavern-helper.generateRaw.user_input",
						});
						includedUserInput = true;
					}
				} else if (item === "chat_history") {
					for (const msg of rawPromptHistory) {
						if (msg.isHidden) continue;
						rawBlocks.push({
							role: msg.role,
							content: getActiveChatMessageText(msg),
							tier: 2,
							messageId: msg.id,
							source: "tavern-helper.generateRaw.chat_history",
						});
					}
				} else if (item.trim().length > 0) {
					rawBlocks.push({
						role: "user",
						content: item,
						tier: 2,
						source: `tavern-helper.generateRaw.prompt.${idx}`,
					});
				}
			} else if (item && typeof item === "object" && typeof item.content === "string") {
				rawBlocks.push({
					role: item.role,
					content: item.content,
					tier: 2,
					source: `tavern-helper.generateRaw.prompt.${idx}`,
				});
			}
		}
	}

	if (input.extraInjections) {
		for (const inj of input.extraInjections) {
			rawBlocks.push({
				role: inj.role ?? "system",
				content: inj.content,
				tier: 2,
				source: inj.source,
			});
		}
	}

	if (!includedUserInput && rawPromptUserInput?.trim()) {
		rawBlocks.push({
			role: "user",
			content: rawPromptUserInput,
			tier: 2,
			source: "tavern-helper.generateRaw.user_input",
		});
	}

	// Evaluate EJS templates, variable macros, and CBS macros on script-supplied raw blocks
	// (never evaluate EJS inside untrusted chat_history message bodies).
	let sandbox: PreparedEjsSandbox | null = null;
	for (const block of rawBlocks) {
		if (block.source === "tavern-helper.generateRaw.chat_history") {
			continue;
		}
		if (containsEjsTags(block.content)) {
			if (!sandbox) {
				sandbox = createPreparedEjsSandbox({
					variables,
					character,
					preset,
					lorebooks: allLorebooks,
					userName: activeUserName,
					chatId: session.id,
					messages: session.messages,
					runType: "generate_raw",
					isVisual: false,
					isDryRun: false,
				});
			}
			const ejsRes = await sandbox.evaluateEjs(block.content);
			block.content = ejsRes.output;
		}
		block.content = expandVariableMacros(block.content, variables).text;
		if (block.content.includes("{{")) {
			block.content = evaluateCbs(block.content, {
				char: character.name,
				user: activeUserName,
				description: character.description,
				personality: character.personality,
				scenario: character.scenario,
				variables: toCbsVariables(variables.chat),
				globalVariables: toCbsVariables(variables.global),
			}).text;
		}
	}

	session.variables = { ...variables.chat };

	const triggerWarnings = await applyTier2PostProcessing({
		blocks: rawBlocks,
		characterName: character.name,
		activeUserName,
		variables,
		regexScripts: context.regexScripts,
		triggerScripts: context.triggerScripts,
		triggerEngine: input.triggerEngine,
		createReadOnlyTriggerHost: input.createReadOnlyTriggerHost,
		skipEditRequestHooks: input.skipEditRequestHooks,
		onEnterEditRequest: input.onEnterEditRequest,
		onExitEditRequest: input.onExitEditRequest,
	});

	const emptyCanonical = canonicalizeMessages([]);
	const emptyHash = sha256Hex(emptyCanonical);
	const fullCanonical = canonicalizeMessages(rawBlocks);
	const tier2Tokens = estimateMessagesTokens(rawBlocks);

	const compiled: CompiledPrompt = {
		tier0: {
			blocks: [],
			canonicalText: emptyCanonical,
			prefixHash: emptyHash,
			estimatedTokens: 0,
		},
		tier1: {
			messages: [],
			canonicalText: emptyCanonical,
			historyHash: emptyHash,
			combinedPrefixHash: emptyHash,
			checkpointIndex: 0,
			compacted: false,
			estimatedTokens: 0,
		},
		tier2: {
			blocks: rawBlocks,
			triggeredLorebookIds: [],
			estimatedTokens: tier2Tokens,
		},
		allMessages: rawBlocks,
		stablePrefixEndIndex: 0,
		stablePrefixCanonical: emptyCanonical,
		stablePrefixHash: emptyHash,
		fullCanonical,
		cacheablePrefixTokens: 0,
		totalEstimatedTokens: tier2Tokens,
		warnings: [...triggerWarnings],
	};

	return { compiled, triggerWarnings };
}
