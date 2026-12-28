import { randomUUID } from "node:crypto";
import { appendFile, mkdir, open, readdir, rename, stat, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { ChatMessage, ChatSession, VariableMap, VariableScope } from "../types.ts";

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
	timestamp: number;
}

export interface MessageDeleteRecord {
	type: "message_delete";
	messageId: string;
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

export type JsonlSessionRecord =
	| SessionHeaderRecord
	| MessageAppendRecord
	| MessageUpdateRecord
	| MessageDeleteRecord
	| VariablesPatchRecord
	| VariablesReplaceRecord
	| SessionMetaRecord;

export interface IncrementalReadResult {
	records: JsonlSessionRecord[];
	nextOffset: number;
	fileSize: number;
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
	private readonly writeQueues = new Map<string, Promise<void>>();

	constructor(options: JsonlChatStoreOptions) {
		this.directory = options.directory;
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

		await this.enqueue(sessionId, async () => {
			await this.atomicWrite(filePath, serializeRecord(header));
		});

		return {
			id: sessionId,
			characterId: input.characterId,
			presetId: input.presetId,
			title: input.title,
			createdAt,
			updatedAt: createdAt,
			messages: [],
			variables: {},
			metadata: input.metadata ? { ...input.metadata } : undefined,
		};
	}

	/**
	 * Appends a single JSONL record to an existing session file.
	 */
	async appendRecord(sessionId: string, record: JsonlSessionRecord): Promise<void> {
		const filePath = this.getSessionPath(sessionId);
		await this.enqueue(sessionId, async () => {
			await appendFile(filePath, serializeRecord(record), "utf8");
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
		await this.appendRecord(sessionId, {
			type: "message_update",
			messageId,
			patch,
			timestamp,
		});
	}

	async deleteMessage(sessionId: string, messageId: string, timestamp = Date.now()): Promise<void> {
		await this.appendRecord(sessionId, {
			type: "message_delete",
			messageId,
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
		await this.appendRecord(sessionId, {
			type: "variables_patch",
			scope,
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
		await this.appendRecord(sessionId, {
			type: "variables_replace",
			scope,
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

	/**
	 * Reads only complete JSONL records written at or after `fromByteOffset`.
	 * Returns the exact next byte offset so subsequent calls perform O(delta) reads.
	 */
	async readIncremental(sessionId: string, fromByteOffset = 0): Promise<IncrementalReadResult> {
		const filePath = this.getSessionPath(sessionId);
		const info = await stat(filePath);
		const fileSize = info.size;

		if (fromByteOffset >= fileSize) {
			return { records: [], nextOffset: fromByteOffset, fileSize };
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
				return { records: [], nextOffset: fromByteOffset, fileSize };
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
			};
		} finally {
			await handle.close();
		}
	}

	/**
	 * Replays all JSONL records for a session into a materialized `ChatSession`.
	 */
	async loadSession(sessionId: string): Promise<ChatSession> {
		const { records } = await this.readIncremental(sessionId, 0);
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
						session.messages[idx] = {
							...session.messages[idx],
							...structuredClone(record.patch),
							updatedAt: record.timestamp,
						};
					}
					session.updatedAt = Math.max(session.updatedAt, record.timestamp);
					break;
				}
				case "message_delete": {
					const idx = messageIndexById.get(record.messageId);
					if (idx !== undefined) {
						session.messages.splice(idx, 1);
						messageIndexById.clear();
						for (let m = 0; m < session.messages.length; m++) {
							messageIndexById.set(session.messages[m].id, m);
						}
					}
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
				case "session_header": {
					// Ignore duplicate headers if ever encountered.
					break;
				}
			}
		}

		return session;
	}

	/**
	 * Atomically compacts a session's JSONL log by collapsing updates/deletes
	 * into a clean header + current messages + current variables snapshot.
	 */
	async compactSession(sessionId: string): Promise<ChatSession> {
		const filePath = this.getSessionPath(sessionId);
		return this.enqueue(sessionId, async () => {
			const session = await this.loadSession(sessionId);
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

			await this.atomicWrite(filePath, lines.join(""));
			return session;
		});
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
		});
	}
}
