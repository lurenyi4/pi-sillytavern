import { deflateRawSync, inflateRawSync } from "node:zlib";
import { crc32 } from "./crc32.ts";

const LOCAL_FILE_HEADER_SIG = 0x04034b50;
const CENTRAL_DIR_HEADER_SIG = 0x02014b50;
const EOCD_SIG = 0x06054b50;

const textDecoder = new TextDecoder("utf-8");
const textEncoder = new TextEncoder();

export interface ZipEntryInput {
	name: string;
	data: Uint8Array;
	/** Use deflate compression (default: true). */
	compress?: boolean;
}

export interface ReadZipOptions {
	/** Maximum number of entries allowed in a ZIP archive (default: 2000). */
	maxEntries?: number;
	/** Maximum decompressed byte length for a single entry (default: 32 MiB). */
	maxEntryBytes?: number;
	/** Maximum cumulative decompressed byte length across all entries (default: 128 MiB). */
	maxTotalBytes?: number;
}

export const DEFAULT_MAX_ZIP_ENTRIES = 2_000;
export const DEFAULT_MAX_ZIP_ENTRY_BYTES = 32 * 1024 * 1024;
export const DEFAULT_MAX_ZIP_TOTAL_BYTES = 128 * 1024 * 1024;

function isDecompressionLimitError(err: unknown): boolean {
	return err instanceof RangeError || (err as NodeJS.ErrnoException)?.code === "ERR_BUFFER_TOO_LARGE";
}

/**
 * Checks whether a buffer starts with a ZIP local header or empty archive signature.
 */
export function isZipBuffer(data: Uint8Array): boolean {
	if (data.length < 4) return false;
	return (
		data[0] === 0x50 &&
		data[1] === 0x4b &&
		((data[2] === 0x03 && data[3] === 0x04) || (data[2] === 0x05 && data[3] === 0x06))
	);
}

/**
 * Finds the End of Central Directory (EOCD) record offset scanning backwards from the end,
 * returning -1 if none is found.
 */
function findEocdOffsetOrNegative(data: Uint8Array, view: DataView): number {
	if (data.length < 22) return -1;
	const minOffset = Math.max(0, data.length - 65557);
	for (let offset = data.length - 22; offset >= minOffset; offset--) {
		if (view.getUint32(offset, true) === EOCD_SIG) {
			const commentLength = view.getUint16(offset + 20, true);
			if (offset + 22 + commentLength === data.length) {
				return offset;
			}
		}
	}
	return -1;
}

/**
 * Finds the End of Central Directory (EOCD) record offset scanning backwards from the end.
 */
function findEocdOffset(data: Uint8Array, view: DataView): number {
	const offset = findEocdOffsetOrNegative(data, view);
	if (offset < 0) {
		throw new Error("Invalid ZIP archive: End of Central Directory record not found");
	}
	return offset;
}

/**
 * Returns the byte offset where an embedded or standard ZIP archive begins (0 for standard ZIP,
 * >0 for JPEG+ZIP polyglot), or -1 if the buffer does not end with a valid ZIP EOCD record.
 */
export function findZipStartOffset(data: Uint8Array): number {
	if (data.length < 22) return -1;
	const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
	const eocdOffset = findEocdOffsetOrNegative(data, view);
	if (eocdOffset < 0) return -1;

	const totalEntries = view.getUint16(eocdOffset + 10, true);
	const centralDirSize = view.getUint32(eocdOffset + 12, true);
	const centralDirOffset = view.getUint32(eocdOffset + 16, true);
	if (centralDirOffset + centralDirSize > eocdOffset) return -1;

	const zipBaseOffset = eocdOffset - centralDirSize - centralDirOffset;
	if (zipBaseOffset < 0) return -1;

	if (totalEntries === 0) {
		return zipBaseOffset;
	}

	const resolvedCdOffset =
		centralDirOffset + 46 <= data.length && view.getUint32(centralDirOffset, true) === CENTRAL_DIR_HEADER_SIG
			? centralDirOffset
			: centralDirOffset + zipBaseOffset;

	if (resolvedCdOffset + 46 > data.length || view.getUint32(resolvedCdOffset, true) !== CENTRAL_DIR_HEADER_SIG) {
		return -1;
	}

	const rawFirstLocalOffset = view.getUint32(resolvedCdOffset + 42, true);
	const resolvedFirstLocal =
		rawFirstLocalOffset + 30 <= data.length && view.getUint32(rawFirstLocalOffset, true) === LOCAL_FILE_HEADER_SIG
			? rawFirstLocalOffset
			: rawFirstLocalOffset + zipBaseOffset;

	if (resolvedFirstLocal + 30 > data.length || view.getUint32(resolvedFirstLocal, true) !== LOCAL_FILE_HEADER_SIG) {
		return -1;
	}

	return zipBaseOffset > 0 ? zipBaseOffset : resolvedFirstLocal;
}

