// openai-chat -> gemini translator.
// Port of cliproxy internal/translator/gemini/openai/chat-completions.

import { get, isObject, parseJson } from "./json.ts";
import {
	applyOpenAIGoogleThinkingConfigDoc,
	attachDefaultSafetySettings,
	contentHasGeminiFunctionResponse,
	countSendableGeminiParts,
	geminiPartIsSendable,
	geminiReplaySignatureOrBypass,
	GEMINI_SKIP_THOUGHT_SIGNATURE_VALIDATOR,
	openAIInputAudioMimeType,
	UserTurnDrops,
	hasUnsupportedPartPayload,
} from "./common.ts";
import { systemReminderText, openAIStopSequences } from "./claude-helpers.ts";
import { cleanJSONSchemaForGeminiJSONSchema } from "./gemini-schema.ts";
import {
	normalizeOpenAIFileData,
	renameKey,
	sanitizeFunctionName,
	restoreSanitizedToolName,
} from "./util.ts";
import {
	isVertexStreamingFunctionCall,
	VertexStreamingToolCall,
} from "./vertex.ts";
import type { RawUsage, StreamEnd, StreamTranslator, TranslateContext, Translator } from "../types.ts";
import type { SseEvent } from "../sse.ts";

const geminiFunctionThoughtSignature = "skip_thought_signature_validator";

// ---------- request ----------

function geminiTextPart(text: string): Record<string, unknown> {
	return { text };
}

function geminiInlineDataPart(mimeType: string, data: string, thoughtSignature: string): Record<string, unknown> {
	const part: Record<string, unknown> = { inlineData: { mime_type: mimeType, data } };
	if (thoughtSignature !== "") part["thoughtSignature"] = thoughtSignature;
	return part;
}

function geminiContentNode(role: string, parts: unknown[]): Record<string, unknown> {
	return { role, parts };
}

function geminiDemotedSystemText(text: string, isDemoted: boolean): string {
	if (!isDemoted || text.trim() === "") return text;
	return systemReminderText(text);
}

function openAIToolCallGeminiThoughtSignature(toolCall: unknown): string {
	for (const path of [
		"extra_content.google.thought_signature",
		"function.extra_content.google.thought_signature",
		"thoughtSignature",
		"thought_signature",
	]) {
		const v = get(toolCall, path);
		if (v !== undefined) return geminiReplaySignatureOrBypass(String(v));
	}
	return geminiFunctionThoughtSignature;
}

function parseGeminiOpenAIAllowedTools(raw: unknown): [Set<string>, boolean, string] {
	const allowedToolNames = new Set<string>();
	let isAllowedTools = false;
	let allowedMode = "auto";
	const toolChoice = get(raw, "tool_choice");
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
				if (fnName !== "") allowedToolNames.add(fnName);
			}
		}
		let modeVal = String(get(toolChoice, "allowed_tools.mode") ?? "").trim().toLowerCase();
		if (modeVal === "") modeVal = String(toolChoice["mode"] ?? "").trim().toLowerCase();
		if (modeVal !== "") allowedMode = modeVal;
	}
	return [allowedToolNames, isAllowedTools, allowedMode];
}

function mergeGeminiOpenAIToolResponseUserContents(contents: Record<string, unknown>[], canMerge: boolean[]): Record<string, unknown>[] {
	if (contents.length <= 1) return contents;
	const merged: Record<string, unknown>[] = [];
	for (let i = 0; i < contents.length; i++) {
		const content = contents[i];
		if (content["role"] !== "user" || !contentHasGeminiFunctionResponse(content)) {
			merged.push(content);
			continue;
		}
		let j = i + 1;
		let partCount = Array.isArray(content["parts"]) ? content["parts"].length : 0;
		for (; j < contents.length && j < canMerge.length && canMerge[j]; j++) {
			const p = contents[j]["parts"];
			partCount += Array.isArray(p) ? p.length : 0;
		}
		if (j === i + 1) {
			merged.push(content);
			continue;
		}
		const parts: unknown[] = [];
		for (let k = i + 1; k < j; k++) {
			const p = contents[k]["parts"];
			if (Array.isArray(p)) parts.push(...p);
		}
		const own = content["parts"];
		if (Array.isArray(own)) parts.push(...own);
		merged.push({ ...content, parts });
		i = j - 1;
	}
	return merged;
}

function applyOpenAIResponseFormatToGemini(out: Record<string, unknown>, raw: unknown): void {
	const responseFormat = get(raw, "response_format");
	if (!isObject(responseFormat)) return;
	const type = String(responseFormat["type"] ?? "").trim().toLowerCase();
	const genConfig = (out["generationConfig"] ??= {}) as Record<string, unknown>;
	if (type === "json_object") {
		genConfig["responseMimeType"] = "application/json";
	} else if (type === "json_schema") {
		genConfig["responseMimeType"] = "application/json";
		delete genConfig["responseSchema"];
		const js = responseFormat["json_schema"];
		const schema = isObject(js) ? js["schema"] : undefined;
		if (schema !== undefined) genConfig["responseJsonSchema"] = schema;
	}
}

