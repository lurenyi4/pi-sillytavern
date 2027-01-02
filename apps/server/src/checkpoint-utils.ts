export interface CheckpointMessageSnapshot {
	id: string;
	isHidden?: boolean;
}

/**
 * Captures an immutable snapshot of message identity and visibility (`id`, `isHidden`)
 * so in-place mutations (such as `/hide`, `/unhide`, or iframe RPC `setChatMessages`
 * setting `target.isHidden = patch.is_hidden`) cannot alias pre-mutation visibility state.
 */
export function snapshotCheckpointMessages(
	messages: readonly CheckpointMessageSnapshot[],
): CheckpointMessageSnapshot[] {
	return messages.map((m) => ({ id: m.id, isHidden: m.isHidden }));
}

/**
 * Adjusts a sticky Tier 1 compaction `checkpointIndex` across message mutations
 * (single delete, batch delete, hide/unhide, slash/RPC mutations, or `cutchat` triggers).
 *
 * Tracks the first live visible message at `prevVisible[checkpointIndex]` (or the first
 * surviving live visible message after it if the anchor itself was removed/hidden) and
 * returns its new index in `nextVisible`, preventing stale offsets from silently dropping
 * live messages or breaking KV-cache prefix stability.
 */
export function adjustCheckpointIndex(
	previousMessages: readonly CheckpointMessageSnapshot[],
	nextMessages: readonly CheckpointMessageSnapshot[],
	checkpointIndex: number,
): number {
	if (!Number.isFinite(checkpointIndex) || checkpointIndex <= 0) {
		return 0;
	}
	const prevCheckpoint = Math.floor(checkpointIndex);
	const prevVisible = previousMessages.filter((m) => !m.isHidden);
	const nextVisible = nextMessages.filter((m) => !m.isHidden);

	if (nextVisible.length === 0) {
		return 0;
	}

	const nextIndexById = new Map<string, number>();
	for (let i = 0; i < nextVisible.length; i++) {
		nextIndexById.set(nextVisible[i].id, i);
	}

	if (prevCheckpoint < prevVisible.length) {
		for (let i = prevCheckpoint; i < prevVisible.length; i++) {
			const mappedIdx = nextIndexById.get(prevVisible[i].id);
			if (mappedIdx !== undefined) {
				return mappedIdx;
			}
		}
		// All previously live messages were deleted/hidden: reset so remaining earlier history is visible
		return 0;
	}

	// Defensive fallback if prevCheckpoint was already at/past prevVisible.length
	return nextVisible.length < prevCheckpoint ? 0 : prevCheckpoint;
}

export interface CheckpointAnchorState {
	checkpointIndex: number;
	checkpointMessageId?: string;
}

/**
 * Resolves the updated `(checkpointIndex, checkpointMessageId)` anchor across message mutations.
 *
 * When `checkpointMessageId` is present, tracks that exact message ID in `nextVisible` (or the
 * first surviving visible message after it in `previousMessages` if the anchor itself was
 * deleted or hidden). This keeps the checkpoint anchored in message-identity space even when
 * earlier messages become empty after prompt-only regex filtering.
 */
export function resolveNextCheckpointAnchor(
	previousMessages: readonly CheckpointMessageSnapshot[],
	nextMessages: readonly CheckpointMessageSnapshot[],
	checkpointIndex: number,
	checkpointMessageId?: string,
): CheckpointAnchorState {
	const nextVisible = nextMessages.filter((m) => !m.isHidden);
	if (nextVisible.length === 0) {
		return { checkpointIndex: 0, checkpointMessageId: undefined };
	}

	if (checkpointMessageId) {
		const nextIndexById = new Map<string, number>();
		for (let i = 0; i < nextVisible.length; i++) {
			nextIndexById.set(nextVisible[i].id, i);
		}
		const directIdx = nextIndexById.get(checkpointMessageId);
		if (directIdx !== undefined) {
			return {
				checkpointIndex: directIdx,
				checkpointMessageId: directIdx > 0 ? checkpointMessageId : undefined,
			};
		}
		const prevPos = previousMessages.findIndex((m) => m.id === checkpointMessageId);
		if (prevPos >= 0) {
			for (let i = prevPos + 1; i < previousMessages.length; i++) {
				const mappedIdx = nextIndexById.get(previousMessages[i].id);
				if (mappedIdx !== undefined) {
					return {
						checkpointIndex: mappedIdx,
						checkpointMessageId: mappedIdx > 0 ? previousMessages[i].id : undefined,
					};
				}
			}
			return { checkpointIndex: 0, checkpointMessageId: undefined };
		}
	}

	const nextIndex = adjustCheckpointIndex(previousMessages, nextMessages, checkpointIndex);
	return {
		checkpointIndex: nextIndex,
		checkpointMessageId: nextIndex > 0 ? nextVisible[nextIndex]?.id : undefined,
	};
}
