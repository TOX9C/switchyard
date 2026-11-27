// Ported from cliproxy/internal/translator/common/vertex_partial_args.go (simplified) and
// internal/util/gemini_schema.go (subset) @ 47f18e4.

import { isRecord, parseBody, stringifyGo } from "../shared/json.ts";

function asStr(v: unknown): string {
	return typeof v === "string" ? v : "";
}

// ---------- vertex streaming function calls (simplified) ----------

export function isVertexStreamingFunctionCall(fc: unknown): boolean {
	if (!isRecord(fc)) return false;
	let partialArgs = fc.partialArgs ?? fc.partial_args;
	if (partialArgs !== undefined) {
		if (Array.isArray(partialArgs) && partialArgs.length === 0 && fc.args !== undefined && !vertexFunctionCallWillContinue(fc)) {
			return false;
		}
		return true;
	}
	if (fc.willContinue !== undefined || fc.will_continue !== undefined) {
		if (fc.args !== undefined && !vertexFunctionCallWillContinue(fc)) return false;
		return true;
	}
	return false;
}

export function vertexFunctionCallWillContinue(fc: unknown): boolean {
	return isRecord(fc) && (fc.willContinue === true || fc.will_continue === true);
}

export function isGeminiNonEmptyFunctionCall(fc: unknown): boolean {
	if (!isRecord(fc)) return false;
	const name = asStr(fc.name).trim();
	const id = asStr(fc.id).trim();
	if (name !== "" || id !== "") return true;
	const partial = fc.partialArgs ?? fc.partial_args;
	if (Array.isArray(partial) && partial.length > 0) return true;
	const args = fc.args;
	return isRecord(args) && Object.keys(args).length > 0;
}

// Simplified vertex partial-args assembler: accumulates leaf values by jsonPath
// and emits the complete arguments JSON once the call finishes. Anthropic clients
// concatenate input_json_delta partial_json fragments, so a single final delta
// yields the same wire result as upstream's incremental emission.
export class VertexPartialArgsAssembler {
	private values = new Map<string, unknown>();
	private strings = new Map<string, string>();
	private errValue: Error | null = null;

	err(): Error | null {
		return this.errValue;
	}

	private setError(err: Error): void {
		this.errValue = err;
	}

	// Returns the full arguments JSON when the call completes, else "".
	pushFunctionCall(fc: unknown): { delta: string; done: boolean } {
		if (this.errValue !== null || !isRecord(fc)) return { delta: "", done: false };
		const outerWillContinue = vertexFunctionCallWillContinue(fc);
		const partialArgs = fc.partialArgs ?? fc.partial_args;
		if (partialArgs !== undefined) {
			if (!Array.isArray(partialArgs)) {
				this.setError(new Error("vertex partialArgs must be an array"));
				return { delta: "", done: false };
			}
			for (const item of partialArgs) {
				if (!isRecord(item)) continue;
				this.pushPartialArg(item);
			}
		}
		const done = !outerWillContinue && !vertexInnerWillContinue(partialArgs);
		if (done) {
			return { delta: this.fullArguments(), done: true };
		}
		return { delta: "", done: false };
	}

	private pushPartialArg(item: Record<string, unknown>): void {
		const rawPath = typeof item.jsonPath === "string" ? item.jsonPath : typeof item.json_path === "string" ? item.json_path : "";
		const innerWillContinue = item.willContinue === true || item.will_continue === true;
		const path = parseVertexJSONPath(rawPath);
		if (path.some((seg) => UNSAFE_KEYS.has(seg))) {
			this.setError(new Error("vertex jsonPath names a reserved key"));
			return;
		}
		const key = path.length === 0 ? "" : path.join(".");
		if ("stringValue" in item || "string_value" in item) {
			const sv = item.stringValue ?? item.string_value;
			if (typeof sv === "string") {
				if (innerWillContinue) {
					this.strings.set(key, (this.strings.get(key) ?? "") + sv);
				} else {
					this.values.set(key, sv);
					this.strings.delete(key);
				}
			}
			return;
		}
		if ("numberValue" in item || "number_value" in item) {
			const nv = item.numberValue ?? item.number_value;
			if (typeof nv === "number") this.values.set(key, nv);
			return;
		}
		if ("boolValue" in item || "bool_value" in item) {
			const bv = item.boolValue ?? item.bool_value;
			if (typeof bv === "boolean") this.values.set(key, bv);
			return;
		}
		if ("nullValue" in item || "null_value" in item) {
			this.values.set(key, null);
			return;
		}
		if (!innerWillContinue) {
			// value-less terminal marker: nothing to record
		}
	}

	private fullArguments(): string {
		const root: Record<string, unknown> = {};
		const keys = [...this.values.keys(), ...this.strings.keys()];
		for (const key of new Set(keys)) {
			const segs = key === "" ? [] : key.split(".");
			let cur: Record<string, unknown> = root;
			for (let i = 0; i < segs.length - 1; i++) {
				const seg = segs[i]!;
				const numeric = /^\d+$/.test(seg);
				const next = Object.hasOwn(cur, seg) ? cur[seg] : undefined;
				if (!isRecord(next) && !Array.isArray(next)) {
					cur[seg] = numeric ? [] : {};
				}
				cur = cur[seg] as Record<string, unknown>;
			}
			const last = segs.length === 0 ? "" : segs[segs.length - 1]!;
			if (this.strings.has(key)) cur[last] = this.strings.get(key);
			else cur[last] = this.values.get(key) ?? null;
		}
		try {
			return JSON.stringify(root);
		} catch {
			return "{}";
		}
	}
}