export function convertOpenAIRequestToGemini(modelName: string, inputRawJSON: unknown): unknown {
	const rawJSON = inputRawJSON;
	const drops = new UserTurnDrops();
	const out: Record<string, unknown> = { contents: [], model: modelName };

	const genConfig = get(rawJSON, "generationConfig");
	if (genConfig !== undefined) out["generationConfig"] = genConfig;

	// reasoning_effort -> thinkingConfig
	const re = get(rawJSON, "reasoning_effort");
	if (re !== undefined) {
		const effort = String(re).trim().toLowerCase();
		if (effort !== "") {
			const thinkingPath = "generationConfig.thinkingConfig";
			const gc = (out["generationConfig"] ??= {}) as Record<string, unknown>;
			const tc = ((gc["thinkingConfig"] ??= {}) as Record<string, unknown>);
			if (effort === "auto") tc["thinkingBudget"] = -1;
			else tc["thinkingLevel"] = effort;
			void thinkingPath;
		}
	}
	{
		const gc = out["generationConfig"];
		const tc = isObject(gc) ? gc["thinkingConfig"] : undefined;
		const hasLevel = isObject(tc) && tc["thinkingLevel"] !== undefined;
		const hasBudget = isObject(tc) && tc["thinkingBudget"] !== undefined;
		if (!hasLevel && !hasBudget) {
			const gcObj = (out["generationConfig"] ??= {}) as Record<string, unknown>;
			applyOpenAIGoogleThinkingConfigDoc(out, rawJSON, "generationConfig.thinkingConfig");
			void gcObj;
		}
	}

	const temperature = get(rawJSON, "temperature");
	if (typeof temperature === "number") {
		((out["generationConfig"] ??= {}) as Record<string, unknown>)["temperature"] = temperature;
	}
	const topP = get(rawJSON, "top_p");
	if (typeof topP === "number") {
		((out["generationConfig"] ??= {}) as Record<string, unknown>)["topP"] = topP;
	}
	const topK = get(rawJSON, "top_k");
	if (typeof topK === "number") {
		((out["generationConfig"] ??= {}) as Record<string, unknown>)["topK"] = topK;
	}
	const maxTokens = get(rawJSON, "max_tokens");
	if (typeof maxTokens === "number") {
		((out["generationConfig"] ??= {}) as Record<string, unknown>)["maxOutputTokens"] = maxTokens;
	} else {
		const mct = get(rawJSON, "max_completion_tokens");
		if (typeof mct === "number") {
			((out["generationConfig"] ??= {}) as Record<string, unknown>)["maxOutputTokens"] = mct;
		}
	}
	const stopSeqs = openAIStopSequences(get(rawJSON, "stop"));
	if (stopSeqs.length > 0) {
		((out["generationConfig"] ??= {}) as Record<string, unknown>)["stopSequences"] = stopSeqs;
	}
	const n = get(rawJSON, "n");
	if (typeof n === "number" && n > 1) {
		((out["generationConfig"] ??= {}) as Record<string, unknown>)["candidateCount"] = n;
	}
	applyOpenAIResponseFormatToGemini(out, rawJSON);

	const modalities = get(rawJSON, "modalities");
	if (Array.isArray(modalities)) {
		const responseMods: string[] = [];
		for (const m of modalities) {
			switch (String(m).toLowerCase()) {
				case "text": responseMods.push("TEXT"); break;
				case "image": responseMods.push("IMAGE"); break;
			}
		}
		if (responseMods.length > 0) {
			((out["generationConfig"] ??= {}) as Record<string, unknown>)["responseModalities"] = responseMods;
		}
	}
	const imageConfig = get(rawJSON, "image_config");
	if (isObject(imageConfig)) {
		const gc = (out["generationConfig"] ??= {}) as Record<string, unknown>;
		const ic = ((gc["imageConfig"] ??= {}) as Record<string, unknown>);
		const ar = imageConfig["aspect_ratio"];
		if (typeof ar === "string") ic["aspectRatio"] = ar;
		const size = imageConfig["image_size"];
		if (typeof size === "string") ic["imageSize"] = size;
	}

	// messages -> systemInstruction + contents
	const messages = get(rawJSON, "messages");
	if (Array.isArray(messages)) {
		const systemParts: unknown[] = [];
		const contentItems: Record<string, unknown>[] = [];
		const contentCanMerge: boolean[] = [];
		const appendContent = (content: Record<string, unknown>, canMerge: boolean) => {
			contentItems.push(content);
			contentCanMerge.push(canMerge);
		};
		let hasEncounteredConversation = false;
		for (let i = 0; i < messages.length; i++) {
			const m = messages[i];
			if (!isObject(m)) continue;
			const role = String(m["role"] ?? "");
			const content = m["content"];

			if ((role === "system" || role === "developer") && messages.length > 1 && !hasEncounteredConversation) {
				if (typeof content === "string") {
					systemParts.push(geminiTextPart(content));
				} else if (isObject(content) && content["type"] === "text") {
					systemParts.push(geminiTextPart(String(content["text"] ?? "")));
				} else if (Array.isArray(content)) {
					for (const item of content) {
						systemParts.push(geminiTextPart(String(get(item, "text") ?? "")));
					}
				}
			} else if (role === "user" || role === "system" || role === "developer") {
				hasEncounteredConversation = true;
				const isDemotedSystem = role === "system" || role === "developer";
				const partItems: unknown[] = [];
				if (typeof content === "string") {
					partItems.push(geminiTextPart(geminiDemotedSystemText(content, isDemotedSystem)));
				} else if (isObject(content) && content["type"] === "text") {
					partItems.push(geminiTextPart(geminiDemotedSystemText(String(content["text"] ?? ""), isDemotedSystem)));
				} else if (Array.isArray(content)) {
					for (const item of content) {
						if (!isObject(item)) continue;
						switch (item["type"]) {
							case "text": {
								const text = item["text"];
								if (typeof text === "string" && text !== "") {
									partItems.push(geminiTextPart(geminiDemotedSystemText(text, isDemotedSystem)));
								}
								break;
							}
							case "image_url": {
								const url = get(item, "image_url.url");
								const [mimeType, data, ok] = normalizeOpenAIFileData("", "", typeof url === "string" ? url : "");
								if (ok) partItems.push(geminiInlineDataPart(mimeType, data, ""));
								else drops.drop("image_url");
								break;
							}
							case "video_url": {
								const url = get(item, "video_url.url");
								const [mimeType, data, ok] = normalizeOpenAIFileData("", "", typeof url === "string" ? url : "");
								if (ok) partItems.push(geminiInlineDataPart(mimeType, data, ""));
								else drops.drop("video_url");
								break;
							}
							case "file": {
								const filename = String(get(item, "file.filename") ?? "");
								const fileData = String(get(item, "file.file_data") ?? "");
								const [mimeType, data, ok] = normalizeOpenAIFileData(filename, "", fileData);
								if (ok) partItems.push(geminiInlineDataPart(mimeType, data, ""));
								else drops.drop("file");
								break;
							}
							case "input_audio": {
								const audioData = String(get(item, "input_audio.data") ?? "");
								if (audioData !== "") {
									const mimeType = openAIInputAudioMimeType(String(get(item, "input_audio.format") ?? ""));
									partItems.push(geminiInlineDataPart(mimeType, audioData, ""));
								} else {
									drops.drop("input_audio");
								}
								break;
							}
						}
					}
				}
				drops.endTurn(countSendableGeminiPartsForRequest(partItems));
				if (partItems.length > 0) appendContent(geminiContentNode("user", partItems), role === "user");
			} else if (role === "assistant") {
				hasEncounteredConversation = true;
				const partItems: unknown[] = [];
				const reasoningContent = m["reasoning_content"];
				if (typeof reasoningContent === "string" && reasoningContent !== "") {
					const part = geminiTextPart(reasoningContent);
					part["thought"] = true;
					partItems.push(part);
				}
				if (typeof content === "string" && content !== "") {
					partItems.push(geminiTextPart(content));
				} else if (Array.isArray(content)) {
					for (const item of content) {
						if (!isObject(item)) continue;
						if (item["type"] === "text") {
							const text = item["text"];
							if (typeof text === "string" && text !== "") partItems.push(geminiTextPart(text));
						} else if (item["type"] === "image_url") {
							const url = get(item, "image_url.url");
							const [mimeType, data, ok] = normalizeOpenAIFileData("", "", typeof url === "string" ? url : "");
							if (ok) partItems.push(geminiInlineDataPart(mimeType, data, ""));
						}
					}
				}

				const tcs = m["tool_calls"];
				if (Array.isArray(tcs)) {
					const toolCalls: { id: string; name: string }[] = [];
					for (const tc of tcs) {
						if (!isObject(tc) || tc["type"] !== "function") continue;
						const functionID = String(tc["id"] ?? "");
						const functionName = sanitizeFunctionName(String(get(tc, "function.name") ?? ""));
						if (functionName === "") continue;
						const part: Record<string, unknown> = { functionCall: { name: functionName, args: {} } };
						const functionArgs = String(get(tc, "function.arguments") ?? "").trim();
						if (functionArgs !== "") {
							try {
								const parsed = JSON.parse(functionArgs);
								if (isObject(parsed)) (part["functionCall"] as Record<string, unknown>)["args"] = parsed;
								else (part["functionCall"] as Record<string, unknown>)["args"] = { params: functionArgs };
							} catch {
								(part["functionCall"] as Record<string, unknown>)["args"] = { params: functionArgs };
							}
						}
						part["thoughtSignature"] = openAIToolCallGeminiThoughtSignature(tc);
						partItems.push(part);
						toolCalls.push({ id: functionID, name: functionName });
					}
					if (partItems.length > 0) appendContent(geminiContentNode("model", partItems), false);

					// collect tool responses for this assistant turn
					const turnToolResponses = new Map<string, string>();
					for (let j = i + 1; j < messages.length; j++) {
						const next = messages[j];
						if (!isObject(next)) continue;
						const nextRole = String(next["role"] ?? "");
						if (nextRole === "assistant") break;
						if (nextRole === "tool") {
							const callID = String(next["tool_call_id"] ?? "");
							if (callID !== "") {
								turnToolResponses.set(callID, JSON.stringify(next["content"] ?? {}));
							}
						}
					}
					const responseParts: unknown[] = [];
					for (const call of toolCalls) {
						let response = turnToolResponses.get(call.id) ?? "{}";
						if (response === "") response = "{}";
						let result: unknown;
						try {
							result = JSON.parse(response);
						} catch {
							result = response;
						}
						responseParts.push({ functionResponse: { name: call.name, response: { result } } });
					}
					if (responseParts.length > 0) appendContent(geminiContentNode("user", responseParts), false);
				} else if (partItems.length > 0) {
					appendContent(geminiContentNode("model", partItems), false);
				}
			}
		}
		if (systemParts.length > 0) {
			out["systemInstruction"] = geminiContentNode("user", systemParts);
		}
		if (contentItems.length > 0 && contentItems[contentItems.length - 1]["role"] === "model") {
			contentItems.pop();
			contentCanMerge.pop();
		}
		const merged = mergeGeminiOpenAIToolResponseUserContents(contentItems, contentCanMerge);
		out["contents"] = merged;
	}

	// tools
	const [allowedToolNames, isAllowedTools, allowedMode] = parseGeminiOpenAIAllowedTools(rawJSON);
	const declaredOriginalToSanitized = new Map<string, string>();
	const sanitizedToOriginalCounts = new Map<string, number>();
	const functionDeclarations: unknown[] = [];
	const declaredSanitizedNames: string[] = [];
	let hasStrictTool = false;
	const googleSearchNodes: unknown[] = [];
	const codeExecutionNodes: unknown[] = [];
	const urlContextNodes: unknown[] = [];
	const tools = get(rawJSON, "tools");
	if (Array.isArray(tools) && tools.length > 0) {
		for (const t of tools) {
			if (!isObject(t)) continue;
			if (t["type"] === "function") {
				const fn = t["function"];
				if (isObject(fn)) {
					const originalName = String(fn["name"] ?? "");
					if (isAllowedTools && !allowedToolNames.has(originalName)) continue;
					const sanitizedName = sanitizeFunctionName(originalName);
					sanitizedToOriginalCounts.set(sanitizedName, (sanitizedToOriginalCounts.get(sanitizedName) ?? 0) + 1);
					declaredOriginalToSanitized.set(originalName, sanitizedName);
					// clone fn
					const fnDoc: Record<string, unknown> = JSON.parse(JSON.stringify(fn));
					let setDefaultSchema = false;
					if (fn["parameters"] !== undefined) {
						if (!renameKey(fnDoc, "parameters", "parametersJsonSchema")) {
							setDefaultSchema = true;
						}
					} else {
						setDefaultSchema = true;
					}
					if (setDefaultSchema) {
						(fnDoc["parametersJsonSchema"] as Record<string, unknown>) = { type: "object", properties: {} };
						if (fnDoc["parametersJsonSchema"] === undefined) {
							fnDoc["parametersJsonSchema"] = { type: "object", properties: {} };
						}
					}
					if (typeof fn["name"] !== "string" || sanitizedName !== originalName) {
						fnDoc["name"] = sanitizedName;
					}
					const parameters = fn["parameters"];
					if (parameters !== undefined) {
						const cleaned = cleanJSONSchemaForGeminiJSONSchema(JSON.stringify(parameters));
						try {
							(fnDoc as Record<string, unknown>)["parametersJsonSchema"] = JSON.parse(cleaned);
						} catch {
							// keep original on parse failure
						}
					}
					let strictVal = fn["strict"];
					const hasFnStrict = strictVal !== undefined;
					if (strictVal === undefined) strictVal = t["strict"];
					if (strictVal !== undefined) {
						if (strictVal === true) hasStrictTool = true;
						if (hasFnStrict) delete fnDoc["strict"];
					}
					functionDeclarations.push(fnDoc);
					declaredSanitizedNames.push(sanitizedName);
				}
			}
			if (t["google_search"] !== undefined) googleSearchNodes.push({ googleSearch: t["google_search"] });
			if (t["code_execution"] !== undefined) codeExecutionNodes.push({ codeExecution: t["code_execution"] });
			if (t["url_context"] !== undefined) urlContextNodes.push({ urlContext: t["url_context"] });
		}
		if (functionDeclarations.length > 0 || googleSearchNodes.length > 0 || codeExecutionNodes.length > 0 || urlContextNodes.length > 0) {
			const toolItems: unknown[] = [];
			if (functionDeclarations.length > 0) {
				toolItems.push({ functionDeclarations });
			}
			toolItems.push(...googleSearchNodes, ...codeExecutionNodes, ...urlContextNodes);
			out["tools"] = toolItems;
			if (functionDeclarations.length > 0 && (googleSearchNodes.length > 0 || codeExecutionNodes.length > 0 || urlContextNodes.length > 0)) {
				(out["toolConfig"] ??= {} as Record<string, unknown>);
				((out["toolConfig"] as Record<string, unknown>)["includeServerSideToolInvocations"]) = true;
			}
		}
	}

	let hasSanitizedCollision = false;
	for (const count of sanitizedToOriginalCounts.values()) {
		if (count > 1) {
			hasSanitizedCollision = true;
			break;
		}
	}

	// tool_choice mapping
	const toolChoice = get(rawJSON, "tool_choice");
	const fcc = () => {
		const tc = (out["toolConfig"] ??= {}) as Record<string, unknown>;
		return (tc["functionCallingConfig"] ??= {}) as Record<string, unknown>;
	};
	if (hasSanitizedCollision) {
		fcc()["mode"] = "NONE";
	} else if (isAllowedTools) {
		if (functionDeclarations.length === 0) {
			fcc()["mode"] = "NONE";
		} else if (allowedMode === "required" || allowedMode === "any") {
			fcc()["mode"] = "ANY";
			fcc()["allowedFunctionNames"] = declaredSanitizedNames;
		} else if (hasStrictTool) {
			fcc()["mode"] = "VALIDATED";
		} else {
			fcc()["mode"] = "AUTO";
		}
	} else if (toolChoice !== undefined && toolChoice !== null) {
		let toolChoiceType = "";
		if (typeof toolChoice === "string") toolChoiceType = toolChoice.trim().toLowerCase();
		else if (isObject(toolChoice)) toolChoiceType = String(toolChoice["type"] ?? "").trim().toLowerCase();
		switch (toolChoiceType) {
			case "auto":
				fcc()["mode"] = hasStrictTool ? "VALIDATED" : "AUTO";
				break;
			case "none":
				fcc()["mode"] = "NONE";
				break;
			case "required":
			case "any":
				fcc()["mode"] = "ANY";
				break;
			case "function":
			case "tool": {
				let fnName = "";
				if (isObject(toolChoice)) {
					fnName = String(get(toolChoice, "function.name") ?? "").trim();
					if (fnName === "") fnName = String(toolChoice["name"] ?? "").trim();
				}
				const sanitized = declaredOriginalToSanitized.get(fnName);
				if (sanitized !== undefined && (sanitizedToOriginalCounts.get(sanitized) ?? 0) === 1) {
					fcc()["mode"] = "ANY";
					fcc()["allowedFunctionNames"] = [sanitized];
				} else {
					fcc()["mode"] = "NONE";
				}
				break;
			}
			default:
				fcc()["mode"] = "NONE";
		}
	} else if (hasStrictTool && functionDeclarations.length > 0) {
		fcc()["mode"] = "VALIDATED";
	}

	const hasBuiltInTools = googleSearchNodes.length > 0 || codeExecutionNodes.length > 0 || urlContextNodes.length > 0;
	if (get(rawJSON, "parallel_tool_calls") === false &&
		(hasBuiltInTools || (functionDeclarations.length > 0 && get(out, "toolConfig.functionCallingConfig.mode") !== "NONE"))) {
		throw new Error("Gemini does not support parallel_tool_calls=false with enabled tools");
	}

	attachDefaultSafetySettings(out, "safetySettings");

	const err = drops.err();
	if (err !== null) throw err;
	return out;
}

