// Protobuf wire primitives shared by the Devin codecs (devin-wire.ts,
// devin-parse.ts). Hand-rolled: field tags, varints, length-delimited
// payloads and a cursor reader. Ported from protowire usage in
// cliproxy @ 47f18e4.

export const WT_VARINT = 0;
export const WT_FIXED64 = 1;
export const WT_BYTES = 2;
export const WT_FIXED32 = 5;

export function concat(parts: number[][]): Uint8Array {
	const total = parts.reduce((n, p) => n + p.length, 0);
	const out = new Uint8Array(total);
	let offset = 0;
	for (const part of parts) {
		out.set(part, offset);
		offset += part.length;
	}
	return out;
}

export function varintBytes(value: number): number[] {
	// Values on this wire are well below 2^53.
	let v = BigInt(Math.trunc(value));
	const out: number[] = [];
	while (v > 0x7fn) {
		out.push(Number(v & 0x7fn) | 0x80);
		v >>= 7n;
	}
	out.push(Number(v));
	return out;
}

function tagBytes(field: number, wire: number): number[] {
	return varintBytes(field * 8 + wire);
}

export function bytesField(field: number, data: Uint8Array | string): number[] {
	const bytes = typeof data === "string" ? new TextEncoder().encode(data) : data;
	return [...tagBytes(field, WT_BYTES), ...varintBytes(bytes.length), ...bytes];
}

export function varintField(field: number, value: number): number[] {
	return [...tagBytes(field, WT_VARINT), ...varintBytes(value)];
}

export function fixed64Field(field: number, value: number): number[] {
	const buf = new ArrayBuffer(8);
	new DataView(buf).setFloat64(0, value, true);
	const bytes = Array.from(new Uint8Array(buf));
	return [...tagBytes(field, WT_FIXED64), ...bytes];
}

export class PbReader {
	private pos = 0;
	private readonly buf: Uint8Array;
	constructor(buf: Uint8Array) {
		this.buf = buf;
	}
	get done(): boolean {
		return this.pos >= this.buf.length;
	}
	get offset(): number {
		return this.pos;
	}
	tag(): { num: number; wire: number } | null {
		const v = this.varint();
		if (v === null) return null;
		const n = Number(v);
		return { num: Math.floor(n / 8), wire: n % 8 };
	}
	varint(): bigint | null {
		let result = 0n;
		let shift = 0n;
		for (;;) {
			if (this.pos >= this.buf.length || shift > 63n) return null;
			const byte = this.buf[this.pos++];
			result |= BigInt(byte & 0x7f) << shift;
			if ((byte & 0x80) === 0) return result;
			shift += 7n;
		}
	}
	bytes(): Uint8Array | null {
		const len = this.varint();
		if (len === null) return null;
		const n = Number(len);
		if (n < 0 || this.pos + n > this.buf.length) return null;
		const out = this.buf.subarray(this.pos, this.pos + n);
		this.pos += n;
		return out;
	}
	fixed64(): number | null {
		if (this.pos + 8 > this.buf.length) return null;
		const bits = new DataView(this.buf.buffer, this.buf.byteOffset + this.pos, 8).getBigUint64(0, true);
		this.pos += 8;
		const b = new ArrayBuffer(8);
		new DataView(b).setBigUint64(0, bits, true);
		return new DataView(b).getFloat64(0, true);
	}
	skip(wire: number): boolean {
		switch (wire) {
			case WT_VARINT: {
				while (this.pos < this.buf.length) {
					const byte = this.buf[this.pos++];
					if ((byte & 0x80) === 0) return true;
				}
				return false;
			}
			case WT_FIXED64:
				this.pos += 8;
				return this.pos <= this.buf.length;
			case WT_BYTES: {
				const len = this.varint();
				if (len === null) return false;
				this.pos += Number(len);
				return this.pos <= this.buf.length;
			}
			case WT_FIXED32:
				this.pos += 4;
				return this.pos <= this.buf.length;
			default:
				return false;
		}
	}
	text(): string | null {
		const b = this.bytes();
		return b === null ? null : new TextDecoder().decode(b);
	}
}
