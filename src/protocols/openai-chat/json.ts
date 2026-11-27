// Minimal JSON document helpers mirroring the ojson/sjson path semantics the
// upstream Go translators rely on: dot-separated paths, numeric segments index
// arrays, and "-1" appends to an array.

export type Json = unknown;

const MISSING = Symbol("missing");

function isIndexable(v: unknown): v is Record<string, unknown> | unknown[] {
	return typeof v === "object" && v !== null;
}

const UNSAFE_KEYS: ReadonlySet<string> = new Set(["__proto__", "constructor", "prototype"]);

function segments(path: string): string[] {
	return path.split(".");
}

// Paths can carry upstream-supplied keys (tool names, schema properties).
// A path through a prototype key is treated as absent, so set and del never
// reach Object.prototype.
function unsafe(path: string): boolean {
	return segments(path).some((p) => UNSAFE_KEYS.has(p));
}

// get returns the value at path, or undefined when absent. JSON null is a
// present value and is returned as null.
export function get(root: unknown, path: string): unknown {
	if (unsafe(path)) return undefined;
	let cur: unknown = root;
	for (const seg of segments(path)) {
		if (Array.isArray(cur)) {
			const idx = seg === "-1" ? cur.length - 1 : Number(seg);
			if (!Number.isInteger(idx) || idx < 0 || idx >= cur.length) return undefined;
			cur = cur[idx];
		} else if (isIndexable(cur)) {
			const obj = cur as Record<string, unknown>;
			if (!(seg in obj)) return undefined;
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
			if (!(seg in obj)) return null;
			cur = obj[seg];
		} else {
			return null;
		}
	}
	return { parent: cur, key, index: parts.length - 1 };
}

// set assigns value at path, creating objects/arrays as needed. "-1" appends.
export function set(root: unknown, path: string, value: unknown): void {
	if (unsafe(path)) return;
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
		if (!(seg in obj) || !isIndexable(obj[seg])) {
			obj[seg] = wantArray ? [] : {};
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
		(cur as Record<string, unknown>)[last] = value;
	}
}

// del removes the value at path.
export function del(root: unknown, path: string): void {
	if (unsafe(path)) return;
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
