// Ported from cliproxy/internal/translator/codex/claude/codex_claude_request.go @ 47f18e4
// (tool names, tool declarations, tool_choice and schema normalization;
// tool_addition / tool_reference dynamic tool discovery dropped).
import {
	hasUnsupportedUnicodePropertyEscape,
	SCHEMA_MAP_KEYWORDS,
	SCHEMA_VALUE_KEYWORDS,
} from "../shared/claude-tools.ts";
import { isRecord } from "../shared/json.ts";

type Rec = Record<string, unknown>;

const NAME_LIMIT = 64;

// Gateway tool ids like `mcp_github-1234abcd-..._add-issue-comment`.
const GATEWAY_TOOL_NAME = /^(?:mcp_)?([a-z][a-z0-9-]*?)-[0-9a-f]{6,}(?:-[0-9a-f]+)*_(.+)$/;

const asStr = (v: unknown): string => (typeof v === "string" ? v : "");
const asArr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);

export function shortenToolName(name: string): string {
	if (name.length <= NAME_LIMIT) return name;
	if (name.startsWith("mcp__")) {
		const idx = name.lastIndexOf("__");
		if (idx > 0) {
			const rest = name.slice(idx + 2);
			const candidate = `mcp__${rest}`;
			if (candidate.length <= NAME_LIMIT) return candidate;
			// Plain truncation would collapse every tool of a long-named server
			// onto the same prefix; keep the server words and the tool name.
			const match = GATEWAY_TOOL_NAME.exec(rest);
			if (match !== null) {
				const readable = `mcp__${match[1]}_${match[2]}`;
				if (readable.length <= NAME_LIMIT) return readable;
			}
			return candidate.slice(0, NAME_LIMIT);
		}
	}
	return name.slice(0, NAME_LIMIT);
}

export function isWebSearchToolType(type: unknown): boolean {
	return type === "web_search_20250305" || type === "web_search_20260209";
}

function uniqueName(candidate: string, used: ReadonlySet<string>): string {
	if (!used.has(candidate)) return candidate;
	for (let i = 1; ; i++) {
		const suffix = `_${i}`;
		const name = candidate.slice(0, Math.max(0, NAME_LIMIT - suffix.length)) + suffix;
		if (!used.has(name)) return name;
	}
}

// original -> unique short name; deferred tools are numbered after the rest.
export function buildShortNameMap(body: unknown): ReadonlyMap<string, string> {
	const tools = asArr(isRecord(body) ? body.tools : undefined).filter(isRecord);
	const named = tools.filter((tool) => asStr(tool.name) !== "");
	const ordered = [
		...named.filter((tool) => tool.defer_loading !== true),
		...named.filter((tool) => tool.defer_loading === true),
	];
	const used = new Set<string>();
	const out = new Map<string, string>();
	for (const tool of ordered) {
		const name = asStr(tool.name);
		if (out.has(name)) continue;
		const short = uniqueName(shortenToolName(name), used);
		used.add(short);
		out.set(name, short);
	}
	return out;
}

export function buildReverseNameMap(clientRequest: unknown): ReadonlyMap<string, string> {
	const out = new Map<string, string>();
	for (const [original, short] of buildShortNameMap(clientRequest)) out.set(short, original);
	return out;
}

function stripDialectKeywords(value: unknown): void {
	if (Array.isArray(value)) {
		for (const item of value) stripDialectKeywords(item);
		return;
	}
	if (!isRecord(value)) return;
	delete value.$schema;
	delete value.$id;
	if (typeof value.pattern === "string" && hasUnsupportedUnicodePropertyEscape(value.pattern)) delete value.pattern;
	if (isRecord(value.patternProperties)) {
		const patternProps = value.patternProperties;
		for (const key of Object.keys(patternProps)) {
			if (hasUnsupportedUnicodePropertyEscape(key)) delete patternProps[key];
			else stripDialectKeywords(patternProps[key]);
		}
	}
	for (const key of SCHEMA_MAP_KEYWORDS) {
		if (key === "patternProperties") continue;
		const sub = value[key];
		if (isRecord(sub)) for (const child of Object.values(sub)) stripDialectKeywords(child);
	}
	for (const key of SCHEMA_VALUE_KEYWORDS) {
		const sub = value[key];
		if (isRecord(sub) || Array.isArray(sub)) stripDialectKeywords(sub);
	}
}

// Object schemas get an empty properties map; dialect keywords and regexes
// with Unicode property escapes go, since upstream schema validation rejects them.
export function normalizeToolParameters(schema: unknown): Rec {
	if (!isRecord(schema)) return { type: "object", properties: {} };
	const root = structuredClone(schema);
	stripDialectKeywords(root);
	const type = root.type;
	let isObject = false;
	if (type === undefined || type === null || type === "") {
		root.type = "object";
		isObject = true;
	} else if (type === "object" || (Array.isArray(type) && type.includes("object"))) {
		isObject = true;
	}
	if (isObject && (root.properties === undefined || root.properties === null)) root.properties = {};
	return root;
}

export function convertFunctionTool(tool: Rec, shortNames: ReadonlyMap<string, string>): Rec {
	const out: Rec = { ...tool, type: "function" };
	if ("name" in tool) out.name = shortNames.get(asStr(tool.name)) ?? shortenToolName(asStr(tool.name));
	out.parameters = normalizeToolParameters(tool.input_schema);
	delete out.input_schema;
	delete out.cache_control;
	delete out.defer_loading;
	out.strict = false;
	return out;
}

export function convertWebSearchTool(tool: Rec): Rec {
	const out: Rec = { type: "web_search" };
	if (Array.isArray(tool.allowed_domains)) out.filters = { allowed_domains: tool.allowed_domains };
	if (isRecord(tool.user_location)) out.user_location = tool.user_location;
	return out;
}

export function convertToolChoice(choice: unknown, tools: Rec[], shortNames: ReadonlyMap<string, string>): unknown {
	if (choice === undefined || choice === null) return "auto";
	const type = isRecord(choice) ? asStr(choice.type) : asStr(choice);
	switch (type) {
		case "any":
			return "required";
		case "none":
			return "none";
		case "tool": {
			const name = isRecord(choice) ? asStr(choice.name) : "";
			if (tools.some((tool) => isWebSearchToolType(tool.type) && asStr(tool.name) === name && name !== "")) {
				return { type: "web_search" };
			}
			const short = shortNames.get(name) ?? shortenToolName(name);
			return short === "" ? "auto" : { type: "function", name: short };
		}
		default:
			return "auto";
	}
}

// OpenAI strict mode needs every declared property listed in required.
export function schemaMissesRequired(schema: unknown): boolean {
	if (Array.isArray(schema)) return schema.some(schemaMissesRequired);
	if (!isRecord(schema)) return false;
	if (isRecord(schema.properties)) {
		const names = Object.keys(schema.properties);
		if (!Array.isArray(schema.required)) {
			if (names.length > 0) return true;
		} else {
			const required = new Set(schema.required.filter((r): r is string => typeof r === "string"));
			if (names.some((name) => !required.has(name))) return true;
		}
	}
	for (const key of SCHEMA_MAP_KEYWORDS) {
		const children = schema[key];
		if (isRecord(children) && Object.values(children).some(schemaMissesRequired)) return true;
	}
	return SCHEMA_VALUE_KEYWORDS.some((key) => key in schema && schemaMissesRequired(schema[key]));
}
