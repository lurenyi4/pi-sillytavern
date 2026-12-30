/**
 * Minimal, spec-compliant pure TypeScript MessagePack encoder & decoder.
 * Supports nil, bool, int/uint (up to 64-bit), float32/float64, str, bin, array, map, and ext (ignored/raw).
 */

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder("utf-8");

export const MAX_MSGPACK_DEPTH = 64;
export const MAX_MSGPACK_COLLECTION_LENGTH = 262_144;
export const MAX_MSGPACK_BYTE_LENGTH = 16 * 1024 * 1024;
const FORBIDDEN_MAP_KEYS = new Set(["__proto__", "constructor", "prototype"]);

class ByteWriter {
	private buf: Uint8Array;
	private view: DataView;
	private offset = 0;

	constructor(initialCapacity = 256) {
		this.buf = new Uint8Array(initialCapacity);
		this.view = new DataView(this.buf.buffer);
	}

	private ensure(extra: number): void {
		const needed = this.offset + extra;
		if (needed <= this.buf.length) return;
		let nextSize = this.buf.length * 2;
		while (nextSize < needed) nextSize *= 2;
		const next = new Uint8Array(nextSize);
		next.set(this.buf.subarray(0, this.offset));
		this.buf = next;
		this.view = new DataView(this.buf.buffer);
	}

	u8(v: number): void {
		this.ensure(1);
		this.buf[this.offset++] = v & 0xff;
	}

	u16(v: number): void {
		this.ensure(2);
		this.view.setUint16(this.offset, v, false);
		this.offset += 2;
	}

	u32(v: number): void {
		this.ensure(4);
		this.view.setUint32(this.offset, v, false);
		this.offset += 4;
	}

	i8(v: number): void {
		this.ensure(1);
		this.view.setInt8(this.offset, v);
		this.offset += 1;
	}

	i16(v: number): void {
		this.ensure(2);
		this.view.setInt16(this.offset, v, false);
		this.offset += 2;
	}

	i32(v: number): void {
		this.ensure(4);
		this.view.setInt32(this.offset, v, false);
		this.offset += 4;
	}

	f64(v: number): void {
		this.ensure(8);
		this.view.setFloat64(this.offset, v, false);
		this.offset += 8;
	}

	bytes(data: Uint8Array): void {
		this.ensure(data.length);
		this.buf.set(data, this.offset);
		this.offset += data.length;
	}

	toUint8Array(): Uint8Array {
		return this.buf.slice(0, this.offset);
	}
}

function encodeValue(w: ByteWriter, value: unknown): void {
	if (value === null || value === undefined) {
		w.u8(0xc0);
		return;
	}

	if (typeof value === "boolean") {
		w.u8(value ? 0xc3 : 0xc2);
		return;
	}

	if (typeof value === "number") {
		if (Number.isInteger(value) && Number.isSafeInteger(value)) {
			if (value >= 0) {
				if (value <= 0x7f) {
					w.u8(value);
				} else if (value <= 0xff) {
					w.u8(0xcc);
					w.u8(value);
				} else if (value <= 0xffff) {
					w.u8(0xcd);
					w.u16(value);
				} else if (value <= 0xffffffff) {
					w.u8(0xce);
					w.u32(value);
				} else {
					w.u8(0xcb);
					w.f64(value);
				}
				return;
			}
			if (value >= -32) {
				w.u8(value & 0xff);
			} else if (value >= -128) {
				w.u8(0xd0);
				w.i8(value);
			} else if (value >= -32768) {
				w.u8(0xd1);
				w.i16(value);
			} else if (value >= -2147483648) {
				w.u8(0xd2);
				w.i32(value);
			} else {
				w.u8(0xcb);
				w.f64(value);
			}
			return;
		}
		w.u8(0xcb);
		w.f64(value);
		return;
	}

	if (typeof value === "string") {
		const encoded = textEncoder.encode(value);
		const len = encoded.length;
		if (len <= 31) {
			w.u8(0xa0 | len);
		} else if (len <= 0xff) {
			w.u8(0xd9);
			w.u8(len);
		} else if (len <= 0xffff) {
			w.u8(0xda);
			w.u16(len);
		} else {
			w.u8(0xdb);
			w.u32(len);
		}
		w.bytes(encoded);
		return;
	}

	if (value instanceof Uint8Array) {
		const len = value.length;
		if (len <= 0xff) {
			w.u8(0xc4);
			w.u8(len);
		} else if (len <= 0xffff) {
			w.u8(0xc5);
			w.u16(len);
		} else {
			w.u8(0xc6);
			w.u32(len);
		}
		w.bytes(value);
		return;
	}

	if (Array.isArray(value)) {
		const len = value.length;
		if (len <= 15) {
			w.u8(0x90 | len);
		} else if (len <= 0xffff) {
			w.u8(0xdc);
			w.u16(len);
		} else {
			w.u8(0xdd);
			w.u32(len);
		}
		for (let i = 0; i < len; i++) {
			encodeValue(w, value[i]);
		}
		return;
	}

	if (typeof value === "object") {
		const entries = Object.entries(value as Record<string, unknown>).filter(([, v]) => v !== undefined);
		const len = entries.length;
		if (len <= 15) {
			w.u8(0x80 | len);
		} else if (len <= 0xffff) {
			w.u8(0xde);
			w.u16(len);
		} else {
			w.u8(0xdf);
			w.u32(len);
		}
		for (const [k, v] of entries) {
			encodeValue(w, k);
			encodeValue(w, v);
		}
		return;
	}

	w.u8(0xc0);
}

