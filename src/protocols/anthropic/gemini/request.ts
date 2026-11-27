// Ported from cliproxy/internal/translator/gemini/claude/gemini_claude_request.go @ 47f18e4
// Anthropic Messages request -> Gemini generateContent request.
// WithCompat variant (preserveEmptyThinkingBlocks) is executor policy; base only.
// Adaptive thinking without effort emits thinkingLevel "high" (upstream consults
// the model registry for max budget; no registry exists in this contract).

import { getPath, isRecord, parseBody, stringifyGo } from "../shared/json.ts";
import {
	alignClaudeToolResults,
	claudeDocumentTextBlock,
	claudeMessageSystemReminderText,
	convertClaudeToolResult,
	expandClaudeContentDocument,
	isClaudeCodeAttributionSystemText,
	sanitizeClaudeFunctionName,
	UserTurnDrops,
	countSendableGeminiParts,
} from "../shared/claude.ts";
import { restoreCodexCommentaryMarkers } from "../signature/compat.ts";
import {
	attachDefaultSafetySettings,
	cleanJSONSchemaForGeminiJSONSchema,
	geminiClaudeCarrierSignatures,
	mergeAdjacentGeminiContents,
	reorderGeminiUserParts,
	setGeminiFunctionResponseRaw,
} from "./helpers.ts";

const g = getPath;
const GEMINI_CLAUDE_THOUGHT_SIGNATURE = "skip_thought_signature_validator";

function asStr(v: unknown): string {
	return typeof v === "string" ? v : "";
}

function claudeBase64InlineData(source: unknown): Record<string, unknown> | null {
	if (!isRecord(source) || source.type !== "base64") return null;
	const mimeType = asStr(source.media_type);
	const data = asStr(source.data);
	if (mimeType === "" || data === "") return null;
	return { inline_data: { mime_type: mimeType, data } };
}

function geminiContentWithParts(role: string, parts: unknown[]): Record<string, unknown> {
	return { role, parts };
}

function toolNameFromClaudeToolUseID(toolUseID: string): string {
	const parts = toolUseID.split("-");
	if (parts.length <= 1) return "";
	return parts.slice(0, -1).join("-");
}

function claudeMaxTokens(v: unknown): { value: unknown; ok: boolean } {
	if (typeof v !== "number" || !Number.isFinite(v)) return { value: undefined, ok: false };
	return { value: v, ok: true };
}

function claudeStopSequences(v: unknown): string[] {
	if (!Array.isArray(v)) return [];
	const out = v.filter((s): s is string => typeof s === "string" && s !== "");
	return out.length > 0 ? out : [];
}

function claudeOutputJSONSchema(format: unknown): { schema: unknown; ok: boolean } {
	if (!isRecord(format)) return { schema: undefined, ok: false };
	if (asStr(format.type).toLowerCase() !== "json_schema") return { schema: undefined, ok: false };
	const schema = format.schema;
	if (!isRecord(schema)) return { schema: undefined, ok: false };
	return { schema, ok: true };
}

