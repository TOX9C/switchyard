// Path helpers for the Gemini JSON-schema cleaner. Paths are dot-separated
// with gjson-style key escaping (\. \* \? \\) so keys containing dots or
// wildcards stay addressable, matching the upstream ojson/gjson semantics.

import { hasOwnKey, isObject, putKey } from "./json.ts";

export { hasOwnKey, putKey };

export type SchemaNode = Record<string, unknown> | unknown[] | unknown;

export function isObj(v: unknown): v is Record<string, unknown> {
	return isObject(v);
}

export function isArr(v: unknown): v is unknown[] {
	return Array.isArray(v);
}

// escapeKey mirrors escapeGJSONPathKey.
export function escapeKey(key: string): string {
	if (!/[\\.*?]/.test(key)) return key;
	return key.replace(/[\\.*?]/g, (c) => "\\" + c);
}

export function unescapeKey(key: string): string {
	if (!key.includes("\\")) return key;
	let out = "";
	for (let i = 0; i < key.length; i++) {
		if (key[i] === "\\" && i + 1 < key.length) {
			out += key[++i];
		} else {
			out += key[i];
		}
	}
	return out;
}

// splitPath mirrors splitGJSONPath: backslash escapes the next character.
export function splitPath(path: string): string[] {
	if (path === "") return [];
	const parts: string[] = [];
	let cur = "";
	for (let i = 0; i < path.length; i++) {
		const c = path[i];
		if (c === "\\" && i + 1 < path.length) {
			cur += "\\" + path[++i];
			continue;
		}
		if (c === ".") {
			parts.push(cur);
			cur = "";
			continue;
		}
		cur += c;
	}
	parts.push(cur);
	return parts;
}

export function joinPath(base: string, suffix: string): string {
	if (base === "") return suffix;
	return base + "." + suffix;
}

export function trimSuffix(path: string, suffix: string): string {
	if (path === suffix.replace(/^\./, "")) return "";
	return path.endsWith(suffix) ? path.slice(0, path.length - suffix.length) : path;
}

// getPath resolves an escaped dot path on a JS tree. Returns undefined when
// absent; JSON null is a present value.
export function getPath(root: unknown, path: string): unknown {
	if (path === "") return root;
	let cur: unknown = root;
	for (const seg of splitPath(path)) {
		const key = unescapeKey(seg);
		if (Array.isArray(cur)) {
			const idx = Number(key);
			if (!Number.isInteger(idx) || idx < 0 || idx >= cur.length) return undefined;
			cur = cur[idx];
		} else if (isObj(cur)) {
			if (!hasOwnKey(cur, key)) return undefined;
			cur = (cur as Record<string, unknown>)[key];
		} else {
			return undefined;
		}
	}
	return cur;
}

export function hasPath(root: unknown, path: string): boolean {
	return getPath(root, path) !== undefined;
}

function parentLoc(root: unknown, path: string): { parent: unknown; key: string } | null {
	const parts = splitPath(path);
	const key = unescapeKey(parts[parts.length - 1]);
	let cur: unknown = root;
	for (let i = 0; i < parts.length - 1; i++) {
		const k = unescapeKey(parts[i]);
		if (Array.isArray(cur)) {
			const idx = Number(k);
			if (!Number.isInteger(idx) || idx < 0 || idx >= cur.length) return null;
			cur = cur[idx];
		} else if (isObj(cur)) {
			if (!hasOwnKey(cur, k)) return null;
			cur = (cur as Record<string, unknown>)[k];
		} else {
			return null;
		}
	}
	return { parent: cur, key };
}

// setPath assigns value at path, creating plain objects/arrays as needed.
// Numeric segments create arrays.
export function setPath(root: unknown, path: string, value: unknown): void {
	if (path === "") return;
	const parts = splitPath(path).map(unescapeKey);
	let cur: unknown = root;
	for (let i = 0; i < parts.length - 1; i++) {
		const seg = parts[i];
		const next = parts[i + 1];
		const wantArray = /^\d+$/.test(next);
		if (Array.isArray(cur)) {
			const idx = Number(seg);
			if (!Number.isInteger(idx) || idx < 0 || idx >= cur.length) return;
			cur = cur[idx];
			continue;
		}
		if (!isObj(cur)) return;
		const obj = cur as Record<string, unknown>;
		if (!hasOwnKey(obj, seg) || !isObj(obj[seg]) && !Array.isArray(obj[seg])) {
			putKey(obj, seg, wantArray ? [] : {});
		}
		cur = obj[seg];
	}
	const last = parts[parts.length - 1];
	if (Array.isArray(cur)) {
		const idx = Number(last);
		if (Number.isInteger(idx) && idx >= 0) cur[idx] = value;
		return;
	}
	if (isObj(cur)) putKey(cur as Record<string, unknown>, last, value);
}

