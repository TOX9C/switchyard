// openai-chat -> anthropic (Claude Messages API) translator.
// Port of cliproxy internal/translator/claude/openai/chat-completions.

import { get, isObject, parseJson } from "./json.ts";
import {
	attachCacheControl,
	attachMessageCacheControl,
	attachToolMessageCacheControl,
	buildClaudeOutputFormatDescription,
	buildClaudeStructuredOutputInstruction,
	claudeMessagesJSONToSSE,
	claudeOutputFormatSchema,
	ClaudeMessageAccumulator,
	deriveClaudeUserID,
	openAIStopSequences,
} from "./claude-helpers.ts";
import {
	convertLevelToBudget,
	hasLevel,
	lookupModelInfo,
	mapToClaudeEffort,
	applyTranslatedSummaryToClaude,
	UserTurnDrops,
	UnsupportedPartError,
} from "./common.ts";
import {
	generateClaudeToolCallID,
	normalizeClaudeToolInputSchema,
	sanitizeClaudeFunctionName,
	sanitizeClaudeToolID,
} from "./util.ts";
import type { RawUsage, StreamEnd, StreamTranslator, TranslateContext, Translator } from "../types.ts";
import type { SseEvent } from "../sse.ts";

const DEFAULT_CLAUDE_CHAT_MAX_TOKENS = 32000;
const DEFAULT_FABLE_CHAT_MAX_TOKENS = 64000;

function defaultClaudeChatMaxTokensForModel(modelName: string): number {
	const normalized = modelName.trim().toLowerCase();
	let maxTokens = DEFAULT_CLAUDE_CHAT_MAX_TOKENS;
	if (normalized.includes("fable")) maxTokens = DEFAULT_FABLE_CHAT_MAX_TOKENS;
	const info = lookupModelInfo(modelName, "claude");
	if (info === null || info.maxCompletionTokens <= 0) return maxTokens;
	if (normalized.includes("fable") && info.maxCompletionTokens >= maxTokens) return maxTokens;
	return info.maxCompletionTokens;
}

function convertOpenAIContentPartToClaudePartRaw(part: unknown): unknown {
	if (!isObject(part)) return null;
	switch (part["type"]) {
		case "text": {
			const txt = part["text"];
			if (typeof txt !== "string" || txt.trim() === "") return null;
			return { type: "text", text: txt };
		}
		case "image_url": {
			const url = get(part, "image_url.url");
			return convertOpenAIImageURLToClaudePart(typeof url === "string" ? url : "");
		}
		case "file": {
			const fileData = get(part, "file.file_data");
			if (typeof fileData === "string" && fileData.startsWith("data:")) {
				const semi = fileData.indexOf(";");
				const comma = fileData.indexOf(",");
				if (semi !== -1 && comma !== -1 && comma > semi) {
					const mediaType = fileData.slice(5, semi);
					const data = fileData.slice(comma + 1);
					return { type: "document", source: { type: "base64", media_type: mediaType, data } };
				}
			}
			return null;
		}
	}
	return null;
}

function convertOpenAIContentPartToClaudePart(part: unknown): unknown {
	const raw = convertOpenAIContentPartToClaudePartRaw(part);
	if (raw === null) return null;
	return attachCacheControl(raw, part);
}

function convertOpenAIImageURLToClaudePart(imageURL: string): unknown {
	if (imageURL === "") return null;
	if (imageURL.startsWith("data:")) {
		const parts = imageURL.split(/,(.*)/s);
		if (parts.length < 2) return null;
		const mediaTypePart = parts[0].split(";")[0];
		const mediaType = mediaTypePart.startsWith("data:") ? mediaTypePart.slice(5) : "";
		return {
			type: "image",
			source: { type: "base64", media_type: mediaType === "" ? "application/octet-stream" : mediaType, data: parts[1] },
		};
	}
	return { type: "image", source: { type: "url", url: imageURL } };
}

// convertOpenAIToolResultContent mirrors the Go helper; returns [content, raw].
function convertOpenAIToolResultContent(content: unknown): [unknown, boolean] {
	if (content === undefined || content === null) return ["", false];
	if (typeof content === "string") return [content, false];
	if (Array.isArray(content)) {
		const claudeParts: unknown[] = [];
		let droppedEmptyText = false;
		for (const part of content) {
			if (typeof part === "string") {
				if (part.trim() === "") {
					droppedEmptyText = true;
					continue;
				}
				claudeParts.push({ type: "text", text: part });
				continue;
			}
			const claudePart = convertOpenAIContentPartToClaudePartRaw(part);
			if (claudePart !== null) {
				claudeParts.push(claudePart);
			} else if (isObject(part) && part["type"] === "text") {
				droppedEmptyText = true;
			}
		}
		if (claudeParts.length > 0 || content.length === 0) return [claudeParts, true];
		if (droppedEmptyText) return ["", false];
		return [content, false];
	}
	if (isObject(content)) {
		const claudePart = convertOpenAIContentPartToClaudePartRaw(content);
		if (claudePart !== null) return [[claudePart], true];
		return [content, false];
	}
	return [content, false];
}

