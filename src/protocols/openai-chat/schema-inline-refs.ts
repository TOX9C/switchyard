// Port of the local-$ref inlining half of upstream util/gemini_schema.go
// (inlineLocalRefsForClean). Operates on parsed JS values; definitions
// containers are dropped when cleaning.

import { isObj } from "./schema-paths.ts";

const MAX_INLINED_SCHEMA_BYTES = 256 * 1024;
const MAX_FALLBACK_DESCRIPTION_BYTES = 512;

const literalValueKeywords = new Set(["default", "example", "examples", "const", "enum"]);
const schemaNameMapKeywords = new Set([
	"properties",
	"patternProperties",
	"dependentSchemas",
	"dependencies",
	"$defs",
	"definitions",
]);

function sortedKeys<V>(m: Record<string, V>): string[] {
	return Object.keys(m).sort();
}

// jsonStringEncodedSize mirrors encoding/json's default HTML escaping.
function jsonStringEncodedSize(s: string): number {
	let size = 2;
	for (let i = 0; i < s.length; i++) {
		const c = s.charCodeAt(i);
		if (c < 0x20) {
			if (c === 0x0a || c === 0x0d || c === 0x09) size += 2;
			else size += 6;
		} else if (c === 0x22 || c === 0x5c) {
			size += 2;
		} else if (c === 0x3c || c === 0x3e || c === 0x26) {
			size += 6;
		} else if (c < 0x80) {
			size++;
		} else if (c === 0xe2 && i + 2 < s.length) {
			const c1 = s.charCodeAt(i + 1);
			const c2 = s.charCodeAt(i + 2);
			if (c1 === 0x80 && (c2 === 0xa8 || c2 === 0xa9)) {
				size += 6;
				i += 2;
				continue;
			}
			size++;
		} else {
			size++;
		}
	}
	return size;
}

function jsonValueSize(value: unknown): number {
	if (value === null || value === undefined) return 4;
	if (typeof value === "boolean") return 5;
	if (typeof value === "number") return String(value).length;
	if (typeof value === "string") return jsonStringEncodedSize(value);
	if (Array.isArray(value)) {
		let size = 2;
		for (const item of value) size += jsonValueSize(item) + 1;
		return size;
	}
	if (isObj(value)) {
		let size = 2;
		for (const [key, item] of Object.entries(value)) {
			size += jsonStringEncodedSize(key) + 1 + jsonValueSize(item) + 1;
		}
		return size;
	}
	return 16;
}

function cleanExpansionSize(value: unknown, inNameMap: boolean): number {
	if (value === null || value === undefined) return 4;
	if (typeof value === "boolean") return 5;
	if (typeof value === "number") return String(value).length;
	if (typeof value === "string") return jsonStringEncodedSize(value);
	if (Array.isArray(value)) {
		let size = 2;
		for (const item of value) {
			size += cleanExpansionSize(item, false) + 1;
			if (size > MAX_INLINED_SCHEMA_BYTES + 1) return MAX_INLINED_SCHEMA_BYTES + 1;
		}
		return size;
	}
	if (isObj(value)) {
		let size = 2;
		for (const [key, item] of Object.entries(value)) {
			if (!inNameMap && (key === "$defs" || key === "definitions")) continue;
			let child = item;
			let childInNameMap = false;
			if (!inNameMap) {
				if (literalValueKeywords.has(key)) {
					size += jsonStringEncodedSize(key) + 1 + jsonValueSize(child) + 1;
					if (size > MAX_INLINED_SCHEMA_BYTES + 1) return MAX_INLINED_SCHEMA_BYTES + 1;
					continue;
				}
				if (schemaNameMapKeywords.has(key)) childInNameMap = true;
			}
			size += jsonStringEncodedSize(key) + 1 + cleanExpansionSize(child, childInNameMap) + 1;
			if (size > MAX_INLINED_SCHEMA_BYTES + 1) return MAX_INLINED_SCHEMA_BYTES + 1;
		}
		return size;
	}
	return 16;
}

function targetExpansionSize(value: unknown, forClean: boolean): number {
	if (!forClean) return jsonValueSize(value);
	return cleanExpansionSize(value, false);
}

function deepEqual(a: unknown, b: unknown): boolean {
	return JSON.stringify(a) === JSON.stringify(b);
}

function deepCopy(value: unknown): unknown {
	if (Array.isArray(value)) return value.map(deepCopy);
	if (isObj(value)) {
		const out: Record<string, unknown> = {};
		for (const [k, v] of Object.entries(value)) out[k] = deepCopy(v);
		return out;
	}
	return value;
}

function resolveJSONPointer(root: unknown, ref: string): [unknown, boolean] {
	let current: unknown = root;
	for (const rawPart of ref.slice(2).split("/")) {
		const part = rawPart.replace(/~1/g, "/").replace(/~0/g, "~");
		if (isObj(current)) {
			if (!(part in (current as Record<string, unknown>))) return [undefined, false];
			current = (current as Record<string, unknown>)[part];
		} else if (Array.isArray(current)) {
			const idx = Number(part);
			if (!Number.isInteger(idx) || idx < 0 || idx >= current.length) return [undefined, false];
			current = current[idx];
		} else {
			return [undefined, false];
		}
	}
	return [current, true];
}