function countSendableGeminiPartsForRequest(parts: unknown[]): number {
	return countSendableGeminiParts(parts.map((p) => (isObject(p) ? p : {})));
}

// ---------- response ----------

type GeminiStreamParams = {
	unixTimestamp: number;
	functionIndex: Map<number, number>;
	sawToolCall: Map<number, boolean>;
	sawFinishReason: Map<number, boolean>;
	upstreamFinishReason: Map<number, string>;
	modelVersion: string;
	responseID: string;
	pendingUsageMetadata: unknown;
	sanitizedNameMap: Map<string, string> | null;
	sanitizedNameMapResolved: boolean;
	activeToolCall: Map<number, VertexStreamingToolCall>;
	hasIncompleteToolCall: Map<number, boolean>;
	lastToolCallIndex: Map<number, number>;
	lastUsageRaw: unknown;
};

let functionCallIDCounter = 0;

function newGeminiStreamParams(originalRequest: unknown): GeminiStreamParams {
	return {
		unixTimestamp: 0,
		functionIndex: new Map(),
		sawToolCall: new Map(),
		sawFinishReason: new Map(),
		upstreamFinishReason: new Map(),
		modelVersion: "",
		responseID: "",
		pendingUsageMetadata: undefined,
		sanitizedNameMap: geminiOpenAISanitizedToolNameMap(originalRequest),
		sanitizedNameMapResolved: true,
		activeToolCall: new Map(),
		hasIncompleteToolCall: new Map(),
		lastToolCallIndex: new Map(),
		lastUsageRaw: null,
	};
}