// ConvertOpenAIRequestToClaude -> request body for the anthropic target.
export function convertOpenAIRequestToClaude(modelName: string, inputRawJSON: unknown, stream: boolean): unknown {
	const rawJSON = inputRawJSON;
	const drops = new UserTurnDrops();
	const userID = deriveClaudeUserID(rawJSON);

	const out: Record<string, unknown> = {
		model: "",
		max_tokens: defaultClaudeChatMaxTokensForModel(modelName),
		messages: [],
		metadata: { user_id: userID },
	};

	// reasoning_effort -> thinking config
	const effortRaw = get(rawJSON, "reasoning_effort");
	if (typeof effortRaw === "string" || typeof effortRaw === "number") {
		const effort = String(effortRaw).trim().toLowerCase();
		if (effort !== "") {
			const mi = lookupModelInfo(modelName, "claude");
			const supportsAdaptive = mi !== null && mi.thinkingLevels.length > 0;
			const supportsMax = supportsAdaptive && hasLevel(mi!.thinkingLevels, "max");
			if (supportsAdaptive) {
				switch (effort) {
					case "none":
						out["thinking"] = { type: "disabled" };
						break;
					case "auto":
						out["thinking"] = { type: "adaptive" };
						break;
					default: {
						let mappedEffort = effort;
						if (!hasLevel(mi!.thinkingLevels, effort)) {
							const [mapped, ok] = mapToClaudeEffort(effort, supportsMax);
							if (ok) mappedEffort = mapped;
						}
						out["thinking"] = { type: "adaptive" };
						out["output_config"] = { effort: mappedEffort };
					}
				}
			} else {
				const [budget, ok] = convertLevelToBudget(effort);
				if (ok) {
					if (budget === 0) {
						out["thinking"] = { type: "disabled" };
					} else if (budget === -1) {
						out["thinking"] = { type: "enabled" };
					} else if (budget > 0) {
						out["thinking"] = { type: "enabled", budget_tokens: budget };
					}
				}
			}
		}
	}

	out["model"] = modelName;

	const maxTokens = get(rawJSON, "max_tokens");
	if (typeof maxTokens === "number" && maxTokens > 0) {
		out["max_tokens"] = maxTokens;
	} else {
		const mct = get(rawJSON, "max_completion_tokens");
		if (typeof mct === "number" && mct > 0) out["max_tokens"] = mct;
	}

	const topP = get(rawJSON, "top_p");
	if (typeof topP === "number") out["top_p"] = topP;

	const stop = get(rawJSON, "stop");
	if (stop !== undefined && stop !== null) {
		const seqs = openAIStopSequences(stop);
		if (seqs.length > 0) out["stop_sequences"] = seqs;
	}

	out["stream"] = stream;

	const systemBlocks: unknown[] = [];
	const messageBlocks: unknown[] = [];

	const messages = get(rawJSON, "messages");
	if (Array.isArray(messages)) {
		const lastToolMessage = new Map<string, unknown>();
		for (const message of messages) {
			if (isObject(message) && message["role"] === "tool") {
				const rawID = get(message, "tool_call_id");
				if (typeof rawID === "string" && rawID !== "") lastToolMessage.set(rawID, message);
			}
		}
		const emittedToolResults = new Set<string>();
		const accumulator = new ClaudeMessageAccumulator();

		for (const message of messages) {
			if (!isObject(message)) continue;
			const role = String(message["role"] ?? "");
			const contentResult = message["content"];

			switch (role) {
				case "system":
				case "developer": {
					const systemStart = systemBlocks.length;
					if (typeof contentResult === "string" && contentResult.trim() !== "") {
						let textPart: unknown = { type: "text", text: contentResult };
						textPart = attachCacheControl(textPart, message);
						systemBlocks.push(textPart);
					} else if (Array.isArray(contentResult)) {
						for (const part of contentResult) {
							if (!isObject(part) || part["type"] !== "text") continue;
							const txt = part["text"];
							if (typeof txt !== "string" || txt.trim() === "") {
								if (part["cache_control"] !== undefined && systemBlocks.length > systemStart) {
									const prevIdx = systemBlocks.length - 1;
									if (!isObject(systemBlocks[prevIdx]) || (systemBlocks[prevIdx] as Record<string, unknown>)["cache_control"] === undefined) {
										systemBlocks[prevIdx] = attachCacheControl(systemBlocks[prevIdx], part);
									}
								}
								continue;
							}
							let textPart: unknown = { type: "text", text: txt };
							textPart = attachCacheControl(textPart, part);
							systemBlocks.push(textPart);
						}
						if (message["cache_control"] !== undefined && systemBlocks.length > systemStart) {
							const lastIdx = systemBlocks.length - 1;
							if (!isObject(systemBlocks[lastIdx]) || (systemBlocks[lastIdx] as Record<string, unknown>)["cache_control"] === undefined) {
								systemBlocks[lastIdx] = attachCacheControl(systemBlocks[lastIdx], message);
							}
						}
					}
					break;
				}
				case "user":
				case "assistant": {
					const contentBlocks: unknown[] = [];
					if (typeof contentResult === "string" && contentResult.trim() !== "") {
						contentBlocks.push({ type: "text", text: contentResult });
					} else if (Array.isArray(contentResult)) {
						for (const part of contentResult) {
							const claudePart = convertOpenAIContentPartToClaudePart(part);
							if (claudePart !== null) {
								contentBlocks.push(claudePart);
							} else if (isObject(part)) {
								const partType = part["type"];
								if (partType === "text") {
									if (part["cache_control"] !== undefined && contentBlocks.length > 0) {
										const prevIdx = contentBlocks.length - 1;
										if (!isObject(contentBlocks[prevIdx]) || (contentBlocks[prevIdx] as Record<string, unknown>)["cache_control"] === undefined) {
											contentBlocks[prevIdx] = attachCacheControl(contentBlocks[prevIdx], part);
										}
									}
								} else if (role === "user" && (partType === "file" || partType === "input_audio")) {
									drops.drop(String(partType));
								}
							}
						}
					}
					if (role === "user") drops.endTurn(contentBlocks.length);

					const toolCalls = message["tool_calls"];
					if (Array.isArray(toolCalls) && role === "assistant") {
						for (const toolCall of toolCalls) {
							if (!isObject(toolCall) || toolCall["type"] !== "function") continue;
							let toolCallID = get(toolCall, "id");
							if (typeof toolCallID !== "string" || toolCallID === "") toolCallID = generateClaudeToolCallID();
							toolCallID = sanitizeClaudeToolID(String(toolCallID));
							const fn = toolCall["function"];
							const toolUse: Record<string, unknown> = { type: "tool_use", id: toolCallID, name: "", input: {} };
							toolUse["name"] = sanitizeClaudeFunctionName(String(get(fn, "name") ?? ""));
							const args = get(fn, "arguments");
							if (args !== undefined && args !== null) {
								const argsStr = typeof args === "string" ? args : JSON.stringify(args);
								if (argsStr !== "") {
									try {
										const parsed = JSON.parse(argsStr);
										toolUse["input"] = isObject(parsed) ? parsed : {};
									} catch {
										toolUse["input"] = {};
									}
								}
							}
							contentBlocks.push(toolUse);
						}
					}

					const msg: Record<string, unknown> = { role, content: contentBlocks };
					const msgWithCC = attachMessageCacheControl(msg, message);
					accumulator.append(msgWithCC);
					break;
				}
				case "tool": {
					const rawID = get(message, "tool_call_id");
					const toolCallID = typeof rawID === "string" ? sanitizeClaudeToolID(rawID) : "";
					if (typeof rawID === "string" && rawID !== "") {
						if (emittedToolResults.has(rawID)) break;
						emittedToolResults.add(rawID);
					}
					const targetMsg = typeof rawID === "string" && lastToolMessage.has(rawID)
						? lastToolMessage.get(rawID)
						: message;
					const toolContentResult = get(targetMsg, "content");
					const [toolResultContent, toolResultContentRaw] = convertOpenAIToolResultContent(toolContentResult);
					const toolResultBlock: Record<string, unknown> = {
						type: "tool_result",
						tool_use_id: toolCallID,
						content: toolResultContentRaw ? toolResultContent : toolResultContent,
					};
					const msgDoc: Record<string, unknown> = { role: "user", content: [toolResultBlock] };
					const msg = attachToolMessageCacheControl(msgDoc, targetMsg);
					accumulator.append(msg);
					break;
				}
			}
		}
		for (const m of accumulator.messagesOut()) messageBlocks.push(m);
	}

	const responseFormat = get(rawJSON, "response_format");
	let formatInstruction = buildClaudeStructuredOutputInstruction(responseFormat);
	const schemaResult = claudeOutputFormatSchema(modelName, responseFormat);
	if (schemaResult !== null) {
		out["output_config"] = { ...(isObject(out["output_config"]) ? out["output_config"] : {}), format: { type: "json_schema", schema: schemaResult.schema } };
		formatInstruction = buildClaudeOutputFormatDescription(responseFormat);
	}
	if (formatInstruction !== "") {
		systemBlocks.push({ type: "text", text: formatInstruction });
	}

	const nothingLeftErr = drops.err();

	if (messageBlocks.length === 0 && systemBlocks.length > 0) {
		messageBlocks.push({ role: "user", content: [{ type: "text", text: "" }] });
	}
	if (systemBlocks.length > 0) out["system"] = systemBlocks;
	if (messageBlocks.length > 0) out["messages"] = messageBlocks;

	// tools
	const allowedToolNames = new Set<string>();
	let isAllowedTools = false;
	let allowedMode = "auto";
	const toolChoice = get(rawJSON, "tool_choice");
	if (isObject(toolChoice) && toolChoice["type"] === "allowed_tools") {
		isAllowedTools = true;
		let toolList = get(toolChoice, "allowed_tools.tools");
		if (!Array.isArray(toolList) || toolList.length === 0) toolList = toolChoice["tools"];
		if (Array.isArray(toolList)) {
			for (const t of toolList) {
				let fnName = "";
				if (isObject(t)) {
					fnName = String(get(t, "function.name") ?? "").trim();
					if (fnName === "") fnName = String(t["name"] ?? "").trim();
				}
				if (fnName !== "") {
					allowedToolNames.add(fnName);
					allowedToolNames.add(sanitizeClaudeFunctionName(fnName));
				}
			}
		}
		let modeVal = String(get(toolChoice, "allowed_tools.mode") ?? "").trim().toLowerCase();
		if (modeVal === "") modeVal = String(toolChoice["mode"] ?? "").trim().toLowerCase();
		if (modeVal !== "") allowedMode = modeVal;
	}

	const anthropicTools: unknown[] = [];
	const tools = get(rawJSON, "tools");
	if (Array.isArray(tools) && tools.length > 0) {
		for (const tool of tools) {
			if (!isObject(tool) || tool["type"] !== "function") continue;
			const fn = tool["function"];
			const fnName = String(get(fn, "name") ?? "");
			const sanitizedFnName = sanitizeClaudeFunctionName(fnName);
			if (isAllowedTools) {
				if (!allowedToolNames.has(fnName) && !allowedToolNames.has(sanitizedFnName)) continue;
			}
			const toolDoc: Record<string, unknown> = { name: sanitizedFnName, description: String(get(fn, "description") ?? "") };
			const parameters = get(fn, "parameters") ?? get(fn, "parametersJsonSchema");
			toolDoc["input_schema"] = normalizeClaudeToolInputSchema(parameters);
			let strict = get(fn, "strict");
			if (strict === undefined) strict = tool["strict"];
			if (strict === true) toolDoc["strict"] = true;
			else if (strict === false) toolDoc["strict"] = false;
			let anthropicTool = attachCacheControl(toolDoc, tool);
			if (!isObject(anthropicTool) || (anthropicTool as Record<string, unknown>)["cache_control"] === undefined) {
				anthropicTool = attachCacheControl(anthropicTool, fn);
			}
			anthropicTools.push(anthropicTool);
		}
		if (anthropicTools.length > 0) out["tools"] = anthropicTools;
	}

	// tool_choice
	if (isAllowedTools) {
		if (anthropicTools.length === 0) {
			out["tool_choice"] = { type: "none" };
		} else if (allowedMode === "required") {
			out["tool_choice"] = { type: "any" };
		} else {
			out["tool_choice"] = { type: "auto" };
		}
	} else if (toolChoice !== undefined && toolChoice !== null) {
		if (typeof toolChoice === "string") {
			switch (toolChoice) {
				case "none": out["tool_choice"] = { type: "none" }; break;
				case "auto": out["tool_choice"] = { type: "auto" }; break;
				case "required": out["tool_choice"] = { type: "any" }; break;
			}
		} else if (isObject(toolChoice)) {
			switch (String(toolChoice["type"] ?? "")) {
				case "none": out["tool_choice"] = { type: "none" }; break;
				case "auto": out["tool_choice"] = { type: "auto" }; break;
				case "required":
				case "any": out["tool_choice"] = { type: "any" }; break;
				case "function": {
					let functionName = String(get(toolChoice, "function.name") ?? "");
					if (functionName === "") functionName = String(toolChoice["name"] ?? "");
					if (functionName !== "") {
						out["tool_choice"] = { type: "tool", name: sanitizeClaudeFunctionName(functionName) };
					} else {
						out["tool_choice"] = { type: "none" };
					}
					break;
				}
			}
		}
	}

	const parallelToolCalls = get(rawJSON, "parallel_tool_calls");
	if (parallelToolCalls === false) {
		const tc = out["tool_choice"];
		if (isObject(tc)) {
			if (tc["type"] !== "none") (tc as Record<string, unknown>)["disable_parallel_tool_use"] = true;
		} else if (out["tools"] !== undefined) {
			out["tool_choice"] = { type: "auto", disable_parallel_tool_use: true };
		}
	}

	applyTranslatedSummaryToClaude(out, rawJSON, modelName);

	const err = nothingLeftErr;
	if (err !== null) throw err;
	return out;
}

