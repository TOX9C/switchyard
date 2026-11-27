// Ported from cliproxy/internal/translator/openai/claude/openai_claude_request.go @ 47f18e4
// Anthropic Messages request -> OpenAI Chat Completions request.
// Base variant only: preserveThinkingBlocks=false, inlineToolMedia=false
// (the WithCompat / inline-media variants are executor policy, not ported).

import { getPath, isRecord, parseBody, stringifyGo } from "../shared/json.ts";
import {
	alignClaudeToolResults,
	alignOpenAIToolCallMessages,
	claudeDocumentTextBlock,
	expandClaudeContentDocument,
	isClaudeCodeAttributionSystemText,
	claudeMessageSystemReminderText,
	normalizeObjectSchemaProperties,
	UserTurnDrops,
} from "../shared/claude.ts";
import { convertBudgetToLevel, parseLevelSuffix, parseNumericSuffix, parseSpecialSuffix, parseSuffix } from "../shared/thinking.ts";
import { compatibleSignatureForProvider, getThinkingText, restoreCodexCommentaryMarkers } from "../signature/compat.ts";

const g = getPath;

function str(v: unknown): string {
	return typeof v === "string" ? v : "";
}

function num(v: unknown): number {
	return typeof v === "number" ? v : 0;
}

// ---------- thinking / reasoning effort ----------

function isThinkingSuffixActive(model: string): { active: boolean; determined: boolean } {
	const suffix = parseSuffix(model.trim());
	if (!suffix.hasSuffix) return { active: false, determined: false };
	const special = parseSpecialSuffix(suffix.rawSuffix);
	if (special.ok) return { active: special.mode !== "none", determined: true };
	const numeric = parseNumericSuffix(suffix.rawSuffix);
	if (numeric.ok) return { active: numeric.budget > 0, determined: true };
	const level = parseLevelSuffix(suffix.rawSuffix);
	if (level.ok) return { active: level.level !== "" && level.level !== "none", determined: true };
	return { active: false, determined: false };
}

function isClaudeRequestReasoningActive(effort: string, modelName: string, payloadModel: string): boolean {
	for (const m of [modelName, payloadModel]) {
		const s = isThinkingSuffixActive(m);
		if (s.determined) return s.active;
	}
	const e = effort.toLowerCase().trim();
	return e !== "" && e !== "none" && e !== "0" && e !== "false";
}

function shouldMapClaudeThinkingToGPTReasoning(part: unknown): boolean {
	if (!isRecord(part)) return false;
	const signature = part.signature;
	if (typeof signature !== "string" || signature.trim() === "") return false;
	return compatibleSignatureForProvider("gpt", signature).ok;
}

// ---------- content part conversion ----------

interface ConvertedPart {
	data: unknown;
	ok: boolean;
}

function convertClaudeFilePartToOpenAI(part: unknown): ConvertedPart {
	if (!isRecord(part)) return { data: null, ok: false };
	const source = isRecord(part.source) ? part.source : {};
	const mimeType = str(source.media_type) || "application/octet-stream";
	let data: Buffer | null = null;
	if (source.type === "base64") {
		try {
			data = Buffer.from(str(source.data).trim(), "base64");
		} catch {
			return { data: null, ok: false };
		}
		if (data.length === 0) return { data: null, ok: false };
	}
	if (data === null || data.length === 0) return { data: null, ok: false };
	let filename = str(part.filename);
	if (filename === "") filename = str(part.title);
	return {
		data: {
			type: "file",
			file: { filename, file_data: `data:${mimeType};base64,${data.toString("base64")}` },
		},
		ok: true,
	};
}

function convertClaudeContentPart(part: unknown): ConvertedPart {
	if (!isRecord(part)) return { data: null, ok: false };
	switch (part.type) {
		case "text": {
			const text = str(part.text);
			if (text.trim() === "" || isClaudeCodeAttributionSystemText(text)) return { data: null, ok: false };
			return { data: { type: "text", text }, ok: true };
		}
		case "image": {
			let imageURL = "";
			const source = part.source;
			if (isRecord(source)) {
				if (source.type === "base64") {
					const mediaType = str(source.media_type) || "application/octet-stream";
					const data = str(source.data);
					if (data !== "") imageURL = `data:${mediaType};base64,${data}`;
				} else if (source.type === "url") {
					imageURL = str(source.url);
				}
			}
			if (imageURL === "") imageURL = str(part.url);
			if (imageURL === "") return { data: null, ok: false };
			return { data: { type: "image_url", image_url: { url: imageURL } }, ok: true };
		}
		case "document":
		case "container_upload":
			return convertClaudeFilePartToOpenAI(part);
		default:
			return { data: null, ok: false };
	}
}