/**
 * Scans backwards for a valid ZIP End of Central Directory (EOCD) record,
 * supporting both standard ZIP buffers and polyglot (e.g. JPEG + ZIP `.charx`) archives.
 */
export function hasZipEocd(data: Uint8Array): boolean {
	return findZipStartOffset(data) >= 0;
}

/**
 * Reads all non-directory file entries from a ZIP archive (supports Stored method 0 and Deflate method 8),
 * including offset-adjusted and raw-concatenated polyglot (e.g. JPEG + ZIP `.charx`) archives.
 */
export function readZip(data: Uint8Array, options: ReadZipOptions = {}): Map<string, Uint8Array> {
	if (data.length < 22) {
		throw new Error("Invalid ZIP archive: buffer too small");
	}
	const maxEntries = options.maxEntries ?? DEFAULT_MAX_ZIP_ENTRIES;
	const maxEntryBytes = options.maxEntryBytes ?? DEFAULT_MAX_ZIP_ENTRY_BYTES;
	const maxTotalBytes = options.maxTotalBytes ?? DEFAULT_MAX_ZIP_TOTAL_BYTES;

	const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
	const eocdOffset = findEocdOffset(data, view);

	const totalEntries = view.getUint16(eocdOffset + 10, true);
	if (totalEntries > maxEntries) {
		throw new Error(`Invalid ZIP archive: entry count ${totalEntries} exceeds maximum allowed (${maxEntries})`);
	}
	const centralDirSize = view.getUint32(eocdOffset + 12, true);
	const centralDirOffset = view.getUint32(eocdOffset + 16, true);

	const zipBaseOffset =
		centralDirOffset + centralDirSize <= eocdOffset ? eocdOffset - centralDirSize - centralDirOffset : -1;
	if (zipBaseOffset < 0) {
		throw new Error("Invalid ZIP archive: Central Directory out of bounds");
	}

	const effectiveCentralDirOffset =
		totalEntries === 0 ||
		(centralDirOffset + 46 <= data.length && view.getUint32(centralDirOffset, true) === CENTRAL_DIR_HEADER_SIG)
			? centralDirOffset
			: centralDirOffset + zipBaseOffset;

	if (effectiveCentralDirOffset + centralDirSize > data.length) {
		throw new Error("Invalid ZIP archive: Central Directory out of bounds");
	}

	const entries = new Map<string, Uint8Array>();
	let offset = effectiveCentralDirOffset;
	let totalDecompressedBytes = 0;

	for (let i = 0; i < totalEntries; i++) {
		if (offset + 46 > data.length || view.getUint32(offset, true) !== CENTRAL_DIR_HEADER_SIG) {
			throw new Error(`Invalid ZIP archive: corrupt Central Directory entry at offset ${offset}`);
		}

		const compressionMethod = view.getUint16(offset + 10, true);
		const compressedSize = view.getUint32(offset + 20, true);
		const fileNameLength = view.getUint16(offset + 28, true);
		const extraFieldLength = view.getUint16(offset + 30, true);
		const commentLength = view.getUint16(offset + 32, true);
		const rawLocalHeaderOffset = view.getUint32(offset + 42, true);
		const localHeaderOffset =
			rawLocalHeaderOffset + 30 <= data.length && view.getUint32(rawLocalHeaderOffset, true) === LOCAL_FILE_HEADER_SIG
				? rawLocalHeaderOffset
				: rawLocalHeaderOffset + zipBaseOffset;

		const nameBytes = data.subarray(offset + 46, offset + 46 + fileNameLength);
		const name = textDecoder.decode(nameBytes);

		offset += 46 + fileNameLength + extraFieldLength + commentLength;

		// Skip directory entries
		if (name.endsWith("/")) {
			continue;
		}

		if (localHeaderOffset + 30 > data.length || view.getUint32(localHeaderOffset, true) !== LOCAL_FILE_HEADER_SIG) {
			throw new Error(`Invalid ZIP archive: corrupt Local File Header for "${name}"`);
		}

		const localNameLen = view.getUint16(localHeaderOffset + 26, true);
		const localExtraLen = view.getUint16(localHeaderOffset + 28, true);
		const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen;
		const dataEnd = dataStart + compressedSize;

		if (dataEnd > data.length) {
			throw new Error(`Invalid ZIP archive: entry "${name}" data out of bounds`);
		}

		const rawSlice = data.subarray(dataStart, dataEnd);
		const remainingBytes = maxTotalBytes - totalDecompressedBytes;
		const entryLimit = Math.min(maxEntryBytes, remainingBytes);
		let fileBytes: Uint8Array;
		if (compressionMethod === 0) {
			if (rawSlice.length > maxEntryBytes) {
				throw new Error(
					`Invalid ZIP archive: entry "${name}" size (${rawSlice.length} bytes) exceeds maximum allowed (${maxEntryBytes} bytes)`,
				);
			}
			if (rawSlice.length > remainingBytes) {
				throw new Error(
					`Invalid ZIP archive: cumulative decompressed size exceeds maximum allowed (${maxTotalBytes} bytes)`,
				);
			}
			fileBytes = new Uint8Array(rawSlice);
		} else if (compressionMethod === 8) {
			if (entryLimit <= 0 && rawSlice.length > 0) {
				throw new Error(
					`Invalid ZIP archive: cumulative decompressed size exceeds maximum allowed (${maxTotalBytes} bytes)`,
				);
			}
			try {
				fileBytes =
					rawSlice.length === 0
						? new Uint8Array(0)
						: new Uint8Array(inflateRawSync(rawSlice, { maxOutputLength: Math.max(1, entryLimit) }));
			} catch (err) {
				if (isDecompressionLimitError(err)) {
					throw new Error(
						`Invalid ZIP archive: decompressed entry "${name}" exceeds maximum allowed size (${entryLimit} bytes)`,
					);
				}
				throw err;
			}
		} else {
			throw new Error(`Unsupported ZIP compression method ${compressionMethod} for "${name}"`);
		}

		totalDecompressedBytes += fileBytes.length;
		if (totalDecompressedBytes > maxTotalBytes) {
			throw new Error(
				`Invalid ZIP archive: cumulative decompressed size exceeds maximum allowed (${maxTotalBytes} bytes)`,
			);
		}

		entries.set(name, fileBytes);
	}

	return entries;
}