// ---------- response translation ----------

type ClaudeUsageTokens = {
	inputTokens: number;
	outputTokens: number;
	cacheCreationInputTokens: number;
	cacheReadInputTokens: number;
	thinkingTokens: number;
	hasThinkingTokens: boolean;
	hasUsage: boolean;
};

function newUsage(): ClaudeUsageTokens {
	return {
		inputTokens: 0,
		outputTokens: 0,
		cacheCreationInputTokens: 0,
		cacheReadInputTokens: 0,
		thinkingTokens: 0,
		hasThinkingTokens: false,
		hasUsage: false,
	};
}

function mergeUsage(u: ClaudeUsageTokens, usage: unknown): void {
	if (!isObject(usage)) return;
	u.hasUsage = true;
	const num = (v: unknown) => (typeof v === "number" ? v : typeof v === "string" ? Number(v) || 0 : 0);
	if (usage["input_tokens"] !== undefined) u.inputTokens = num(usage["input_tokens"]);
	if (usage["output_tokens"] !== undefined) u.outputTokens = num(usage["output_tokens"]);
	if (usage["cache_creation_input_tokens"] !== undefined) u.cacheCreationInputTokens = num(usage["cache_creation_input_tokens"]);
	if (usage["cache_read_input_tokens"] !== undefined) u.cacheReadInputTokens = num(usage["cache_read_input_tokens"]);
	const details = usage["output_tokens_details"];
	const thinkingTokens = isObject(details) ? details["thinking_tokens"] : undefined;
	if (thinkingTokens !== undefined) {
		u.thinkingTokens = num(thinkingTokens);
		u.hasThinkingTokens = true;
	}
}

