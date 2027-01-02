import {
	type CharacterCard,
	type ChatMessage,
	createScopedVariables,
	type Lorebook,
	type Preset,
	type RegexScript,
	type ScopedVariables,
} from "@pi-sillytavern/core";
import { PromptTemplatePlugin } from "@pi-sillytavern/plugin-compat";
import {
	type CompiledPrompt,
	canonicalizeMessages,
	estimateMessagesTokens,
	type PromptCompiler,
} from "@pi-sillytavern/prompt-engine";
import {
	applyRegexScripts,
	evaluateCbs,
	normalizeRegexScripts,
	type ParsedCharacterBundle,
	type ParsedPreset,
} from "@pi-sillytavern/risu-compat";

export interface CliCompatState {
	character: CharacterCard;
	cbsCharacter: CharacterCard;
	lorebooks: Lorebook[];
	preset?: Preset;
	regexScripts: RegexScript[];
	userName: string;
	sessionCreatedAt: Date;
	variables: ScopedVariables;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
	if (typeof value === "object" && value !== null && !Array.isArray(value)) {
		return value as Record<string, unknown>;
	}
	return undefined;
}

function getActiveMessageText(msg: ChatMessage): string {
	const activeSwipe =
		msg.swipes.length > 0 && msg.swipeId >= 0 && msg.swipeId < msg.swipes.length ? msg.swipes[msg.swipeId] : undefined;
	return activeSwipe ? activeSwipe.content : msg.content;
}

function withUpdatedActiveMessageText(msg: ChatMessage, nextContent: string): ChatMessage {
	const hasActiveSwipe = msg.swipes.length > 0 && msg.swipeId >= 0 && msg.swipeId < msg.swipes.length;
	const updatedSwipes = hasActiveSwipe
		? msg.swipes.map((sw, idx) => (idx === msg.swipeId ? { ...sw, content: nextContent } : sw))
		: msg.swipes;
	return { ...msg, content: nextContent, swipes: updatedSwipes };
}

/**
 * Extracts normalized regex scripts and lorebooks from a parsed card bundle and optional preset,
 * and pre-evaluates Tier 0 CBS macros deterministically using the frozen session timestamp.
 */
export function prepareCliCompatState(input: {
	character: CharacterCard;
	cardBundle?: ParsedCharacterBundle;
	parsedPreset?: ParsedPreset;
	userName?: string;
	sessionCreatedAt?: Date;
}): CliCompatState {
	const userName = input.userName ?? "User";
	const sessionCreatedAt = input.sessionCreatedAt ?? new Date();
	const character = input.character;
	const preset = input.parsedPreset?.preset;

	const lorebooks: Lorebook[] = [];
	const seenBookIds = new Set<string>();
	const addBook = (book?: Lorebook) => {
		if (!book || book.enabled === false) return;
		if (book.id && seenBookIds.has(book.id)) return;
		if (book.id) seenBookIds.add(book.id);
		lorebooks.push(book);
	};
	addBook(character.characterBook);
	if (input.cardBundle) {
		for (const book of input.cardBundle.lorebooks) {
			addBook(book);
		}
		for (const mod of input.cardBundle.modules) {
			if (mod.lorebookEntries.length > 0) {
				addBook({
					id: `${mod.id}-lorebook`,
					name: `${mod.name} Lorebook`,
					enabled: true,
					entries: mod.lorebookEntries,
				});
			}
		}
	}

	const regexScripts: RegexScript[] = [];
	const seenRegexKeys = new Set<string>();
	const addRegexScript = (script: RegexScript) => {
		const key = `${script.id}\0${script.findRegex}\0${script.replaceString}`;
		if (seenRegexKeys.has(key)) return;
		seenRegexKeys.add(key);
		regexScripts.push(script);
	};
	if (input.cardBundle) {
		for (const script of input.cardBundle.regexScripts) {
			addRegexScript(script);
		}
		for (const mod of input.cardBundle.modules) {
			for (const script of mod.regexScripts) {
				addRegexScript(script);
			}
		}
	}
	if (input.parsedPreset) {
		const rawExt = asRecord(input.parsedPreset.raw.extensions);
		const rawRegex = [
			...(Array.isArray(rawExt?.regex_scripts) ? rawExt.regex_scripts : []),
			...(Array.isArray(input.parsedPreset.raw.regex_scripts) ? input.parsedPreset.raw.regex_scripts : []),
		];
		if (rawRegex.length > 0) {
			regexScripts.push(...normalizeRegexScripts(rawRegex));
		}
	}

	const evalTier0 = (text: string): string => {
		if (!text?.includes("{{")) return text;
		return evaluateCbs(text, {
			char: character.name,
			user: userName,
			description: character.description,
			personality: character.personality,
			scenario: character.scenario,
			now: sessionCreatedAt,
			deterministicMode: true,
		}).text;
	};

	let evaluatedExtensions = character.extensions;
	const rawDepthPrompt = asRecord(asRecord(character.extensions)?.depth_prompt);
	if (rawDepthPrompt && typeof rawDepthPrompt.prompt === "string" && rawDepthPrompt.prompt.includes("{{")) {
		evaluatedExtensions = {
			...character.extensions,
			depth_prompt: {
				...rawDepthPrompt,
				prompt: evaluateCbs(rawDepthPrompt.prompt, {
					char: character.name,
					user: userName,
					description: character.description,
					personality: character.personality,
					scenario: character.scenario,
					now: sessionCreatedAt,
				}).text,
			},
		};
	}

	const cbsCharacter: CharacterCard = {
		...character,
		systemPrompt: evalTier0(character.systemPrompt),
		description: evalTier0(character.description),
		personality: evalTier0(character.personality),
		scenario: evalTier0(character.scenario),
		mesExample: evalTier0(character.mesExample),
		firstMes: character.firstMes.includes("{{")
			? evaluateCbs(character.firstMes, {
					char: character.name,
					user: userName,
					description: character.description,
					personality: character.personality,
					scenario: character.scenario,
					now: sessionCreatedAt,
				}).text
			: character.firstMes,
		extensions: evaluatedExtensions,
	};

	return {
		character,
		cbsCharacter,
		lorebooks,
		preset,
		regexScripts,
		userName,
		sessionCreatedAt,
		variables: createScopedVariables(),
	};
}

