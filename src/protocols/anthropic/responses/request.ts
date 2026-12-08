// Ported from cliproxy/internal/translator/codex/claude/codex_claude_request.go @ 47f18e4
// (Codex variant; tool_addition / tool_reference discovery, visible commentary
// mirroring and compat-endpoint empty-signature replay dropped).
import { shortenCodexCallId } from "../../codex-call-id.ts";
import {
	alignClaudeToolResults,
	claudeDocumentTextBlock,
	claudeMessageSystemReminderText,
	expandClaudeContentDocument,
	isClaudeCodeAttributionSystemText,
	UserTurnDrops,
} from "../shared/claude.ts";
import { isRecord } from "../shared/json.ts";
import { convertBudgetToLevel } from "../shared/thinking.ts";
import { compatibleSignatureForProvider, isCodexCommentarySignatureMarker } from "../signature/compat.ts";
import {
	buildShortNameMap,
	convertFunctionTool,
	convertToolChoice,
	convertWebSearchTool,
	isWebSearchToolType,
	schemaMissesRequired,
	shortenToolName,
} from "./tools.ts";

type Rec = Record<string, unknown>;

const asStr = (v: unknown): string => (typeof v === "string" ? v : "");
const asArr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const inputText = (text: string): Rec => ({ type: "input_text", text });

// gjson String(): strings as-is, null/absent empty, anything else as raw JSON.
function contentString(value: unknown): string {
	if (typeof value === "string") return value;
	if (value === undefined || value === null) return "";
	return JSON.stringify(value);
}

function isHttpUrl(value: string): boolean {
	try {
		const url = new URL(value.trim());
		return (url.protocol === "http:" || url.protocol === "https:") && url.host !== "";
	} catch {
		return false;
	}
}

function imageInputPart(source: unknown): Rec | null {
	if (!isRecord(source)) return null;
	const data = asStr(source.data) || asStr(source.base64);
	if (data !== "") {
		const mediaType = asStr(source.media_type) || asStr(source.mime_type) || "application/octet-stream";
		return { type: "input_image", image_url: `data:${mediaType};base64,${data}` };
	}
	if (source.type === "url" && isHttpUrl(asStr(source.url))) return { type: "input_image", image_url: asStr(source.url).trim() };
	if (source.type === "file" && asStr(source.file_id) !== "") return { type: "input_image", file_id: asStr(source.file_id) };
	return null;
}

function documentInputFile(part: Rec): Rec | null {
	const source = isRecord(part.source) ? part.source : {};
	const filename = asStr(part.filename).trim() || asStr(part.title).trim();
	if (source.type === "base64") {
		const mediaType = asStr(source.media_type).trim();
		const data = asStr(source.data) || asStr(source.base64);
		if (mediaType.toLowerCase() !== "application/pdf" || data === "") return null;
		return { type: "input_file", file_data: `data:${mediaType};base64,${data}`, filename: filename || "document.pdf" };
	}
	if (source.type === "url") {
		const url = asStr(source.url).trim();
		if (!isHttpUrl(url)) return null;
		return filename === "" ? { type: "input_file", file_url: url } : { type: "input_file", file_url: url, filename };
	}
	return null;
}

function convertImage(img: unknown): { data: unknown; ok: boolean } {
	const part = imageInputPart(isRecord(img) ? img.source : undefined);
	return { data: part, ok: part !== null };
}

function toolResultDocumentParts(part: Rec): Rec[] {
	const text = claudeDocumentTextBlock(part);
	if (text.ok) return [inputText(text.text)];
	const items: Rec[] = [];
	const expanded = expandClaudeContentDocument(
		part,
		(t) => items.push(inputText(t)),
		convertImage,
		(img) => items.push(img as Rec),
		null,
	);
	if (expanded) return items;
	return [documentInputFile(part) ?? inputText("[Unsupported document content]")];
}

function toolResultOutput(content: unknown): unknown {
	if (Array.isArray(content)) {
		const parts: Rec[] = [];
		let rich = false;
		for (const raw of content) {
			if (!isRecord(raw)) continue;
			if (raw.type === "image") {
				const image = imageInputPart(raw.source);
				if (image !== null) parts.push(image);
				rich = true;
			} else if (raw.type === "document") {
				parts.push(...toolResultDocumentParts(raw));
				rich = true;
			} else if (raw.type === "text") {
				parts.push(inputText(asStr(raw.text)));
				rich = true;
			}
		}
		return rich ? parts : contentString(content);
	}
	if (isRecord(content)) {
		if (content.type === "image") {
			const image = imageInputPart(content.source);
			return image === null ? contentString(content) : [image];
		}
		if (content.type === "document") return toolResultDocumentParts(content);
	}
	return contentString(content);
}

