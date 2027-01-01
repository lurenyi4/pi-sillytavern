import type { ChatMessage } from "@pi-sillytavern/core";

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
	previousMessages: readonly ChatMessage[],
	nextMessages: readonly ChatMessage[],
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