// geminiOpenAISanitizedToolNameMap mirrors the Go helper.
function geminiOpenAISanitizedToolNameMap(rawJSON: unknown): Map<string, string> | null {
	const tools = get(rawJSON, "tools");
	if (!Array.isArray(tools)) return null;
	const [allowedToolNames, isAllowedTools] = parseGeminiOpenAIAllowedTools(rawJSON);
	const sanitizedToOriginal = new Map<string, string>();
	const collided = new Set<string>();
	const recordName = (originalName: string) => {
		if (originalName === "") return;
		if (isAllowedTools && !allowedToolNames.has(originalName)) return;
		const sanitizedName = sanitizeFunctionName(originalName);
		if (sanitizedName === "") return;
		const existing = sanitizedToOriginal.get(sanitizedName);
		if (existing !== undefined) {
			if (existing !== originalName) collided.add(sanitizedName);
			return;
		}
		sanitizedToOriginal.set(sanitizedName, originalName);
	};
	for (const t of tools) {
		if (!isObject(t)) continue;
		const toolType = t["type"];
		if (toolType === "function") {
			const fn = t["function"];
			if (isObject(fn)) recordName(String(fn["name"] ?? ""));
		} else if (toolType === undefined || toolType === "") {
			const name = String(t["name"] ?? "").trim();
			if (name !== "") recordName(name);
		}
	}
	const out = new Map<string, string>();
	for (const [sanitizedName, originalName] of sanitizedToOriginal) {
		if (collided.has(sanitizedName) || sanitizedName === originalName) continue;
		out.set(sanitizedName, originalName);
	}
	return out.size > 0 ? out : null;
}

function geminiOpenAIToolThoughtSignature(raw: unknown): string {
	const signature = String(raw ?? "").trim();
	if (signature === "") return "";
	if (signature === GEMINI_SKIP_THOUGHT_SIGNATURE_VALIDATOR || signature === "context_engineering_is_the_way_to_go") return "";
	return signature;
}

function resolveGeminiOpenAIFinishReason(upstreamFinishReason: string, sawToolCall: boolean): [string, string] {
	let finishReason: string;
	if (sawToolCall) finishReason = "tool_calls";
	else if (upstreamFinishReason === "MAX_TOKENS") finishReason = "length";
	else if (isGeminiContentFilterFinishReason(upstreamFinishReason)) finishReason = "content_filter";
	else finishReason = "stop";
	const nativeFinishReason = upstreamFinishReason === "" ? "stop" : upstreamFinishReason.toLowerCase();
	return [finishReason, nativeFinishReason];
}

function isGeminiContentFilterFinishReason(reason: string): boolean {
	switch (reason.trim().toUpperCase()) {
		case "SAFETY":
		case "RECITATION":
		case "BLOCKLIST":
		case "PROHIBITED_CONTENT":
		case "SPII":
		case "IMAGE_SAFETY":
		case "MALFORMED_RESPONSE":
		case "MALFORMED_FUNCTION_CALL":
			return true;
		default:
			return false;
	}
}

