import type {
	CharacterCard,
	ChatMessage,
	ChatSession,
	Lorebook,
	RegexScript,
	ScopedVariables,
	VariableMap,
} from "@pi-sillytavern/core";
import type { InMemoryTavernHost, SlashRunnerPromptInjection } from "@pi-sillytavern/plugin-compat";
import {
	captureLorebookAndRegexSnapshot,
	persistLorebookMutations,
	persistRegexScriptMutations,
} from "./rpc-persistence.ts";
import type { FileDataStore } from "./store.ts";

/**
 * Synchronizes all 5 variable scopes in place, removing deleted keys before assigning updated ones.
 */
export function syncScopedVariablesInPlace(
	target: ScopedVariables,
	next: ScopedVariables,
	session?: ChatSession,
): void {
	for (const scope of ["chat", "global", "character", "preset", "message"] as const) {
		const dst = target[scope];
		const src = next[scope];
		if (dst === src) continue;
		for (const key of Object.keys(dst)) {
			if (!(key in src)) delete dst[key];
		}
		Object.assign(dst, src);
	}
	if (session) {
		session.variables = target.chat;
	}
}

/**
 * Copies mutated lorebooks and regex scripts from a live `InMemoryTavernHost` back into
 * the active turn context so subsequent prompt compilation and staged commit see them.
 */
export function syncHostLorebooksAndRegexToContext(
	host: InMemoryTavernHost,
	context: { character: CharacterCard; lorebooks: Lorebook[]; regexScripts?: RegexScript[] },
): void {
	const nextLorebooks = host.getLorebooks();
	context.lorebooks.splice(0, context.lorebooks.length, ...nextLorebooks);
	if (context.character.characterBook) {
		const charBookId = context.character.characterBook.id;
		const charBookName = context.character.characterBook.name;
		const updatedCharBook = nextLorebooks.find((b) => b.id === charBookId || b.name === charBookName);
		if (updatedCharBook) {
			context.character.characterBook = updatedCharBook;
		}
	}
	if (context.regexScripts) {
		const nextRegex = host.getRegexScripts();
		context.regexScripts.splice(0, context.regexScripts.length, ...nextRegex);
	}
}

function ignoreEnoent(error: unknown): void {
	if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") {
		throw error;
	}
}

function isOrderPreservedWithTailAppends(prevOrder: readonly string[], nextMessages: readonly ChatMessage[]): boolean {
	const nextIds = new Set(nextMessages.map((m) => m.id));
	const survivingPrev = prevOrder.filter((id) => nextIds.has(id));
	if (survivingPrev.length === 0) return true;
	for (let i = 0; i < survivingPrev.length; i++) {
		if (nextMessages[i]?.id !== survivingPrev[i]) {
			return false;
		}
	}
	return true;
}

function messagesEqual(a: ChatMessage, b: ChatMessage): boolean {
	return (
		a.content === b.content &&
		a.name === b.name &&
		a.role === b.role &&
		a.swipeId === b.swipeId &&
		a.reasoning === b.reasoning &&
		a.isHidden === b.isHidden &&
		JSON.stringify(a.swipes) === JSON.stringify(b.swipes) &&
		JSON.stringify(a.variables ?? {}) === JSON.stringify(b.variables ?? {})
	);
}

/**
 * Reconciles `store.chatStore` on disk from `diskMessages` to `targetMessages`,
 * handling updates, appends, deletes, and reorders (`insertChat`/`cutChat`/`setFullChat`)
 * while preserving `ENOENT` safety on concurrent chat deletion.
 */