/**
 * Creates a standard ZIP archive from the given file entries.
 */
export function writeZip(entries: readonly ZipEntryInput[]): Uint8Array {
	const localChunks: Uint8Array[] = [];
	const centralChunks: Uint8Array[] = [];
	let currentOffset = 0;

	for (const entry of entries) {
		const nameBytes = textEncoder.encode(entry.name);
		const useDeflate = entry.compress ?? true;
		const payload = useDeflate ? new Uint8Array(deflateRawSync(entry.data)) : entry.data;
		const method = useDeflate ? 8 : 0;
		const checksum = crc32(entry.data);

		// Local File Header (30 bytes + name)
		const localHeader = new Uint8Array(30 + nameBytes.length);
		const lv = new DataView(localHeader.buffer);
		lv.setUint32(0, LOCAL_FILE_HEADER_SIG, true);
		lv.setUint16(4, 20, true); // version needed
		lv.setUint16(6, 0x0800, true); // UTF-8 filename flag
		lv.setUint16(8, method, true);
		lv.setUint16(10, 0, true); // mod time
		lv.setUint16(12, 0, true); // mod date
		lv.setUint32(14, checksum, true);
		lv.setUint32(18, payload.length, true);
		lv.setUint32(22, entry.data.length, true);
		lv.setUint16(26, nameBytes.length, true);
		lv.setUint16(28, 0, true); // extra length
		localHeader.set(nameBytes, 30);

		localChunks.push(localHeader, payload);

		// Central Directory Header (46 bytes + name)
		const centralHeader = new Uint8Array(46 + nameBytes.length);
		const cv = new DataView(centralHeader.buffer);
		cv.setUint32(0, CENTRAL_DIR_HEADER_SIG, true);
		cv.setUint16(4, 20, true); // version made by
		cv.setUint16(6, 20, true); // version needed
		cv.setUint16(8, 0x0800, true); // UTF-8 filename flag
		cv.setUint16(10, method, true);
		cv.setUint16(12, 0, true);
		cv.setUint16(14, 0, true);
		cv.setUint32(16, checksum, true);
		cv.setUint32(20, payload.length, true);
		cv.setUint32(24, entry.data.length, true);
		cv.setUint16(28, nameBytes.length, true);
		cv.setUint16(30, 0, true); // extra
		cv.setUint16(32, 0, true); // comment
		cv.setUint16(34, 0, true); // disk start
		cv.setUint16(36, 0, true); // internal attrs
		cv.setUint32(38, 0, true); // external attrs
		cv.setUint32(42, currentOffset, true);
		centralHeader.set(nameBytes, 46);

		centralChunks.push(centralHeader);
		currentOffset += localHeader.length + payload.length;
	}

	const centralDirOffset = currentOffset;
	let centralDirSize = 0;
	for (const c of centralChunks) {
		centralDirSize += c.length;
	}

	const eocd = new Uint8Array(22);
	const ev = new DataView(eocd.buffer);
	ev.setUint32(0, EOCD_SIG, true);
	ev.setUint16(4, 0, true);
	ev.setUint16(6, 0, true);
	ev.setUint16(8, entries.length, true);
	ev.setUint16(10, entries.length, true);
	ev.setUint32(12, centralDirSize, true);
	ev.setUint32(16, centralDirOffset, true);
	ev.setUint16(20, 0, true);

	const totalSize = currentOffset + centralDirSize + eocd.length;
	const out = new Uint8Array(totalSize);
	let pos = 0;
	for (const chunk of localChunks) {
		out.set(chunk, pos);
		pos += chunk.length;
	}
	for (const chunk of centralChunks) {
		out.set(chunk, pos);
		pos += chunk.length;
	}
	out.set(eocd, pos);
	return out;
}
