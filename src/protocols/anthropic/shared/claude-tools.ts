// Ported from cliproxy/internal/util/{claude_schema,claude_tool_id,claude_tool_result,translator}.go @ 47f18e4
// Tool/schema helpers split from claude.ts to stay under 400 lines.

import { createHash } from "node:crypto";
import { isRecord, stringifyGo, type Json } from "./json.ts";

// ---------- JSON schema normalization for OpenAI tools ----------

export const SCHEMA_MAP_KEYWORDS = [
	"properties",
	"$defs",
	"definitions",
	"patternProperties",
	"dependentSchemas",
	"dependencies",
] as const;

export const SCHEMA_VALUE_KEYWORDS = [
	"items",
	"prefixItems",
	"contains",
	"additionalProperties",
	"propertyNames",
	"unevaluatedProperties",
	"unevaluatedItems",
	"additionalItems",
	"contentSchema",
	"anyOf",
	"oneOf",
	"allOf",
	"not",
	"if",
	"then",
	"else",
] as const;

export function hasUnsupportedUnicodePropertyEscape(pattern: string): boolean {
	for (let i = 0; i < pattern.length; i++) {
		if (pattern[i] !== "\\") continue;
		if (i + 1 >= pattern.length) break;
		const next = pattern[i + 1]!;
		if ((next === "p" || next === "P") && i + 2 < pattern.length && pattern[i + 2] === "{") return true;
		if (next === "0") return true;
		i++;
	}
	return false;
}

export function normalizeObjectSchemaProperties(schema: unknown): unknown {
	if (typeof schema === "boolean") {
		// JSON Schema boolean subschemas are valid, but strict upstream validators
		// reject them. true -> {}; false preserved.
		return schema ? {} : schema;
	}
	if (Array.isArray(schema)) {
		for (let i = 0; i < schema.length; i++) schema[i] = normalizeObjectSchemaProperties(schema[i]);
		return schema;
	}
	if (!isRecord(schema)) return schema;

	if (schema.type === "object" && !("properties" in schema)) {
		schema.properties = {};
	}
	if (typeof schema.pattern === "string" && hasUnsupportedUnicodePropertyEscape(schema.pattern)) {
		delete schema.pattern;
	}
	if (isRecord(schema.patternProperties)) {
		for (const key of Object.keys(schema.patternProperties)) {
			if (hasUnsupportedUnicodePropertyEscape(key)) {
				delete schema.patternProperties[key];
			} else {
				schema.patternProperties[key] = normalizeObjectSchemaProperties(schema.patternProperties[key]);
			}
		}
	}
	for (const mapKey of SCHEMA_MAP_KEYWORDS) {
		if (mapKey === "patternProperties") continue;
		const subMap = schema[mapKey];
		if (isRecord(subMap)) {
			for (const subKey of Object.keys(subMap)) {
				subMap[subKey] = normalizeObjectSchemaProperties(subMap[subKey]);
			}
		}
	}
	for (const valKey of SCHEMA_VALUE_KEYWORDS) {
		if (!(valKey in schema)) continue;
		const val = schema[valKey];
		if (typeof val === "boolean") {
			if (valKey !== "additionalProperties" && val) schema[valKey] = {};
		} else if (isRecord(val)) {
			schema[valKey] = normalizeObjectSchemaProperties(val);
		} else if (Array.isArray(val)) {
			for (let i = 0; i < val.length; i++) val[i] = normalizeObjectSchemaProperties(val[i]);
		}
	}
	return schema;
}

// ---------- tool ids / names ----------

let claudeToolUseIDCounter = 0;

export function sanitizeClaudeToolID(id: string): string {
	const s = id.replace(/[^a-zA-Z0-9_-]/g, "_");
	if (s !== "") return s;
	claudeToolUseIDCounter++;
	return `toolu_${Date.now()}_${claudeToolUseIDCounter}`;
}

export function sanitizeClaudeFunctionName(name: string): string {
	if (name === "") return "";
	let s = name.replace(/[^a-zA-Z0-9_-]/g, "_");
	if (s.length > 64) s = s.slice(0, 64);
	return s === "" ? "_" : s;
}

const GEMINI_CLAUDE_TOOL_USE_ID_PREFIX = "cpa_gemini_";

export function geminiClaudeToolUseID(callID: string, name: string, argsRaw: string): string {
	callID = callID.trim();
	name = name.trim();
	if (callID === "" || name === "") return "";
	let args = argsRaw.trim();
	if (args !== "") {
		try {
			args = stringifyGo(JSON.parse(args));
		} catch {
			args = argsRaw.trim();
		}
	}
	const sum = createHash("sha256").update(`${callID}\0${name}\0${args}`, "latin1").digest();
	return GEMINI_CLAUDE_TOOL_USE_ID_PREFIX + sum.subarray(0, 16).toString("hex");
}

export function isGeminiClaudeToolUseID(id: string): boolean {
	const trimmed = id.trim();
	if (!trimmed.startsWith(GEMINI_CLAUDE_TOOL_USE_ID_PREFIX)) return false;
	const digest = trimmed.slice(GEMINI_CLAUDE_TOOL_USE_ID_PREFIX.length);
	return digest.length === 32 && /^[0-9a-fA-F]{32}$/.test(digest);
}