export async function reconcileMessagesToDisk(
	store: FileDataStore,
	chatId: string,
	diskMessages: readonly ChatMessage[],
	targetMessages: readonly ChatMessage[],
): Promise<boolean> {
	const prevOrder = diskMessages.map((m) => m.id);
	const prevById = new Map(diskMessages.map((m) => [m.id, m]));
	let mutated = false;

	if (!isOrderPreservedWithTailAppends(prevOrder, targetMessages)) {
		for (const prevId of prevOrder) {
			await store.chatStore.deleteMessage(chatId, prevId).catch(ignoreEnoent);
			mutated = true;
		}
		for (const msg of targetMessages) {
			await store.chatStore.appendMessage(chatId, msg, msg.createdAt).catch(ignoreEnoent);
			mutated = true;
		}
		return mutated;
	}

	const nextIds = new Set(targetMessages.map((m) => m.id));
	for (const prevId of prevOrder) {
		if (!nextIds.has(prevId)) {
			await store.chatStore.deleteMessage(chatId, prevId).catch(ignoreEnoent);
			mutated = true;
		}
	}

	for (const msg of targetMessages) {
		const prev = prevById.get(msg.id);
		if (!prev) {
			await store.chatStore.appendMessage(chatId, msg, msg.createdAt).catch(ignoreEnoent);
			mutated = true;
			continue;
		}
		if (!messagesEqual(prev, msg)) {
			await store.chatStore
				.updateMessage(chatId, msg.id, {
					content: msg.content,
					name: msg.name,
					role: msg.role,
					swipeId: msg.swipeId,
					swipes: msg.swipes,
					variables: msg.variables ? structuredClone(msg.variables) : {},
					reasoning: msg.reasoning,
					isHidden: msg.isHidden,
				})
				.catch(ignoreEnoent);
			mutated = true;
		}
	}
	return mutated;
}

export interface TurnStagingController {
	recordDiskAppend(msg: ChatMessage): void;
	recordDiskUpdate(msg: ChatMessage): void;
	commit(): Promise<void>;
	rollback(): Promise<void>;
}

/**
 * Captures pre-turn messages, all 4 variable scopes, dynamic injections, lorebooks,
 * regex scripts, and checkpoint index so that staged `editInput` / `input` / `editOutput`
 * mutations are atomically committed on turn success (or `stopped: true`) and completely
 * rolled back on error or abort.
 */