function applyGeminiOpenAIUsageMetadata(target: Record<string, unknown>, usageResult: unknown): void {
	if (!isObject(usageResult)) return;
	const num = (v: unknown) => (typeof v === "number" ? v : 0);
	const cachedTokenCount = num(usageResult["cachedContentTokenCount"]);
	const usage: Record<string, unknown> = {
		completion_tokens: num(usageResult["candidatesTokenCount"]) + num(usageResult["thoughtsTokenCount"]),
		prompt_tokens: num(usageResult["promptTokenCount"]),
	};
	if (usageResult["totalTokenCount"] !== undefined) usage["total_tokens"] = num(usageResult["totalTokenCount"]);
	const thoughtsTokenCount = num(usageResult["thoughtsTokenCount"]);
	if (thoughtsTokenCount > 0) {
		usage["completion_tokens_details"] = { reasoning_tokens: thoughtsTokenCount };
	}
	if (cachedTokenCount > 0) {
		usage["prompt_tokens_details"] = { cached_tokens: cachedTokenCount };
	}
	target["usage"] = usage;
}

function buildGeminiOpenAITerminalChunkDoc(
	p: GeminiStreamParams,
	candidateIndex: number,
	finishReason: string,
	nativeFinishReason: string,
	usageResult: unknown,
): Record<string, unknown> {
	const doc: Record<string, unknown> = {
		id: p.responseID,
		object: "chat.completion.chunk",
		created: p.unixTimestamp,
		model: p.modelVersion === "" ? "model" : p.modelVersion,
		choices: [{ index: candidateIndex, delta: {}, finish_reason: finishReason, native_finish_reason: nativeFinishReason }],
	};
	if (isObject(usageResult)) applyGeminiOpenAIUsageMetadata(doc, usageResult);
	return doc;
}

function nextFunctionCallID(fcName: string): string {
	functionCallIDCounter++;
	return `${fcName}-${Date.now()}-${functionCallIDCounter}`;
}

