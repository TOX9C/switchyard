import { createHash } from "node:crypto";
import { arr, del, get, has, isObject, set } from "./json.ts";
import { parseJson } from "./json.ts";

export function joinRaw(items: unknown[]): unknown[] {
	return items;
}

// ---------- cache control ----------

function isValidCacheControl(cc: unknown): boolean {
	return isObject(cc) && cc["type"] === "ephemeral";
}

function claudeBlockCanHostCacheControl(block: unknown): boolean {
	if (!isObject(block)) return false;
	const t = block["type"];
	switch (t) {
		case undefined:
		case "":
			return true;
		case "thinking":
		case "redacted_thinking":
			return false;
		case "text":
			return typeof block["text"] === "string" && block["text"].trim() !== "";
		default:
			return true;
	}
}

// attachCacheControl copies a valid cache_control object from src onto dst.
export function attachCacheControl<T>(dst: T, src: unknown): T {
	const cc = get(src, "cache_control");
	if (!isValidCacheControl(cc) || !claudeBlockCanHostCacheControl(dst)) return dst;
	if (isObject(dst)) (dst as Record<string, unknown>)["cache_control"] = cc;
	return dst;
}

// attachMessageCacheControl applies message-level cache_control onto the last
// eligible non-empty content block of a Claude message object.
export function attachMessageCacheControl(msg: unknown, src: unknown): unknown {
	const cc = get(src, "cache_control");
	if (!isValidCacheControl(cc) || !isObject(msg)) return msg;
	const content = msg["content"];
	if (Array.isArray(content)) {
		let targetIdx = -1;
		for (let i = content.length - 1; i >= 0; i--) {
			if (claudeBlockCanHostCacheControl(content[i])) { targetIdx = i; break; }
		}
		if (targetIdx < 0) return msg;
		const block = content[targetIdx];
		if (isObject(block) && block["cache_control"] !== undefined) return msg;
		if (isObject(block)) (block as Record<string, unknown>)["cache_control"] = cc;
		return msg;
	}
	if (typeof content !== "string" || content.trim() === "") return msg;
	const textPart: Record<string, unknown> = { type: "text", text: content, cache_control: cc };
	msg["content"] = [textPart];
	return msg;
}

function extractFirstPartCacheControl(src: unknown): unknown {
	let content = get(src, "content");
	if (content === undefined) content = src;
	if (Array.isArray(content)) {
		for (const part of content) {
			const cc = isObject(part) ? part["cache_control"] : undefined;
			if (isValidCacheControl(cc)) return cc;
		}
		return undefined;
	}
	if (isObject(content)) {
		const cc = content["cache_control"];
		if (isValidCacheControl(cc)) return cc;
	}
	return undefined;
}

// attachToolMessageCacheControl hoists part- or message-level cache_control
// onto the tool_result content block.
export function attachToolMessageCacheControl(msg: unknown, src: unknown): unknown {
	let rawCC = extractFirstPartCacheControl(src);
	if (rawCC === undefined) {
		const cc = get(src, "cache_control");
		if (isValidCacheControl(cc)) rawCC = cc;
	}
	if (rawCC === undefined || !isObject(msg)) return msg;
	const content = msg["content"];
	if (Array.isArray(content)) {
		for (let i = 0; i < content.length; i++) {
			const block = content[i];
			if (isObject(block) && block["type"] === "tool_result") {
				(block as Record<string, unknown>)["cache_control"] = rawCC;
				return msg;
			}
		}
	}
	return msg;
}

// ---------- message accumulator ----------

// ClaudeMessageAccumulator groups consecutive Claude messages by role,
// deferring assistant tool_use parts to the end of the turn.
export class ClaudeMessageAccumulator {
	private messages: unknown[] = [];
	private role = "";
	private content: unknown[] = [];
	private toolUseParts: unknown[] = [];

	append(message: unknown): void {
		if (message === null || typeof message !== "object") return;
		const role = (message as Record<string, unknown>)["role"];
		if (role !== "user" && role !== "assistant") return;
		const parts = contentParts((message as Record<string, unknown>)["content"]);
		if (parts.length === 0) return;
		if (this.role !== "" && this.role !== role) this.flush();
		this.role = role as string;
		for (const part of parts) {
			if (role === "assistant" && isObject(part) && part["type"] === "tool_use") {
				this.toolUseParts.push(part);
				continue;
			}
			this.content.push(part);
		}
	}

