// Minimal JSON document helpers mirroring the ojson/sjson path semantics the
// upstream Go translators rely on: dot-separated paths, numeric segments index
// arrays, and "-1" appends to an array.

export type Json = unknown;

// Keys can come from the client or upstream ("constructor", "__proto__").
// Look up own properties only, and write with defineProperty so "__proto__"
// becomes a plain property instead of a prototype change.
export function hasOwnKey(obj: object, key: string): boolean {
	return Object.hasOwn(obj, key);
}

export function putKey(obj: Record<string, unknown>, key: string, value: unknown): void {
	Object.defineProperty(obj, key, { value, enumerable: true, writable: true, configurable: true });
}

const MISSING = Symbol("missing");

function isIndexable(v: unknown): v is Record<string, unknown> | unknown[] {
	return typeof v === "object" && v !== null;
}

function segments(path: string): string[] {
	return path.split(".");
}


// get returns the value at path, or undefined when absent. JSON null is a
// present value and is returned as null.
export function get(root: unknown, path: string): unknown {
	let cur: unknown = root;
	for (const seg of segments(path)) {
		if (Array.isArray(cur)) {
			const idx = seg === "-1" ? cur.length - 1 : Number(seg);
			if (!Number.isInteger(idx) || idx < 0 || idx >= cur.length) return undefined;
			cur = cur[idx];
		} else if (isIndexable(cur)) {
			const obj = cur as Record<string, unknown>;
			if (!hasOwnKey(obj, seg)) return undefined;
			cur = obj[seg];
		} else {
			return undefined;
		}
	}
	return cur;
}

export function has(root: unknown, path: string): boolean {
	return get(root, path) !== undefined;
}

function parentOf(root: unknown, path: string): { parent: unknown; key: string; index: number } | null {
	const parts = segments(path);
	const key = parts[parts.length - 1];
	let cur: unknown = root;
	for (let i = 0; i < parts.length - 1; i++) {
		const seg = parts[i];
		if (Array.isArray(cur)) {
			const idx = Number(seg);
			if (!Number.isInteger(idx) || idx < 0 || idx >= cur.length) return null;
			cur = cur[idx];
		} else if (isIndexable(cur)) {
			const obj = cur as Record<string, unknown>;
			if (!hasOwnKey(obj, seg)) return null;
			cur = obj[seg];
		} else {
			return null;
		}
	}
	return { parent: cur, key, index: parts.length - 1 };
}

// set assigns value at path, creating objects/arrays as needed. "-1" appends.
export function set(root: unknown, path: string, value: unknown): void {
	const parts = segments(path);
	let cur: unknown = root;
	for (let i = 0; i < parts.length - 1; i++) {
		const seg = parts[i];
		const nextSeg = parts[i + 1];
		const wantArray = nextSeg === "-1" || /^\d+$/.test(nextSeg);
		let container: Record<string, unknown> | unknown[];
		if (Array.isArray(cur)) {
			const idx = seg === "-1" ? cur.length - 1 : Number(seg);
			if (!Number.isInteger(idx) || idx < 0 || idx >= cur.length) return;
			cur = cur[idx];
			continue;
		}
		if (!isIndexable(cur)) return;
		const obj = cur as Record<string, unknown>;
		if (!hasOwnKey(obj, seg) || !isIndexable(obj[seg])) {
			putKey(obj, seg, wantArray ? [] : {});
		}
		cur = obj[seg];
	}
	const last = parts[parts.length - 1];
	if (Array.isArray(cur)) {
		if (last === "-1") cur.push(value);
		else {
			const idx = Number(last);
			if (Number.isInteger(idx) && idx >= 0) cur[idx] = value;
		}
		return;
	}
	if (isIndexable(cur)) {
		putKey(cur as Record<string, unknown>, last, value);
	}
}

// del removes the value at path.
export function del(root: unknown, path: string): void {
	const loc = parentOf(root, path);
	if (loc === null) return;
	const { parent, key } = loc;
	if (Array.isArray(parent)) {
		const idx = key === "-1" ? parent.length - 1 : Number(key);
		if (Number.isInteger(idx) && idx >= 0 && idx < parent.length) parent.splice(idx, 1);
		return;
	}
	if (isIndexable(parent)) delete (parent as Record<string, unknown>)[key];
}

export function parseJson(text: string): unknown {
	return JSON.parse(text);
}

export function isObject(v: unknown): v is Record<string, unknown> {
	return typeof v === "object" && v !== null && !Array.isArray(v);
}

export function isNonEmptyString(v: unknown): v is string {
	return typeof v === "string" && v !== "";
}

// arr returns v as an array or undefined.
export function arr(v: unknown): unknown[] | undefined {
	return Array.isArray(v) ? v : undefined;
}