// Convert one Claude content part into zero or more OpenAI content items.
// onDrop is invoked with the dropped part type when conversion fails.
function convertClaudeContentParts(part: unknown, onDrop: ((t: string) => void) | null): unknown[] {
	const partType = isRecord(part) ? str(part.type) : "";
	if (partType === "document") {
		const buildTextPart = (text: string) => ({ type: "text", text });
		const doc = claudeDocumentTextBlock(part);
		if (doc.ok) return [buildTextPart(doc.text)];
		const items: unknown[] = [];
		const onImageDrop = onDrop === null ? null : () => onDrop("image");
		const expanded = expandClaudeContentDocument(
			part,
			(text) => items.push(buildTextPart(text)),
			(img) => {
				const c = convertClaudeContentPart(img);
				return { data: c.data, ok: c.ok };
			},
			(img) => items.push(img),
			onImageDrop,
		);
		if (expanded) return items;
	}
	const converted = convertClaudeContentPart(part);
	if (converted.ok) return [converted.data];
	if (onDrop !== null && partType !== "text") onDrop(partType);
	return [];
}

// ---------- tool_result content ----------

const TOOL_RESULT_IMAGE_PLACEHOLDER = "[Tool returned image content; the images follow in the next user message.]";
const TOOL_RESULT_IMAGE_RELAY_NOTICE = "Images returned by the preceding tool call(s):";
const TOOL_RESULT_DOCUMENT_PLACEHOLDER = "[Tool returned document content; the documents follow in the next user message.]";
const TOOL_RESULT_DOCUMENT_RELAY_NOTICE = "Documents returned by the preceding tool call(s):";
const TOOL_RESULT_MEDIA_PLACEHOLDER = "[Tool returned media content; the attachments follow in the next user message.]";
const TOOL_RESULT_MEDIA_RELAY_NOTICE = "Media returned by the preceding tool call(s):";
const TOOL_RESULT_UNSUPPORTED_DOCUMENT_PLACEHOLDER = "[Unsupported document content]";

function classifyRelayedToolMedia(items: unknown[]): { hasImage: boolean; hasFile: boolean } {
	let hasImage = false;
	let hasFile = false;
	for (const item of items) {
		const t = isRecord(item) ? item.type : "";
		if (t === "file") hasFile = true;
		else if (t === "image_url") hasImage = true;
	}
	return { hasImage, hasFile };
}

function toolResultRelayPlaceholder(items: unknown[]): string {
	const { hasImage, hasFile } = classifyRelayedToolMedia(items);
	if (hasFile && !hasImage) return TOOL_RESULT_DOCUMENT_PLACEHOLDER;
	if (hasFile && hasImage) return TOOL_RESULT_MEDIA_PLACEHOLDER;
	return TOOL_RESULT_IMAGE_PLACEHOLDER;
}

function toolResultRelayNoticeText(items: unknown[]): string {
	const { hasImage, hasFile } = classifyRelayedToolMedia(items);
	if (hasFile && !hasImage) return TOOL_RESULT_DOCUMENT_RELAY_NOTICE;
	if (hasFile && hasImage) return TOOL_RESULT_MEDIA_RELAY_NOTICE;
	return TOOL_RESULT_IMAGE_RELAY_NOTICE;
}

function appendOpenAIToolResultDocument(item: unknown, parts: string[], relayedMedia: unknown[]): void {
	const doc = claudeDocumentTextBlock(item);
	if (doc.ok) {
		parts.push(doc.text);
		return;
	}
	const expanded = expandClaudeContentDocument(
		item,
		(text) => parts.push(text),
		(img) => {
			const c = convertClaudeContentPart(img);
			return { data: c.data, ok: c.ok };
		},
		(img) => relayedMedia.push(img),
		null,
	);
	if (expanded) return;
	const converted = convertClaudeContentPart(item);
	if (converted.ok) {
		relayedMedia.push(converted.data);
		return;
	}
	parts.push(TOOL_RESULT_UNSUPPORTED_DOCUMENT_PLACEHOLDER);
}

