// Ported from cliproxy/internal/protocols helpers (ojson-style JSON document handling) @ 47f18e4
// Minimal JSON document helpers matching the semantics the translators rely on:
// dot-separated paths with numeric array indices, insertion-ordered objects,
// and Go encoding/json-compatible string escaping (HTML-safe by default).

export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };

export function isRecord(v: unknown): v is Record<string, unknown> {
	return typeof v === "object" && v !== null && !Array.isArray(v);
}

export function asArray(v: unknown): unknown[] | null {
	return Array.isArray(v) ? v : null;
}

export function asString(v: unknown): string {
	return typeof v === "string" ? v : "";
}

export function asBool(v: unknown): boolean {
	return v === true;
}

export function asNumber(v: unknown): number {
	return typeof v === "number" && Number.isFinite(v) ? v : 0;
}

export function parseBody(body: unknown): unknown {
	if (typeof body === "string") {
		try {
			return JSON.parse(body);
		} catch {
			return null;
		}
	}
	return body;
}

// Split a ojson-style path ("messages.0.content.1") into segments.
export function pathSegments(path: string): string[] {
	return path.split(".");
}

function child(container: unknown, seg: string): unknown {
	if (Array.isArray(container)) {
		const idx = Number(seg);
		if (!Number.isInteger(idx) || idx < 0 || idx >= container.length) return undefined;
		return container[idx];
	}
	if (isRecord(container)) return container[seg];
	return undefined;
}

export function getPath(root: unknown, path: string): unknown {
	let cur = root;
	for (const seg of pathSegments(path)) {
		if (cur === undefined || cur === null) return undefined;
		cur = child(cur, seg);
	}
	return cur;
}

function ensureContainer(parent: unknown, seg: string): { obj?: Record<string, unknown>; arr?: unknown[] } | null {
	if (Array.isArray(parent)) {
		const idx = Number(seg);
		if (!Number.isInteger(idx) || idx < 0) return null;
		while (parent.length <= idx) parent.push(undefined);
		return { arr: parent };
	}
	if (isRecord(parent)) return { obj: parent };
	return null;
}

// Set value at path, creating intermediate objects/arrays like ojson.Doc.Set.
// Numeric segments index arrays; the next numeric segment creates an array.
export function setPath(root: Record<string, unknown>, path: string, value: unknown): void {
	const segs = pathSegments(path);
	let cur: unknown = root;
	for (let i = 0; i < segs.length - 1; i++) {
		const seg = segs[i]!;
		const nextSeg = segs[i + 1]!;
		const isIdx = /^\d+$/.test(nextSeg);
		const holder = ensureContainer(cur, seg);
		if (holder === null) return;
		let next: unknown;
		if (Array.isArray(cur)) {
			const idx = Number(seg);
			next = cur[idx];
			if (next === undefined || next === null) {
				next = isIdx ? [] : {};
				cur[idx] = next;
			}
		} else if (isRecord(cur)) {
			next = cur[seg];
			if (next === undefined || next === null || typeof next !== "object") {
				next = isIdx ? [] : {};
				cur[seg] = next;
			}
		} else {
			return;
		}
		void holder;
		cur = next;
	}
	const last = segs[segs.length - 1]!;
	if (Array.isArray(cur)) {
		const idx = Number(last);
		if (Number.isInteger(idx) && idx >= 0) {
			while (cur.length <= idx) cur.push(undefined);
			cur[idx] = value;
		}
		return;
	}
	if (isRecord(cur)) cur[last] = value;
}

// Delete the element at path. Array elements are removed (order preserved),
// matching ojson.Doc.Delete semantics.
export function deletePath(root: unknown, path: string): void {
	const segs = pathSegments(path);
	const last = segs.pop();
	if (last === undefined) return;
	let cur = root;
	for (const seg of segs) {
		cur = child(cur, seg);
		if (cur === undefined || cur === null) return;
	}
	if (Array.isArray(cur)) {
		const idx = Number(last);
		if (Number.isInteger(idx) && idx >= 0 && idx < cur.length) cur.splice(idx, 1);
		return;
	}
	if (isRecord(cur)) delete cur[last];
}

const HEX = "0123456789abcdef";

function escapeString(s: string): string {
	let out = '"';
	for (let i = 0; i < s.length; i++) {
		const c = s.charCodeAt(i);
		if (c === 0x22) out += '\\"';
		else if (c === 0x5c) out += "\\\\";
		else if (c === 0x08) out += "\\b";
		else if (c === 0x09) out += "\\t";
		else if (c === 0x0a) out += "\\n";
		else if (c === 0x0c) out += "\\f";
		else if (c === 0x0d) out += "\\r";
		else if (c === 0x3c) out += "\\u003c";
		else if (c === 0x3e) out += "\\u003e";
		else if (c === 0x26) out += "\\u0026";
		else if (c === 0x2028) out += "\\u2028";
		else if (c === 0x2029) out += "\\u2029";
		else if (c < 0x20) {
			out += "\\u00" + HEX[c >> 4]! + HEX[c & 15]!;
		}
		else out += s[i];
	}
	return out + '"';
}

function writeValue(v: unknown, out: string[]): void {
	if (v === null || v === undefined) {
		out.push("null");
		return;
	}
	switch (typeof v) {
		case "boolean":
			out.push(v ? "true" : "false");
			return;
		case "number": {
			if (!Number.isFinite(v)) {
				out.push("null");
				return;
			}
			// Go renders integral floats without a decimal point; JSON.stringify
			// already does the same for safe integers. Exponents differ on edge
			// magnitudes; accept that divergence.
			out.push(JSON.stringify(v));
			return;
		}
		case "string":
			out.push(escapeString(v));
			return;
		case "object": {
			if (Array.isArray(v)) {
				out.push("[");
				for (let i = 0; i < v.length; i++) {
					if (i > 0) out.push(",");
					writeValue(v[i], out);
				}
				out.push("]");
				return;
			}
			out.push("{");
			let first = true;
			for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
				if (val === undefined) continue;
				if (!first) out.push(",");
				first = false;
				out.push(escapeString(k), ":");
				writeValue(val, out);
			}
			out.push("}");
			return;
		}
	}
}

// Serialize like Go's json.Marshal / ojson.Doc.Bytes: compact, insertion order,
// HTML-escaped strings.
export function stringifyGo(value: unknown): string {
	const out: string[] = [];
	writeValue(value, out);
	return out.join("");
}

export function clone<T>(v: T): T {
	return v === undefined ? v : (JSON.parse(JSON.stringify(v)) as T);
}