function openAIUsage(u: ClaudeUsageTokens): Record<string, unknown> {
	const cachedTokens = u.cacheReadInputTokens;
	const cachedCreationTokens = u.cacheCreationInputTokens;
	const promptTokens = u.inputTokens + cachedCreationTokens + cachedTokens;
	const completionTokens = u.outputTokens;
	const totalTokens = promptTokens + completionTokens;
	const out: Record<string, unknown> = {
		prompt_tokens: promptTokens,
		completion_tokens: completionTokens,
		total_tokens: totalTokens,
		prompt_tokens_details: {
			cached_tokens: cachedTokens,
			cached_creation_tokens: cachedCreationTokens,
			cache_write_tokens: cachedCreationTokens,
		},
	};
	if (u.hasThinkingTokens) {
		(out["completion_tokens_details"] as Record<string, unknown>)["reasoning_tokens"] = u.thinkingTokens;
	}
	return out;
}

function mapAnthropicStopReasonToOpenAI(reason: string): string {
	switch (reason) {
		case "end_turn":
		case "stop_sequence":
			return "stop";
		case "tool_use":
			return "tool_calls";
		case "max_tokens":
		case "model_context_window_exceeded":
			return "length";
		case "refusal":
		case "sensitive":
			return "content_filter";
		default:
			return "stop";
	}
}