function convertClaudeToolResultContent(content: unknown): { content: string; images: unknown[] } {
	const imagePart = (item: unknown): { part: unknown; ok: boolean } => {
		const c = convertClaudeContentPart(item);
		return { part: c.data, ok: c.ok };
	};
	if (content === undefined || content === null) return { content: "", images: [] };
	if (typeof content === "string") return { content, images: [] };
	if (Array.isArray(content)) {
		const parts: string[] = [];
		const relayedMedia: unknown[] = [];
		for (const item of content) {
			if (typeof item === "string") {
				parts.push(item);
			} else if (isRecord(item) && item.type === "text") {
				parts.push(str(item.text));
			} else if (isRecord(item) && item.type === "document") {
				appendOpenAIToolResultDocument(item, parts, relayedMedia);
			} else if (isRecord(item) && item.type === "image") {
				const ip = imagePart(item);
				if (ip.ok) relayedMedia.push(ip.part);
				else parts.push(stringifyGo(item));
			} else if (isRecord(item) && typeof item.text === "string") {
				parts.push(item.text);
			} else {
				parts.push(stringifyGo(item));
			}
		}
		const joined = parts.join("\n\n");
		if (joined.trim() === "") {
			if (relayedMedia.length > 0) {
				return { content: toolResultRelayPlaceholder(relayedMedia), images: relayedMedia };
			}
			return { content: stringifyGo(content), images: [] };
		}
		return { content: joined, images: relayedMedia };
	}
	if (isRecord(content)) {
		const blockType = str(content.type);
		if (blockType === "document") {
			const parts: string[] = [];
			const relayedMedia: unknown[] = [];
			appendOpenAIToolResultDocument(content, parts, relayedMedia);
			const joined = parts.join("\n\n");
			if (joined.trim() === "" && relayedMedia.length > 0) {
				return { content: toolResultRelayPlaceholder(relayedMedia), images: relayedMedia };
			}
			return { content: joined, images: relayedMedia };
		}
		if (blockType === "image") {
			const ip = imagePart(content);
			if (ip.ok) {
				const relayed = [ip.part];
				return { content: toolResultRelayPlaceholder(relayed), images: relayed };
			}
		}
		if (typeof content.text === "string") return { content: content.text, images: [] };
		return { content: stringifyGo(content), images: [] };
	}
	if (typeof content === "number" || typeof content === "boolean") {
		return { content: stringifyGo(content), images: [] };
	}
	return { content: stringifyGo(content), images: [] };
}

// ---------- tool conversion ----------

function convertClaudeToolToOpenAI(tool: unknown): unknown {
	if (!isRecord(tool)) return { type: "function", function: { name: "", description: "" } };
	const fn: Record<string, unknown> = {
		name: str(tool.name),
		description: str(tool.description),
	};
	const inputSchema = tool.input_schema;
	if (inputSchema !== undefined && inputSchema !== null) {
		fn.parameters = normalizeObjectSchemaProperties(inputSchema);
	} else {
		fn.parameters = { type: "object", properties: {} };
	}
	return { type: "function", function: fn };
}

// ---------- main ----------