export function encodeMsgpack(value: unknown): Uint8Array {
	const w = new ByteWriter();
	encodeValue(w, value);
	return w.toUint8Array();
}

class MsgpackReader {
	private readonly buf: Uint8Array;
	private readonly view: DataView;
	private offset = 0;
	private depth = 0;

	constructor(data: Uint8Array) {
		this.buf = data;
		this.view = new DataView(data.buffer, data.byteOffset, data.byteLength);
	}

	private remainingBytes(): number {
		return this.buf.length - this.offset;
	}

	private ensure(bytes: number): void {
		if (bytes < 0 || bytes > this.buf.length - this.offset) {
			throw new Error("Unexpected end of MessagePack stream");
		}
	}

	private u8(): number {
		this.ensure(1);
		return this.buf[this.offset++];
	}

	private u16(): number {
		this.ensure(2);
		const v = this.view.getUint16(this.offset, false);
		this.offset += 2;
		return v;
	}

	private u32(): number {
		this.ensure(4);
		const v = this.view.getUint32(this.offset, false);
		this.offset += 4;
		return v;
	}

	private u64(): number {
		this.ensure(8);
		const hi = this.view.getUint32(this.offset, false);
		const lo = this.view.getUint32(this.offset + 4, false);
		this.offset += 8;
		return hi * 4294967296 + lo;
	}

	private i8(): number {
		this.ensure(1);
		const v = this.view.getInt8(this.offset);
		this.offset += 1;
		return v;
	}

	private i16(): number {
		this.ensure(2);
		const v = this.view.getInt16(this.offset, false);
		this.offset += 2;
		return v;
	}

	private i32(): number {
		this.ensure(4);
		const v = this.view.getInt32(this.offset, false);
		this.offset += 4;
		return v;
	}

	private i64(): number {
		this.ensure(8);
		const hi = this.view.getInt32(this.offset, false);
		const lo = this.view.getUint32(this.offset + 4, false);
		this.offset += 8;
		return hi * 4294967296 + lo;
	}

	private readStr(len: number): string {
		if (len > MAX_MSGPACK_BYTE_LENGTH) {
			throw new Error(`MessagePack string length (${len}) exceeds maximum (${MAX_MSGPACK_BYTE_LENGTH})`);
		}
		this.ensure(len);
		const slice = this.buf.subarray(this.offset, this.offset + len);
		this.offset += len;
		return textDecoder.decode(slice);
	}

	private readBin(len: number): Uint8Array {
		if (len > MAX_MSGPACK_BYTE_LENGTH) {
			throw new Error(`MessagePack binary length (${len}) exceeds maximum (${MAX_MSGPACK_BYTE_LENGTH})`);
		}
		this.ensure(len);
		const slice = this.buf.slice(this.offset, this.offset + len);
		this.offset += len;
		return slice;
	}