function handleGeminiStreamChunk(
	p: GeminiStreamParams,
	modelName: string,
	rawJSON: unknown,
): Record<string, unknown>[] {
	const out: Record<string, unknown>[] = [];
	const base: Record<string, unknown> = {
		id: p.responseID,
		object: "chat.completion.chunk",
		created: p.unixTimestamp,
		model: p.modelVersion === "" ? "model" : p.modelVersion,
		choices: [{ index: 0, delta: { role: null, content: null, reasoning_content: null, tool_calls: null }, finish_reason: null, native_finish_reason: null }],
	};

	const modelVersion = get(rawJSON, "modelVersion");
	if (typeof modelVersion === "string") {
		p.modelVersion = modelVersion;
		base["model"] = p.modelVersion;
	} else if (p.modelVersion !== "") {
		base["model"] = p.modelVersion;
	}
	const createTime = get(rawJSON, "createTime");
	if (typeof createTime === "string") {
		const t = Date.parse(createTime);
		if (!Number.isNaN(t)) p.unixTimestamp = Math.floor(t / 1000);
	}
	base["created"] = p.unixTimestamp;
	const responseID = get(rawJSON, "responseId");
	if (typeof responseID === "string") {
		p.responseID = responseID;
		base["id"] = p.responseID;
	} else if (p.responseID !== "") {
		base["id"] = p.responseID;
	}

	const usageResult = get(rawJSON, "usageMetadata");
	const usageExists = usageResult !== undefined;
	if (usageExists) {
		p.pendingUsageMetadata = undefined;
		p.lastUsageRaw = usageResult;
	} else {
		const pending = get(rawJSON, "cpaUsageMetadata");
		if (pending !== undefined) p.pendingUsageMetadata = pending;
	}

	const candidates = get(rawJSON, "candidates");
	if (!Array.isArray(candidates)) {
		if (usageExists && out.length === 0) {
			const upstreamFinishReason = p.upstreamFinishReason.get(0) ?? "";
			if (upstreamFinishReason !== "" && !p.sawFinishReason.get(0) && !p.activeToolCall.has(0) && !p.hasIncompleteToolCall.get(0)) {
				p.sawFinishReason.set(0, true);
				const [fr, nr] = resolveGeminiOpenAIFinishReason(upstreamFinishReason, p.sawToolCall.get(0) === true);
				out.push(buildGeminiOpenAITerminalChunkDoc(p, 0, fr, nr, usageResult));
			} else if (!p.sawFinishReason.get(0)) {
				const chunkDoc: Record<string, unknown> = JSON.parse(JSON.stringify(base));
				applyGeminiOpenAIUsageMetadata(chunkDoc, usageResult);
				out.push(chunkDoc);
			}
		}
		return out;
	}

	for (const candidate of candidates) {
		if (!isObject(candidate)) continue;
		const template: Record<string, unknown> = JSON.parse(JSON.stringify(base));
		const candidateIndex = typeof candidate["index"] === "number" ? candidate["index"] : 0;
		(template["choices"] as Record<string, unknown>[])[0]["index"] = candidateIndex;

		const finishReasonResult = candidate["finishReason"];
		if (typeof finishReasonResult === "string") {
			const reason = finishReasonResult.trim();
			if (reason !== "") p.upstreamFinishReason.set(candidateIndex, reason.toUpperCase());
		}

		const partsResult = candidate["content"];
		const parts = isObject(partsResult) && Array.isArray(partsResult["parts"]) ? partsResult["parts"] : [];
		let assistantRoleSet = false;
		let sawNoopFunctionCall = false;
		let toolCallsInitialized = false;
		let imagesCount = 0;
		let hasNonEmptyDelta = false;
		const choice0 = () => (template["choices"] as Record<string, unknown>[])[0];
		const deltaObj = () => (choice0()["delta"] ??= {}) as Record<string, unknown>;
		const setAssistantRole = () => {
			if (assistantRoleSet) return;
			deltaObj()["role"] = "assistant";
			assistantRoleSet = true;
		};
		const ensureToolCallsArray = () => {
			if (!toolCallsInitialized) {
				deltaObj()["tool_calls"] = [];
				toolCallsInitialized = true;
			}
		};
		const appendToolSignature = (signature: string) => {
			const index = p.lastToolCallIndex.get(candidateIndex);
			if (signature === "" || index === undefined) return;
			ensureToolCallsArray();
			(deltaObj()["tool_calls"] as unknown[]).push({
				index,
				extra_content: { google: { thought_signature: signature } },
			});
			setAssistantRole();
		};

		const textContent: string[] = [];
		const reasoningContent: string[] = [];
		let hasTextContent = false;
		let hasReasoningContent = false;

		for (const partResult of parts) {
			if (hasUnsupportedPartPayload(partResult, ["text", "functionCall", "inlineData", "inline_data", "audioTranscription", "audio_transcription"])) {
				p.lastToolCallIndex.delete(candidateIndex);
				if (p.activeToolCall.has(candidateIndex)) {
					p.hasIncompleteToolCall.set(candidateIndex, true);
					p.activeToolCall.delete(candidateIndex);
				}
				sawNoopFunctionCall = true;
				continue;
			}
			if (!isObject(partResult)) continue;
			let partTextResult = partResult["text"];
			const functionCallResult = partResult["functionCall"];
			let inlineDataResult = partResult["inlineData"];
			if (inlineDataResult === undefined) inlineDataResult = partResult["inline_data"];
			let thoughtSignatureResult = partResult["thoughtSignature"];
			if (thoughtSignatureResult === undefined) thoughtSignatureResult = partResult["thought_signature"];
			let audioTranscriptionResult = partResult["audioTranscription"];
			if (audioTranscriptionResult === undefined) audioTranscriptionResult = partResult["audio_transcription"];
			if (audioTranscriptionResult !== undefined && partTextResult === undefined && isObject(audioTranscriptionResult)) {
				partTextResult = audioTranscriptionResult["text"];
			}

			const hasThoughtSignature = thoughtSignatureResult !== undefined && String(thoughtSignatureResult) !== "";
			const hasTextPayload = partTextResult !== undefined && String(partTextResult) !== "";
			const hasContentPayload = hasTextPayload || functionCallResult !== undefined || inlineDataResult !== undefined;
			const thoughtSignature = geminiOpenAIToolThoughtSignature(thoughtSignatureResult);

			if (hasThoughtSignature && !hasContentPayload) {
				appendToolSignature(thoughtSignature);
				if (p.activeToolCall.has(candidateIndex)) sawNoopFunctionCall = true;
				continue;
			}

			if (partTextResult !== undefined) {
				const text = String(partTextResult);
				if (text !== "") p.lastToolCallIndex.delete(candidateIndex);
				if (p.activeToolCall.has(candidateIndex)) {
					if (text === "") {
						sawNoopFunctionCall = true;
						continue;
					}
					p.hasIncompleteToolCall.set(candidateIndex, true);
					p.activeToolCall.delete(candidateIndex);
				}
				setAssistantRole();
				if (partResult["thought"] === true) {
					hasReasoningContent = true;
					reasoningContent.push(text);
				} else {
					hasTextContent = true;
					textContent.push(text);
				}
			} else if (functionCallResult !== undefined && isObject(functionCallResult)) {
				const active = p.activeToolCall.get(candidateIndex);
				if (active !== undefined && active.canContinueWith(functionCallResult)) {
					p.sawToolCall.set(candidateIndex, true);
					const [delta, done] = active.assembler.pushFunctionCall(functionCallResult);
					if (active.assembler.err_() !== null) {
						p.hasIncompleteToolCall.set(candidateIndex, true);
						p.activeToolCall.delete(candidateIndex);
						sawNoopFunctionCall = true;
						continue;
					}
					if (done) p.activeToolCall.delete(candidateIndex);
					if (delta !== "" || thoughtSignature !== "") {
						ensureToolCallsArray();
						const fcDoc: Record<string, unknown> = { index: active.index };
						if (delta !== "") fcDoc["function"] = { arguments: delta };
						if (thoughtSignature !== "") {
							fcDoc["extra_content"] = { google: { thought_signature: thoughtSignature } };
						}
						(deltaObj()["tool_calls"] as unknown[]).push(fcDoc);
						setAssistantRole();
					} else {
						sawNoopFunctionCall = true;
					}
				} else if (isVertexStreamingFunctionCall(functionCallResult)) {
					if (p.activeToolCall.has(candidateIndex)) {
						p.hasIncompleteToolCall.set(candidateIndex, true);
						p.activeToolCall.delete(candidateIndex);
					}
					const rawName = typeof functionCallResult["name"] === "string" ? functionCallResult["name"].trim() : "";
					if (rawName === "") {
						p.hasIncompleteToolCall.set(candidateIndex, true);
						sawNoopFunctionCall = true;
						continue;
					}
					const fcName = restoreSanitizedToolName(p.sanitizedNameMap, rawName);
					const upstreamID = typeof functionCallResult["id"] === "string" ? functionCallResult["id"].trim() : "";
					let fcID = upstreamID;
					if (fcID === "") fcID = nextFunctionCallID(fcName);
					const functionCallIndex = p.functionIndex.get(candidateIndex) ?? 0;
					const activeCall = new VertexStreamingToolCall(rawName, fcName, upstreamID, fcID, functionCallIndex);
					const [delta, done] = activeCall.assembler.pushFunctionCall(functionCallResult);
					if (activeCall.assembler.err_() !== null) {
						p.hasIncompleteToolCall.set(candidateIndex, true);
						sawNoopFunctionCall = true;
						continue;
					}
					p.sawToolCall.set(candidateIndex, true);
					p.functionIndex.set(candidateIndex, functionCallIndex + 1);
					p.lastToolCallIndex.set(candidateIndex, functionCallIndex);
					if (!done) p.activeToolCall.set(candidateIndex, activeCall);

					ensureToolCallsArray();
					const fcDoc: Record<string, unknown> = {
						id: fcID,
						index: functionCallIndex,
						type: "function",
						function: { name: fcName, arguments: delta },
					};
					if (thoughtSignature !== "") {
						fcDoc["extra_content"] = { google: { thought_signature: thoughtSignature } };
					}
					(deltaObj()["tool_calls"] as unknown[]).push(fcDoc);
					setAssistantRole();
				} else {
					if (p.activeToolCall.has(candidateIndex)) {
						p.hasIncompleteToolCall.set(candidateIndex, true);
						p.activeToolCall.delete(candidateIndex);
					}
					const rawName = typeof functionCallResult["name"] === "string" ? functionCallResult["name"].trim() : "";
					const argsObj = functionCallResult["args"];
					if (rawName === "" && !isObject(argsObj)) {
						appendToolSignature(thoughtSignature);
						sawNoopFunctionCall = true;
						continue;
					}
					p.sawToolCall.set(candidateIndex, true);
					const functionCallIndex = p.functionIndex.get(candidateIndex) ?? 0;
					p.functionIndex.set(candidateIndex, functionCallIndex + 1);
					p.lastToolCallIndex.set(candidateIndex, functionCallIndex);

					ensureToolCallsArray();
					const fcName = restoreSanitizedToolName(p.sanitizedNameMap, rawName);
					let fcID = typeof functionCallResult["id"] === "string" ? functionCallResult["id"].trim() : "";
					if (fcID === "") fcID = nextFunctionCallID(fcName);
					const fcDoc: Record<string, unknown> = {
						id: fcID,
						index: functionCallIndex,
						type: "function",
						function: { name: fcName, arguments: "{}" },
					};
					if (isObject(argsObj)) fcDoc["function"] = { name: fcName, arguments: JSON.stringify(argsObj) };
					if (thoughtSignature !== "") {
						fcDoc["extra_content"] = { google: { thought_signature: thoughtSignature } };
					}
					(deltaObj()["tool_calls"] as unknown[]).push(fcDoc);
					setAssistantRole();
				}
			} else if (inlineDataResult !== undefined && isObject(inlineDataResult)) {
				p.lastToolCallIndex.delete(candidateIndex);
				if (p.activeToolCall.has(candidateIndex)) {
					p.hasIncompleteToolCall.set(candidateIndex, true);
					p.activeToolCall.delete(candidateIndex);
				}
				if (partResult["thought"] === true) {
					sawNoopFunctionCall = true;
					continue;
				}
				const data = String(inlineDataResult["data"] ?? "");
				if (data === "") {
					sawNoopFunctionCall = true;
					continue;
				}
				let mimeType = String(inlineDataResult["mimeType"] ?? "");
				if (mimeType === "") mimeType = String(inlineDataResult["mime_type"] ?? "");
				if (mimeType === "") mimeType = "image/png";
				const imageURL = `data:${mimeType};base64,${data}`;
				if (imagesCount === 0) deltaObj()["images"] = [];
				const imageIndex = imagesCount++;
				(deltaObj()["images"] as unknown[]).push({ type: "image_url", index: imageIndex, image_url: { url: imageURL } });
				setAssistantRole();
			}
		}
		if (hasTextContent) deltaObj()["content"] = textContent.join("");
		if (hasReasoningContent) deltaObj()["reasoning_content"] = reasoningContent.join("");
		hasNonEmptyDelta = textContent.join("") !== "" || reasoningContent.join("") !== "" || toolCallsInitialized || imagesCount > 0;

		const upstreamFinishReason = p.upstreamFinishReason.get(candidateIndex) ?? "";
		const sawToolCall = p.sawToolCall.get(candidateIndex) === true;
		const isFinalChunk = !p.sawFinishReason.get(candidateIndex) && upstreamFinishReason !== "" && usageExists && !p.activeToolCall.has(candidateIndex) && !p.hasIncompleteToolCall.get(candidateIndex);

		if (isFinalChunk) {
			p.sawFinishReason.set(candidateIndex, true);
			const [fr, nr] = resolveGeminiOpenAIFinishReason(upstreamFinishReason, sawToolCall);
			const terminalDoc = buildGeminiOpenAITerminalChunkDoc(p, candidateIndex, fr, nr, usageResult);
			if (hasNonEmptyDelta) out.push(template);
			out.push(terminalDoc);
			continue;
		}
		if (p.sawFinishReason.get(candidateIndex) && !hasNonEmptyDelta) continue;
		if (sawNoopFunctionCall && !assistantRoleSet && !usageExists) continue;
		if (usageExists) applyGeminiOpenAIUsageMetadata(template, usageResult);
		out.push(template);
	}
	return out;
}