export function convertClaudeRequestToOpenAI(modelName: string, body: unknown, stream: boolean): unknown {
	const root = parseBody(body);
	const drops = new UserTurnDrops();

	if (isRecord(root)) restoreCodexCommentaryMarkers(root);

	const out: Record<string, unknown> = { model: modelName, messages: [] as unknown[] };

	if (g(root, "max_tokens") !== undefined) out.max_tokens = num(g(root, "max_tokens"));

	const temp = g(root, "temperature");
	const topP = g(root, "top_p");
	if (temp !== undefined) out.temperature = typeof temp === "number" ? temp : Number(temp);
	else if (topP !== undefined) out.top_p = typeof topP === "number" ? topP : Number(topP);

	const stopSequences = g(root, "stop_sequences");
	if (Array.isArray(stopSequences)) {
		const stops = stopSequences.filter((s): s is string => typeof s === "string");
		if (stops.length > 0) out.stop = stops;
	}

	out.stream = stream;

	// Thinking -> reasoning_effort
	let effort = "";
	const effortVal = g(root, "output_config.effort");
	if (typeof effortVal === "string") effort = effortVal.toLowerCase().trim();
	const thinkingConfig = g(root, "thinking");
	if (isRecord(thinkingConfig)) {
		const thinkingType = thinkingConfig.type;
		if (thinkingType === "enabled") {
			const budgetTokens = thinkingConfig.budget_tokens;
			if (budgetTokens !== undefined) {
				const mapped = convertBudgetToLevel(Math.trunc(num(budgetTokens)));
				if (mapped.ok && mapped.level !== "") out.reasoning_effort = mapped.level;
			} else if (effort !== "") {
				out.reasoning_effort = effort;
			} else {
				const mapped = convertBudgetToLevel(-1);
				if (mapped.ok && mapped.level !== "") out.reasoning_effort = mapped.level;
			}
		} else if (thinkingType === "adaptive" || thinkingType === "auto") {
			out.reasoning_effort = effort !== "" ? effort : "xhigh";
		} else if (thinkingType === "disabled") {
			const mapped = convertBudgetToLevel(0);
			if (mapped.ok && mapped.level !== "") out.reasoning_effort = mapped.level;
		}
	} else if (thinkingConfig === undefined && effort !== "") {
		out.reasoning_effort = effort;
	}

	const reasoningEffort = typeof out.reasoning_effort === "string" ? out.reasoning_effort : "";
	const payloadModel = str(g(root, "model"));
	const reasoningActive = isClaudeRequestReasoningActive(reasoningEffort, modelName, payloadModel);

	const messageItems: unknown[] = [];

	// System message first.
	const system = g(root, "system");
	const systemContentItems: unknown[] = [];
	const appendSystemContent = (content: unknown) => {
		if (content === undefined || content === null) return;
		if (typeof content === "string") {
			if (content === "" || isClaudeCodeAttributionSystemText(content)) return;
			systemContentItems.push({ type: "text", text: content });
			return;
		}
		if (Array.isArray(content)) {
			for (const item of content) {
				systemContentItems.push(...convertClaudeContentParts(item, null));
			}
		}
	};
	if (system !== undefined) appendSystemContent(system);
	if (systemContentItems.length > 0) {
		messageItems.push({ role: "system", content: systemContentItems });
	}

	// Messages.
	const midConversationToolDefs: unknown[] = [];
	const messages = g(root, "messages");
	if (Array.isArray(messages)) {
		let pendingToolUseIDs: string[] = [];
		let pendingSystemReminders: unknown[] = [];
		const toolNameByID = new Map<string, string>();

		for (const message of messages) {
			if (!isRecord(message)) continue;
			const role = str(message.role);
			let contentResult = message.content;

			if (role === "system") {
				const reminder = claudeMessageSystemReminderText(contentResult);
				if (reminder.ok) {
					const msg: Record<string, unknown> = {
						role: "user",
						content: [{ type: "text", text: reminder.text }],
					};
					if (pendingToolUseIDs.length > 0) pendingSystemReminders.push(msg);
					else messageItems.push(msg);
				}
				if (Array.isArray(contentResult)) {
					for (const part of contentResult) {
						if (!isRecord(part) || part.type !== "tool_addition") continue;
						const toolSpec = part.tool;
						if (!isRecord(toolSpec)) continue;
						const def = toolSpec.definition;
						if ((toolSpec.type === "tool_definition" || isRecord(def)) && isRecord(def) && str(def.name) !== "") {
							midConversationToolDefs.push(def);
						}
					}
				}
				continue;
			}

			if (contentResult !== undefined && contentResult !== null && Array.isArray(contentResult)) {
				if (role === "user" && pendingToolUseIDs.length > 0) {
					contentResult = alignClaudeToolResults(contentResult, pendingToolUseIDs);
				}
				const precedingToolCallsPending = pendingToolUseIDs.length > 0;
				pendingToolUseIDs = [];

				const contentItems: unknown[] = [];
				const reasoningParts: string[] = [];
				const toolCalls: unknown[] = [];
				const toolResults: unknown[] = [];
				const relayedToolImages: unknown[] = [];

				for (const part of contentResult as unknown[]) {
					const partType = isRecord(part) ? str(part.type) : "";
					switch (partType) {
						case "thinking": {
							if (role === "assistant" && shouldMapClaudeThinkingToGPTReasoning(part)) {
								const thinkingText = getThinkingText(part);
								if (thinkingText.trim() !== "") reasoningParts.push(thinkingText);
							}
							break;
						}
						case "redacted_thinking":
							break;
						case "text":
						case "image":
						case "document":
						case "container_upload": {
							const onDrop = role === "user" && partType !== "text" ? (t: string) => drops.drop(t) : null;
							contentItems.push(...convertClaudeContentParts(part, onDrop));
							break;
						}
						case "tool_use": {
							if (role !== "assistant" || !isRecord(part)) break;
							const toolUseID = str(part.id);
							const toolName = str(part.name);
							if (toolUseID !== "") {
								pendingToolUseIDs.push(toolUseID);
								if (toolName !== "") toolNameByID.set(toolUseID, toolName);
							}
							const input = part.input;
							toolCalls.push({
								id: toolUseID,
								type: "function",
								function: {
									name: toolName,
									arguments: input !== undefined && input !== null ? stringifyGo(input) : "{}",
								},
							});
							break;
						}
						case "tool_result": {
							if (!isRecord(part)) break;
							const toolUseID = str(part.tool_use_id);
							const toolResultDoc: Record<string, unknown> = { role: "tool", tool_call_id: toolUseID };
							const toolName = toolNameByID.get(toolUseID);
							if (toolName !== undefined) toolResultDoc.name = toolName;
							const converted = convertClaudeToolResultContent(part.content);
							toolResultDoc.content = converted.content;
							relayedToolImages.push(...converted.images);
							toolResults.push(toolResultDoc);
							break;
						}
					}
				}

				const reasoningContent = reasoningParts.join("\n\n");
				const hasContent = contentItems.length > 0;
				const hasReasoning = reasoningContent !== "";
				const hasToolCalls = toolCalls.length > 0;
				const hasToolResults = toolResults.length > 0;
				if (role === "user") drops.endTurn(contentItems.length + toolResults.length);

				if (precedingToolCallsPending && !hasToolResults && pendingSystemReminders.length > 0) {
					messageItems.push(...pendingSystemReminders);
					pendingSystemReminders = [];
				}

				messageItems.push(...toolResults);

				if (relayedToolImages.length > 0) {
					const relayItems: unknown[] = [{ type: "text", text: toolResultRelayNoticeText(relayedToolImages) }, ...relayedToolImages];
					if (role === "user" && hasContent) {
						contentItems.unshift(...relayItems);
					} else {
						messageItems.push({ role: "user", content: relayItems });
					}
				}

				if (pendingSystemReminders.length > 0) {
					messageItems.push(...pendingSystemReminders);
					pendingSystemReminders = [];
				}

				if (role === "assistant") {
					if (hasContent || hasReasoning || hasToolCalls) {
						const msgDoc: Record<string, unknown> = { role: "assistant" };
						msgDoc.content = hasContent ? contentItems : "";
						if (hasReasoning) msgDoc.reasoning_content = reasoningContent;
						if (hasToolCalls) msgDoc.tool_calls = toolCalls;
						messageItems.push(msgDoc);
					}
				} else if (hasContent) {
					messageItems.push({ role, content: contentItems });
				}
			} else if (typeof contentResult === "string") {
				messageItems.push({ role, content: contentResult });
			}
		}
		if (pendingSystemReminders.length > 0) {
			messageItems.push(...pendingSystemReminders);
		}
	}

	if (messageItems.length > 0) {
		out.messages = alignOpenAIToolCallMessages(messageItems);
	}

	// Tools
	const toolItems: unknown[] = [];
	let toolIndexByName: Map<string, number> | null = null;
	if (midConversationToolDefs.length > 0) toolIndexByName = new Map();
	const tools = g(root, "tools");
	if (Array.isArray(tools)) {
		for (const tool of tools) {
			const converted = convertClaudeToolToOpenAI(tool);
			if (toolIndexByName !== null && isRecord(tool) && str(tool.name) !== "") {
				toolIndexByName.set(str(tool.name), toolItems.length);
			}
			toolItems.push(converted);
		}
	}
	for (const def of midConversationToolDefs) {
		const name = isRecord(def) ? str(def.name) : "";
		const converted = convertClaudeToolToOpenAI(def);
		if (toolIndexByName !== null) {
			const idx = toolIndexByName.get(name);
			if (idx !== undefined) toolItems[idx] = converted;
			else {
				toolIndexByName.set(name, toolItems.length);
				toolItems.push(converted);
			}
		} else {
			toolItems.push(converted);
		}
	}
	if (toolItems.length > 0) out.tools = toolItems;

	// tool_choice
	const toolChoice = g(root, "tool_choice");
	if (toolChoice !== undefined && toolChoice !== null) {
		let choiceType = "";
		if (isRecord(toolChoice)) {
			choiceType = str(toolChoice.type);
			if (choiceType === "" && typeof toolChoice === "string") choiceType = toolChoice;
		} else if (typeof toolChoice === "string") {
			choiceType = toolChoice;
		}
		switch (choiceType) {
			case "auto":
				out.tool_choice = "auto";
				break;
			case "any":
				out.tool_choice = "required";
				break;
			case "none":
				out.tool_choice = "none";
				break;
			case "tool": {
				const toolName = isRecord(toolChoice) ? str(toolChoice.name) : "";
				if (toolName !== "") {
					out.tool_choice = { type: "function", function: { name: toolName } };
				} else {
					out.tool_choice = "none";
				}
				break;
			}
			default:
				out.tool_choice = "none";
		}
		if (isRecord(toolChoice) && toolChoice.disable_parallel_tool_use === true) {
			out.parallel_tool_calls = false;
		}
	}

	const user = g(root, "user");
	if (user !== undefined) {
		out.user = typeof user === "string" ? user : typeof user === "number" || typeof user === "boolean" ? String(user) : "";
	}

	const err = drops.err();
	if (err !== null) throw err;
	return out;
}