function buildClaudeOpenAIToolNameRestoreMap(originalRequestRawJSON: unknown): Map<string, string> | null {
	const tools = get(originalRequestRawJSON, "tools");
	if (!Array.isArray(tools)) return null;
	let restore: Map<string, string> | null = null;
	for (const tool of tools) {
		if (!isObject(tool) || tool["type"] !== "function") continue;
		const orig = String(get(tool, "function.name") ?? "");
		if (orig === "") continue;
		const sanitized = sanitizeClaudeFunctionName(orig);
		if (restore === null) restore = new Map();
		if (!restore.has(sanitized)) restore.set(sanitized, orig);
	}
	return restore;
}

function restoreClaudeOpenAIToolName(name: string, restoreMap: Map<string, string> | null): string {
	const orig = restoreMap?.get(name);
	return orig !== undefined && orig !== "" ? orig : name;
}

function formatClaudeErrorToOpenAI(root: unknown): unknown {
	const errorData = get(root, "error");
	if (!isObject(errorData)) return null;
	return {
		error: {
			message: String(errorData["message"] ?? ""),
			type: String(errorData["type"] ?? ""),
		},
	};
}

type ToolCallAccumulator = { id: string; name: string; index: number; args: string };

type ClaudeStreamParams = {
	createdAt: number;
	responseID: string;
	model: string;
	finishReason: string;
	usage: ClaudeUsageTokens;
	trailingUsageSent: boolean;
	toolCallsAccumulator: Map<number, ToolCallAccumulator>;
	nextToolCallIndex: number;
	toolNameMap: Map<string, string> | null;
	toolNameMapResolved: boolean;
	lastUsageRaw: unknown;
};

function newClaudeStreamParams(): ClaudeStreamParams {
	return {
		createdAt: 0,
		responseID: "",
		model: "",
		finishReason: "",
		usage: newUsage(),
		trailingUsageSent: false,
		toolCallsAccumulator: new Map(),
		nextToolCallIndex: 0,
		toolNameMap: null,
		toolNameMapResolved: false,
		lastUsageRaw: null,
	};
}

