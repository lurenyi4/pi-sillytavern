import {
	type CharacterCard,
	type ChatMessage,
	type ChatSession,
	getCharacterWorldbookBindings,
	type Lorebook,
	type RegexScript,
	type VariableMap,
} from "@pi-sillytavern/core";
import type { InMemoryTavernHost } from "@pi-sillytavern/plugin-compat";
import type { FileDataStore } from "./store.ts";
import { presetScriptOwnerId } from "./store-script-helpers.ts";

interface MessageFullSnapshot {
	id: string;
	content: string;
	name?: string;
	role: ChatMessage["role"];
	swipeId: number;
	swipesJson: string;
	variablesJson: string;
	reasoning?: string;
	isHidden?: boolean;
	metadataJson: string;
}

export interface LorebookAndRegexSnapshot {
	externalLorebooksById: Map<string, { name: string; json: string }>;
	characterBookName?: string;
	characterBookId?: string;
	characterBookJson?: string;
	characterRegexScriptsJson: string;
	presetRegexScriptsJson: string;
	globalRegexScriptsJson: string;
}

export interface RuntimeMutationSnapshot extends LorebookAndRegexSnapshot {
	messageOrder: string[];
	messagesById: Map<string, MessageFullSnapshot>;
	chatVarsJson: string;
	globalVars: VariableMap;
	characterVars: VariableMap;
	presetVars: VariableMap;
	globalVarsJson: string;
	characterVarsJson: string;
	presetVarsJson: string;
}

function partitionRegexScripts(
	scripts: readonly RegexScript[],
	characterId: string,
	presetId?: string,
): { characterScripts: RegexScript[]; presetScripts: RegexScript[]; globalScripts: RegexScript[] } {
	const charScope = `character:${characterId}`;
	const presetScope = presetId ? `preset:${presetId}` : undefined;
	const characterScripts: RegexScript[] = [];
	const presetScripts: RegexScript[] = [];
	const globalScripts: RegexScript[] = [];
	for (const script of scripts) {
		if (script.scope === "global") {
			globalScripts.push(script);
		} else if (presetScope && script.scope === presetScope) {
			presetScripts.push(script);
		} else if (
			!script.scope?.startsWith("module:") &&
			!script.scope?.startsWith("preset:") &&
			(!script.scope || script.scope === charScope)
		) {
			// Module-owned and preset-owned regex scripts stay in their own partition files
			characterScripts.push(script);
		}
	}
	return { characterScripts, presetScripts, globalScripts };
}

function snapshotMessageFull(msg: ChatMessage): MessageFullSnapshot {
	return {
		id: msg.id,
		content: msg.content,
		name: msg.name,
		role: msg.role,
		swipeId: msg.swipeId,
		swipesJson: JSON.stringify(msg.swipes),
		variablesJson: JSON.stringify(msg.variables ?? {}),
		reasoning: msg.reasoning,
		isHidden: msg.isHidden,
		metadataJson: JSON.stringify(msg.metadata ?? null),
	};
}

export function captureLorebookAndRegexSnapshot(
	character: CharacterCard,
	externalLorebooks: readonly Lorebook[],
	regexScripts: readonly RegexScript[],
	presetId?: string,
): LorebookAndRegexSnapshot {
	const externalLorebooksById = new Map<string, { name: string; json: string }>();
	for (const book of externalLorebooks) {
		externalLorebooksById.set(book.id, { name: book.name, json: JSON.stringify(book) });
	}
	const {
		characterScripts: initCharRegex,
		presetScripts: initPresetRegex,
		globalScripts: initGlobalRegex,
	} = partitionRegexScripts(regexScripts, character.id, presetId);
	return {
		externalLorebooksById,
		characterBookName: character.characterBook?.name,
		characterBookId: character.characterBook?.id,
		characterBookJson: character.characterBook ? JSON.stringify(character.characterBook) : undefined,
		characterRegexScriptsJson: JSON.stringify(initCharRegex),
		presetRegexScriptsJson: JSON.stringify(initPresetRegex),
		globalRegexScriptsJson: JSON.stringify(initGlobalRegex),
	};
}

/**
 * Captures a complete pre-execution snapshot of messages, variables, lorebooks,
 * and regex scripts before running an iframe RPC or slash command.
 */