function refName(ref: string): string {
	const idx = ref.lastIndexOf("/");
	if (idx >= 0 && idx + 1 < ref.length) {
		return ref.slice(idx + 1).replace(/~1/g, "/").replace(/~0/g, "~");
	}
	return ref;
}

const ANNOTATION_KEYS = new Set([
	"title", "description", "default", "example", "examples", "$comment",
	"deprecated", "readOnly", "writeOnly",
]);

function mergeInlinedRefSchemas(target: Record<string, unknown>, siblings: Record<string, unknown>): Record<string, unknown> {
	if (Object.keys(siblings).length > 0 && (target["unevaluatedProperties"] != null || target["unevaluatedItems"] != null)) {
		return conjoinInlinedRefSchemas(target, siblings);
	}
	for (const [a, b] of [
		["additionalProperties", "properties"],
		["additionalProperties", "patternProperties"],
		["additionalProperties", "additionalProperties"],
		["items", "prefixItems"],
		["contains", "contains"],
		["contains", "minContains"],
		["contains", "maxContains"],
	]) {
		if ((target[a] != null && siblings[b] != null) || (siblings[a] != null && target[b] != null)) {
			return conjoinInlinedRefSchemas(target, siblings);
		}
	}
	const out: Record<string, unknown> = { ...target };
	for (const [key, value] of Object.entries(siblings)) {
		if (!ANNOTATION_KEYS.has(key)) {
			const previous = target[key];
			if (previous !== undefined && !deepEqual(previous, value)) {
				return conjoinInlinedRefSchemas(target, siblings);
			}
		}
		out[key] = value;
	}
	return out;
}

function conjoinInlinedRefSchemas(target: Record<string, unknown>, siblings: Record<string, unknown>): Record<string, unknown> {
	const out: Record<string, unknown> = { ...siblings };
	const branches: unknown[] = [target];
	const existing = siblings["allOf"];
	if (Array.isArray(existing)) branches.push(...existing);
	out["allOf"] = branches;
	return out;
}

type RefState = { budget: number };

function cyclicRefFallback(node: Record<string, unknown>, target: unknown, ref: string): Record<string, unknown> {
	const out: Record<string, unknown> = {};
	if (isObj(target)) {
		for (const key of ["type", "nullable", "description"]) {
			if (key in target) {
				const value = (target as Record<string, unknown>)[key];
				if (key === "description" && typeof value === "string" && value.length > MAX_FALLBACK_DESCRIPTION_BYTES) continue;
				out[key] = value;
			}
		}
	}
	for (const [key, value] of Object.entries(node)) {
		if (key !== "$ref") out[key] = value;
	}
	const name = refName(ref);
	const hint = "See: " + name;
	const desc = out["description"];
	if (typeof desc === "string" && desc !== "") {
		out["description"] = mergeHintLocal(desc, hint);
	} else {
		out["description"] = hint;
	}
	return out;
}

function mergeHintLocal(existing: string, hint: string): string {
	if (existing === "") return hint;
	if (existing === hint || existing.startsWith(hint + " (") || existing.includes(`(${hint})`)) return existing;
	return `${existing} (${hint})`;
}

function resolveSchemaEntry(root: unknown, key: string, item: unknown, active: Set<string>, state: RefState, forClean: boolean): unknown {
	if (literalValueKeywords.has(key)) return deepCopy(item);
	if (schemaNameMapKeywords.has(key)) {
		if (isObj(item)) {
			const out: Record<string, unknown> = {};
			for (const name of sortedKeys(item)) {
				out[name] = resolveLocalRefs(root, (item as Record<string, unknown>)[name], active, state, false, forClean);
			}
			return out;
		}
	}
	return resolveLocalRefs(root, item, active, state, false, forClean);
}

function resolveRefFallback(root: unknown, node: Record<string, unknown>, target: unknown, ref: string, active: Set<string>, state: RefState, forClean: boolean): Record<string, unknown> {
	const out = cyclicRefFallback(node, target, ref);
	if (isObj(target)) {
		const description = (target as Record<string, unknown>)["description"];
		if (typeof description === "string" && description !== "" && description.length <= MAX_FALLBACK_DESCRIPTION_BYTES) {
			if (!("description" in node)) {
				const cost = jsonStringEncodedSize(description);
				if (cost > state.budget) {
					out["description"] = "See: " + refName(ref);
				} else {
					state.budget -= cost;
				}
			}
		}
	}
	for (const key of sortedKeys(node)) {
		if (key === "$ref" || key === "description") continue;
		if (forClean && (key === "$defs" || key === "definitions")) {
			delete out[key];
			continue;
		}
		out[key] = resolveSchemaEntry(root, key, node[key], active, state, forClean);
	}
	return out;
}