// ConvertGeminiResponseToOpenAINonStream
function convertGeminiResponseToOpenAINonStream(
	modelName: string,
	originalRequest: unknown,
	rawJSON: unknown,
): unknown {
	const sanitizedNameMap = geminiOpenAISanitizedToolNameMap(originalRequest);
	let unixTimestamp = 0;
	const template: Record<string, unknown> = {
		id: "",
		object: "chat.completion",
		created: 123456,
		model: "model",
		choices: [],
	};
	const modelVersion = get(rawJSON, "modelVersion");
	if (typeof modelVersion === "string") template["model"] = modelVersion;
	const createTime = get(rawJSON, "createTime");
	if (typeof createTime === "string") {
		const t = Date.parse(createTime);
		if (!Number.isNaN(t)) unixTimestamp = Math.floor(t / 1000);
	}
	template["created"] = unixTimestamp;
	const responseID = get(rawJSON, "responseId");
	if (typeof responseID === "string") template["id"] = responseID;

	const usageResult = get(rawJSON, "usageMetadata");
	if (isObject(usageResult)) {
		const num = (v: unknown) => (typeof v === "number" ? v : 0);
		const usage: Record<string, unknown> = {
			completion_tokens: num(usageResult["candidatesTokenCount"]) + num(usageResult["thoughtsTokenCount"]),
			prompt_tokens: num(usageResult["promptTokenCount"]),
		};
		if (usageResult["totalTokenCount"] !== undefined) usage["total_tokens"] = num(usageResult["totalTokenCount"]);
		const thoughts = num(usageResult["thoughtsTokenCount"]);
		if (thoughts > 0) usage["completion_tokens_details"] = { reasoning_tokens: thoughts };
		const cached = num(usageResult["cachedContentTokenCount"]);
		if (cached > 0) usage["prompt_tokens_details"] = { cached_tokens: cached };
		template["usage"] = usage;
	}

	const candidates = get(rawJSON, "candidates");
	const choicesList: unknown[] = [];
	if (Array.isArray(candidates)) {
		for (const candidate of candidates) {
			if (!isObject(candidate)) continue;
			const choiceDoc: Record<string, unknown> = {
				index: typeof candidate["index"] === "number" ? candidate["index"] : 0,
				message: { role: "assistant", content: null, reasoning_content: null, tool_calls: null },
				finish_reason: null,
				native_finish_reason: null,
			};
			const finishReasonResult = candidate["finishReason"];
			if (typeof finishReasonResult === "string") {
				const rawReason = finishReasonResult.trim();
				if (rawReason !== "") {
					let finishReason = rawReason.toLowerCase();
					if (rawReason.toUpperCase() === "MAX_TOKENS") finishReason = "length";
					else if (isGeminiContentFilterFinishReason(rawReason)) finishReason = "content_filter";
					choiceDoc["finish_reason"] = finishReason;
					choiceDoc["native_finish_reason"] = rawReason.toLowerCase();
				}
			}
			const partsResult = candidate["content"];
			const parts = isObject(partsResult) && Array.isArray(partsResult["parts"]) ? partsResult["parts"] : [];
			let hasFunctionCall = false;
			const toolCallDocs: Record<string, unknown>[] = [];
			let lastToolCall: Record<string, unknown> | null = null;
			const images: unknown[] = [];
			const textContent: string[] = [];
			const reasoningContent: string[] = [];
			let hasTextContent = false;
			let hasReasoningContent = false;

			for (const partResult of parts) {
				if (hasUnsupportedPartPayload(partResult, ["text", "functionCall", "inlineData", "inline_data", "audioTranscription", "audio_transcription"])) {
					lastToolCall = null;
					continue;
				}
				if (!isObject(partResult)) continue;
				let partTextResult = partResult["text"];
				const functionCallResult = partResult["functionCall"];
				let inlineDataResult = partResult["inlineData"];
				if (inlineDataResult === undefined) inlineDataResult = partResult["inline_data"];
				let thoughtSignatureResult = partResult["thoughtSignature"];
				if (thoughtSignatureResult === undefined) thoughtSignatureResult = partResult["thought_signature"];
				let audioTranscriptionResult = partResult["audioTranscription"];
				if (audioTranscriptionResult === undefined) audioTranscriptionResult = partResult["audio_transcription"];
				if (audioTranscriptionResult !== undefined && partTextResult === undefined && isObject(audioTranscriptionResult)) {
					partTextResult = audioTranscriptionResult["text"];
				}

				const hasThoughtSignature = thoughtSignatureResult !== undefined && String(thoughtSignatureResult) !== "";
				const hasTextPayload = partTextResult !== undefined && String(partTextResult) !== "";
				const hasContentPayload = hasTextPayload || functionCallResult !== undefined || inlineDataResult !== undefined;

				if (hasThoughtSignature && !hasContentPayload) {
					const signature = geminiOpenAIToolThoughtSignature(thoughtSignatureResult);
					if (signature !== "" && lastToolCall !== null) {
						(lastToolCall["extra_content"] as Record<string, unknown>)["google"] = {
							...((lastToolCall["extra_content"] as Record<string, unknown>)["google"] as Record<string, unknown> | undefined),
							thought_signature: signature,
						};
					}
					continue;
				}

				if (partTextResult !== undefined) {
					if (String(partTextResult) !== "") lastToolCall = null;
					if (partResult["thought"] === true) {
						hasReasoningContent = true;
						reasoningContent.push(String(partTextResult));
					} else {
						hasTextContent = true;
						textContent.push(String(partTextResult));
					}
				} else if (functionCallResult !== undefined && isObject(functionCallResult)) {
					hasFunctionCall = true;
					const fcName = restoreSanitizedToolName(sanitizedNameMap, String(functionCallResult["name"] ?? ""));
					let fcID = typeof functionCallResult["id"] === "string" ? functionCallResult["id"].trim() : "";
					if (fcID === "") fcID = nextFunctionCallID(fcName);
					const fcItem: Record<string, unknown> = {
						id: fcID,
						type: "function",
						function: { name: fcName, arguments: "{}" },
					};
					const fcArgs = functionCallResult["args"];
					if (isObject(fcArgs)) {
						(fcItem["function"] as Record<string, unknown>)["arguments"] = JSON.stringify(fcArgs);
					}
					const signature = geminiOpenAIToolThoughtSignature(thoughtSignatureResult);
					if (signature !== "") {
						fcItem["extra_content"] = { google: { thought_signature: signature } };
					}
					toolCallDocs.push(fcItem);
					lastToolCall = fcItem;
				} else if (inlineDataResult !== undefined && isObject(inlineDataResult)) {
					lastToolCall = null;
					if (partResult["thought"] === true) continue;
					const data = String(inlineDataResult["data"] ?? "");
					if (data !== "") {
						let mimeType = String(inlineDataResult["mimeType"] ?? "");
						if (mimeType === "") mimeType = String(inlineDataResult["mime_type"] ?? "");
						if (mimeType === "") mimeType = "image/png";
						const imageURL = `data:${mimeType};base64,${data}`;
						images.push({ type: "image_url", index: images.length, image_url: { url: imageURL } });
					}
				}
			}

			const message = (choiceDoc["message"] ??= {}) as Record<string, unknown>;
			if (hasTextContent) message["content"] = textContent.join("");
			if (hasReasoningContent) message["reasoning_content"] = reasoningContent.join("");
			if (toolCallDocs.length > 0) message["tool_calls"] = toolCallDocs;
			if (images.length > 0) message["images"] = images;
			if (hasFunctionCall) {
				choiceDoc["finish_reason"] = "tool_calls";
				choiceDoc["native_finish_reason"] = "tool_calls";
			}
			choicesList.push(choiceDoc);
		}
	}
	if (choicesList.length > 0) template["choices"] = choicesList;
	return template;
}

