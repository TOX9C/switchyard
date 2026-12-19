// Ported from CLIProxyAPI internal/translator/gemini/openai/responses @ 47f18e4
import { arr, bool, callId, inputItems, num, outputText, qualifyToolName, rec, reasoningText, statelessRequest, str, textOfParts, type Rec } from "./util.ts";
import { buildGeminiFunctionDeclarations, mapGeminiToolName, type GeminiToolMaps } from "./gemini-tools.ts";
import { openAIInputAudioMimeType, parseAudioDataUrl } from "../openai-chat/util.ts";
import type { TranslateContext } from "../types.ts";

function imagePart(part: Rec): Rec | null {
	const url = str(part.image_url) || str(rec(part.image_url).url) || str(part.url);
	if (url.startsWith("data:")) {
		const match = /^data:([^;,]+)?(;base64)?,(.*)$/s.exec(url);
		if (match && match[3] !== "") return { inlineData: { mimeType: match[1] || "image/png", data: match[3] } };
	}
	const data = str(part.file_data);
	if (data.startsWith("data:")) {
		const match = /^data:([^;,]+)?(;base64)?,(.*)$/s.exec(data);
		if (match && match[3] !== "") return { inlineData: { mimeType: match[1] || str(part.mime_type) || "application/octet-stream", data: match[3] } };
	}
	return null;
}

function audioPart(part: Rec): Rec | null {
	const nested = rec(part.input_audio);
	const format = str(nested.format) || str(part.format);
	const audioUrl = str(part.audio_url) || str(nested.audio_url);
	if (audioUrl !== "") {
		const parsed = parseAudioDataUrl(audioUrl);
		if (parsed !== null && parsed.data !== "") {
			return { inlineData: { mimeType: openAIInputAudioMimeType(parsed.mime || format), data: parsed.data } };
		}
		return null;
	}
	const data = str(nested.data) || str(part.data);
	if (data === "") return null;
	const parsed = parseAudioDataUrl(data);
	if (parsed !== null && parsed.data !== "") {
		return { inlineData: { mimeType: openAIInputAudioMimeType(parsed.mime || format), data: parsed.data } };
	}
	return { inlineData: { mimeType: openAIInputAudioMimeType(format), data } };
}

function filePart(part: Rec): Rec | null {
	const data = str(part.file_data);
	if (data !== "") {
		const match = /^data:([^;,]+)?(;base64)?,(.*)$/s.exec(data);
		if (match && match[3] !== "") return { inlineData: { mimeType: match[1] || str(part.mime_type) || "application/octet-stream", data: match[3] } };
	}
	const url = str(part.url) || str(part.file_url);
	if (url !== "") return { fileData: { mimeType: str(part.mime_type) || "application/octet-stream", fileUri: url } };
	return null;
}

function toolArgs(item: Rec, custom: boolean): Rec {
	if (custom) return { input: str(item.input) };
	const args = str(item.arguments);
	if (args === "") return {};
	try {
		const parsed: unknown = JSON.parse(args);
		return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) ? (parsed as Rec) : {};
	} catch {
		return {};
	}
}

function functionResponseName(item: Rec, maps: GeminiToolMaps, namesByCallID: Map<string, string>): string {
	const id = callId(item);
	const direct = str(item.name);
	const namespace = str(item.namespace);
	if (id !== "") {
		const mapped = namesByCallID.get(id);
		if (mapped) return mapped;
	}
	if (direct !== "") return mapGeminiToolName(maps, direct, namespace);
	return mapGeminiToolName(maps, id, namespace);
}

function contentParts(item: Rec, role: string, maps: GeminiToolMaps, namesByCallID: Map<string, string>): Rec[] {
	const type = str(item.type) || (str(item.role) !== "" ? "message" : "");
	if (type === "message") {
		const parts: Rec[] = [];
		if (typeof item.content === "string") {
			if (item.content !== "") parts.push({ text: item.content });
			return parts;
		}
		for (const partRaw of arr(item.content)) {
			const part = rec(partRaw);
			const partType = str(part.type);
			if (partType === "input_text" || partType === "output_text" || partType === "text" || partType === "refusal") {
				const text = str(part.text) || str(part.output_text) || str(part.refusal);
				if (text !== "") parts.push({ text });
			} else if (partType === "input_image") {
				const media = imagePart(part);
				if (media) parts.push(media);
			} else if (partType === "input_file") {
				const media = filePart(part);
				if (media) parts.push(media);
			} else if (partType === "input_audio") {
				const media = audioPart(part);
				if (media) parts.push(media);
			}
		}
		return parts;
	}
	if (type === "reasoning") {
		const text = reasoningText(item);
		return text === "" ? [] : [{ text, thought: true, thoughtSignature: str(item.encrypted_content) || "skip_thought_signature_validator" }];
	}
	if (type === "function_call" || type === "custom_tool_call") {
		const name = str(item.name);
		const id = callId(item);
		if (name === "") return [];
		const namespace = str(item.namespace);
		const mapped = mapGeminiToolName(maps, name, namespace);
		if (id !== "") namesByCallID.set(id, mapped);
		return [{ functionCall: { name: mapped, args: toolArgs(item, type === "custom_tool_call"), ...(id !== "" ? { id } : {}) } }];
	}
	if (type === "function_call_output" || type === "custom_tool_call_output") {
		const name = functionResponseName(item, maps, namesByCallID);
		const id = callId(item);
		return [{ functionResponse: { name, response: { result: outputText(item.output) }, ...(id !== "" ? { id } : {}) } }];
	}
	return [];
}

