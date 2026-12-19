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

// openAIInputAudioMimeType mirrors the gemini request helper and normalizes
// aliases (such as audio/mp3 or m4a) to the canonical MIME types Codex accepts.
export function openAIInputAudioMimeType(audioFormat: string): string {
	const normalized = audioFormat.trim().toLowerCase();
	switch (normalized) {
		case "":
		case "wav":
		case "wave":
		case "audio/wav":
		case "audio/x-wav":
		case "audio/wave":
			return "audio/wav";
		case "mp3":
		case "mpeg":
		case "audio/mp3":
		case "audio/mpeg":
			return "audio/mpeg";
		case "ogg":
		case "audio/ogg":
			return "audio/ogg";
		case "m4a":
		case "mp4":
		case "audio/m4a":
		case "audio/x-m4a":
		case "audio/mp4":
			return "audio/mp4";
		case "flac":
		case "audio/flac":
			return "audio/flac";
		case "aac":
		case "audio/aac":
			return "audio/aac";
		case "webm":
		case "audio/webm":
			return "audio/webm";
		case "pcm16":
		case "audio/pcm":
			return "audio/pcm";
		case "g711_ulaw":
		case "g711_alaw":
		case "audio/basic":
			return "audio/basic";
		default:
			return normalized.startsWith("audio/") ? normalized : "audio/" + normalized;
	}
}

export function openAIInputAudioFormatFromMime(mimeType: string): string {
	const normalized = mimeType.trim().toLowerCase();
	switch (normalized) {
		case "audio/wav":
		case "audio/x-wav":
		case "audio/wave":
			return "wav";
		case "audio/mpeg":
		case "audio/mp3":
			return "mp3";
		case "audio/ogg":
			return "ogg";
		case "audio/mp4":
		case "audio/m4a":
		case "audio/x-m4a":
			return "m4a";
		case "audio/webm":
			return "webm";
		case "audio/flac":
			return "flac";
		case "audio/aac":
			return "aac";
		case "audio/pcm":
			return "pcm16";
		default:
			return normalized.startsWith("audio/") ? normalized.slice(6) : normalized;
	}
}

export function parseAudioDataUrl(value: string): { mime: string; data: string } | null {
	if (!value.toLowerCase().startsWith("data:")) return null;
	const comma = value.indexOf(",");
	if (comma < 0 || comma === value.length - 1) return null;
	const metadata = value.slice(5, comma);
	const parts = metadata.split(";").map((p) => p.trim());
	if (parts.at(-1)?.toLowerCase() !== "base64") return null;
	return { mime: (parts[0] ?? "").toLowerCase(), data: value.slice(comma + 1) };
}

function canonicalAudioDataUrl(url: string, fallbackFormat: string): string {
	const parsed = parseAudioDataUrl(url);
	if (parsed === null) return url;
	const canonicalMime = openAIInputAudioMimeType(parsed.mime || fallbackFormat);
	const expectedPrefix = `data:${canonicalMime};base64,`;
	if (url.startsWith(expectedPrefix)) return url;
	return `${expectedPrefix}${parsed.data}`;
}

// Codex Responses requires `{ type: "input_audio", audio_url: "data:<mime>;base64,..." }`
// with canonical MIME types (e.g. audio/mpeg, not audio/mp3; audio/mp4, not audio/m4a).
export function normalizeResponsesInputAudioPart(part: Record<string, unknown>): Record<string, unknown> | null {
	const nested = isObject(part["input_audio"]) ? part["input_audio"] : null;
	const format = typeof nested?.["format"] === "string"
		? nested["format"]
		: (typeof part["format"] === "string" ? part["format"] : "");
	const rawUrl = typeof part["audio_url"] === "string" && part["audio_url"] !== ""
		? part["audio_url"]
		: (typeof nested?.["audio_url"] === "string" ? nested["audio_url"] : "");
	if (rawUrl !== "") {
		const normalizedUrl = canonicalAudioDataUrl(rawUrl, format);
		if (
			normalizedUrl === part["audio_url"] &&
			nested === null &&
			!("data" in part) &&
			!("format" in part)
		) {
			return part;
		}
		return { type: "input_audio", audio_url: normalizedUrl };
	}
	const rawData = typeof nested?.["data"] === "string" && nested["data"] !== ""
		? nested["data"]
		: (typeof part["data"] === "string" ? part["data"] : "");
	if (rawData === "") return null;
	const audioUrl = rawData.toLowerCase().startsWith("data:")
		? canonicalAudioDataUrl(rawData, format)
		: `data:${openAIInputAudioMimeType(format)};base64,${rawData}`;
	return { type: "input_audio", audio_url: audioUrl };
}

export { parseJson };
