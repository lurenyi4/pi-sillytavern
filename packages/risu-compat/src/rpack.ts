/**
 * RPack binary codec, byte-for-byte compatible with RisuAI's `rpack_js.js` / `rpack_map.bin`.
 * The 512-byte lookup table maps bytes 0..255 (encodeMap) and 256..511 (decodeMap).
 */

const RPACK_MAP_BASE64 =
	"xA0eC70rP1X8RW71ZlNPGuC7MJSGumu/QVBvm+/etxBhFyDfMomonW2ryZAADF2v0sFW5RZkkYJldJfKI9ZS0f+0oOgvilg4WmAZlknb18g7PkNLpWNHqmopkvQVz2I0eNMdPOIFjipXDhvNTC3yQCwleUgPsnq1p2w35px7VH7+h9yaAuQzouuxLgPdmaaw59WIGIN89r7hXJ/DIUYfCE7QdhJf7v2PROqjXosoCTWeacwKx4UHrUrzd+ln1NqEgJO2TXP6JyZ/BMb78XI5UcI2qWis+O3FucvOdaQ9gdlCcByVEbzYjJj5WaET9xR9s+xxwOON8AGuWzEGJCI6uCz3hIvJZfu2n66zAy0BaXQf5KPs7lw0IZNKD2riYgKeIpz9PPxxx8atWWcFcG2KRBL6JIZfr9F6R87+UGPdUQZvGOBSqAmdVnNMuFNsw6AOGc8+DX4HMmhG6kj5mS6rpEkgXlU1OAy807FYFnkoChrh8s3EOduiumBydn2V73/IwN43lL+1FIGSJUWs5/Vmpys2WsET40s66I2DG3wnsJpC64eq3FSOeCbSVynUt/gvj4l18EF3wh7/2BUR5QSXF/Mx0JsA18q0Tyo72bJr2l2hPzBhvZE9Tubfvk2CjB0jEJhk9IUze5BDu6mI8dalHPbMbrlbC5bt1enFywimgEA=";

const RPACK_MAP = new Uint8Array(Buffer.from(RPACK_MAP_BASE64, "base64"));

if (RPACK_MAP.length !== 512) {
	throw new Error(`Invalid RPack lookup table length: expected 512 bytes, got ${RPACK_MAP.length}`);
}

/** 256-byte substitution table for RPack encoding (bytes 0..255). */
export const RPACK_ENCODE_MAP: Readonly<Uint8Array> = RPACK_MAP.subarray(0, 256);

/** 256-byte substitution table for RPack decoding (bytes 256..511). */
export const RPACK_DECODE_MAP: Readonly<Uint8Array> = RPACK_MAP.subarray(256, 512);

/**
 * Encodes a byte buffer using RisuAI's RPack byte substitution table.
 */
export function encodeRPack(data: Uint8Array): Uint8Array {
	const out = new Uint8Array(data.length);
	for (let i = 0; i < data.length; i++) {
		out[i] = RPACK_ENCODE_MAP[data[i]];
	}
	return out;
}

/**
 * Decodes an RPack-encoded byte buffer using RisuAI's RPack inverse table.
 */
export function decodeRPack(data: Uint8Array): Uint8Array {
	const out = new Uint8Array(data.length);
	for (let i = 0; i < data.length; i++) {
		out[i] = RPACK_DECODE_MAP[data[i]];
	}
	return out;
}