type Builder = {
	items: Rec[];
	shortNames: ReadonlyMap<string, string>;
	drops: UserTurnDrops;
	pendingToolUseIds: string[];
	// System reminders held back so they do not split a tool_use from its result.
	pendingReminders: Rec[];
};

function flushReminders(b: Builder): void {
	b.items.push(...b.pendingReminders);
	b.pendingReminders = [];
}

function systemItem(system: unknown): Rec | null {
	const texts = typeof system === "string" ? [system] : asArr(system).filter(isRecord).filter((p) => p.type === "text").map((p) => asStr(p.text));
	const parts = texts.filter((t) => t !== "" && !isClaudeCodeAttributionSystemText(t)).map(inputText);
	return parts.length === 0 ? null : { type: "message", role: "developer", content: parts };
}

function systemMessage(b: Builder, content: unknown): void {
	const reminder = claudeMessageSystemReminderText(content);
	if (!reminder.ok) return;
	const item = { type: "message", role: "user", content: [inputText(reminder.text)] };
	if (b.pendingToolUseIds.length > 0) b.pendingReminders.push(item);
	else b.items.push(item);
}

// One Claude message: content parts accumulate into a message item that is
// flushed whenever a top-level item (reasoning, function call/output) intervenes.
function convertMessage(b: Builder, role: string, rawContent: unknown): void {
	let content = rawContent;
	if (role === "user" && b.pendingToolUseIds.length > 0 && Array.isArray(content)) {
		content = alignClaudeToolResults(content, b.pendingToolUseIds);
	}
	b.pendingToolUseIds = [];
	let parts: Rec[] = [];
	let buffered = 0;
	let sendable = 0;
	const flushMessage = (): void => {
		if (parts.length === 0) return;
		sendable += buffered;
		buffered = 0;
		b.items.push({ type: "message", role, content: parts });
		parts = [];
	};
	const addText = (text: string): void => {
		parts.push({ type: role === "assistant" ? "output_text" : "input_text", text });
		if (text !== "") buffered++;
	};
	const addPart = (part: Rec): void => {
		parts.push(part);
		buffered++;
	};

	if (typeof content === "string") {
		addText(content);
		flushMessage();
		flushReminders(b);
	} else if (Array.isArray(content)) {
		for (const raw of content) {
			if (!isRecord(raw)) continue;
			switch (raw.type) {
				case "text":
					flushReminders(b);
					addText(asStr(raw.text));
					break;
				case "thinking":
					if (role === "assistant") {
						const item = reasoningItem(raw);
						if (item !== null) {
							flushMessage();
							b.items.push(item);
						}
					}
					break;
				case "image": {
					flushReminders(b);
					const image = imageInputPart(raw.source);
					if (image !== null) addPart(image);
					else if (role === "user") b.drops.drop("image");
					break;
				}
				case "document":
				case "container_upload":
					flushReminders(b);
					documentPart(b, role, raw, addText, addPart);
					break;
				case "tool_use":
					flushMessage();
					if (asStr(raw.id) !== "") b.pendingToolUseIds.push(asStr(raw.id));
					b.items.push(functionCallItem(b, raw));
					break;
				case "tool_result":
					flushMessage();
					b.items.push({
						type: "function_call_output",
						call_id: shortenCodexCallId(asStr(raw.tool_use_id)),
						output: toolResultOutput(raw.content),
					});
					sendable++;
					break;
			}
		}
		flushMessage();
		flushReminders(b);
	}
	if (role === "user") b.drops.endTurn(sendable);
}

function documentPart(b: Builder, role: string, part: Rec, addText: (t: string) => void, addPart: (p: Rec) => void): void {
	if (part.type === "document") {
		const text = claudeDocumentTextBlock(part);
		if (text.ok) {
			addText(text.text);
			return;
		}
		const onImageDrop = role === "user" ? () => b.drops.drop("image") : null;
		if (expandClaudeContentDocument(part, addText, convertImage, (img) => addPart(img as Rec), onImageDrop)) return;
	}
	const file = documentInputFile(part);
	if (file !== null) addPart(file);
	else if (role === "user") b.drops.drop(asStr(part.type));
}

// A relayed commentary block replays as a commentary-phase assistant message;
// real thinking replays only when its signature is a GPT encrypted_content.
function reasoningItem(part: Rec): Rec | null {
	const signature = asStr(part.signature);
	if (isCodexCommentarySignatureMarker(signature)) {
		const text = asStr(part.thinking);
		if (text === "") return null;
		return { type: "message", role: "assistant", phase: "commentary", content: [{ type: "output_text", text }] };
	}
	const replay = compatibleSignatureForProvider("gpt", signature.trim());
	if (signature.trim() === "" || !replay.ok) return null;
	return { type: "reasoning", summary: [], content: null, encrypted_content: replay.signature };
}