export function delPath(root: unknown, path: string): boolean {
	if (path === "") return false;
	const loc = parentLoc(root, path);
	if (loc === null) return false;
	if (Array.isArray(loc.parent)) {
		const idx = Number(loc.key);
		if (Number.isInteger(idx) && idx >= 0 && idx < loc.parent.length) {
			loc.parent.splice(idx, 1);
			return true;
		}
		return false;
	}
	if (isObj(loc.parent)) {
		if (!hasOwnKey(loc.parent, loc.key)) return false;
		delete (loc.parent as Record<string, unknown>)[loc.key];
		return true;
	}
	return false;
}

// setRawAt mirrors setRawAtDoc: path "" replaces the whole document.
export function setRawAt(doc: { root: unknown }, path: string, value: unknown): void {
	if (path === "") {
		doc.root = value;
		return;
	}
	setPath(doc.root, path, value);
}

export function sortByDepth(paths: string[]): void {
	paths.sort((a, b) => splitPath(b).length - splitPath(a).length);
}

// schemaNameMapKeywords mirror the upstream set.
export const schemaNameMapKeywords = new Set([
	"properties",
	"patternProperties",
	"dependentSchemas",
	"dependencies",
	"$defs",
	"definitions",
]);

// isPropertyDefinition mirrors upstream: the trailing run of name-map keywords
// in the path decides whether this node is a name map.
export function isPropertyDefinition(path: string): boolean {
	const segments = splitPath(path);
	let trailing = 0;
	for (let i = segments.length - 1; i >= 0; i--) {
		if (!schemaNameMapKeywords.has(unescapeKey(segments[i]))) break;
		trailing++;
	}
	return trailing % 2 === 1;
}

export function descriptionPath(parentPath: string): string {
	if (parentPath === "" || parentPath === "@this") return "description";
	return parentPath + ".description";
}

// literalValueKeywords carry client data, not subschemas.
export const literalValueKeywords = new Set([
	"default",
	"example",
	"examples",
	"const",
	"enum",
]);

export function isLiteralValueKeyword(key: string): boolean {
	return literalValueKeywords.has(key);
}

// findPathsByFields mirrors walkForFields: records paths of object keys whose
// unescaped name is in fields; does not descend into literal values.
export function findPathsByFields(root: unknown, fields: Set<string>): Map<string, string[]> {
	const paths = new Map<string, string[]>();
	const walk = (value: unknown, path: string): void => {
		if (isObj(value)) {
			for (const [keyStr, val] of Object.entries(value as Record<string, unknown>)) {
				const safeKey = escapeKey(keyStr);
				const childPath = path === "" ? safeKey : path + "." + safeKey;
				if (fields.has(keyStr)) {
					const list = paths.get(keyStr);
					if (list) list.push(childPath);
					else paths.set(keyStr, [childPath]);
				}
				if (isLiteralValueKeyword(keyStr) && !isPropertyDefinition(path)) continue;
				walk(val, childPath);
			}
		} else if (Array.isArray(value)) {
			value.forEach((item, i) => walk(item, joinPath(path, String(i))));
		}
	};
	walk(root, "");
	return paths;
}

export function findPaths(root: unknown, field: string): string[] {
	return findPathsByFields(root, new Set([field])).get(field) ?? [];
}

// walkForExtensions collects x-* extension paths (deeper paths first within a
// node, parents still listed). Literal values are skipped.
export function walkForExtensions(value: unknown, path: string, paths: string[]): void {
	if (Array.isArray(value)) {
		for (let i = value.length - 1; i >= 0; i--) {
			walkForExtensions(value[i], joinPath(path, String(i)), paths);
		}
		return;
	}
	if (isObj(value)) {
		for (const [keyStr, val] of Object.entries(value as Record<string, unknown>)) {
			const safeKey = escapeKey(keyStr);
			const childPath = joinPath(path, safeKey);
			if (keyStr.startsWith("x-") && !isPropertyDefinition(path)) {
				paths.push(childPath);
				continue;
			}
			if (isLiteralValueKeyword(keyStr) && !isPropertyDefinition(path)) continue;
			walkForExtensions(val, childPath, paths);
		}
	}
}

export function mergeHint(existing: string, hint: string): string {
	if (existing === "") return hint;
	if (existing === hint || existing.startsWith(hint + " (") || existing.includes(`(${hint})`)) {
		return existing;
	}
	return `${existing} (${hint})`;
}

// appendHint sets/merges the description hint at parentPath.
export function appendHint(root: unknown, parentPath: string, hint: string): void {
	const descPath = parentPath === "" || parentPath === "@this" ? "description" : parentPath + ".description";
	const existing = getPath(root, descPath);
	const merged = mergeHint(typeof existing === "string" ? existing : "", hint);
	setPath(root, descPath, merged);
}

export function contains(slice: string[], item: string): boolean {
	return slice.includes(item);
}

export function getStrings(root: unknown, path: string): string[] {
	const v = getPath(root, path);
	if (!Array.isArray(v)) return [];
	return v.filter((x): x is string => typeof x === "string");
}

export function orDefault(val: string, def: string): string {
	return val === "" ? def : val;
}