// ---------- stream translator ----------

class GeminiStreamTranslator implements StreamTranslator {
	private p: GeminiStreamParams;
	private modelName: string;
	private sawDone = false;
	private terminated = false;
	private sawFinishCandidate = false;

	constructor(ctx: TranslateContext, originalRequest: unknown) {
		this.modelName = ctx.model;
		this.p = newGeminiStreamParams(originalRequest);
	}

	push(event: SseEvent): SseEvent[] {
		let data = event.data.trim();
		if (data.startsWith("data:")) data = data.slice(5).trim();
		if (data === "") return [];
		const out: SseEvent[] = [];
		if (data === "[DONE]") {
			this.sawDone = true;
			// flush pending finish reasons like upstream
			const indices: number[] = [];
			for (const [idx, reason] of this.p.upstreamFinishReason) {
				if (reason !== "" && !this.p.sawFinishReason.get(idx) && !this.p.activeToolCall.has(idx) && !this.p.hasIncompleteToolCall.get(idx)) {
					indices.push(idx);
				}
			}
			indices.sort((a, b) => a - b);
			for (const idx of indices) {
				this.p.sawFinishReason.set(idx, true);
				const [fr, nr] = resolveGeminiOpenAIFinishReason(this.p.upstreamFinishReason.get(idx) ?? "", this.p.sawToolCall.get(idx) === true);
				const pendingUsage = this.p.pendingUsageMetadata;
				const terminalDoc = buildGeminiOpenAITerminalChunkDoc(this.p, idx, fr, nr, pendingUsage);
				out.push({ event: null, data: JSON.stringify(terminalDoc) });
				this.terminated = true;
				this.sawFinishCandidate = true;
			}
			return out;
		}
		let rawJSON: unknown;
		try {
			rawJSON = JSON.parse(data);
		} catch {
			return [];
		}
		const chunks = handleGeminiStreamChunk(this.p, this.modelName, rawJSON);
		for (const chunk of chunks) {
			const choices = get(chunk, "choices");
			if (Array.isArray(choices)) {
				for (const c of choices) {
					const fr = get(c, "finish_reason");
					if (fr !== null && fr !== undefined) {
						this.sawFinishCandidate = true;
						this.terminated = true;
					}
				}
			}
			out.push({ event: null, data: JSON.stringify(chunk) });
		}
		return out;
	}

	finish(): StreamEnd {
		const events: SseEvent[] = this.sawDone || this.terminated ? [{ event: null, data: "[DONE]" }] : [];
		const usage: RawUsage | null = this.p.lastUsageRaw !== undefined && this.p.lastUsageRaw !== null
			? { protocol: "gemini", usage: this.p.lastUsageRaw }
			: null;
		return { events, terminated: this.terminated, usage };
	}
}

let pendingGeminiRequest: unknown = null;

export const geminiTranslator: Translator = {
	from: "openai-chat",
	to: "gemini",
	request(body, _ctx) {
		pendingGeminiRequest = body;
		return convertOpenAIRequestToGemini(_ctx.model, body);
	},
	response(body, ctx) {
		const original = pendingGeminiRequest;
		pendingGeminiRequest = null;
		const parsed = typeof body === "string" ? parseJson(body) : body;
		const translated = convertGeminiResponseToOpenAINonStream(ctx.model, original, parsed);
		const usageRaw = get(parsed, "usageMetadata");
		const usage: RawUsage | null = usageRaw !== undefined ? { protocol: "gemini", usage: usageRaw } : null;
		return { body: translated, usage };
	},
	stream(ctx) {
		const original = pendingGeminiRequest;
		pendingGeminiRequest = null;
		return new GeminiStreamTranslator(ctx, original);
	},
};

export { geminiPartIsSendable, hasUnsupportedPartPayload };
