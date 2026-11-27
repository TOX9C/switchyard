import { del, get, isObject, parseJson, set } from "./json.ts";
import { mimeTypes } from "./mime-types.ts";

const functionNameSanitizer = /[^a-zA-Z0-9_.:-]/g;

// SanitizeFunctionName matches Gemini/Vertex AI function name rules:
// [^a-zA-Z0-9_.:-] -> "_", must start with a letter or underscore, max 64 chars.
export function sanitizeFunctionName(name: string): string {
	if (name === "") return "";
	let sanitized = name.replace(functionNameSanitizer, "_");
	if (sanitized.length > 0) {
		const first = sanitized.charCodeAt(0);
		const ok = (first >= 97 && first <= 122) || (first >= 65 && first <= 90) || first === 95;
		if (!ok) {
			if (sanitized.length >= 64) sanitized = sanitized.slice(0, 63);
			sanitized = "_" + sanitized;
		}
	} else {
		sanitized = "_";
	}
	if (sanitized.length > 64) sanitized = sanitized.slice(0, 64);
	return sanitized;
}

const claudeToolUseIDSanitizer = /[^a-zA-Z0-9_-]/g;
const claudeFunctionNameSanitizer = /[^a-zA-Z0-9_-]/g;
let claudeToolUseIDCounter = 0;

const tooluLetters = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";

// GenerateClaudeToolCallID mirrors common.GenerateClaudeToolCallID: "toolu_"
// plus 24 chars drawn uniformly from the alphanumeric alphabet.
export function generateClaudeToolCallID(): string {
	let out = "toolu_";
	const buf = new Uint8Array(32);
	let n = 0;
	while (n < 24) {
		crypto.getRandomValues(buf);
		for (const b of buf) {
			if (b < 248) {
				out += tooluLetters[b % 62];
				n++;
				if (n === 24) break;
			}
		}
	}
	return out;
}

// SanitizeClaudeToolID ensures ^[a-zA-Z0-9_-]+$; empty gets a generated fallback.
export function sanitizeClaudeToolID(id: string): string {
	let s = id.replace(claudeToolUseIDSanitizer, "_");
	if (s === "") {
		s = `toolu_${Date.now()}_${++claudeToolUseIDCounter}`;
	}
	return s;
}

// SanitizeClaudeFunctionName ensures ^[a-zA-Z0-9_-]{1,64}$.
export function sanitizeClaudeFunctionName(name: string): string {
	if (name === "") return "";
	let s = name.replace(claudeFunctionNameSanitizer, "_");
	if (s.length > 64) s = s.slice(0, 64);
	if (s === "") s = "_";
	return s;
}

// restoreSanitizedToolName mirrors util.RestoreSanitizedToolName.
export function restoreSanitizedToolName(toolNameMap: Map<string, string> | Record<string, string> | null | undefined, sanitizedName: string): string {
	if (sanitizedName === "" || toolNameMap == null) return sanitizedName;
	const original = toolNameMap instanceof Map ? toolNameMap.get(sanitizedName) : toolNameMap[sanitizedName];
	return original !== undefined && original !== "" ? original : sanitizedName;
}

// renameKey mirrors util.RenameKey on plain objects: move oldKeyPath value to
// newKeyPath. Returns false when the old key does not exist.
export function renameKey(root: unknown, oldKeyPath: string, newKeyPath: string): boolean {
	const value = get(root, oldKeyPath);
	if (value === undefined) return false;
	set(root, newKeyPath, value);
	del(root, oldKeyPath);
	return true;
}

const emptyClaudeToolInputSchema = { type: "object", properties: {} };

function schemaObject(raw: unknown): Record<string, unknown> {
	return isObject(raw) ? { ...raw } : {};
}

function schemaCanBeObject(schema: Record<string, unknown>): boolean {
	if (!("type" in schema)) return true;
	const t = schema["type"];
	if (typeof t === "string") return t === "object";
	if (Array.isArray(t)) return t.includes("object");
	return false;
}

function mergeClaudeSchemaRequired(root: Record<string, unknown>, branchRequired: unknown): void {
	let required: string[] = Array.isArray(root["required"]) ? (root["required"] as string[]) : [];
	if (!Array.isArray(branchRequired)) return;
	const seen = new Set(required);
	for (const name of branchRequired) {
		if (typeof name !== "string" || seen.has(name)) continue;
		required.push(name);
		seen.add(name);
	}
	if (required.length > 0) root["required"] = required;
}

// normalizeClaudeToolInputSchema mirrors util.NormalizeClaudeToolInputSchema:
// Claude requires a root object schema without top-level unions.
export function normalizeClaudeToolInputSchema(schema: unknown): unknown {
	if (!isObject(schema)) return emptyClaudeToolInputSchema;
	const root: Record<string, unknown> = { ...schema };
	const properties = schemaObject(root["properties"]);
	for (const unionName of ["anyOf", "oneOf", "allOf"]) {
		const unionRaw = root[unionName];
		if (unionRaw === undefined) continue;
		delete root[unionName];
		if (!Array.isArray(unionRaw)) continue;
		for (const branchRaw of unionRaw) {
			if (!isObject(branchRaw) || !schemaCanBeObject(branchRaw)) continue;
			for (const [name, property] of Object.entries(schemaObject(branchRaw["properties"]))) {
				if (!(name in properties)) properties[name] = property;
			}
			if (unionName === "allOf") mergeClaudeSchemaRequired(root, branchRaw["required"]);
		}
	}
	root["type"] = "object";
	root["properties"] = properties;
	return root;
}

// normalizeOpenAIFileData mirrors common.NormalizeOpenAIFileData: returns
// [mimeType, data, ok] for an OpenAI file payload.
export function normalizeOpenAIFileData(filename: string, fallbackMIMEType: string, fileData: string): [string, string, boolean] {
	if (fileData === "") return ["", "", false];
	let fallback = fallbackMIMEType;
	if (fallback === "") {
		const base = filename.split("/").pop() ?? filename;
		const dot = base.lastIndexOf(".");
		const ext = dot >= 0 ? base.slice(dot + 1).toLowerCase() : "";
		fallback = ext !== "" ? (mimeTypes[ext] ?? "") : "";
	}
	if (!fileData.toLowerCase().startsWith("data:")) {
		if (fallback === "") return ["", "", false];
		return [fallback, fileData, true];
	}
	const rest = fileData.slice(5);
	const comma = rest.indexOf(",");
	if (comma < 0 || comma === rest.length - 1) return ["", "", false];
	const metadata = rest.slice(0, comma);
	const payload = rest.slice(comma + 1);
	const fields = metadata.split(";");
	const mimeType = fields[0].trim();
	if (mimeType === "") return ["", "", false];
	for (const field of fields.slice(1)) {
		if (field.trim().toLowerCase() === "base64") return [mimeType, payload, true];
	}
	return ["", "", false];
}

// openAIInputAudioMimeType mirrors the gemini request helper.
export function openAIInputAudioMimeType(audioFormat: string): string {
	switch (audioFormat) {
		case "":
		case "wav": return "audio/wav";
		case "mp3": return "audio/mpeg";
		case "ogg": return "audio/ogg";
		case "flac": return "audio/flac";
		case "aac": return "audio/aac";
		case "webm": return "audio/webm";
		case "pcm16": return "audio/pcm";
		case "g711_ulaw":
		case "g711_alaw": return "audio/basic";
		default: return "audio/" + audioFormat;
	}
}

export { parseJson };