export function captureRuntimeSnapshot(
	session: ChatSession,
	host: InMemoryTavernHost,
	character: CharacterCard,
	externalLorebooks: readonly Lorebook[],
	presetId?: string,
): RuntimeMutationSnapshot {
	const messagesById = new Map<string, MessageFullSnapshot>();
	const messageOrder: string[] = [];
	for (const msg of session.messages) {
		messageOrder.push(msg.id);
		messagesById.set(msg.id, snapshotMessageFull(msg));
	}

	const vars = host.getVariables();
	const lorebookAndRegex = captureLorebookAndRegexSnapshot(
		character,
		externalLorebooks,
		host.getRegexScripts(),
		presetId,
	);

	return {
		messageOrder,
		messagesById,
		chatVarsJson: JSON.stringify(vars.chat),
		globalVars: structuredClone(vars.global),
		characterVars: structuredClone(vars.character),
		presetVars: structuredClone(vars.preset),
		globalVarsJson: JSON.stringify(vars.global),
		characterVarsJson: JSON.stringify(vars.character),
		presetVarsJson: JSON.stringify(vars.preset),
		...lorebookAndRegex,
	};
}

function isOrderPreservedWithTailAppends(
	prevOrder: readonly string[],
	currentMessages: readonly ChatMessage[],
): boolean {
	const currentIds = new Set(currentMessages.map((m) => m.id));
	const survivingPrev = prevOrder.filter((id) => currentIds.has(id));
	if (survivingPrev.length === 0) return true;

	// All surviving previous IDs must appear at the front of currentMessages in identical order
	for (let i = 0; i < survivingPrev.length; i++) {
		if (currentMessages[i]?.id !== survivingPrev[i]) {
			return false;
		}
	}
	return true;
}

/**
 * Persists all mutations made through `TavernHelper` / `IframeRpcHost` / slash commands
 * back into `FileDataStore` and `JsonlChatStore`.
 */
export async function persistRuntimeMutations(
	store: FileDataStore,
	chatId: string,
	session: ChatSession,
	host: InMemoryTavernHost,
	character: CharacterCard,
	presetId: string | undefined,
	snapshot: RuntimeMutationSnapshot,
): Promise<void> {
	// 1. Variables (chat, global, character, preset)
	const nextVars = host.getVariables();
	if (JSON.stringify(nextVars.chat) !== snapshot.chatVarsJson) {
		session.variables = { ...nextVars.chat };
		await store.chatStore.replaceVariables(chatId, nextVars.chat, "chat");
	}
	if (JSON.stringify(nextVars.global) !== snapshot.globalVarsJson) {
		await store.applySharedVariableDelta("global", undefined, snapshot.globalVars, nextVars.global);
	}
	if (JSON.stringify(nextVars.character) !== snapshot.characterVarsJson) {
		await store.applySharedVariableDelta("character", character.id, snapshot.characterVars, nextVars.character);
	}
	if (presetId && JSON.stringify(nextVars.preset) !== snapshot.presetVarsJson) {
		await store.applySharedVariableDelta("preset", presetId, snapshot.presetVars, nextVars.preset);
	}

	// 2. Messages (add, edit, delete, reorder/rotate)
	// First normalize swipe variables if message-level variables changed
	for (const msg of session.messages) {
		const prev = snapshot.messagesById.get(msg.id);
		if (prev && JSON.stringify(msg.variables ?? {}) !== prev.variablesJson) {
			const clonedMsgVars = structuredClone(msg.variables ?? {});
			msg.swipes = msg.swipes.map((s, i) => (i === msg.swipeId ? { ...s, variables: clonedMsgVars } : s));
		}
	}

	if (!isOrderPreservedWithTailAppends(snapshot.messageOrder, session.messages)) {
		// Reordered (e.g. rotateChatMessages or insert_before): write a single atomic messages_replace record
		await store.chatStore.replaceMessages(chatId, session.messages);
	} else {
		const currentIds = new Set(session.messages.map((m) => m.id));
		for (const prevId of snapshot.messageOrder) {
			if (!currentIds.has(prevId)) {
				await store.chatStore.deleteMessage(chatId, prevId);
			}
		}

		for (const msg of session.messages) {
			const prev = snapshot.messagesById.get(msg.id);
			if (!prev) {
				await store.chatStore.appendMessage(chatId, msg, msg.createdAt);
				continue;
			}
			const nextSwipesJson = JSON.stringify(msg.swipes);
			const nextVarsJson = JSON.stringify(msg.variables ?? {});
			const nextMetadataJson = JSON.stringify(msg.metadata ?? null);
			if (
				prev.content !== msg.content ||
				prev.name !== msg.name ||
				prev.role !== msg.role ||
				prev.swipeId !== msg.swipeId ||
				prev.swipesJson !== nextSwipesJson ||
				prev.variablesJson !== nextVarsJson ||
				prev.reasoning !== msg.reasoning ||
				prev.isHidden !== msg.isHidden ||
				prev.metadataJson !== nextMetadataJson
			) {
				await store.chatStore.updateMessage(chatId, msg.id, {
					content: msg.content,
					name: msg.name,
					role: msg.role,
					swipeId: msg.swipeId,
					swipes: msg.swipes,
					variables: msg.variables ? structuredClone(msg.variables) : {},
					reasoning: msg.reasoning,
					isHidden: msg.isHidden,
					metadata: msg.metadata !== undefined ? structuredClone(msg.metadata) : undefined,
				});
			}
		}
	}

	// 3. Lorebooks / Worldbooks (create, update, delete)
	await persistLorebookMutations(store, character, host.getLorebooks(), snapshot);

	// 4. Regex scripts (`replaceTavernRegexes`) — strictly partitioned by owning scope
	await persistRegexScriptMutations(store, character.id, presetId, host.getRegexScripts(), snapshot);
}