function resolveLocalRefs(root: unknown, value: unknown, active: Set<string>, state: RefState, inNameMap: boolean, forClean: boolean): unknown {
	if (Array.isArray(value)) {
		return value.map((item) => resolveLocalRefs(root, item, active, state, false, forClean));
	}
	if (isObj(value)) {
		const node = value as Record<string, unknown>;
		if (!inNameMap) {
			const ref = node["$ref"];
			if (typeof ref === "string" && ref.startsWith("#/")) {
				const [target, okTarget] = resolveJSONPointer(root, ref);
				if (okTarget) {
					if (active.has(ref)) {
						return resolveRefFallback(root, node, target, ref, active, state, forClean);
					}
					const size = targetExpansionSize(target, forClean);
					if (size > state.budget) {
						return resolveRefFallback(root, node, target, ref, active, state, forClean);
					}
					state.budget -= size;
					active.add(ref);
					const resolvedTarget = resolveLocalRefs(root, target, active, state, false, forClean);
					active.delete(ref);
					if (isObj(resolvedTarget)) {
						const siblings: Record<string, unknown> = {};
						for (const key of sortedKeys(node)) {
							if (key === "$ref") continue;
							if (forClean && (key === "$defs" || key === "definitions")) continue;
							siblings[key] = resolveSchemaEntry(root, key, node[key], active, state, forClean);
						}
						return mergeInlinedRefSchemas(resolvedTarget, siblings);
					}
				}
			}
		}
		const out: Record<string, unknown> = {};
		for (const key of sortedKeys(node)) {
			if (forClean && !inNameMap && (key === "$defs" || key === "definitions")) continue;
			out[key] = resolveSchemaEntry(root, key, node[key], active, state, forClean);
		}
		return out;
	}
	return value;
}

function resolveSchemaRoot(root: unknown, state: RefState, forClean: boolean): unknown {
	if (!isObj(root)) {
		return resolveLocalRefs(root, root, new Set(), state, false, forClean);
	}
	const rootMap = root as Record<string, unknown>;
	const out: Record<string, unknown> = {};
	for (const key of sortedKeys(rootMap)) {
		const item = rootMap[key];
		switch (key) {
			case "$defs":
			case "definitions":
				if (!forClean) out[key] = undefined; // resolved after body below
				break;
			case "$ref":
				out[key] = item;
				break;
			default:
				out[key] = resolveSchemaEntry(rootMap, key, item, new Set(), state, forClean);
			}
	}
	// Drop placeholder keys set to undefined.
	for (const key of Object.keys(out)) {
		if (out[key] === undefined && (key === "$defs" || key === "definitions")) delete out[key];
	}

	const ref = rootMap["$ref"];
	if (typeof ref === "string" && ref.startsWith("#/")) {
		const [target, okTarget] = resolveJSONPointer(rootMap, ref);
		if (okTarget) {
			const size = targetExpansionSize(target, forClean);
			if (size <= state.budget) {
				state.budget -= size;
				const active = new Set<string>([ref]);
				const resolvedTarget = resolveLocalRefs(rootMap, target, active, state, false, forClean);
				if (isObj(resolvedTarget)) {
					delete out["$ref"];
					delete out["$defs"];
					delete out["definitions"];
					delete out["$schema"];
					const merged = mergeInlinedRefSchemas(resolvedTarget, out);
					for (const k of Object.keys(merged)) delete out[k];
					Object.assign(out, merged);
					if ("$schema" in rootMap) out["$schema"] = rootMap["$schema"];
				} else {
					const fallback = resolveRefFallback(rootMap, out, target, ref, new Set(), state, forClean);
					for (const k of Object.keys(out)) delete out[k];
					Object.assign(out, fallback);
				}
			} else {
				const fallback = resolveRefFallback(rootMap, out, target, ref, new Set(), state, forClean);
				for (const k of Object.keys(out)) delete out[k];
				Object.assign(out, fallback);
			}
			delete out["$ref"];
		}
	}

	if (!forClean) {
		for (const key of ["$defs", "definitions"]) {
			if (key in rootMap) {
				out[key] = resolveSchemaEntry(rootMap, key, rootMap[key], new Set(), state, false);
			}
		}
	}
	return out;
}

// inlineLocalRefsForClean mirrors upstream: resolves local $refs against the
// root (or the single-key {"schema": ...} carrier's inner schema), dropping
// definition containers when cleaning.
export function inlineLocalRefsForClean(jsonStr: string): unknown | null {
	if (!jsonStr.includes('"$ref"')) return null;
	let root: unknown;
	try {
		root = JSON.parse(jsonStr);
	} catch {
		return null;
	}
	let resolveRoot = root;
	let wrapped = false;
	if (isObj(root) && Object.keys(root).length === 1 && isObj((root as Record<string, unknown>)["schema"])) {
		resolveRoot = (root as Record<string, unknown>)["schema"];
		wrapped = true;
	}
	const state: RefState = { budget: MAX_INLINED_SCHEMA_BYTES };
	if (!wrapped) {
		return resolveSchemaRoot(root, state, true);
	}
	const resolved = resolveSchemaRoot(resolveRoot, state, true);
	return { schema: resolved };
}