	flush(): void {
		if (this.role === "") return;
		let parts = this.content;
		if (this.toolUseParts.length > 0) parts = [...this.content, ...this.toolUseParts];
		if (parts.length > 0) {
			this.messages.push({ role: this.role, content: parts });
		}
		this.role = "";
		this.content = [];
		this.toolUseParts = [];
	}

	messagesOut(): unknown[] {
		this.flush();
		return this.messages;
	}
}

function contentParts(content: unknown): unknown[] {
	if (content === undefined || content === null) return [];
	if (typeof content === "string") {
		if (content === "") return [];
		return [{ type: "text", text: content }];
	}
	if (!Array.isArray(content)) return [];
	return content.filter((p) => isObject(p));
}

// ---------- system reminder / structured output ----------

const REMINDER_START = "<system-reminder>";
const REMINDER_END = "</system-reminder>";

export function systemReminderText(text: string): string {
	return `${REMINDER_START}\n${text}\n${REMINDER_END}`;
}

const claudeStructuredOutputLegacyPrefixes = ["claude-3", "claude-2", "claude-instant"];
const claudeStructuredOutputLegacyModels = new Set([
	"claude-opus-4", "claude-opus-4-0", "claude-opus-4-20250514", "claude-opus-4-latest",
	"claude-opus-4-1", "claude-opus-4-1-20250805", "claude-opus-4-1-latest",
	"claude-sonnet-4", "claude-sonnet-4-0", "claude-sonnet-4-20250514", "claude-sonnet-4-latest",
]);

function parseSuffixModel(modelName: string): string {
	const lastOpen = modelName.lastIndexOf("(");
	if (lastOpen === -1 || !modelName.endsWith(")")) return modelName;
	return modelName.slice(0, lastOpen);
}

function claudeModelLacksNativeStructuredOutputs(modelName: string): boolean {
	let model = parseSuffixModel(modelName.trim().toLowerCase());
	const slash = model.lastIndexOf("/");
	if (slash >= 0) model = model.slice(slash + 1);
	const bracket = model.indexOf("[");
	if (bracket >= 0) model = model.slice(0, bracket);
	const at = model.indexOf("@");
	if (at >= 0) model = model.slice(0, at);
	model = model.trim();
	if (model === "") return false;
	const normalized = model.endsWith("-thinking") ? model.slice(0, -"-thinking".length) : model;
	if (claudeStructuredOutputLegacyModels.has(normalized)) return true;
	for (const prefix of claudeStructuredOutputLegacyPrefixes) {
		if (normalized.startsWith(prefix)) return true;
	}
	return false;
}

// claudeOutputFormatSchema mirrors common.ClaudeOutputFormatSchema.
export function claudeOutputFormatSchema(modelName: string, format: unknown): { schema: unknown } | null {
	if (!isObject(format)) return null;
	if (String(format["type"] ?? "").toLowerCase().trim() !== "json_schema") return null;
	if (claudeModelLacksNativeStructuredOutputs(modelName)) return null;
	const js = format["json_schema"];
	let schema: unknown = isObject(js) ? js["schema"] : undefined;
	if (schema === undefined) schema = format["schema"];
	if (!isObject(schema)) return null;
	return { schema };
}

function structuredOutputNameAndDescription(format: unknown): [string, string] {
	if (!isObject(format)) return ["", ""];
	const js = format["json_schema"];
	let name = "";
	let desc = "";
	if (isObject(js)) {
		name = String(js["name"] ?? "").trim();
		desc = String(js["description"] ?? "").trim();
	}
	if (name === "") name = String(format["name"] ?? "").trim();
	if (desc === "") desc = String(format["description"] ?? "").trim();
	return [name, desc];
}

