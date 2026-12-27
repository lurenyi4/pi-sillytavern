/**
 * Standard IEEE 802.3 CRC-32 checksum used by PNG chunks and ZIP archives.
 */
const CRC32_TABLE = new Uint32Array(256);

for (let i = 0; i < 256; i++) {
	let c = i;
	for (let k = 0; k < 8; k++) {
		c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
	}
	CRC32_TABLE[i] = c >>> 0;
}

export function crc32(data: Uint8Array, initial = 0): number {
	let crc = (initial ^ 0xffffffff) >>> 0;
	for (let i = 0; i < data.length; i++) {
		crc = CRC32_TABLE[(crc ^ data[i]) & 0xff] ^ (crc >>> 8);
	}
	return (crc ^ 0xffffffff) >>> 0;
}

export function crc32Parts(parts: readonly Uint8Array[]): number {
	let crc = 0xffffffff;
	for (const part of parts) {
		for (let i = 0; i < part.length; i++) {
			crc = CRC32_TABLE[(crc ^ part[i]) & 0xff] ^ (crc >>> 8);
		}
	}
	return (crc ^ 0xffffffff) >>> 0;
}