function toolChoiceConfig(body: Rec, maps: GeminiToolMaps): Rec | undefined {
	const choice = body.tool_choice;
	if (choice === undefined) return undefined;
	if (typeof choice === "string") {
		if (choice === "auto") return { mode: "AUTO" };
		if (choice === "none") return { mode: "NONE" };
		if (choice === "required") return { mode: "ANY" };
		return undefined;
	}
	const c = rec(choice);
	const type = str(c.type);
	if (type === "none") return { mode: "NONE" };
	if (type === "required" || type === "any") return { mode: "ANY" };
	if (type === "auto") return { mode: "AUTO" };
	if (type === "function" || type === "custom") {
		const name = str(rec(c.function).name) || str(rec(c.custom).name) || str(c.name);
		const namespace = str(c.namespace) || str(rec(c.function).namespace) || str(rec(c.custom).namespace);
		if (name === "") return undefined;
		return { mode: "ANY", allowedFunctionNames: [mapGeminiToolName(maps, name, namespace)] };
	}
	return undefined;
}

export function requestToGemini(body: unknown, ctx: TranslateContext): Rec {
	const b = statelessRequest(body);
	const { declarations, maps } = buildGeminiFunctionDeclarations(b);
	const choice = toolChoiceConfig(b, maps);
	if (b.parallel_tool_calls === false && declarations.length > 0 && choice?.mode !== "NONE") {
		throw new Error("Gemini does not support parallel_tool_calls=false with enabled tools");
	}
	const contents: Rec[] = [];
	const systemParts: Rec[] = [];
	const instructions = str(b.instructions);
	if (instructions !== "") systemParts.push({ text: instructions });
	const namesByCallID = new Map<string, string>();
	for (const itemRaw of inputItems(b)) {
		const item = rec(itemRaw);
		const type = str(item.type) || (str(item.role) !== "" ? "message" : "");
		const role = str(item.role);
		if (type === "message" && (role === "system" || role === "developer")) {
			const text = textOfParts(item.content) || (typeof item.content === "string" ? str(item.content) : "");
			if (text !== "") systemParts.push({ text });
			continue;
		}
		const geminiRole =
			role === "assistant" || type === "reasoning" || type === "function_call" || type === "custom_tool_call"
				? "model"
				: "user";
		const parts = contentParts(item, geminiRole, maps, namesByCallID);
		if (parts.length === 0) continue;
		const last = contents[contents.length - 1];
		if (last && str(last.role) === geminiRole) {
			arr(last.parts).push(...parts);
			last.parts = arr(last.parts);
		} else {
			contents.push({ role: geminiRole, parts });
		}
	}
	const out: Rec = { contents };
	if (systemParts.length > 0) out.systemInstruction = { parts: systemParts };
	if (declarations.length > 0) out.tools = [{ functionDeclarations: declarations }];
	if (choice && declarations.length > 0) out.toolConfig = { functionCallingConfig: choice };
	const generationConfig: Rec = {};
	const maxTokens = num(b.max_output_tokens) ?? num(b.max_tokens);
	if (maxTokens !== null) generationConfig.maxOutputTokens = maxTokens;
	if (typeof b.temperature === "number") generationConfig.temperature = b.temperature;
	if (typeof b.top_p === "number") generationConfig.topP = b.top_p;
	if (Array.isArray(b.stop_sequences)) {
		const stops = arr(b.stop_sequences).filter((s): s is string => typeof s === "string" && s !== "");
		if (stops.length > 0) generationConfig.stopSequences = stops;
	}
	const format = rec(rec(b.text).format ?? b.response_format);
	const formatType = str(format.type);
	if (formatType === "json_schema") {
		generationConfig.responseMimeType = "application/json";
		if (format.schema !== undefined) generationConfig.responseJsonSchema = format.schema;
	} else if (formatType === "json_object") {
		generationConfig.responseMimeType = "application/json";
	}
	const effort = str(rec(b.reasoning).effort).toLowerCase();
	if (effort !== "") {
		generationConfig.thinkingConfig = effort === "auto" ? { thinkingBudget: -1 } : { thinkingLevel: effort };
	}
	if (Object.keys(generationConfig).length > 0) out.generationConfig = generationConfig;
	return out;
}