// buildClaudeStructuredOutputInstruction mirrors
// common.BuildClaudeStructuredOutputInstruction.
export function buildClaudeStructuredOutputInstruction(format: unknown): string {
	if (format === undefined || format === null) return "";
	if (!isObject(format)) return "";
	const formatType = String(format["type"] ?? "").toLowerCase().trim();
	if (formatType === "json_object") {
		return "You must format your entire response as a valid JSON object. Do not include any explanations, markdown code blocks (such as \`\`\`json), or any text outside of the JSON object.";
	}
	if (formatType === "json_schema") {
		const js = format["json_schema"];
		let schema: unknown = isObject(js) ? js["schema"] : undefined;
		if (schema === undefined) schema = format["schema"];
		if (schema === undefined) {
			return "You must format your entire response as a valid JSON object. Do not include any explanations, markdown code blocks (such as \`\`\`json), or any text outside of the JSON object.";
		}
		const [name, desc] = structuredOutputNameAndDescription(format);
		let out = "You must format your entire response as valid JSON that conforms strictly to the following JSON schema:\n";
		if (name !== "") out += `Schema Name: ${name}\n`;
		if (desc !== "") out += `Schema Description: ${desc}\n`;
		out += `JSON Schema:\n${JSON.stringify(schema)}\nDo not include any explanations, markdown code blocks (such as \`\`\`json), or any text outside of the JSON object.`;
		return out;
	}
	return "";
}

// buildClaudeOutputFormatDescription mirrors
// common.BuildClaudeOutputFormatDescription.
export function buildClaudeOutputFormatDescription(format: unknown): string {
	const [name, desc] = structuredOutputNameAndDescription(format);
	if (desc === "") return "";
	let out = "Your response must follow the JSON schema given as the output format.\n";
	if (name !== "") out += `Schema Name: ${name}\n`;
	out += `Schema Description: ${desc}`;
	return out;
}

// ---------- claude user id ----------

function extractTextContent(content: unknown): string {
	if (typeof content === "string") return content.trim();
	if (!Array.isArray(content)) return "";
	const texts: string[] = [];
	for (const part of content) {
		if (isObject(part) && part["type"] === "text") {
			const text = part["text"];
			if (typeof text === "string" && text.trim() !== "") texts.push(text.trim());
		}
	}
	return texts.join("\n").trim();
}

function isGeminiThoughtPart(part: unknown): boolean {
	return isObject(part) && part["thought"] === true;
}

function firstStableRequestContent(root: unknown): string {
	const messages = get(root, "messages");
	if (Array.isArray(messages)) {
		let content = "";
		for (const message of messages) {
			const role = String(get(message, "role") ?? "").toLowerCase().trim();
			if (role === "user") {
				content = extractTextContent(get(message, "content"));
				if (content !== "") break;
			}
		}
		if (content !== "") return content;
	}
	const input = get(root, "input");
	if (input !== undefined) {
		if (typeof input === "string") {
			const text = input.trim();
			if (text !== "") return text;
		} else if (Array.isArray(input)) {
			let content = "";
			for (const item of input) {
				const role = String(get(item, "role") ?? "").toLowerCase().trim();
				const typ = String(get(item, "type") ?? "").toLowerCase().trim();
				const isUser = role === "user" || (role !== "system" && role !== "developer" && role !== "assistant" && typ === "message");
				if (isUser) {
					content = extractTextContent(get(item, "content"));
					if (content !== "") break;
				}
			}
			if (content !== "") return content;
		}
	}
	const contents = get(root, "contents");
	if (Array.isArray(contents)) {
		let content = "";
		for (const contentItem of contents) {
			const role = String(get(contentItem, "role") ?? "").toLowerCase().trim();
			if (role !== "" && role !== "user") continue;
			const parts = get(contentItem, "parts");
			if (Array.isArray(parts)) {
				const texts: string[] = [];
				for (const part of parts) {
					if (isGeminiThoughtPart(part)) continue;
					const text = get(part, "text");
					if (typeof text === "string" && text.trim() !== "") texts.push(text.trim());
				}
				if (texts.length > 0) {
					content = texts.join("\n");
					break;
				}
			}
		}
		if (content !== "") return content;
	}
	return "";
}

const claudeCodeAttributionSystemPrefix = "x-anthropic-billing-header:";

export function isClaudeCodeAttributionSystemText(text: string): boolean {
	return text.trimStart().startsWith(claudeCodeAttributionSystemPrefix);
}