	private readArray(len: number): unknown[] {
		if (len > this.remainingBytes()) {
			throw new Error("MessagePack array length exceeds remaining input bytes");
		}
		if (len > MAX_MSGPACK_COLLECTION_LENGTH) {
			throw new Error(`MessagePack array length (${len}) exceeds maximum (${MAX_MSGPACK_COLLECTION_LENGTH})`);
		}
		if (this.depth >= MAX_MSGPACK_DEPTH) {
			throw new Error(`MessagePack nesting depth exceeds maximum (${MAX_MSGPACK_DEPTH})`);
		}
		this.depth++;
		try {
			const out: unknown[] = [];
			for (let i = 0; i < len; i++) {
				out.push(this.read());
			}
			return out;
		} finally {
			this.depth--;
		}
	}

	private readMap(len: number): Record<string, unknown> {
		if (len * 2 > this.remainingBytes()) {
			throw new Error("MessagePack map length exceeds remaining input bytes");
		}
		if (len > MAX_MSGPACK_COLLECTION_LENGTH) {
			throw new Error(`MessagePack map length (${len}) exceeds maximum (${MAX_MSGPACK_COLLECTION_LENGTH})`);
		}
		if (this.depth >= MAX_MSGPACK_DEPTH) {
			throw new Error(`MessagePack nesting depth exceeds maximum (${MAX_MSGPACK_DEPTH})`);
		}
		this.depth++;
		try {
			const out: Record<string, unknown> = {};
			for (let i = 0; i < len; i++) {
				const key = this.read();
				const val = this.read();
				const k = String(key);
				if (FORBIDDEN_MAP_KEYS.has(k)) continue;
				Object.defineProperty(out, k, {
					value: val,
					enumerable: true,
					writable: true,
					configurable: true,
				});
			}
			return out;
		} finally {
			this.depth--;
		}
	}

	read(): unknown {
		const b = this.u8();

		// positive fixint 0x00..0x7f
		if (b <= 0x7f) return b;
		// fixmap 0x80..0x8f
		if (b <= 0x8f) return this.readMap(b & 0x0f);
		// fixarray 0x90..0x9f
		if (b <= 0x9f) return this.readArray(b & 0x0f);
		// fixstr 0xa0..0xbf
		if (b <= 0xbf) return this.readStr(b & 0x1f);
		// negative fixint 0xe0..0xff
		if (b >= 0xe0) return b - 256;

		switch (b) {
			case 0xc0:
				return null;
			case 0xc2:
				return false;
			case 0xc3:
				return true;
			case 0xc4:
				return this.readBin(this.u8());
			case 0xc5:
				return this.readBin(this.u16());
			case 0xc6:
				return this.readBin(this.u32());
			case 0xca: {
				this.ensure(4);
				const v = this.view.getFloat32(this.offset, false);
				this.offset += 4;
				return v;
			}
			case 0xcb: {
				this.ensure(8);
				const v = this.view.getFloat64(this.offset, false);
				this.offset += 8;
				return v;
			}
			case 0xcc:
				return this.u8();
			case 0xcd:
				return this.u16();
			case 0xce:
				return this.u32();
			case 0xcf:
				return this.u64();
			case 0xd0:
				return this.i8();
			case 0xd1:
				return this.i16();
			case 0xd2:
				return this.i32();
			case 0xd3:
				return this.i64();
			case 0xd9:
				return this.readStr(this.u8());
			case 0xda:
				return this.readStr(this.u16());
			case 0xdb:
				return this.readStr(this.u32());
			case 0xdc:
				return this.readArray(this.u16());
			case 0xdd:
				return this.readArray(this.u32());
			case 0xde:
				return this.readMap(this.u16());
			case 0xdf:
				return this.readMap(this.u32());
			// ext formats: skip type byte and return raw payload
			case 0xd4:
				this.u8();
				return this.readBin(1);
			case 0xd5:
				this.u8();
				return this.readBin(2);
			case 0xd6:
				this.u8();
				return this.readBin(4);
			case 0xd7:
				this.u8();
				return this.readBin(8);
			case 0xd8:
				this.u8();
				return this.readBin(16);
			case 0xc7: {
				const len = this.u8();
				this.u8();
				return this.readBin(len);
			}
			case 0xc8: {
				const len = this.u16();
				this.u8();
				return this.readBin(len);
			}
			case 0xc9: {
				const len = this.u32();
				this.u8();
				return this.readBin(len);
			}
			default:
				throw new Error(`Unsupported MessagePack prefix byte: 0x${b.toString(16)}`);
		}
	}
}

export function decodeMsgpack(data: Uint8Array): unknown {
	const reader = new MsgpackReader(data);
	return reader.read();
}