function effectiveChatResponseModel(servedModel: string, requestedModel: string): string {
	return servedModel !== "" ? servedModel : requestedModel;
}

function chunkBase(p: ClaudeStreamParams, modelName: string): Record<string, unknown> {
	const doc: Record<string, unknown> = {
		id: p.responseID,
		object: "chat.completion.chunk",
		created: p.createdAt,
		model: effectiveChatResponseModel(p.model, modelName),
		choices: [{ index: 0, delta: {}, finish_reason: null }],
	};
	return doc;
}

function handleClaudeStreamEvent(
	p: ClaudeStreamParams,
	modelName: string,
	originalRequestRawJSON: unknown,
	root: unknown,
): unknown[] {
	const eventType = String(get(root, "type") ?? "");
	const out: unknown[] = [];

	switch (eventType) {
		case "message_start": {
			const message = get(root, "message");
			if (isObject(message)) {
				p.responseID = String(message["id"] ?? "");
				p.createdAt = Math.floor(Date.now() / 1000);
				const upstreamModel = String(message["model"] ?? "").trim();
				if (upstreamModel !== "") p.model = upstreamModel;
				p.toolCallsAccumulator = new Map();
				p.nextToolCallIndex = 0;
				mergeUsage(p.usage, message["usage"]);
				if (isObject(message["usage"])) p.lastUsageRaw = message["usage"];
			}
			const doc = chunkBase(p, modelName);
			(doc["choices"] as Record<string, unknown>[])[0]["delta"] = { role: "assistant" };
			out.push(doc);
			break;
		}
		case "content_block_start": {
			const contentBlock = get(root, "content_block");
			if (!isObject(contentBlock)) break;
			const blockType = contentBlock["type"];
			if (blockType === "tool_use") {
				if (!p.toolNameMapResolved) {
					p.toolNameMap = buildClaudeOpenAIToolNameRestoreMap(originalRequestRawJSON);
					p.toolNameMapResolved = true;
				}
				const toolCallID = String(contentBlock["id"] ?? "");
				const toolName = restoreClaudeOpenAIToolName(String(contentBlock["name"] ?? ""), p.toolNameMap);
				const index = typeof root === "object" && isObject(root) ? Number((root as Record<string, unknown>)["index"] ?? 0) : 0;
				const toolCallIndex = p.nextToolCallIndex++;
				p.toolCallsAccumulator.set(index, { id: toolCallID, name: toolName, index: toolCallIndex, args: "" });
			}
			break;
		}
		case "content_block_delta": {
			const delta = get(root, "delta");
			if (!isObject(delta)) break;
			const deltaType = delta["type"];
			const doc = chunkBase(p, modelName);
			const deltaObj = (doc["choices"] as Record<string, unknown>[])[0]["delta"] as Record<string, unknown>;
			let hasContent = false;
			if (deltaType === "text_delta") {
				if (delta["text"] !== undefined) {
					deltaObj["content"] = delta["text"];
					hasContent = true;
				}
			} else if (deltaType === "thinking_delta") {
				if (delta["thinking"] !== undefined) {
					deltaObj["reasoning_content"] = delta["thinking"];
					hasContent = true;
				}
			} else if (deltaType === "input_json_delta") {
				const index = Number((root as Record<string, unknown>)["index"] ?? 0);
				const acc = p.toolCallsAccumulator.get(index);
				if (acc !== undefined && delta["partial_json"] !== undefined) {
					acc.args += String(delta["partial_json"]);
				}
				return out;
			}
			if (hasContent) out.push(doc);
			break;
		}
		case "content_block_stop": {
			const index = Number((root as Record<string, unknown>)["index"] ?? 0);
			const acc = p.toolCallsAccumulator.get(index);
			if (acc !== undefined) {
				const argumentsStr = acc.args === "" ? "{}" : acc.args;
				const doc = chunkBase(p, modelName);
				doc["choices"] = [{
					index: 0,
					delta: {
						tool_calls: [{
							index: acc.index,
							id: acc.id,
							type: "function",
							function: { name: acc.name, arguments: argumentsStr },
						}],
					},
					finish_reason: null,
				}];
				p.toolCallsAccumulator.delete(index);
				out.push(doc);
			}
			break;
		}
		case "message_delta": {
			const delta = get(root, "delta");
			if (isObject(delta) && delta["stop_reason"] !== undefined) {
				p.finishReason = mapAnthropicStopReasonToOpenAI(String(delta["stop_reason"]));
			}
			const usage = get(root, "usage");
			if (isObject(usage)) {
				mergeUsage(p.usage, usage);
				p.lastUsageRaw = usage;
				const doc = chunkBase(p, modelName);
				doc["usage"] = openAIUsage(p.usage);
				(doc["choices"] as Record<string, unknown>[])[0]["finish_reason"] = p.finishReason === "" ? null : p.finishReason;
				out.push(doc);
			} else {
				const doc = chunkBase(p, modelName);
				(doc["choices"] as Record<string, unknown>[])[0]["finish_reason"] = p.finishReason === "" ? null : p.finishReason;
				out.push(doc);
			}
			break;
		}
		case "message_stop": {
			if (p.usage.hasUsage && !p.trailingUsageSent) {
				p.trailingUsageSent = true;
				const usageDoc: Record<string, unknown> = {
					id: p.responseID,
					object: "chat.completion.chunk",
					created: p.createdAt,
					model: effectiveChatResponseModel(p.model, modelName),
					choices: [],
					usage: openAIUsage(p.usage),
				};
				out.push(usageDoc);
			}
			break;
		}
		case "error": {
			const errObj = formatClaudeErrorToOpenAI(root);
			if (errObj !== null) out.push(errObj);
			break;
		}
	}
	return out;
}