// deriveClaudeUserID mirrors common.DeriveClaudeUserID.
export function deriveClaudeUserID(rawJSON: unknown): string {
	const metadataUserID = get(rawJSON, "metadata.user_id");
	if (typeof metadataUserID === "string" && metadataUserID.trim() !== "") return metadataUserID;
	const user = get(rawJSON, "user");
	if (typeof user === "string" && user.trim() !== "") return user;

	let seed = "";
	const pck = get(rawJSON, "prompt_cache_key");
	if (typeof pck === "string" && pck.trim() !== "") {
		seed = `prompt_cache_key:${pck.trim()}`;
	}
	if (seed === "") {
		for (const path of ["session_id", "sessionId"]) {
			const v = get(rawJSON, path);
			if (typeof v === "string" && v.trim() !== "") {
				seed = `session_id:${v.trim()}`;
				break;
			}
		}
	}
	if (seed === "") {
		const conversation = get(rawJSON, "conversation");
		let sid = "";
		if (isObject(conversation)) sid = String(conversation["id"] ?? "").trim();
		else if (typeof conversation === "string") sid = conversation.trim();
		if (sid === "") {
			const cid = get(rawJSON, "conversation_id");
			if (typeof cid === "string") sid = cid.trim();
		}
		if (sid !== "") seed = `conversation_id:${sid}`;
	}
	if (seed === "") {
		const content = firstStableRequestContent(rawJSON);
		if (content !== "") seed = `content:${content}`;
	}
	if (seed === "") {
		const model = get(rawJSON, "model");
		if (typeof model === "string" && model.trim() !== "") seed += `model:${model.trim()}`;
		for (const path of ["instructions", "system", "systemInstruction", "system_instruction"]) {
			const v = get(rawJSON, path);
			if (v !== undefined) seed += `;${path}:${String(v)}`;
		}
	}
	if (seed === "") return "unknown";
	return createHash("sha256").update(seed).digest("hex");
}

// ---------- stop sequences ----------

// openAIStopSequences mirrors common.OpenAIStopSequences.
export function openAIStopSequences(v: unknown): string[] {
	if (v === undefined || v === null) return [];
	if (typeof v === "string") return v !== "" ? [v] : [];
	if (!Array.isArray(v)) return [];
	const out: string[] = [];
	for (const item of v) {
		if (typeof item === "string" && item !== "") out.push(item);
	}
	return out;
}

// ---------- claude non-stream -> SSE adapter ----------

function sseData(obj: unknown): string {
	return `data: ${JSON.stringify(obj)}\n\n`;
}

// claudeMessagesJSONToSSE mirrors common.ClaudeMessagesJSONToSSE: adapts a
// native Messages response into SSE event payloads and returns [sseText, model].
export function claudeMessagesJSONToSSE(rawJSON: unknown): [string, string] {
	if (!isObject(rawJSON)) return ["", ""];
	if (rawJSON["type"] !== "message" || !Array.isArray(rawJSON["content"])) return ["", ""];
	const root = rawJSON as Record<string, unknown>;
	const out: string[] = [];
	const emit = (event: Record<string, unknown>) => { out.push(sseData(event)); };

	const messageDoc: Record<string, unknown> = { ...root, content: [], stop_reason: null, stop_sequence: null };
	emit({ type: "message_start", message: messageDoc });

	const content = root["content"] as unknown[];
	for (let index = 0; index < content.length; index++) {
		const block = content[index];
		if (!isObject(block)) continue;
		let start: Record<string, unknown> = { ...block };
		let delta: Record<string, unknown> | null = null;
		switch (block["type"]) {
			case "text":
				start = { ...start, text: "" };
				delta = { type: "text_delta", text: block["text"] };
				break;
			case "tool_use":
				start = { ...start, input: {} };
				{
					const input = block["input"];
					delta = { type: "input_json_delta", partial_json: isObject(input) ? JSON.stringify(input) : "{}" };
				}
				break;
			case "thinking":
				start = { ...start, thinking: "", signature: "" };
				delta = { type: "thinking_delta", thinking: block["thinking"] };
				break;
		}
		emit({ type: "content_block_start", index, content_block: start });
		if (delta !== null) emit({ type: "content_block_delta", index, delta });
		if (block["type"] === "text" && Array.isArray(block["citations"])) {
			for (const citation of block["citations"]) {
				emit({ type: "content_block_delta", index, delta: { type: "citations_delta", citation } });
			}
		}
		if (block["type"] === "thinking" && block["signature"] !== undefined) {
			emit({ type: "content_block_delta", index, delta: { type: "signature_delta", signature: block["signature"] } });
		}
		emit({ type: "content_block_stop", index });
	}
	const usage = isObject(root["usage"]) ? root["usage"] : {};
	emit({
		type: "message_delta",
		delta: { stop_reason: root["stop_reason"] ?? null, stop_sequence: root["stop_sequence"] ?? null },
		usage,
	});
	emit({ type: "message_stop" });
	return [out.join(""), typeof root["model"] === "string" ? root["model"] : ""];
}
