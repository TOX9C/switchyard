// Ported from google.golang.org/protobuf/encoding/protowire semantics used by
// cliproxy/internal/signature/* @ 47f18e4
// Minimal protobuf wire reader: tags, varints, length-delimited and fixed
// fields. Returns null on malformed input, mirroring protowire's negative n.

export const WIRE_VARINT = 0;
export const WIRE_FIXED64 = 1;
export const WIRE_BYTES = 2;
export const WIRE_FIXED32 = 5;

export interface Tag {
	num: number;
	typ: number;
	n: number; // bytes consumed by the tag
}

export interface Varint {
	value: number;
	n: number;
}

export function consumeVarint(buf: Uint8Array, offset = 0): Varint | null {
	let result = 0;
	let shift = 0;
	for (let i = offset; i < buf.length && i < offset + 10; i++) {
		const b = buf[i]!;
		if (shift < 53) result += (b & 0x7f) * 2 ** shift;
		shift += 7;
		if ((b & 0x80) === 0) {
			// Overflow check: protowire rejects varints that overflow uint64.
			// 10th byte may only carry the top bit(s); approximate by length.
			return { value: result, n: i - offset + 1 };
		}
	}
	return null;
}

export function consumeTag(buf: Uint8Array, offset = 0): Tag | null {
	const v = consumeVarint(buf, offset);
	if (v === null) return null;
	const num = v.value >>> 3;
	const typ = v.value & 0x7;
	if (num < 1 || num > 0x1fffffff) return null;
	if (![WIRE_VARINT, WIRE_FIXED64, WIRE_BYTES, WIRE_FIXED32].includes(typ)) return null;
	return { num, typ, n: v.n };
}

// Length of the field value in bytes following the tag, or -1 style null.
export function fieldValueLength(buf: Uint8Array, offset: number, num: number, typ: number): number | null {
	switch (typ) {
		case WIRE_VARINT: {
			const v = consumeVarint(buf, offset);
			return v === null ? null : v.n;
		}
		case WIRE_FIXED64:
			return offset + 8 <= buf.length ? 8 : null;
		case WIRE_FIXED32:
			return offset + 4 <= buf.length ? 4 : null;
		case WIRE_BYTES: {
			const lenVar = consumeVarint(buf, offset);
			if (lenVar === null) return null;
			const len = lenVar.value;
			if (!Number.isSafeInteger(len) || len < 0 || offset + lenVar.n + len > buf.length) return null;
			return lenVar.n + len;
		}
		default:
			return null;
	}
}

export interface ProtoField {
	num: number;
	typ: number;
	// raw value bytes (the content after the tag, including the length prefix
	// for length-delimited fields), matching protowire's ConsumeFieldValue.
	raw: Uint8Array;
}

// Walk all top-level fields of a protobuf message.
export function walkFields(msg: Uint8Array, visit: (f: ProtoField) => string | null): string | null {
	let offset = 0;
	while (offset < msg.length) {
		const tag = consumeTag(msg, offset);
		if (tag === null) return "malformed protobuf tag";
		offset += tag.n;
		const vlen = fieldValueLength(msg, offset, tag.num, tag.typ);
		if (vlen === null || vlen < 0) return `malformed protobuf field ${tag.num}`;
		const raw = msg.subarray(offset, offset + vlen);
		const err = visit({ num: tag.num, typ: tag.typ, raw });
		if (err !== null) return err;
		offset += vlen;
	}
	return null;
}

// ConsumeBytes: raw is varint-length-prefixed; returns the inner bytes.
export function consumeBytesField(raw: Uint8Array): Uint8Array | null {
	const lenVar = consumeVarint(raw, 0);
	if (lenVar === null) return null;
	const len = lenVar.value;
	if (!Number.isSafeInteger(len) || len < 0 || lenVar.n + len !== raw.length) return null;
	return raw.subarray(lenVar.n, lenVar.n + len);
}

// ConsumeVarint on a raw field value.
export function consumeVarintField(raw: Uint8Array): number | null {
	const v = consumeVarint(raw, 0);
	if (v === null || v.n !== raw.length) return null;
	return v.value;
}