// ConvertClaudeResponseToOpenAINonStream: aggregate the SSE-adapted stream.
function convertClaudeResponseToOpenAINonStream(
	modelName: string,
	originalRequestRawJSON: unknown,
	rawJSON: unknown,
): unknown {
	const [sseText] = claudeMessagesJSONToSSE(rawJSON);
	const chunks: unknown[] = [];
	for (const line of sseText.split("\n")) {
		if (!line.startsWith("data:")) continue;
		const payload = line.slice(5).trim();
		if (payload === "") continue;
		try {
			chunks.push(JSON.parse(payload));
		} catch {
			// skip malformed
		}
	}
	if (chunks.length === 0 && isObject(rawJSON) && rawJSON["type"] === "error") {
		const errObj = formatClaudeErrorToOpenAI(rawJSON);
		if (errObj !== null) return errObj;
	}

	const outDoc: Record<string, unknown> = {
		id: "",
		object: "chat.completion",
		created: 0,
		model: "",
		choices: [{ index: 0, message: { role: "assistant", content: "" }, finish_reason: "stop" }],
		usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
	};

	let messageID = "";
	let model = "";
	let createdAt = 0;
	let stopReason = "";
	const contentParts: string[] = [];
	const reasoningParts: string[] = [];
	const usageTokens = newUsage();
	const toolCallsAccumulator = new Map<number, ToolCallAccumulator>();

	for (const chunk of chunks) {
		const eventType = String(get(chunk, "type") ?? "");
		switch (eventType) {
			case "message_start": {
				const message = get(chunk, "message");
				if (isObject(message)) {
					messageID = String(message["id"] ?? "");
					const m = String(message["model"] ?? "").trim();
					if (m !== "") model = m;
					createdAt = Math.floor(Date.now() / 1000);
					mergeUsage(usageTokens, message["usage"]);
				}
				break;
			}
			case "content_block_start": {
				const contentBlock = get(chunk, "content_block");
				if (!isObject(contentBlock)) break;
				if (contentBlock["type"] === "tool_use") {
					const index = Number((chunk as Record<string, unknown>)["index"] ?? 0);
					toolCallsAccumulator.set(index, {
						id: String(contentBlock["id"] ?? ""),
						name: String(contentBlock["name"] ?? ""),
						index: 0,
						args: "",
					});
				}
				break;
			}
			case "content_block_delta": {
				const delta = get(chunk, "delta");
				if (!isObject(delta)) break;
				switch (delta["type"]) {
					case "text_delta":
						if (delta["text"] !== undefined) contentParts.push(String(delta["text"]));
						break;
					case "thinking_delta":
						if (delta["thinking"] !== undefined) reasoningParts.push(String(delta["thinking"]));
						break;
					case "input_json_delta": {
						const index = Number((chunk as Record<string, unknown>)["index"] ?? 0);
						const acc = toolCallsAccumulator.get(index);
						if (acc !== undefined && delta["partial_json"] !== undefined) {
							acc.args += String(delta["partial_json"]);
						}
						break;
					}
				}
				break;
			}
			case "content_block_stop": {
				const index = Number((chunk as Record<string, unknown>)["index"] ?? 0);
				const acc = toolCallsAccumulator.get(index);
				if (acc !== undefined && acc.args === "") acc.args = "{}";
				break;
			}
			case "message_delta": {
				const delta = get(chunk, "delta");
				if (isObject(delta) && delta["stop_reason"] !== undefined) stopReason = String(delta["stop_reason"]);
				const usage = get(chunk, "usage");
				if (isObject(usage)) mergeUsage(usageTokens, usage);
				break;
			}
			case "error": {
				const errObj = formatClaudeErrorToOpenAI(chunk);
				if (errObj !== null) return errObj;
				break;
			}
		}
	}

	if (usageTokens.hasUsage) {
		const usage = openAIUsage(usageTokens);
		outDoc["usage"] = usage;
	}
	outDoc["id"] = messageID;
	outDoc["created"] = createdAt;
	outDoc["model"] = effectiveChatResponseModel(model, modelName);
	const message: Record<string, unknown> = { role: "assistant", content: contentParts.join("") };
	if (reasoningParts.length > 0) message["reasoning_content"] = reasoningParts.join("");

	if (toolCallsAccumulator.size > 0) {
		const toolNameMap = buildClaudeOpenAIToolNameRestoreMap(originalRequestRawJSON);
		const indices = [...toolCallsAccumulator.keys()].sort((a, b) => a - b);
		const toolCalls: unknown[] = [];
		for (const index of indices) {
			const acc = toolCallsAccumulator.get(index)!;
			toolCalls.push({
				id: acc.id,
				type: "function",
				function: {
					name: restoreClaudeOpenAIToolName(acc.name, toolNameMap),
					arguments: acc.args === "" ? "{}" : acc.args,
				},
			});
		}
		message["tool_calls"] = toolCalls;
		const finishReason = mapAnthropicStopReasonToOpenAI(stopReason);
		const choice = (outDoc["choices"] as Record<string, unknown>[])[0];
		if (toolCalls.length > 0 && finishReason !== "length") {
			choice["finish_reason"] = "tool_calls";
		} else if (finishReason !== "stop") {
			choice["finish_reason"] = finishReason;
		}
	} else {
		const finishReason = mapAnthropicStopReasonToOpenAI(stopReason);
		const choice = (outDoc["choices"] as Record<string, unknown>[])[0];
		if (finishReason !== "stop") choice["finish_reason"] = finishReason;
	}
	choice_setMessage(outDoc, message);
	return outDoc;
}

