import { decodeRPack, encodeRPack, RPACK_DECODE_MAP, RPACK_ENCODE_MAP } from "@pi-sillytavern/risu-compat";
import { describe, expect, it } from "vitest";

describe("RPack binary codec", () => {
	it("has a 256-byte bijective encode/decode lookup table", () => {
		expect(RPACK_ENCODE_MAP.length).toBe(256);
		expect(RPACK_DECODE_MAP.length).toBe(256);

		for (let i = 0; i < 256; i++) {
			const encoded = RPACK_ENCODE_MAP[i];
			const decoded = RPACK_DECODE_MAP[encoded];
			expect(decoded).toBe(i);
		}
	});

	it("matches known byte mappings from official RisuAI rpack_map.bin", () => {
		// First 4 bytes of base64 "xA0eC70r..." -> 0xC4, 0x0D, 0x1E, 0x0B
		expect(RPACK_ENCODE_MAP[0]).toBe(0xc4);
		expect(RPACK_ENCODE_MAP[1]).toBe(0x0d);
		expect(RPACK_ENCODE_MAP[2]).toBe(0x1e);
		expect(RPACK_ENCODE_MAP[3]).toBe(0x0b);

		const input = new Uint8Array([0, 1, 2, 3]);
		const encoded = encodeRPack(input);
		expect(Array.from(encoded)).toEqual([0xc4, 0x0d, 0x1e, 0x0b]);
		expect(Array.from(decodeRPack(encoded))).toEqual([0, 1, 2, 3]);
	});

	it("round-trips all 256 byte values and arbitrary UTF-8 payloads", () => {
		const allBytes = new Uint8Array(256);
		for (let i = 0; i < 256; i++) allBytes[i] = i;

		const encodedAll = encodeRPack(allBytes);
		expect(encodedAll).not.toEqual(allBytes);
		expect(decodeRPack(encodedAll)).toEqual(allBytes);

		const payload = new TextEncoder().encode(JSON.stringify({ type: "risuModule", name: "测试模块 🐉" }));
		const roundTripped = decodeRPack(encodeRPack(payload));
		expect(new TextDecoder().decode(roundTripped)).toBe(new TextDecoder().decode(payload));
	});
});