/**
 * Compiles a prompt in CLI chat / bench-cache with full Web/Server compat parity
 * (Tier 0 CBS, EJS PromptTemplatePlugin, lorebook `world_info` regex, `promptOnly` history/input regex, and Tier 2 `editprocess` regex).
 */
export async function compileCliCompatPrompt(
	_compiler: PromptCompiler,
	state: CliCompatState,
	input: {
		history: readonly ChatMessage[];
		userInput: string;
		previousCheckpointIndex?: number;
		previousCheckpointMessageId?: string;
		maxContextTokens?: number;
	},
): Promise<CompiledPrompt> {
	const cbsContext = {
		char: state.cbsCharacter.name,
		user: state.userName,
		now: state.sessionCreatedAt,
	};

	const worldInfoRegex = state.regexScripts.filter((s) => !s.disabled && s.placement.includes("world_info"));
	const transformLorebookContent =
		worldInfoRegex.length > 0
			? (content: string): string =>
					applyRegexScripts(content, worldInfoRegex, {
						placement: "world_info",
						isPrompt: true,
						cbsContext,
					})
			: undefined;

	const promptOnlyRegex = state.regexScripts.filter(
		(s) => !s.disabled && s.promptOnly && (s.placement.includes("user_input") || s.placement.includes("ai_output")),
	);
	let promptHistory: ChatMessage[] = [...input.history];
	let promptUserInput = input.userInput;
	if (promptOnlyRegex.length > 0) {
		const hasUserInput = Boolean(input.userInput.trim());
		const depthOffset = hasUserInput ? 1 : 0;
		const visibleHistory = input.history.filter((m) => !m.isHidden && m.role !== "system");
		promptHistory = input.history.map((msg) => {
			if (msg.isHidden || msg.role === "system") return msg;
			const visibleIdx = visibleHistory.indexOf(msg);
			const depth = visibleIdx >= 0 ? Math.max(0, visibleHistory.length - 1 - visibleIdx + depthOffset) : undefined;
			const activeText = getActiveMessageText(msg);
			const regexed = applyRegexScripts(activeText, promptOnlyRegex, {
				placement: msg.role === "user" ? "user_input" : "ai_output",
				characterOverride: msg.name ?? (msg.role === "user" ? state.userName : state.cbsCharacter.name),
				isPrompt: true,
				isMarkdown: false,
				depth,
				cbsContext,
			});
			return regexed === activeText && regexed === msg.content ? msg : withUpdatedActiveMessageText(msg, regexed);
		});
		if (hasUserInput) {
			promptUserInput = applyRegexScripts(input.userInput, promptOnlyRegex, {
				placement: "user_input",
				characterOverride: state.userName,
				isPrompt: true,
				isMarkdown: false,
				depth: 0,
				cbsContext,
			});
		}
	}

	const templatePlugin = new PromptTemplatePlugin({
		userName: state.userName,
		getCharacter: () => state.cbsCharacter,
		getPreset: () => state.preset,
		getLorebooks: () => state.lorebooks,
	});

	const compiled = await templatePlugin.compileWithTemplates({
		character: state.cbsCharacter,
		preset: state.preset,
		lorebooks: state.lorebooks,
		history: promptHistory,
		userInput: promptUserInput,
		variables: state.variables,
		options: {
			skipEmbeddedCharacterBook: true,
			...(input.previousCheckpointIndex !== undefined
				? { previousCheckpointIndex: input.previousCheckpointIndex }
				: {}),
			...(input.previousCheckpointMessageId ? { previousCheckpointMessageId: input.previousCheckpointMessageId } : {}),
			...(input.maxContextTokens !== undefined ? { maxContextTokens: input.maxContextTokens } : {}),
			...(transformLorebookContent ? { transformLorebookContent } : {}),
		},
	});

	if (state.regexScripts.length > 0) {
		for (const block of compiled.tier2.blocks) {
			block.content = applyRegexScripts(block.content, state.regexScripts, {
				stage: "editprocess",
				isPrompt: true,
				cbsContext,
			});
		}
		const tier2Tokens = estimateMessagesTokens(compiled.tier2.blocks);
		compiled.tier2.estimatedTokens = tier2Tokens;
		compiled.fullCanonical = canonicalizeMessages(compiled.allMessages);
		compiled.totalEstimatedTokens = compiled.tier0.estimatedTokens + compiled.tier1.estimatedTokens + tier2Tokens;
	}

	return compiled;
}
