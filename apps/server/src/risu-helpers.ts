import type {
	CharacterCard,
	ChatMessage,
	ChatSession,
	MessageRole,
	ScopedVariables,
	VariableMap,
} from "@pi-sillytavern/core";
import type { FileDataStore } from "./store.ts";

export function toCbsVariables(vars: Record<string, unknown>): Record<string, string | number | boolean> {
	const out: Record<string, string | number | boolean> = {};
	for (const [k, v] of Object.entries(vars)) {
		if (typeof v === "string" || typeof v === "number" || typeof v === "boolean") {
			out[k] = v;
		} else if (v !== null && v !== undefined) {
			out[k] = JSON.stringify(v);
		}
	}
	return out;
}

/**
 * Seeds `character.extensions?.risuai?.defaultVariables` into `variables.chat`
 * without overwriting keys that are already set.
 */
export function seedRisuDefaultVariables(character: CharacterCard, variables: ScopedVariables): boolean {
	const risuai = character.extensions?.risuai;
	if (!risuai || typeof risuai !== "object" || Array.isArray(risuai)) {
		return false;
	}
	const raw = (risuai as Record<string, unknown>).defaultVariables;
	if (raw === undefined || raw === null) {
		return false;
	}

	let changed = false;
	if (typeof raw === "string") {
		for (const rawLine of raw.split(/\r?\n/)) {
			const line = rawLine.trim();
			if (!line || line.startsWith("#")) continue;
			const eqIdx = line.indexOf("=");
			const colonIdx = line.indexOf(":");
			const sepIdx = eqIdx >= 0 ? eqIdx : colonIdx;
			if (sepIdx <= 0) continue;
			const key = line.slice(0, sepIdx).trim();
			const value = line.slice(sepIdx + 1).trim();
			if (key && variables.chat[key] === undefined) {
				variables.chat[key] = value;
				changed = true;
			}
		}
	} else if (typeof raw === "object" && !Array.isArray(raw)) {
		for (const [key, val] of Object.entries(raw as Record<string, unknown>)) {
			if (key && variables.chat[key] === undefined && val !== undefined) {
				variables.chat[key] = val;
				changed = true;
			}
		}
	}

	return changed;
}

function encodeAssetPath(assetPath: string): string {
	return assetPath
		.replace(/^\/+/, "")
		.split("/")
		.filter(Boolean)
		.map((seg) => encodeURIComponent(seg))
		.join("/");
}

/**
 * Builds a CBS `resolveAsset` callback mapping character asset names to
 * `/api/assets/<characterId>/<assetPath>` URLs.
 */
export function createAssetResolver(character: CharacterCard): (name: string) => string | undefined {
	const charSegment = encodeURIComponent(character.id);
	const byName = new Map<string, string>();

	if (Array.isArray(character.assets)) {
		for (const asset of character.assets) {
			if (!asset || typeof asset.uri !== "string" || !asset.uri.trim()) continue;
			const rawUri = asset.uri.trim();
			if (rawUri.startsWith("http://") || rawUri.startsWith("https://") || rawUri.startsWith("data:")) {
				if (asset.name) {
					byName.set(asset.name, rawUri);
					byName.set(asset.name.toLowerCase(), rawUri);
				}
				continue;
			}
			const cleanPath = rawUri.replace(/^embed(?:ed|ded):\/\//i, "").replace(/^ccdefault:/i, "");
			if (!cleanPath) continue;
			const url = `/api/assets/${charSegment}/${encodeAssetPath(cleanPath)}`;
			if (asset.name) {
				byName.set(asset.name, url);
				byName.set(asset.name.toLowerCase(), url);
				if (asset.ext && !asset.name.includes(".")) {
					byName.set(`${asset.name}.${asset.ext}`, url);
					byName.set(`${asset.name}.${asset.ext}`.toLowerCase(), url);
				}
			}
		}
	}

	return (name: string): string | undefined => {
		const trimmed = name.trim();
		if (!trimmed) return undefined;
		const matched = byName.get(trimmed) ?? byName.get(trimmed.toLowerCase());
		if (matched) return matched;
		return `/api/assets/${charSegment}/${encodeAssetPath(trimmed)}`;
	};
}

export interface MessageSnapshotEntry {
	content: string;
	role: MessageRole;
}

export function snapshotMessages(messages: readonly ChatMessage[]): Map<string, MessageSnapshotEntry> {
	const map = new Map<string, MessageSnapshotEntry>();
	for (const msg of messages) {
		map.set(msg.id, { content: msg.content, role: msg.role });
	}
	return map;
}

export async function syncTriggerMutations(
	store: FileDataStore,
	chatId: string,
	session: ChatSession,
	chatVars: VariableMap,
	prevVarsJson: string,
	prevMessages: Map<string, MessageSnapshotEntry>,
	globalVars?: VariableMap,
	prevGlobalVarsJson?: string,
): Promise<void> {
	if (JSON.stringify(chatVars) !== prevVarsJson) {
		const now = Date.now();
		session.variables = { ...chatVars };
		await store.chatStore.replaceVariables(chatId, chatVars, "chat", now);
		session.updatedAt = Math.max(session.updatedAt, now);
	}

	if (globalVars && prevGlobalVarsJson !== undefined && JSON.stringify(globalVars) !== prevGlobalVarsJson) {
		await store.saveGlobalVariables(globalVars);
	}

	const currentIds = new Set(session.messages.map((m) => m.id));
	for (const prevId of prevMessages.keys()) {
		if (!currentIds.has(prevId)) {
			const now = Date.now();
			await store.chatStore.deleteMessage(chatId, prevId, now);
			session.updatedAt = Math.max(session.updatedAt, now);
		}
	}

	for (const msg of session.messages) {
		const prev = prevMessages.get(msg.id);
		if (!prev) {
			await store.chatStore.appendMessage(chatId, msg, msg.createdAt);
			session.updatedAt = Math.max(session.updatedAt, msg.createdAt);
		} else if (prev.content !== msg.content || prev.role !== msg.role) {
			const now = Date.now();
			await store.chatStore.updateMessage(
				chatId,
				msg.id,
				{
					content: msg.content,
					role: msg.role,
					swipes: msg.swipes,
				},
				now,
			);
			session.updatedAt = Math.max(session.updatedAt, now);
		}
	}
}