function functionCallItem(b: Builder, part: Rec): Rec {
	const name = asStr(part.name);
	const args = part.input === undefined ? "" : JSON.stringify(part.input).trim();
	return {
		type: "function_call",
		call_id: shortenCodexCallId(asStr(part.id)),
		name: b.shortNames.get(name) ?? shortenToolName(name),
		arguments: args === "" ? "{}" : args,
	};
}

function reasoningEffort(root: Rec): string {
	const outputConfig = isRecord(root.output_config) ? root.output_config : {};
	const effort = typeof outputConfig.effort === "string" ? outputConfig.effort.trim().toLowerCase() : "";
	const thinking = root.thinking;
	if (isRecord(thinking)) {
		switch (thinking.type) {
			case "enabled": {
				if (typeof thinking.budget_tokens !== "number") return "medium";
				const level = convertBudgetToLevel(Math.trunc(thinking.budget_tokens));
				return level.ok && level.level !== "" ? level.level : "medium";
			}
			case "adaptive":
			case "auto":
				return effort !== "" ? effort : "xhigh";
			case "disabled":
				return convertBudgetToLevel(0).level;
			default:
				return "medium";
		}
	}
	return thinking === undefined && effort !== "" ? effort : "medium";
}

function serviceTier(root: Rec): string {
	if (root.speed === "fast") return "priority";
	const tier = typeof root.service_tier === "string" ? root.service_tier.trim().toLowerCase() : "";
	return tier === "fast" || tier === "priority" ? "priority" : "";
}

function textFormat(root: Rec): Rec | null {
	const format = isRecord(root.output_config) ? root.output_config.format : undefined;
	if (!isRecord(format) || format.type !== "json_schema" || !isRecord(format.schema)) return null;
	// Strict mode with a property missing from required is an upstream 400.
	const strict = format.strict !== false && !schemaMissesRequired(format.schema);
	return { type: "json_schema", name: asStr(format.name) || "cli_proxy_structured_output", strict, schema: format.schema };
}

function convertTools(root: Rec, tools: Rec[], shortNames: ReadonlyMap<string, string>): Rec[] {
	const choice = root.tool_choice;
	const forced = isRecord(choice) && choice.type === "tool" ? asStr(choice.name).trim() : "";
	const out: Rec[] = [];
	for (const tool of tools) {
		if (isWebSearchToolType(tool.type)) out.push(convertWebSearchTool(tool));
		else if (tool.defer_loading !== true || (forced !== "" && asStr(tool.name).trim() === forced)) {
			out.push(convertFunctionTool(tool, shortNames));
		}
	}
	return out;
}

export function claudeRequestToResponses(body: unknown, model: string): Rec {
	const root = isRecord(body) ? body : {};
	const shortNames = buildShortNameMap(root);
	const out: Rec = { model, instructions: "", input: [] };
	const maxTokens = root.max_tokens !== undefined ? root.max_tokens : root.max_output_tokens;
	if (typeof maxTokens === "number" && Number.isFinite(maxTokens)) out.max_output_tokens = Math.trunc(maxTokens);

	const b: Builder = { items: [], shortNames, drops: new UserTurnDrops(), pendingToolUseIds: [], pendingReminders: [] };
	const system = systemItem(root.system);
	if (system !== null) b.items.push(system);
	for (const raw of asArr(root.messages)) {
		if (!isRecord(raw)) continue;
		const role = asStr(raw.role);
		if (role === "system") systemMessage(b, raw.content);
		else convertMessage(b, role, raw.content);
	}
	flushReminders(b);

	const toolsArray = Array.isArray(root.tools);
	const tools = asArr(root.tools).filter(isRecord);
	if (toolsArray) out.tool_choice = convertToolChoice(root.tool_choice, tools, shortNames);
	const choice = isRecord(root.tool_choice) ? root.tool_choice : {};
	out.parallel_tool_calls = choice.disable_parallel_tool_use !== true;
	out.reasoning = { effort: reasoningEffort(root) };
	const tier = serviceTier(root);
	if (tier !== "") out.service_tier = tier;
	out.stream = true;
	out.store = false;
	const hasWebSearch = tools.some((tool) => isWebSearchToolType(tool.type));
	out.include = hasWebSearch ? ["reasoning.encrypted_content", "web_search_call.action.sources"] : ["reasoning.encrypted_content"];
	const format = textFormat(root);
	if (format !== null) out.text = { format };
	if (toolsArray) out.tools = convertTools(root, tools, shortNames);
	out.input = b.items;
	const err = b.drops.err();
	if (err !== null) throw err;
	return out;
}
