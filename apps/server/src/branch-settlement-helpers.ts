import { createHash } from "node:crypto";
import type { ChatMessage, ChatSession, ChatSwipe, TurnSettlement, VariableMap } from "@pi-sillytavern/core";
import {
	type CompiledPrompt,
	canonicalizeMessages,
	estimateMessagesTokens,
	type PromptMessage,
	sha256Hex,
} from "@pi-sillytavern/prompt-engine";

export interface MessageRevision {
	swipeId: number;
	swipeUid?: string;
	contentHash: string;
}

function getActiveSwipe(msg: Pick<ChatMessage, "swipeId" | "swipes">): ChatSwipe | undefined {
	if (msg.swipes.length > 0 && msg.swipeId >= 0 && msg.swipeId < msg.swipes.length) {
		return msg.swipes[msg.swipeId];
	}
	return undefined;
}

export function getActiveSwipeContent(msg: Pick<ChatMessage, "swipeId" | "content" | "swipes">): string {
	const activeSwipe = getActiveSwipe(msg);
	return activeSwipe ? activeSwipe.content : msg.content;
}

/**
 * Computes a revision fingerprint for the currently active swipe/content of a message
 * so `TurnSettlement` records are cryptographically bound to a specific swipe revision.
 */
export function computeMessageRevision(msg: Pick<ChatMessage, "swipeId" | "content" | "swipes">): MessageRevision {
	const activeSwipe = getActiveSwipe(msg);
	const activeContent = activeSwipe ? activeSwipe.content : msg.content;
	const contentHash = createHash("sha256").update(activeContent).digest("hex");
	return {
		swipeId: msg.swipeId,
		...(activeSwipe?.id ? { swipeUid: activeSwipe.id } : {}),
		contentHash,
	};
}

export function isSameMessageRevision(a: MessageRevision, b: MessageRevision): boolean {
	if (a.swipeId !== b.swipeId) return false;
	if (a.contentHash !== b.contentHash) return false;
	if (a.swipeUid !== undefined && b.swipeUid !== undefined && a.swipeUid !== b.swipeUid) {
		return false;
	}
	return true;
}

/**
 * Validates that a `TurnSettlement` still matches the active swipe and content revision of `msg`.
 */
export function isSettlementValidForMessage(
	settlement: TurnSettlement | undefined,
	msg: Pick<ChatMessage, "id" | "swipeId" | "content" | "swipes"> | undefined,
): boolean {
	if (!settlement || !msg) return false;
	if (settlement.turnMessageId !== msg.id) return false;
	const rev = computeMessageRevision(msg);
	if (settlement.swipeId !== undefined && settlement.swipeId !== rev.swipeId) return false;
	if (settlement.swipeUid !== undefined && rev.swipeUid !== undefined && settlement.swipeUid !== rev.swipeUid) {
		return false;
	}
	if (settlement.contentHash !== undefined && settlement.contentHash !== rev.contentHash) return false;
	return true;
}

/**
 * Validates a session's `latestSettlement` against the live messages array and returns
 * the validated settlement and derived `suggestedOptions` (clearing stale suggestions
 * when the settled message was deleted, edited, or swiped away).
 */
export function resolveValidSessionSettlement(session: Pick<ChatSession, "messages" | "latestSettlement">): {
	latestSettlement: TurnSettlement | null;
	suggestedOptions: string[];
} {
	const rawLatest = session.latestSettlement;
	const settledMsg = rawLatest ? session.messages.find((m) => m.id === rawLatest.turnMessageId) : undefined;
	const validLatest =
		rawLatest && settledMsg && isSettlementValidForMessage(rawLatest, settledMsg) ? structuredClone(rawLatest) : null;
	return {
		latestSettlement: validLatest,
		suggestedOptions: validLatest ? [...validLatest.suggestedOptions] : [],
	};
}

/**
 * Returns a cloned metadata bag with any stale `settlement` entry removed.
 * Returns `undefined` when no other metadata keys remain so JSONL `updateMessage` clears `metadata`.
 */