function choice_setMessage(outDoc: Record<string, unknown>, message: Record<string, unknown>): void {
	const choice = (outDoc["choices"] as Record<string, unknown>[])[0];
	choice["message"] = message;
}

// ---------- Translator ----------

class ClaudeStreamTranslator implements StreamTranslator {
	private p = newClaudeStreamParams();
	private originalRequest: unknown;
	private modelName: string;
	private sawMessageStop = false;
	private toolCallStreamed = false;

	constructor(ctx: TranslateContext, originalRequest: unknown) {
		this.modelName = ctx.model;
		this.originalRequest = originalRequest;
	}

	push(event: SseEvent): SseEvent[] {
		const data = event.data.trim();
		if (data === "") return [];
		let payload = data;
		if (payload.startsWith("data:")) payload = payload.slice(5).trim();
		let root: unknown;
		try {
			root = JSON.parse(payload);
		} catch {
			return [];
		}
		if (!isObject(root)) return [];
		if (root["type"] === "message_stop") this.sawMessageStop = true;
		const chunks = handleClaudeStreamEvent(this.p, this.modelName, this.originalRequest, root);
		const out: SseEvent[] = [];
		for (const chunk of chunks) {
			const choices = get(chunk, "choices");
			if (Array.isArray(choices)) {
				for (const c of choices) {
					const delta = get(c, "delta");
					if (isObject(delta) && delta["tool_calls"] !== undefined) this.toolCallStreamed = true;
				}
			}
			out.push({ event: null, data: JSON.stringify(chunk) });
		}
		return out;
	}

	finish(): StreamEnd {
		const terminated = this.sawMessageStop;
		const usage: RawUsage | null = this.p.lastUsageRaw !== null
			? { protocol: "anthropic", usage: this.p.lastUsageRaw }
			: null;
		// emit [DONE] when stream completed
		const events: SseEvent[] = terminated ? [{ event: null, data: "[DONE]" }] : [];
		void this.toolCallStreamed;
		return { events, terminated, usage };
	}
}

// The Translator interface does not pass the client request body to
// response()/stream(); executors call request() first, so we stash it here.
let pendingOriginalRequest: unknown = null;

export const claudeTranslator: Translator = {
	from: "openai-chat",
	to: "anthropic",
	request(body, ctx) {
		pendingOriginalRequest = body;
		return convertOpenAIRequestToClaude(ctx.model, body, ctx.stream);
	},
	response(body, ctx) {
		const original = pendingOriginalRequest;
		pendingOriginalRequest = null;
		const parsed = typeof body === "string" ? parseJson(body) : body;
		const translated = convertClaudeResponseToOpenAINonStream(ctx.model, original, parsed);
		// raw upstream usage
		const usageRaw = get(parsed, "usage");
		const usage: RawUsage | null = usageRaw !== undefined ? { protocol: "anthropic", usage: usageRaw } : null;
		return { body: translated, usage };
	},
	stream(ctx) {
		const original = pendingOriginalRequest;
		pendingOriginalRequest = null;
		return new ClaudeStreamTranslator(ctx, original);
	},
};

export { UnsupportedPartError };