// ---------- Claude tool_result normalization (for Gemini functionResponse) ----------

export interface ClaudeToolResult {
	result: string;
	resultIsRaw: boolean;
	isError: boolean;
	images: { mimeType: string; data: string }[];
}

function isClaudeBase64Media(block: unknown): boolean {
	if (!isRecord(block)) return false;
	const blockType = block.type;
	if (blockType !== "image" && blockType !== "document") return false;
	const source = block.source;
	return isRecord(source) && source.type === "base64";
}

function claudeImageFromBlock(block: unknown): { mimeType: string; data: string } | null {
	if (!isRecord(block)) return null;
	const source = isRecord(block.source) ? block.source : {};
	const data = typeof source.data === "string" ? source.data : "";
	if (data === "") return null;
	const mimeType = typeof source.media_type === "string" ? source.media_type : "";
	if (block.type === "document" && mimeType === "") return null;
	return { mimeType, data };
}

export function convertClaudeToolResultContent(content: unknown): Omit<ClaudeToolResult, "isError"> {
	const empty: Omit<ClaudeToolResult, "isError"> = { result: "", resultIsRaw: false, images: [] };
	if (content === undefined || content === null) return empty;
	if (typeof content === "string") return { result: content, resultIsRaw: false, images: [] };
	if (Array.isArray(content)) {
		const images: { mimeType: string; data: string }[] = [];
		const nonImage: unknown[] = [];
		for (const block of content) {
			if (isClaudeBase64Media(block)) {
				const img = claudeImageFromBlock(block);
				if (img !== null) images.push(img);
				continue;
			}
			nonImage.push(block);
		}
		if (nonImage.length === 1) {
			return { result: stringifyGo(nonImage[0]), resultIsRaw: true, images };
		}
		if (nonImage.length > 1) {
			return { result: stringifyGo(nonImage), resultIsRaw: true, images };
		}
		return { result: "", resultIsRaw: false, images };
	}
	if (isRecord(content)) {
		if (isClaudeBase64Media(content)) {
			const img = claudeImageFromBlock(content);
			return img !== null
				? { result: "", resultIsRaw: false, images: [img] }
				: empty;
		}
		return { result: stringifyGo(content), resultIsRaw: true, images: [] };
	}
	if (typeof content === "number" || typeof content === "boolean") {
		return { result: stringifyGo(content), resultIsRaw: true, images: [] };
	}
	return empty;
}

export function convertClaudeToolResult(block: unknown): ClaudeToolResult {
	const content = isRecord(block) ? block.content : undefined;
	const result = convertClaudeToolResultContent(content);
	const isError = isRecord(block) && block.is_error === true;
	return { ...result, isError };
}

// ---------- Claude tool input schema normalization ----------

const EMPTY_CLAUDE_TOOL_INPUT_SCHEMA = `{"type":"object","properties":{}}`;

function claudeSchemaObject(raw: unknown): Record<string, unknown> {
	return isRecord(raw) ? (raw as Record<string, unknown>) : {};
}

function claudeSchemaCanBeObject(schema: Record<string, unknown>): boolean {
	if (!("type" in schema)) return true;
	const t = schema.type;
	if (typeof t === "string") return t === "object";
	if (Array.isArray(t)) return t.includes("object");
	return false;
}

export function normalizeClaudeToolInputSchema(schema: unknown): unknown {
	if (!isRecord(schema)) return JSON.parse(EMPTY_CLAUDE_TOOL_INPUT_SCHEMA);
	const root = schema as Record<string, unknown>;
	const properties = claudeSchemaObject(root.properties);
	for (const unionName of ["anyOf", "oneOf", "allOf"]) {
		if (!(unionName in root)) continue;
		const unionRaw = root[unionName];
		delete root[unionName];
		if (!Array.isArray(unionRaw)) continue;
		for (const branchRaw of unionRaw) {
			if (!isRecord(branchRaw) || !claudeSchemaCanBeObject(branchRaw)) continue;
			const branchProps = claudeSchemaObject(branchRaw.properties);
			for (const [name, property] of Object.entries(branchProps)) {
				if (!(name in properties)) properties[name] = property;
			}
			if (unionName === "allOf") {
				// merge required
				const branchRequired = branchRaw.required;
				if (Array.isArray(branchRequired)) {
					const existing = Array.isArray(root.required) ? (root.required as unknown[]) : [];
					const seen = new Set(existing);
					const merged = existing.slice();
					for (const name of branchRequired) {
						if (typeof name === "string" && !seen.has(name)) {
							seen.add(name);
							merged.push(name);
						}
					}
					if (merged.length > 0) root.required = merged;
				}
			}
		}
	}
	root.type = "object";
	root.properties = properties;
	return root;
}

// ---------- misc ----------

export function encodeDataURL(mimeType: string, data: string | Uint8Array): string {
	const b64 = typeof data === "string" ? data : Buffer.from(data).toString("base64");
	return `data:${mimeType};base64,${b64}`;
}

export function rawOf(value: unknown): string {
	return stringifyGo(value);
}

export type { Json };
