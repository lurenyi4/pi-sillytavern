import { describe, expect, it } from "vitest";
import { decodeMsgpack, encodeMsgpack } from "../src/binary/msgpack.ts";

describe("MessagePack decoder security hardening", () => {
	it("rejects truncated 32-bit array and map length bombs without OOM", () => {
		// 5-byte array32 claiming 16,777,216 elements
		const arrayBomb = new Uint8Array([0xdd, 0x01, 0x00, 0x00, 0x00]);
		expect(() => decodeMsgpack(arrayBomb)).toThrow(/exceeds remaining input bytes/i);

		// 5-byte map32 claiming 16,777,216 entries
		const mapBomb = new Uint8Array([0xdf, 0x01, 0x00, 0x00, 0x00]);
		expect(() => decodeMsgpack(mapBomb)).toThrow(/exceeds remaining input bytes/i);
	});

	it("rejects deeply nested 0x91 recursion bombs without call stack overflow", () => {
		const depth = 20_000;
		const nested = new Uint8Array(depth + 1);
		nested.fill(0x91, 0, depth); // fixarray of length 1
		nested[depth] = 0xc0; // nil
		expect(() => decodeMsgpack(nested)).toThrow(/nesting depth exceeds maximum/i);
	});

	it("prevents __proto__, constructor, and prototype map keys from mutating decoded object prototypes", () => {
		// Hand-craft a msgpack map with keys "__proto__", "constructor", "prototype", and "safe"
		const payload = new Uint8Array([
			0x84, // fixmap of 4 entries
			...encodeMsgpack("__proto__"),
			...encodeMsgpack({ polluted: true }),
			...encodeMsgpack("constructor"),
			...encodeMsgpack({ hacked: true }),
			...encodeMsgpack("prototype"),
			...encodeMsgpack({ hacked: true }),
			...encodeMsgpack("safe"),
			...encodeMsgpack(42),
		]);

		const decoded = decodeMsgpack(payload) as Record<string, unknown>;
		expect(Object.getPrototypeOf(decoded)).toBe(Object.prototype);
		expect(decoded.safe).toBe(42);
		expect((decoded as { polluted?: unknown }).polluted).toBeUndefined();
		expect(({} as { polluted?: unknown }).polluted).toBeUndefined();
		expect(Object.hasOwn(decoded, "__proto__")).toBe(false);
		expect(Object.hasOwn(decoded, "constructor")).toBe(false);
		expect(Object.hasOwn(decoded, "prototype")).toBe(false);
	});

	it("round-trips valid structured payloads", () => {
		const sample = {
			name: "Risu Preset",
			nums: [0, -1, 42, 3.14],
			nested: { ok: true, empty: null, bytes: new Uint8Array([1, 2, 3]) },
		};
		const decoded = decodeMsgpack(encodeMsgpack(sample)) as typeof sample;
		expect(decoded).toEqual(sample);
	});
});