export function stripStaleSettlementMetadata(
	metadata: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined {
	if (!metadata || !Object.hasOwn(metadata, "settlement")) {
		return metadata ? structuredClone(metadata) : undefined;
	}
	const next: Record<string, unknown> = {};
	for (const [key, value] of Object.entries(metadata)) {
		if (key === "settlement") continue;
		next[key] = structuredClone(value);
	}
	return Object.keys(next).length > 0 ? next : undefined;
}

function isPlainVariableMap(value: unknown): value is VariableMap {
	return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/**
 * Attaches a fork-point chat variable snapshot onto a metadata bag without mutating the input.
 */
export function withChatVariablesSnapshot(
	metadata: Record<string, unknown> | undefined,
	chatVariables: VariableMap,
): Record<string, unknown> {
	return {
		...(metadata ? structuredClone(metadata) : {}),
		chatVariablesSnapshot: structuredClone(chatVariables),
	};
}

/**
 * Applies a committed `TurnSettlement` (and optional post-settlement `chatVariablesSnapshot`
 * when settling the latest turn) onto both message-level metadata and the active swipe's
 * metadata in lockstep so `resolveForkVariables()` never reads a stale pre-settlement snapshot.
 */
export function applySettlementToMessage(
	msg: Pick<ChatMessage, "metadata" | "swipes" | "swipeId">,
	settlement: TurnSettlement,
	nextVariables?: VariableMap,
): { metadata: Record<string, unknown>; swipes: ChatSwipe[] } {
	const applyToBag = (bag: Record<string, unknown> | undefined): Record<string, unknown> => ({
		...(bag ? structuredClone(bag) : {}),
		settlement,
		...(nextVariables ? { chatVariablesSnapshot: structuredClone(nextVariables) } : {}),
	});
	const metadata = applyToBag(msg.metadata);
	const swipes = msg.swipes.map((sw, idx) =>
		idx === msg.swipeId
			? {
					...sw,
					metadata: applyToBag(sw.metadata),
				}
			: sw,
	);
	return { metadata, swipes };
}

/**
 * Resolves the chat-scoped variable map to copy when forking `source` at `cutIndex`
 * (`source.messages.slice(0, cutIndex)`).
 *
 * - If forking at the tail (`cutIndex >= source.messages.length`), uses `source.variables`.
 * - If forking at an earlier message, walks backwards from `cutIndex - 1` looking for the most
 *   recent `chatVariablesSnapshot` recorded on the active swipe or message metadata so post-fork
 *   variable mutations from later turns never leak into the forked branch.
 * - Falls back cleanly to `source.variables` when no fork-point snapshot metadata is present.
 */
export function resolveForkVariables(source: ChatSession, cutIndex: number): VariableMap {
	if (cutIndex >= source.messages.length) {
		return structuredClone(source.variables);
	}

	for (let i = Math.min(cutIndex, source.messages.length) - 1; i >= 0; i--) {
		const msg = source.messages[i];
		const activeSwipe = getActiveSwipe(msg);
		const swipeSnapshot = activeSwipe?.metadata?.chatVariablesSnapshot;
		if (isPlainVariableMap(swipeSnapshot)) {
			return structuredClone(swipeSnapshot);
		}
		const msgSnapshot = msg.metadata?.chatVariablesSnapshot;
		if (isPlainVariableMap(msgSnapshot)) {
			return structuredClone(msgSnapshot);
		}
	}

	return {};
}

/**
 * Builds the standalone Tier 2 settlement prompt for a target turn index without touching Tier 0/1 history.
 */
export function buildSettlementCompiledPrompt(session: ChatSession, targetIdx: number): CompiledPrompt {
	const recentTurns = session.messages.slice(Math.max(0, targetIdx - 3), targetIdx + 1);
	const transcript = recentTurns
		.map((m, offset) => `[Turn ${Math.max(0, targetIdx - 3) + offset + 1} · ${m.role}]\n${getActiveSwipeContent(m)}`)
		.join("\n\n");

	const settlementBlocks: PromptMessage[] = [
		{
			role: "system",
			content:
				"You are a background roleplay state settlement engine. Analyze the latest turn and current state variables, then return ONLY a valid JSON object with keys `mvuUpdates` (an object of updated state variables) and `suggestedOptions` (an array of 2-4 concise suggested next player actions). Do not include prose outside JSON.",
			tier: 2,
			source: "settlement.system",
		},
		{
			role: "user",
			content: [
				`Current Chat Variables:\n${JSON.stringify(session.variables)}`,
				...(session.guide?.trim() ? [`Session Guide:\n${session.guide.trim()}`] : []),
				`Recent Verbatim Turns:\n${transcript}`,
			].join("\n\n"),
			tier: 2,
			source: "settlement.input",
		},
	];

	const emptyCanonical = canonicalizeMessages([]);
	const emptyHash = sha256Hex(emptyCanonical);
	const fullCanonical = canonicalizeMessages(settlementBlocks);
	const tier2Tokens = estimateMessagesTokens(settlementBlocks);
	return {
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
			blocks: settlementBlocks,
			triggeredLorebookIds: [],
			estimatedTokens: tier2Tokens,
		},
		allMessages: settlementBlocks,
		stablePrefixEndIndex: 0,
		stablePrefixCanonical: emptyCanonical,
		stablePrefixHash: emptyHash,
		fullCanonical,
		cacheablePrefixTokens: 0,
		totalEstimatedTokens: tier2Tokens,
		warnings: [],
	};
}
