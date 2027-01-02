import { constants as fsConstants } from "node:fs";
import { open } from "node:fs/promises";
import type { ChatMessage } from "../types.ts";

const TAIL_SCAN_CHUNK_BYTES = 4096;

export function rebuildMessageIndexMap(messages: readonly ChatMessage[], target: Map<string, number>): void {
	target.clear();
	for (let i = 0; i < messages.length; i++) {
		target.set(messages[i].id, i);
	}
}

/**
 * Opens an existing JSONL file without `O_CREAT`, heals any unterminated partial
 * trailing line left behind by a mid-write crash (truncating back to the last `\n`
 * or byte 0), and appends `data` cleanly at the healed end of the file.
 */
export async function appendJsonlLineWithTailHeal(filePath: string, data: Buffer): Promise<void> {
	// Open strictly existing session file without O_CREAT so an in-flight write
	// completing after deleteSession() never recreates a headerless orphan .jsonl.
	const handle = await open(filePath, fsConstants.O_RDWR);
	try {
		const { size } = await handle.stat();
		let writePos = size;

		if (size > 0) {
			const lastByte = Buffer.allocUnsafe(1);
			const { bytesRead } = await handle.read(lastByte, 0, 1, size - 1);
			if (bytesRead === 1 && lastByte[0] !== 0x0a) {
				// Scan backward in chunks to find the last newline and truncate the corrupted tail.
				let cursor = size;
				let healedPos = 0;
				const chunk = Buffer.allocUnsafe(TAIL_SCAN_CHUNK_BYTES);
				while (cursor > 0) {
					const readLen = Math.min(TAIL_SCAN_CHUNK_BYTES, cursor);
					const startPos = cursor - readLen;
					const res = await handle.read(chunk, 0, readLen, startPos);
					if (res.bytesRead === 0) break;
					const idx = chunk.subarray(0, res.bytesRead).lastIndexOf(0x0a);
					if (idx !== -1) {
						healedPos = startPos + idx + 1;
						break;
					}
					cursor = startPos;
				}
				await handle.truncate(healedPos);
				writePos = healedPos;
			}
		}

		let offset = 0;
		while (offset < data.length) {
			const { bytesWritten } = await handle.write(data, offset, data.length - offset, writePos + offset);
			if (bytesWritten === 0) break;
			offset += bytesWritten;
		}
	} finally {
		await handle.close();
	}
}