export async function persistLorebookMutations(
	store: FileDataStore,
	character: CharacterCard,
	currentLorebooks: readonly Lorebook[],
	snapshot: LorebookAndRegexSnapshot,
): Promise<void> {
	const currentById = new Map<string, Lorebook>();
	const currentByName = new Map<string, Lorebook>();
	for (const book of currentLorebooks) {
		currentById.set(book.id, book);
		currentByName.set(book.name, book);
	}

	const primaryRef = getCharacterWorldbookBindings(character).primary;
	const primaryRefLower = primaryRef?.trim().toLowerCase();

	for (const book of currentLorebooks) {
		const matchesPrimaryRef =
			primaryRef !== null &&
			(book.id === primaryRef ||
				book.name === primaryRef ||
				(primaryRefLower !== undefined && book.name.trim().toLowerCase() === primaryRefLower));
		const matchesSnapshotCharBook =
			(snapshot.characterBookId !== undefined && book.id === snapshot.characterBookId) ||
			(snapshot.characterBookId === undefined &&
				snapshot.characterBookName !== undefined &&
				book.name === snapshot.characterBookName);
		const isBoundCharBook = matchesPrimaryRef || matchesSnapshotCharBook;

		const prevExternal = snapshot.externalLorebooksById.get(book.id);
		const bookJson = JSON.stringify(book);
		const changedExternal = !prevExternal || prevExternal.json !== bookJson;

		if (prevExternal || !isBoundCharBook) {
			if (changedExternal) {
				const saved = await store.saveLorebook(book);
				if (isBoundCharBook && bookJson !== snapshot.characterBookJson) {
					await store.saveCharacter({ ...character, characterBook: saved });
				}
			}
			continue;
		}

		// Legacy embedded characterBook not yet in store
		if (bookJson !== snapshot.characterBookJson) {
			const saved = await store.saveLorebook({
				...book,
				scope: book.scope ?? "character",
				boundCharacterId: book.boundCharacterId ?? character.id,
			});
			await store.saveCharacter({ ...character, characterBook: saved });
		}
	}

	for (const [prevId, prevInfo] of snapshot.externalLorebooksById.entries()) {
		if (!currentById.has(prevId) && !currentByName.has(prevInfo.name)) {
			await store.deleteLorebook(prevId);
		}
	}
}

export async function persistRegexScriptMutations(
	store: FileDataStore,
	characterId: string,
	presetId: string | undefined,
	nextRegexScripts: readonly RegexScript[],
	snapshot: LorebookAndRegexSnapshot,
): Promise<void> {
	const {
		characterScripts: nextCharRegex,
		presetScripts: nextPresetRegex,
		globalScripts: nextGlobalRegex,
	} = partitionRegexScripts(nextRegexScripts, characterId, presetId);
	if (JSON.stringify(nextCharRegex) !== snapshot.characterRegexScriptsJson) {
		const taggedCharRegex: RegexScript[] = nextCharRegex.map((s) => ({
			...s,
			scope: `character:${characterId}` as const,
		}));
		await store.saveRegexScripts(characterId, taggedCharRegex);
	}
	if (presetId && JSON.stringify(nextPresetRegex) !== snapshot.presetRegexScriptsJson) {
		const taggedPresetRegex: RegexScript[] = nextPresetRegex.map((s) => ({
			...s,
			scope: `preset:${presetId}` as const,
		}));
		await store.saveRegexScripts(presetScriptOwnerId(presetId), taggedPresetRegex);
	}
	if (JSON.stringify(nextGlobalRegex) !== snapshot.globalRegexScriptsJson) {
		const taggedGlobalRegex: RegexScript[] = nextGlobalRegex.map((s) => ({
			...s,
			scope: "global" as const,
		}));
		await store.saveRegexScripts("global", taggedGlobalRegex);
	}
}
