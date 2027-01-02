import { randomUUID } from "node:crypto";
import { mkdir, open, readdir, readFile, rename, stat, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { mapWithConcurrency } from "../async-utils.ts";
import type { ChatMessage, ChatSession, TurnSettlement, VariableMap, VariableScope } from "../types.ts";
import { assertValidVariableScope } from "../variables.ts";
import { appendJsonlLineWithTailHeal, rebuildMessageIndexMap } from "./jsonl-tail-heal.ts";

export interface ChatSessionSummary {
	id: string;
	characterId: string;
	presetId?: string;
	title?: string;
	createdAt: number;
	updatedAt: number;
	messageCount: number;
}

interface IndexedSessionSummary extends ChatSessionSummary {
	fileSize?: number;
	fileMtimeMs?: number;
}

const MAX_INDEX_IO_CONCURRENCY = 32;
const FORBIDDEN_CLEARED_KEYS = new Set<string>(["__proto__", "constructor", "prototype", "id", "updatedAt"]);

export interface SessionHeaderRecord {
	type: "session_header";
	version: 1;
	sessionId: string;
	characterId: string;
	presetId?: string;
	title?: string;
	createdAt: number;
	metadata?: Record<string, unknown>;
}

export interface MessageAppendRecord {
	type: "message_append";
	message: ChatMessage;
	timestamp: number;
}

export interface MessageUpdateRecord {
	type: "message_update";
	messageId: string;
	patch: Partial<ChatMessage>;
	clearedFields?: (keyof ChatMessage)[];
	timestamp: number;
}

export interface MessageDeleteRecord {
	type: "message_delete";
	messageId: string;
	timestamp: number;
}

export interface MessagesReplaceRecord {
	type: "messages_replace";
	messages: ChatMessage[];
	timestamp: number;
}

export interface VariablesPatchRecord {
	type: "variables_patch";
	scope: VariableScope;
	patch: VariableMap;
	deletedKeys?: string[];
	timestamp: number;
}

export interface VariablesReplaceRecord {
	type: "variables_replace";
	scope: VariableScope;
	variables: VariableMap;
	timestamp: number;
}

export interface SessionMetaRecord {
	type: "session_meta";
	patch: Partial<Pick<ChatSession, "title" | "presetId" | "metadata">>;
	timestamp: number;
}

export interface SessionGuideRecord {
	type: "session_guide";
	guide: string;
	timestamp: number;
}

export interface TurnSettlementRecord {
	type: "turn_settlement";
	settlement: TurnSettlement;
	timestamp: number;
}

export type JsonlSessionRecord =
	| SessionHeaderRecord
	| MessageAppendRecord
	| MessageUpdateRecord
	| MessageDeleteRecord
	| MessagesReplaceRecord
	| VariablesPatchRecord
	| VariablesReplaceRecord
	| SessionMetaRecord
	| SessionGuideRecord
	| TurnSettlementRecord;

export interface IncrementalReadResult {
	records: JsonlSessionRecord[];
	nextOffset: number;
	fileSize: number;
	fileMtimeMs: number;
}

export interface CreateSessionInput {
	id?: string;
	characterId: string;
	presetId?: string;
	title?: string;
	metadata?: Record<string, unknown>;
	createdAt?: number;
}

export interface JsonlChatStoreOptions {
	/** Directory where `<sessionId>.jsonl` files are stored. */
	directory: string;
}

const SESSION_ID_SAFE_RE = /^[a-zA-Z0-9._-]+$/;

function assertValidSessionId(sessionId: string): void {
	if (!sessionId || !SESSION_ID_SAFE_RE.test(sessionId) || sessionId.includes("..")) {
		throw new Error(`Invalid sessionId: "${sessionId}"`);
	}
}

function serializeRecord(record: JsonlSessionRecord): string {
	return `${JSON.stringify(record)}\n`;
}

/**
 * Append-only durable JSONL session/chat store inspired by `pi-durable`.
 *
 * - Session creation and compaction use atomic temp-file + rename writes.
 * - Normal chat mutations (message appends, swipe updates, variable patches)
 *   use append-only JSONL writes serialized per session.
 * - Supports fast incremental byte-offset reads so readers only parse new lines.
 */
export class JsonlChatStore {
	readonly directory: string;
	private readonly indexPath: string;
	private readonly writeQueues = new Map<string, Promise<void>>();
	private summaryIndex: Map<string, IndexedSessionSummary> | null = null;
	private indexLoadPromise: Promise<Map<string, IndexedSessionSummary>> | null = null;
	private indexWriteQueue: Promise<void> = Promise.resolve();

	constructor(options: JsonlChatStoreOptions) {
		this.directory = options.directory;
		this.indexPath = join(this.directory, "chats-index.json");
	}

	private toSummary(session: ChatSession): ChatSessionSummary {
		return {
			id: session.id,
			characterId: session.characterId,
			...(session.presetId !== undefined ? { presetId: session.presetId } : {}),
			...(session.title !== undefined ? { title: session.title } : {}),
			createdAt: session.createdAt,
			updatedAt: session.updatedAt,
			messageCount: session.messages.length,
		};
	}

	private toPublicSummary(entry: IndexedSessionSummary): ChatSessionSummary {
		return {
			id: entry.id,
			characterId: entry.characterId,
			...(entry.presetId !== undefined ? { presetId: entry.presetId } : {}),
			...(entry.title !== undefined ? { title: entry.title } : {}),
			createdAt: entry.createdAt,
			updatedAt: entry.updatedAt,
			messageCount: entry.messageCount,
		};
	}

	private async statSessionFile(sessionId: string): Promise<{ fileSize: number; fileMtimeMs: number } | null> {
		try {
			const info = await stat(this.getSessionPath(sessionId));
			return { fileSize: info.size, fileMtimeMs: info.mtimeMs };
		} catch {
			return null;
		}
	}

	private persistIndex(index: Map<string, IndexedSessionSummary>): Promise<void> {
		const payload: Record<string, IndexedSessionSummary> = {};
		for (const [id, summary] of index) {
			payload[id] = summary;
		}
		const content = `${JSON.stringify({ version: 1, sessions: payload })}\n`;
		const next = this.indexWriteQueue.then(
			() => this.atomicWrite(this.indexPath, content).catch(() => {}),
			() => this.atomicWrite(this.indexPath, content).catch(() => {}),
		);
		this.indexWriteQueue = next;
		return next;
	}

	private async ensureSummaryIndex(): Promise<Map<string, IndexedSessionSummary>> {
		if (this.summaryIndex !== null) {
			return this.summaryIndex;
		}
		if (this.indexLoadPromise !== null) {
			return this.indexLoadPromise;
		}
		this.indexLoadPromise = this.loadOrRebuildSummaryIndex()
			.then((index) => {
				this.summaryIndex = index;
				this.indexLoadPromise = null;
				return index;
			})
			.catch((error) => {
				this.indexLoadPromise = null;
				throw error;
			});
		return this.indexLoadPromise;
	}

	private async loadOrRebuildSummaryIndex(): Promise<Map<string, IndexedSessionSummary>> {
		const diskIds = await this.listSessions();
		const statResults = await mapWithConcurrency(diskIds, MAX_INDEX_IO_CONCURRENCY, async (id) => ({
			id,
			stats: await this.statSessionFile(id),
		}));
		const diskStats = new Map<string, { fileSize: number; fileMtimeMs: number }>();
		for (const { id, stats } of statResults) {
			if (stats) diskStats.set(id, stats);
		}

		const index = new Map<string, IndexedSessionSummary>();
		let dirty = false;

		try {
			const raw = await readFile(this.indexPath, "utf8");
			const parsed = JSON.parse(raw) as { version?: number; sessions?: Record<string, IndexedSessionSummary> };
			if (parsed && parsed.version === 1 && parsed.sessions && typeof parsed.sessions === "object") {
				for (const [id, entry] of Object.entries(parsed.sessions)) {
					const st = diskStats.get(id);
					if (
						st &&
						entry &&
						typeof entry.id === "string" &&
						typeof entry.characterId === "string" &&
						typeof entry.createdAt === "number" &&
						typeof entry.updatedAt === "number" &&
						typeof entry.messageCount === "number" &&
						typeof entry.fileSize === "number" &&
						typeof entry.fileMtimeMs === "number" &&
						entry.fileSize === st.fileSize &&
						entry.fileMtimeMs === st.fileMtimeMs
					) {
						index.set(id, entry);
					} else {
						dirty = true;
					}
				}
			} else {
				dirty = true;
			}
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
				dirty = true;
			} else if (diskStats.size > 0) {
				dirty = true;
			}
		}

		// Lazily rebuild any .jsonl sessions missing or stale relative to on-disk size/mtimeMs
		const staleOrMissingIds = Array.from(diskStats.keys()).filter((id) => !index.has(id));
		if (staleOrMissingIds.length > 0) {
			dirty = true;
			const rebuilt = await mapWithConcurrency(staleOrMissingIds, MAX_INDEX_IO_CONCURRENCY, async (id) => {
				try {
					const { session, fileSize, fileMtimeMs } = await this.loadSessionWithStatsUnlocked(id);
					return { session, stats: { fileSize, fileMtimeMs } };
				} catch {
					return null;
				}
			});
			for (const item of rebuilt) {
				if (item) {
					index.set(item.session.id, {
						...this.toSummary(item.session),
						...(item.stats ?? {}),
					});
				}
			}
		}

		if (dirty && (index.size > 0 || diskIds.length === 0)) {
			await this.persistIndex(index);
		}

		return index;
	}

	private async updateSummaryOnRecordLocked(sessionId: string, record: JsonlSessionRecord): Promise<void> {
		const index = await this.ensureSummaryIndex();
		const fileStats = await this.statSessionFile(sessionId);
		const summary = index.get(sessionId);

		// If the index was just rebuilt from disk after our write, avoid double-counting.
		if (
			summary &&
			fileStats &&
			summary.fileSize === fileStats.fileSize &&
			summary.fileMtimeMs === fileStats.fileMtimeMs
		) {
			return;
		}

		// Recompute exact summary if missing from index or on message_delete (so deleting
		// a non-existent or already-deleted messageId never undercounts messageCount).
		if (!summary || record.type === "message_delete") {
			try {
				const { session: loaded, fileSize, fileMtimeMs } = await this.loadSessionWithStatsUnlocked(sessionId);
				index.set(sessionId, {
					...this.toSummary(loaded),
					fileSize,
					fileMtimeMs,
				});
				await this.persistIndex(index);
			} catch {
				// Best-effort index maintenance; never fail durable JSONL writes
			}
			return;
		}

		switch (record.type) {
			case "message_append":
				summary.messageCount += 1;
				summary.updatedAt = Math.max(summary.updatedAt, record.timestamp);
				break;
			case "messages_replace":
				summary.messageCount = record.messages.length;
				summary.updatedAt = Math.max(summary.updatedAt, record.timestamp);
				break;
			case "message_update":
			case "variables_patch":
			case "variables_replace":
			case "session_guide":
			case "turn_settlement":
				summary.updatedAt = Math.max(summary.updatedAt, record.timestamp);
				break;
			case "session_meta":
				if (record.patch.title !== undefined) summary.title = record.patch.title;
				if (record.patch.presetId !== undefined) summary.presetId = record.patch.presetId;
				summary.updatedAt = Math.max(summary.updatedAt, record.timestamp);
				break;
			case "session_header":
				return;
		}

		if (fileStats) {
			summary.fileSize = fileStats.fileSize;
			summary.fileMtimeMs = fileStats.fileMtimeMs;
		}

		await this.persistIndex(index);
	}

	private getSessionPath(sessionId: string): string {
		assertValidSessionId(sessionId);
		return join(this.directory, `${sessionId}.jsonl`);
	}

	private enqueue<T>(sessionId: string, operation: () => Promise<T>): Promise<T> {
		const previous = this.writeQueues.get(sessionId) ?? Promise.resolve();
		let release: () => void = () => {};
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const nextTail = previous.then(() => gate);
		this.writeQueues.set(sessionId, nextTail);

		return previous.then(operation).finally(() => {
			release();
			if (this.writeQueues.get(sessionId) === nextTail) {
				this.writeQueues.delete(sessionId);
			}
		});
	}

	private async atomicWrite(filePath: string, content: string): Promise<void> {
		await mkdir(this.directory, { recursive: true });
		const tempPath = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
		try {
			await writeFile(tempPath, content, "utf8");
			await rename(tempPath, filePath);
		} catch (error) {
			await unlink(tempPath).catch(() => {});
			throw error;
		}
	}

	/**
	 * Creates a new session file atomically with a `session_header` record.
	 */
	async createSession(input: CreateSessionInput): Promise<ChatSession> {
		const sessionId = input.id ?? randomUUID();
		const createdAt = input.createdAt ?? Date.now();
		const filePath = this.getSessionPath(sessionId);

		const header: SessionHeaderRecord = {
			type: "session_header",
			version: 1,
			sessionId,
			characterId: input.characterId,
			...(input.presetId !== undefined ? { presetId: input.presetId } : {}),
			...(input.title !== undefined ? { title: input.title } : {}),
			createdAt,
			...(input.metadata !== undefined ? { metadata: input.metadata } : {}),
		};

		const session: ChatSession = {
			id: sessionId,
			characterId: input.characterId,
			presetId: input.presetId,
			title: input.title,
			createdAt,
			updatedAt: createdAt,
			messages: [],
			variables: {},
			guide: "",
			metadata: input.metadata ? { ...input.metadata } : undefined,
		};

		await this.enqueue(sessionId, async () => {
			await this.atomicWrite(filePath, serializeRecord(header));
			try {
				const index = await this.ensureSummaryIndex();
				const fileStats = await this.statSessionFile(sessionId);
				index.set(sessionId, {
					...this.toSummary(session),
					...(fileStats ?? {}),
				});
				await this.persistIndex(index);
			} catch {
				// Best-effort index maintenance; never fail durable session creation
			}
		});

		return session;
	}

	/**
	 * Appends a single JSONL record to an existing session file.
	 */
	async appendRecord(sessionId: string, record: JsonlSessionRecord): Promise<void> {
		const filePath = this.getSessionPath(sessionId);
		await this.enqueue(sessionId, async () => {
			await appendJsonlLineWithTailHeal(filePath, Buffer.from(serializeRecord(record), "utf8"));
			try {
				await this.updateSummaryOnRecordLocked(sessionId, record);
			} catch {
				// Best-effort index maintenance; never fail durable JSONL appends
			}
		});
	}

	async appendMessage(sessionId: string, message: ChatMessage, timestamp = Date.now()): Promise<void> {
		await this.appendRecord(sessionId, {
			type: "message_append",
			message,
			timestamp,
		});
	}

	async updateMessage(
		sessionId: string,
		messageId: string,
		patch: Partial<ChatMessage>,
		timestamp = Date.now(),
	): Promise<void> {
		const clearedFields = Object.entries(patch)
			.filter(([key, value]) => value === undefined && !FORBIDDEN_CLEARED_KEYS.has(key))
			.map(([key]) => key as keyof ChatMessage);
		await this.appendRecord(sessionId, {
			type: "message_update",
			messageId,
			patch,
			...(clearedFields.length > 0 ? { clearedFields } : {}),
			timestamp,
		});
	}

	async deleteMessage(sessionId: string, messageId: string, timestamp = Date.now()): Promise<void> {
		await this.appendRecord(sessionId, { type: "message_delete", messageId, timestamp });
	}

	async replaceMessages(sessionId: string, messages: readonly ChatMessage[], timestamp = Date.now()): Promise<void> {
		await this.appendRecord(sessionId, {
			type: "messages_replace",
			messages: messages.map((m) => structuredClone(m)),
			timestamp,
		});
	}

	async patchVariables(
		sessionId: string,
		patch: VariableMap,
		scope: VariableScope = "chat",
		timestamp = Date.now(),
		deletedKeys?: string[],
	): Promise<void> {
		const validScope = assertValidVariableScope(scope);
		await this.appendRecord(sessionId, {
			type: "variables_patch",
			scope: validScope,
			patch,
			...(deletedKeys && deletedKeys.length > 0 ? { deletedKeys } : {}),
			timestamp,
		});
	}

	async replaceVariables(
		sessionId: string,
		variables: VariableMap,
		scope: VariableScope = "chat",
		timestamp = Date.now(),
	): Promise<void> {
		const validScope = assertValidVariableScope(scope);
		await this.appendRecord(sessionId, {
			type: "variables_replace",
			scope: validScope,
			variables: structuredClone(variables),
			timestamp,
		});
	}

	async updateSessionMeta(
		sessionId: string,
		patch: Partial<Pick<ChatSession, "title" | "presetId" | "metadata">>,
		timestamp = Date.now(),
	): Promise<void> {
		await this.appendRecord(sessionId, {
			type: "session_meta",
			patch,
			timestamp,
		});
	}

	async setGuide(sessionId: string, guide: string, timestamp = Date.now()): Promise<void> {
		await this.appendRecord(sessionId, {
			type: "session_guide",
			guide,
			timestamp,
		});
	}

	async recordSettlement(sessionId: string, settlement: TurnSettlement, timestamp = Date.now()): Promise<void> {
		await this.appendRecord(sessionId, {
			type: "turn_settlement",
			settlement: structuredClone(settlement),
			timestamp,
		});
	}

	/**
	 * Reads only complete JSONL records written at or after `fromByteOffset`.
	 * Returns the exact next byte offset so subsequent calls perform O(delta) reads.
	 */
	async readIncremental(sessionId: string, fromByteOffset = 0): Promise<IncrementalReadResult> {
		const filePath = this.getSessionPath(sessionId);
		const info = await stat(filePath);
		const fileSize = info.size;
		const fileMtimeMs = info.mtimeMs;

		if (fromByteOffset >= fileSize) {
			return { records: [], nextOffset: fromByteOffset, fileSize, fileMtimeMs };
		}

		const bytesToRead = fileSize - fromByteOffset;
		const buffer = Buffer.allocUnsafe(bytesToRead);
		const handle = await open(filePath, "r");
		try {
			let totalRead = 0;
			while (totalRead < bytesToRead) {
				const { bytesRead } = await handle.read(buffer, totalRead, bytesToRead - totalRead, fromByteOffset + totalRead);
				if (bytesRead === 0) break;
				totalRead += bytesRead;
			}
			const slice = buffer.subarray(0, totalRead);
			const lastNewlineIndex = slice.lastIndexOf(0x0a);
			if (lastNewlineIndex === -1) {
				// Partial trailing line not yet flushed with newline.
				return { records: [], nextOffset: fromByteOffset, fileSize, fileMtimeMs };
			}

			const completeBytes = slice.subarray(0, lastNewlineIndex + 1);
			const text = completeBytes.toString("utf8");
			const lines = text.split("\n");
			const records: JsonlSessionRecord[] = [];
			for (const line of lines) {
				const trimmed = line.trim();
				if (!trimmed) continue;
				records.push(JSON.parse(trimmed) as JsonlSessionRecord);
			}

			return {
				records,
				nextOffset: fromByteOffset + lastNewlineIndex + 1,
				fileSize,
				fileMtimeMs,
			};
		} finally {
			await handle.close();
		}
	}

	/**
	 * Replays all JSONL records for a session into a materialized `ChatSession`.
	 */
	async loadSession(sessionId: string): Promise<ChatSession> {
		return this.loadSessionUnlocked(sessionId);
	}

	private async loadSessionUnlocked(sessionId: string): Promise<ChatSession> {
		const { session } = await this.loadSessionWithStatsUnlocked(sessionId);
		return session;
	}

	private async loadSessionWithStatsUnlocked(
		sessionId: string,
	): Promise<{ session: ChatSession; fileSize: number; fileMtimeMs: number }> {
		const { records, fileSize, fileMtimeMs } = await this.readIncremental(sessionId, 0);
		if (records.length === 0 || records[0].type !== "session_header") {
			throw new Error(`Session "${sessionId}" is missing a valid session_header record`);
		}

		const header = records[0];
		const session: ChatSession = {
			id: header.sessionId,
			characterId: header.characterId,
			presetId: header.presetId,
			title: header.title,
			createdAt: header.createdAt,
			updatedAt: header.createdAt,
			messages: [],
			variables: {},
			guide: "",
			metadata: header.metadata ? { ...header.metadata } : undefined,
		};

		const messageIndexById = new Map<string, number>();

		for (let i = 1; i < records.length; i++) {
			const record = records[i];
			switch (record.type) {
				case "message_append": {
					messageIndexById.set(record.message.id, session.messages.length);
					session.messages.push(structuredClone(record.message));
					session.updatedAt = Math.max(session.updatedAt, record.timestamp);
					break;
				}
				case "message_update": {
					const idx = messageIndexById.get(record.messageId);
					if (idx !== undefined) {
						const updatedMessage: ChatMessage = {
							...session.messages[idx],
							...structuredClone(record.patch),
							updatedAt: record.timestamp,
						};
						if (Array.isArray(record.clearedFields)) {
							const mutable = updatedMessage as unknown as Record<string, unknown>;
							for (const key of record.clearedFields) {
								if (typeof key === "string" && !FORBIDDEN_CLEARED_KEYS.has(key) && Object.hasOwn(mutable, key)) {
									delete mutable[key];
								}
							}
						}
						session.messages[idx] = updatedMessage;
					}
					session.updatedAt = Math.max(session.updatedAt, record.timestamp);
					break;
				}
				case "message_delete": {
					const idx = messageIndexById.get(record.messageId);
					if (idx !== undefined) {
						session.messages.splice(idx, 1);
						rebuildMessageIndexMap(session.messages, messageIndexById);
					}
					session.updatedAt = Math.max(session.updatedAt, record.timestamp);
					break;
				}
				case "messages_replace": {
					session.messages = record.messages.map((m) => structuredClone(m));
					rebuildMessageIndexMap(session.messages, messageIndexById);
					session.updatedAt = Math.max(session.updatedAt, record.timestamp);
					break;
				}
				case "variables_patch": {
					if (record.scope === "chat") {
						Object.assign(session.variables, structuredClone(record.patch));
						if (Array.isArray(record.deletedKeys)) {
							for (const key of record.deletedKeys) {
								delete session.variables[key];
							}
						}
					}
					session.updatedAt = Math.max(session.updatedAt, record.timestamp);
					break;
				}
				case "variables_replace": {
					if (record.scope === "chat") {
						session.variables = structuredClone(record.variables);
					}
					session.updatedAt = Math.max(session.updatedAt, record.timestamp);
					break;
				}
				case "session_meta": {
					if (record.patch.title !== undefined) session.title = record.patch.title;
					if (record.patch.presetId !== undefined) session.presetId = record.patch.presetId;
					if (record.patch.metadata !== undefined) {
						session.metadata = { ...(session.metadata ?? {}), ...structuredClone(record.patch.metadata) };
					}
					session.updatedAt = Math.max(session.updatedAt, record.timestamp);
					break;
				}
				case "session_guide": {
					session.guide = record.guide;
					session.updatedAt = Math.max(session.updatedAt, record.timestamp);
					break;
				}
				case "turn_settlement": {
					const cloned = structuredClone(record.settlement);
					session.latestSettlement = cloned;
					session.suggestedOptions = [...cloned.suggestedOptions];
					session.updatedAt = Math.max(session.updatedAt, record.timestamp);
					break;
				}
				case "session_header": {
					// Ignore duplicate headers if ever encountered.
					break;
				}
			}
		}

		return { session, fileSize, fileMtimeMs };
	}

	/**
	 * Atomically compacts a session's JSONL log by collapsing updates/deletes
	 * into a clean header + current messages + current variables snapshot.
	 */
	async compactSession(sessionId: string): Promise<ChatSession> {
		const filePath = this.getSessionPath(sessionId);
		return this.enqueue(sessionId, async () => {
			const session = await this.loadSessionUnlocked(sessionId);
			const lines: string[] = [];

			const header: SessionHeaderRecord = {
				type: "session_header",
				version: 1,
				sessionId: session.id,
				characterId: session.characterId,
				...(session.presetId !== undefined ? { presetId: session.presetId } : {}),
				...(session.title !== undefined ? { title: session.title } : {}),
				createdAt: session.createdAt,
				...(session.metadata !== undefined ? { metadata: session.metadata } : {}),
			};
			lines.push(serializeRecord(header));

			for (const message of session.messages) {
				lines.push(
					serializeRecord({
						type: "message_append",
						message,
						timestamp: message.updatedAt ?? message.createdAt,
					}),
				);
			}

			if (Object.keys(session.variables).length > 0) {
				lines.push(
					serializeRecord({
						type: "variables_patch",
						scope: "chat",
						patch: session.variables,
						timestamp: session.updatedAt,
					}),
				);
			}

			if (session.guide && session.guide.length > 0) {
				lines.push(
					serializeRecord({
						type: "session_guide",
						guide: session.guide,
						timestamp: session.updatedAt,
					}),
				);
			}

			if (session.latestSettlement) {
				lines.push(
					serializeRecord({
						type: "turn_settlement",
						settlement: session.latestSettlement,
						timestamp: session.latestSettlement.settledAt,
					}),
				);
			}

			await this.atomicWrite(filePath, lines.join(""));
			try {
				const index = await this.ensureSummaryIndex();
				const fileStats = await this.statSessionFile(sessionId);
				index.set(session.id, {
					...this.toSummary(session),
					...(fileStats ?? {}),
				});
				await this.persistIndex(index);
			} catch {
				// Best-effort index maintenance; never fail durable compaction
			}
			return session;
		});
	}

	/**
	 * Returns lightweight metadata summaries for all chat sessions sorted by `updatedAt` descending.
	 * Uses the in-memory + persisted `chats-index.json` without replaying full JSONL histories.
	 */
	async listSessionSummaries(): Promise<ChatSessionSummary[]> {
		const index = await this.ensureSummaryIndex();
		return Array.from(index.values())
			.sort((a, b) => b.updatedAt - a.updatedAt)
			.map((summary) => this.toPublicSummary(summary));
	}

	async listSessions(): Promise<string[]> {
		try {
			const entries = await readdir(this.directory);
			return entries
				.filter((name) => name.endsWith(".jsonl"))
				.map((name) => name.slice(0, -".jsonl".length))
				.sort();
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") {
				return [];
			}
			throw error;
		}
	}

	async deleteSession(sessionId: string): Promise<void> {
		const filePath = this.getSessionPath(sessionId);
		await this.enqueue(sessionId, async () => {
			await unlink(filePath).catch((error: NodeJS.ErrnoException) => {
				if (error.code !== "ENOENT") throw error;
			});
			try {
				const index = await this.ensureSummaryIndex();
				if (index.delete(sessionId)) {
					await this.persistIndex(index);
				}
			} catch {
				// Best-effort index maintenance; never fail session deletion
			}
		});
	}
}