export function convertClaudeRequestToGemini(modelName: string, body: unknown): unknown {
	const parsed = parseBody(body);
	const root = isRecord(parsed) ? parsed : {};
	if (isRecord(root)) restoreCodexCommentaryMarkers(root);
	const drops = new UserTurnDrops();

	const out: Record<string, unknown> = { contents: [] as unknown[], model: modelName };

	// system instruction
	const system = g(root, "system");
	if (Array.isArray(system)) {
		const systemParts: unknown[] = [];
		for (const block of system) {
			if (!isRecord(block) || block.type !== "text") continue;
			const text = block.text;
			if (typeof text !== "string") continue;
			if (isClaudeCodeAttributionSystemText(text)) continue;
			systemParts.push({ text });
		}
		if (systemParts.length > 0) {
			out.systemInstruction = { role: "user", parts: systemParts };
		}
	} else if (typeof system === "string" && !isClaudeCodeAttributionSystemText(system)) {
		out.systemInstruction = { parts: [{ text: system }] };
	}

	// contents
	const messages = g(root, "messages");
	if (Array.isArray(messages)) {
		const contentItems: unknown[] = [];
		const toolNameByID = new Map<string, string>();
		let pendingToolUseIDs: string[] = [];
		for (const message of messages) {
			if (!isRecord(message)) continue;
			const roleResult = message.role;
			if (typeof roleResult !== "string") continue;
			const originalRole = roleResult;
			let precedingToolUseIDs: string[] = [];
			if (originalRole !== "system" && originalRole !== "developer") {
				precedingToolUseIDs = pendingToolUseIDs;
				pendingToolUseIDs = [];
			}
			let role = originalRole;
			if (role === "assistant") role = "model";
			else if (role === "system" || role === "developer") role = "user";

			const partItems: unknown[] = [];
			const contentsResult = message.content;
			if (originalRole === "system" || originalRole === "developer") {
				const reminder = claudeMessageSystemReminderText(contentsResult);
				if (reminder.ok) {
					partItems.push({ text: reminder.text });
					contentItems.push(geminiContentWithParts(role, partItems));
				}
				continue;
			}
			if (Array.isArray(contentsResult)) {
				let aligned: unknown = contentsResult;
				if (originalRole === "user") aligned = alignClaudeToolResults(contentsResult, precedingToolUseIDs);
				const contentArray = Array.isArray(aligned) ? aligned : contentsResult;
				const carrierSignatures = originalRole === "assistant" ? geminiClaudeCarrierSignatures(contentArray) : new Map<number, string>();
				for (let contentIndex = 0; contentIndex < contentArray.length; contentIndex++) {
					const contentResult = contentArray[contentIndex];
					if (!isRecord(contentResult)) continue;
					const carrierSignature = carrierSignatures.get(contentIndex) ?? "";
					switch (contentResult.type) {
						case "text": {
							const text = asStr(contentResult.text);
							if (text === "") break;
							const part: Record<string, unknown> = { text };
							if (carrierSignature !== "") part.thoughtSignature = carrierSignature;
							partItems.push(part);
							break;
						}
						case "thinking": {
							if (asStr(contentResult.thinking) === "" && contentResult.signature !== undefined && asStr(contentResult.signature).trim() !== "") {
								if (carrierSignature !== "") {
									partItems.push({ text: "", thought: true, thoughtSignature: carrierSignature });
								}
								break;
							}
							// preserveEmptyThinkingBlocks=false: thinking blocks are dropped
							break;
						}
						case "tool_use": {
							let functionName = asStr(contentResult.name);
							const toolUseID = asStr(contentResult.id);
							if (toolUseID !== "" && functionName !== "") toolNameByID.set(toolUseID, functionName);
							functionName = sanitizeClaudeFunctionName(functionName);
							let functionArgs = stringifyGo(contentResult.input);
							if (functionArgs === "" || functionArgs === "null") functionArgs = "{}";
							let argsObj: unknown;
							try {
								argsObj = JSON.parse(functionArgs);
							} catch {
								argsObj = undefined;
							}
							if (isRecord(argsObj)) {
								const part: Record<string, unknown> = {
									thoughtSignature: carrierSignature !== "" ? carrierSignature : GEMINI_CLAUDE_THOUGHT_SIGNATURE,
									functionCall: { name: functionName, args: argsObj },
								};
								if (toolUseID !== "") (part.functionCall as Record<string, unknown>).id = toolUseID;
								partItems.push(part);
								if (originalRole === "assistant") pendingToolUseIDs.push(toolUseID);
							}
							break;
						}
						case "tool_result": {
							const toolCallID = asStr(contentResult.tool_use_id);
							if (toolCallID === "") break;
							let funcName = toolNameByID.get(toolCallID) ?? "";
							if (funcName === "") funcName = toolNameFromClaudeToolUseID(toolCallID);
							if (funcName === "") funcName = toolCallID;
							funcName = sanitizeClaudeFunctionName(funcName);
							const toolResult = convertClaudeToolResult(contentResult);
							const response: Record<string, unknown> = {};
							const resultPath = toolResult.isError ? "error" : "result";
							if (toolResult.resultIsRaw) {
								setGeminiFunctionResponseRaw(response, resultPath, toolResult.result);
							} else {
								response[resultPath] = toolResult.result;
							}
							const part: Record<string, unknown> = {
								functionResponse: { id: toolCallID, name: funcName, response },
							};
							for (const img of toolResult.images) {
								(part.functionResponse as Record<string, unknown>).parts = [
									...(((part.functionResponse as Record<string, unknown>).parts as unknown[]) ?? []),
									{ inlineData: { mimeType: img.mimeType, data: img.data } },
								];
							}
							partItems.push(part);
							break;
						}
						case "document": {
							const emitGeminiText = (text: string): void => {
								const part: Record<string, unknown> = { text };
								if (carrierSignature !== "") part.thoughtSignature = carrierSignature;
								partItems.push(part);
							};
							const docText = claudeDocumentTextBlock(contentResult);
							if (docText.ok) {
								emitGeminiText(docText.text);
								break;
							}
							const onImageDrop = originalRole === "user" ? () => drops.drop("image") : null;
							const expanded = expandClaudeContentDocument(
								contentResult,
								emitGeminiText,
								(img) => {
									const p = claudeBase64InlineData(isRecord(img) ? img.source : undefined);
									return { data: p, ok: p !== null };
								},
								(imgData) => partItems.push(imgData),
								onImageDrop,
							);
							if (expanded) break;
							const part = claudeBase64InlineData(contentResult.source);
							if (part !== null) {
								partItems.push(part);
							} else if (originalRole === "user") {
								drops.drop("document");
							}
							break;
						}
						case "image":
						case "container_upload": {
							const part = claudeBase64InlineData(contentResult.source);
							if (part !== null) {
								partItems.push(part);
							} else if (originalRole === "user") {
								drops.drop(asStr(contentResult.type));
							}
							break;
						}
						default:
							break;
					}
				}
				if (role === "user") {
					partItems.splice(0, partItems.length, ...reorderGeminiUserParts(partItems));
				}
				if (originalRole === "user") {
					drops.endTurn(countSendableGeminiParts(partItems));
				}
				if (partItems.length > 0) contentItems.push(geminiContentWithParts(role, partItems));
			} else if (typeof contentsResult === "string") {
				partItems.push({ text: contentsResult });
				contentItems.push(geminiContentWithParts(role, partItems));
			}
		}

		// Strip a trailing model turn with unanswered function calls.
		if (contentItems.length > 0) {
			const last = contentItems[contentItems.length - 1];
			if (isRecord(last) && last.role === "model") {
				const parts = last.parts;
				if (Array.isArray(parts) && parts.some((p) => isRecord(p) && "functionCall" in p)) {
					contentItems.pop();
				}
			}
		}
		out.contents = mergeAdjacentGeminiContents(contentItems);
	}

	// tools
	const toolItems: unknown[] = [];
	let hasStrictTool = false;
	const tools = g(root, "tools");
	if (Array.isArray(tools)) {
		for (const tool of tools) {
			if (!isRecord(tool)) continue;
			if (tool.strict === true) hasStrictTool = true;
			const inputSchema = tool.input_schema;
			if (!isRecord(inputSchema)) continue;
			const cleaned = cleanJSONSchemaForGeminiJSONSchema(stringifyGo(inputSchema));
			const toolDoc: Record<string, unknown> = { ...tool };
			delete toolDoc.input_schema;
			try {
				toolDoc.parametersJsonSchema = JSON.parse(cleaned);
			} catch {
				continue;
			}
			for (const path of ["strict", "input_examples", "type", "cache_control", "defer_loading", "eager_input_streaming"]) {
				if (path in tool) delete toolDoc[path];
			}
			const originalName = asStr(tool.name);
			const sanitizedName = sanitizeClaudeFunctionName(originalName);
			if (typeof tool.name !== "string" || sanitizedName !== originalName) {
				toolDoc.name = sanitizedName;
			}
			toolItems.push(toolDoc);
		}
		if (toolItems.length > 0) {
			out.tools = [{ functionDeclarations: toolItems }];
		}
	}

	// tool_choice
	const toolChoice = g(root, "tool_choice");
	if (toolChoice !== undefined && toolChoice !== null) {
		let toolChoiceType = "";
		let toolChoiceName = "";
		if (isRecord(toolChoice)) {
			toolChoiceType = asStr(toolChoice.type);
			toolChoiceName = asStr(toolChoice.name);
		} else if (typeof toolChoice === "string") {
			toolChoiceType = toolChoice;
		}
		const toolConfig: Record<string, unknown> = {};
		const fcc: Record<string, unknown> = {};
		switch (toolChoiceType) {
			case "auto":
				fcc.mode = hasStrictTool ? "VALIDATED" : "AUTO";
				break;
			case "none":
				fcc.mode = "NONE";
				break;
			case "any":
				fcc.mode = "ANY";
				break;
			case "tool":
				fcc.mode = "ANY";
				if (toolChoiceName !== "") fcc.allowedFunctionNames = [sanitizeClaudeFunctionName(toolChoiceName)];
				break;
			default:
				break;
		}
		if (Object.keys(fcc).length > 0) {
			toolConfig.functionCallingConfig = fcc;
			out.toolConfig = toolConfig;
		}
	} else if (hasStrictTool && toolItems.length > 0) {
		out.toolConfig = { functionCallingConfig: { mode: "VALIDATED" } };
	}

	// thinking
	const thinking = g(root, "thinking");
	if (isRecord(thinking)) {
		switch (thinking.type) {
			case "enabled": {
				const b = thinking.budget_tokens;
				if (typeof b === "number" && Number.isFinite(b)) {
					out.generationConfig = {
						...((out.generationConfig as Record<string, unknown>) ?? {}),
						thinkingConfig: { thinkingBudget: Math.trunc(b) },
					};
				}
				break;
			}
			case "adaptive":
			case "auto": {
				const effortRaw = g(root, "output_config.effort");
				const effort = typeof effortRaw === "string" ? effortRaw.trim().toLowerCase() : "";
				if (effort !== "") {
					out.generationConfig = {
						...((out.generationConfig as Record<string, unknown>) ?? {}),
						thinkingConfig: { thinkingLevel: effort },
					};
				} else {
					// No registry: emit the upstream fallback level.
					out.generationConfig = {
						...((out.generationConfig as Record<string, unknown>) ?? {}),
						thinkingConfig: { thinkingLevel: "high" },
					};
				}
				break;
			}
		}
	}

	const gc = (out.generationConfig as Record<string, unknown>) ?? {};
	const temperature = g(root, "temperature");
	if (typeof temperature === "number" && Number.isFinite(temperature)) gc.temperature = temperature;
	const topP = g(root, "top_p");
	if (typeof topP === "number" && Number.isFinite(topP)) gc.topP = topP;
	const topK = g(root, "top_k");
	if (typeof topK === "number" && Number.isFinite(topK)) gc.topK = topK;
	const maxTokens = claudeMaxTokens(g(root, "max_tokens"));
	if (maxTokens.ok) gc.maxOutputTokens = maxTokens.value;
	const stopSeqs = claudeStopSequences(g(root, "stop_sequences"));
	if (stopSeqs.length > 0) gc.stopSequences = stopSeqs;
	const outSchema = claudeOutputJSONSchema(g(root, "output_config.format"));
	if (outSchema.ok) {
		gc.responseMimeType = "application/json";
		gc.responseJsonSchema = outSchema.schema;
	}
	if (Object.keys(gc).length > 0) out.generationConfig = gc;

	attachDefaultSafetySettings(out, "safetySettings");

	const err = drops.err();
	if (err !== null) throw err;
	return out;
}
