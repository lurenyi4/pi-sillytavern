import { type GeminiContent, sha256Hex } from "@pi-sillytavern/prompt-engine";

export function sliceCachedPrefixContents(
	contents: readonly GeminiContent[],
	cachedMessageCount: number,
	lastCachedPartsCount: number,
): { prefix: GeminiContent[]; remainder: GeminiContent[] } | null {
	if (cachedMessageCount === 0) {
		return {
			prefix: [],
			remainder: contents.map((item) => ({ role: item.role, parts: [...item.parts] })),
		};
	}
	if (contents.length < cachedMessageCount) {
		return null;
	}
	const boundaryItem = contents[cachedMessageCount - 1];
	if (boundaryItem.parts.length < lastCachedPartsCount) {
		return null;
	}

	const prefix: GeminiContent[] = contents.slice(0, cachedMessageCount - 1).map((item) => ({
		role: item.role,
		parts: [...item.parts],
	}));
	prefix.push({
		role: boundaryItem.role,
		parts: boundaryItem.parts.slice(0, lastCachedPartsCount),
	});

	const remainder: GeminiContent[] = [];
	if (boundaryItem.parts.length > lastCachedPartsCount) {
		remainder.push({
			role: boundaryItem.role,
			parts: boundaryItem.parts.slice(lastCachedPartsCount),
		});
	}
	for (let i = cachedMessageCount; i < contents.length; i++) {
		remainder.push({ role: contents[i].role, parts: [...contents[i].parts] });
	}
	return { prefix, remainder };
}

export function computePrefixSliceHash(
	systemInstruction: GeminiContent | undefined,
	prefixContents: readonly GeminiContent[],
): string {
	return sha256Hex(
		JSON.stringify({
			systemInstruction: systemInstruction ?? null,
			contents: prefixContents,
		}),
	);
}

export function mergeAlternatingContents(
	head: readonly GeminiContent[],
	tail: readonly GeminiContent[],
): GeminiContent[] {
	if (head.length === 0) {
		return tail.map((item) => ({ role: item.role, parts: [...item.parts] }));
	}
	const merged: GeminiContent[] = head.map((item) => ({
		role: item.role,
		parts: [...item.parts],
	}));
	for (const item of tail) {
		const last = merged[merged.length - 1];
		if (last && last.role === item.role) {
			last.parts = [...last.parts, ...item.parts];
		} else {
			merged.push({ role: item.role, parts: [...item.parts] });
		}
	}
	return merged;
}

export function parseExpireTimeMs(expireTime: string | undefined, fallbackMs: number): number {
	if (!expireTime) return fallbackMs;
	const parsed = Date.parse(expireTime);
	return Number.isFinite(parsed) ? parsed : fallbackMs;
}

export function isStaleCachedContentError(err: unknown): boolean {
	if (!err || typeof err !== "object") return false;
	const record = err as { status?: unknown; statusCode?: unknown; code?: unknown; message?: unknown };
	const status =
		typeof record.status === "number"
			? record.status
			: typeof record.statusCode === "number"
				? record.statusCode
				: typeof record.code === "number"
					? record.code
					: undefined;
	const message = typeof record.message === "string" ? record.message : String(err);
	if (status === 404 || status === 400 || status === 403 || status === 429) {
		return true;
	}
	return (
		/\b(404|400|403|429|NOT_FOUND|INVALID_ARGUMENT|PERMISSION_DENIED|RESOURCE_EXHAUSTED)\b/i.test(message) ||
		/cachedContent|cached content|quota/i.test(message)
	);
}