const UNSAFE_KEYS: ReadonlySet<string> = new Set(["__proto__", "constructor", "prototype"]);

function vertexInnerWillContinue(partialArgs: unknown): boolean {
	if (!Array.isArray(partialArgs)) return false;
	for (const item of partialArgs) {
		if (isRecord(item) && (item.willContinue === true || item.will_continue === true)) return true;
	}
	return false;
}

// Tolerant port of parseVertexJSONPath: accepts $.a.b[0].c, a.b[0], a.0.b.
export function parseVertexJSONPath(rawPath: string): string[] {
	let s = rawPath.trim();
	if (s.startsWith("$")) s = s.slice(1);
	if (s.startsWith(".")) s = s.slice(1);
	const segs: string[] = [];
	let cur = "";
	for (let i = 0; i < s.length; i++) {
		const ch = s[i]!;
		if (ch === ".") {
			if (cur !== "") segs.push(cur);
			cur = "";
		} else if (ch === "[") {
			if (cur !== "") {
				segs.push(cur);
				cur = "";
			}
			const end = s.indexOf("]", i);
			if (end === -1) return segs;
			segs.push(s.slice(i + 1, end));
			i = end;
		} else {
			cur += ch;
		}
	}
	if (cur !== "") segs.push(cur);
	return segs;
}

// ---------- simplified JSON-schema cleaner for parametersJsonSchema ----------
// Subset of cleanJSONSchema (util/gemini_schema.go): strips metadata, keeps
// standard constraints, flattens single-type unions, ensures array items.

const GEMINI_SCHEMA_UNSUPPORTED = new Set([
	"$schema", "$id", "$anchor", "$dynamicAnchor", "$vocabulary", "$comment",
	"title", "nullable", "default", "examples", "example", "$defs", "definitions",
	"patternProperties", "dependentRequired", "dependentSchemas", "propertyNames",
	"unevaluatedProperties", "unevaluatedItems", "contentEncoding", "contentMediaType",
	"contentSchema", "if", "then", "else", "not", "readOnly", "writeOnly",
	"minContains", "maxContains", "prefixItems", "$ref",
]);

export function cleanJSONSchemaForGeminiJSONSchema(jsonStr: string): string {
	let v: unknown;
	try {
		v = JSON.parse(jsonStr);
	} catch {
		return jsonStr;
	}
	const cleaned = cleanSchemaNode(v);
	try {
		return JSON.stringify(cleaned);
	} catch {
		return jsonStr;
	}
}

function cleanSchemaNode(node: unknown): unknown {
	if (Array.isArray(node)) return node.map(cleanSchemaNode);
	if (!isRecord(node)) return node;
	const out: Record<string, unknown> = {};
	for (const [key, value] of Object.entries(node)) {
		if (GEMINI_SCHEMA_UNSUPPORTED.has(key)) continue;
		if (key === "anyOf" || key === "oneOf") {
			const branches = Array.isArray(value) ? value.map(cleanSchemaNode) : [];
			if (branches.length === 1 && isRecord(branches[0])) {
				Object.assign(out, branches[0]);
			} else if (branches.length > 1) {
				// preserve multi-branch unions
				out[key] = branches;
			}
			continue;
		}
		if (key === "allOf" && Array.isArray(value)) {
			for (const branch of value) {
				if (isRecord(branch)) Object.assign(out, cleanSchemaNode(branch) as Record<string, unknown>);
			}
			continue;
		}
		if (key === "type" && Array.isArray(value)) {
			const types = value.filter((t): t is string => typeof t === "string" && t !== "null");
			out[key] = types.length === 1 ? types[0] : types;
			if (value.includes("null") && types.length === 1) out.nullable = true;
			continue;
		}
		if (key === "enum" && Array.isArray(value)) {
			const hasNonString = value.some((e) => typeof e !== "string");
			if (!hasNonString) out[key] = value;
			else out[key] = value.map((e) => (typeof e === "string" ? e : stringifyGo(e)));
			continue;
		}
		if (key === "const") {
			out.enum = [value];
			continue;
		}
		if (key === "properties" && isRecord(value)) {
			const props: Record<string, unknown> = {};
			for (const [pk, pv] of Object.entries(value)) props[pk] = cleanSchemaNode(pv);
			out[key] = props;
			continue;
		}
		if (key === "items") {
			out[key] = cleanSchemaNode(value);
			continue;
		}
		if (key === "required" && Array.isArray(value)) {
			out[key] = value.filter((r): r is string => typeof r === "string");
			continue;
		}
		if (key === "additionalProperties") {
			if (typeof value === "boolean") out[key] = value;
			else if (isRecord(value)) out[key] = cleanSchemaNode(value);
			continue;
		}
		out[key] = cleanSchemaNode(value);
	}
	// ensure object schemas keep properties/required; array schemas get items
	if (out.type === "object" && out.properties === undefined) out.properties = {};
	if (out.type === "array" && out.items === undefined) out.items = {};
	return out;
}

export { stringifyGo };