export function createTurnStagingController(params: {
	store: FileDataStore;
	chatId: string;
	session: ChatSession;
	character: CharacterCard;
	presetId?: string;
	lorebooks: Lorebook[];
	regexScripts: RegexScript[];
	variables: ScopedVariables;
	chatState: {
		checkpointIndex: number;
		checkpointMessageId?: string;
		dynamicInjections: SlashRunnerPromptInjection[];
		tavernRuntime?: { host: InMemoryTavernHost };
	};
}): TurnStagingController {
	const { store, chatId, session, character, presetId, lorebooks, regexScripts, variables, chatState } = params;
	const characterId = character.id;

	const preTurnMessages: ChatMessage[] = structuredClone(session.messages);
	let diskMessages: ChatMessage[] = structuredClone(session.messages);
	const preTurnCheckpointIndex = chatState.checkpointIndex;
	const preTurnCheckpointMessageId = chatState.checkpointMessageId;
	const preTurnDynamicInjections = structuredClone(chatState.dynamicInjections);
	const preTurnLorebooks = structuredClone(lorebooks);
	const preTurnCharacterBook = character.characterBook ? structuredClone(character.characterBook) : undefined;
	const preTurnRegexScripts = structuredClone(regexScripts);
	const preTurnLorebookAndRegex = captureLorebookAndRegexSnapshot(character, lorebooks, regexScripts, presetId);
	const preTurnVars: {
		chat: VariableMap;
		global: VariableMap;
		character: VariableMap;
		preset: VariableMap;
		chatJson: string;
		globalJson: string;
		characterJson: string;
		presetJson: string;
	} = {
		chat: structuredClone(variables.chat),
		global: structuredClone(variables.global),
		character: structuredClone(variables.character),
		preset: structuredClone(variables.preset),
		chatJson: JSON.stringify(variables.chat),
		globalJson: JSON.stringify(variables.global),
		characterJson: JSON.stringify(variables.character),
		presetJson: JSON.stringify(variables.preset),
	};

	return {
		recordDiskAppend(msg: ChatMessage): void {
			diskMessages.push(structuredClone(msg));
		},
		recordDiskUpdate(msg: ChatMessage): void {
			const idx = diskMessages.findIndex((m) => m.id === msg.id);
			if (idx >= 0) {
				diskMessages[idx] = structuredClone(msg);
			}
		},
		async commit(): Promise<void> {
			const messagesMutated = await reconcileMessagesToDisk(store, chatId, diskMessages, session.messages);
			if (messagesMutated) {
				diskMessages = structuredClone(session.messages);
				session.updatedAt = Math.max(session.updatedAt, Date.now());
			}
			if (JSON.stringify(variables.chat) !== preTurnVars.chatJson) {
				session.variables = { ...variables.chat };
				await store.chatStore.replaceVariables(chatId, variables.chat, "chat");
			}
			if (JSON.stringify(variables.global) !== preTurnVars.globalJson) {
				variables.global = await store.applySharedVariableDelta(
					"global",
					undefined,
					preTurnVars.global,
					variables.global,
				);
			}
			if (JSON.stringify(variables.character) !== preTurnVars.characterJson) {
				variables.character = await store.applySharedVariableDelta(
					"character",
					characterId,
					preTurnVars.character,
					variables.character,
				);
			}
			if (presetId && JSON.stringify(variables.preset) !== preTurnVars.presetJson) {
				variables.preset = await store.applySharedVariableDelta(
					"preset",
					presetId,
					preTurnVars.preset,
					variables.preset,
				);
			}
			await persistLorebookMutations(store, character, lorebooks, preTurnLorebookAndRegex);
			await persistRegexScriptMutations(store, characterId, presetId, regexScripts, preTurnLorebookAndRegex);
		},
		async rollback(): Promise<void> {
			// Restore in-memory messages and reconcile disk back to preTurnMessages
			session.messages.splice(0, session.messages.length, ...structuredClone(preTurnMessages));
			await reconcileMessagesToDisk(store, chatId, diskMessages, preTurnMessages);
			diskMessages = structuredClone(preTurnMessages);

			const chatMutated = JSON.stringify(variables.chat) !== preTurnVars.chatJson;

			// Discard uncommitted in-memory shared-scope deltas without writing back to disk so
			// concurrent chats' committed updates to global/character/preset scopes are never clobbered.
			variables.chat = structuredClone(preTurnVars.chat);
			variables.global = structuredClone(preTurnVars.global);
			variables.character = structuredClone(preTurnVars.character);
			variables.preset = structuredClone(preTurnVars.preset);
			session.variables = structuredClone(preTurnVars.chat);
			chatState.checkpointIndex = preTurnCheckpointIndex;
			chatState.checkpointMessageId = preTurnCheckpointMessageId;
			chatState.dynamicInjections = structuredClone(preTurnDynamicInjections);
			lorebooks.splice(0, lorebooks.length, ...structuredClone(preTurnLorebooks));
			character.characterBook = preTurnCharacterBook ? structuredClone(preTurnCharacterBook) : undefined;
			regexScripts.splice(0, regexScripts.length, ...structuredClone(preTurnRegexScripts));

			const liveHost = chatState.tavernRuntime?.host;
			if (liveHost) {
				const existingInjectionIds = liveHost.getPromptInjections().map((inj) => inj.id);
				if (existingInjectionIds.length > 0) {
					liveHost.removePromptInjections(existingInjectionIds);
				}
				if (preTurnDynamicInjections.length > 0) {
					liveHost.upsertPromptInjections(structuredClone(preTurnDynamicInjections));
				}
				liveHost.syncContext({ session, character, lorebooks, variables, regexScripts });
			}

			if (chatMutated) {
				await store.chatStore.replaceVariables(chatId, preTurnVars.chat, "chat").catch(ignoreEnoent);
			}
		},
	};
}
