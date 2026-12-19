// Ported from CLIProxyAPI internal/translator/openai/openai/responses @ 47f18e4
import { arr, bool, callId, inputItems, num, qualifyToolName, rec, reasoningText, statelessRequest, str, textOfParts, toolDescription, toolName, toolParameters, type Rec } from "./util.ts";
import { openAIInputAudioFormatFromMime, parseAudioDataUrl } from "../openai-chat/util.ts";
import type { TranslateContext } from "../types.ts";

function messageContentToChat(content: unknown): unknown {
	if (typeof content === "string") return content;
	const parts = arr(content)
		.map((part): Rec | null => {
			const p = rec(part);
			switch (str(p.type)) {
				case "input_text":
				case "output_text":
				case "text":
					return { type: "text", text: str(p.text) };
				case "refusal":
					return { type: "text", text: str(p.refusal) };
				case "input_image": {
					const imageURL = str(p.image_url) || str(rec(p.image_url).url);
					if (imageURL === "") return null;
					const image: Rec = { url: imageURL };
					const detail = str(p.detail);
					if (detail !== "") image.detail = detail;
					return { type: "image_url", image_url: image };
				}
				case "input_file": {
					const fileID = str(p.file_id);
					const fileData = str(p.file_data);
					if (fileID === "" && fileData === "") return null;
					const file: Rec = {};
					if (fileID !== "") file.file_id = fileID;
					if (fileData !== "") file.file_data = fileData;
					const filename = str(p.filename);
					if (filename !== "") file.filename = filename;
					return { type: "file", file };
				}
				case "input_audio": {
					const audio = rec(p.input_audio);
					const audioUrl = str(p.audio_url) || str(audio.audio_url);
					const parsed = audioUrl !== "" ? parseAudioDataUrl(audioUrl) : null;
					const data = parsed?.data || str(audio.data) || str(p.data);
					if (data === "") return null;
					const format = str(audio.format) || str(p.format) || (parsed?.mime ? openAIInputAudioFormatFromMime(parsed.mime) : "");
					const inputAudio: Rec = { data };
					if (format !== "") inputAudio.format = format;
					return { type: "input_audio", input_audio: inputAudio };
				}
				default:
					return null;
			}
		})
		.filter((part): part is Rec => part !== null && JSON.stringify(part) !== "{}");
	if (parts.length === 1 && parts[0].type === "text") return str(parts[0].text);
	return parts;
}

function toolOutputText(output: unknown): string {
	if (typeof output === "string") return output;
	if (Array.isArray(output)) {
		const text = output
			.map((part) => {
				const p = rec(part);
				return str(p.text) || str(p.output_text);
			})
			.filter((part) => part !== "")
			.join("\n");
		if (text !== "") return text;
	}
	return output === undefined || output === null ? "" : JSON.stringify(output);
}

function collectTools(body: Rec): Rec[] {
	const tools: Rec[] = [];
	const addTool = (tool: unknown, namespace = "") => {
		const t = rec(tool);
		const type = str(t.type);
		if (type === "namespace") {
			for (const child of arr(t.tools ?? t.children)) addTool(child, str(t.name));
			return;
		}
		if (type !== "" && type !== "function" && type !== "custom") return;
		const name = toolName(t);
		if (name === "") return;
		const qualified = namespace === "" ? name : qualifyToolName(namespace, name);
		const custom = type === "custom";
		const fn: Rec = {
			name: qualified,
			description: toolDescription(t),
			parameters: custom
				? { type: "object", properties: { input: { type: "string" } }, required: ["input"] }
				: (toolParameters(t) ?? { type: "object", properties: {} }),
		};
		const strict = t.strict ?? rec(t.function).strict;
		if (strict !== undefined) fn.strict = strict;
		tools.push({ type: "function", function: fn });
	};
	for (const tool of arr(body.tools)) addTool(tool);
	for (const item of arr(body.input)) {
		const entry = rec(item);
		if (str(entry.type) === "additional_tools") {
			for (const tool of arr(entry.tools)) addTool(tool);
		}
	}
	return tools;
}

function toolChoice(body: Rec): unknown {
	const choice = body.tool_choice;
	if (typeof choice === "string") {
		return choice === "auto" || choice === "none" || choice === "required" ? choice : undefined;
	}
	const c = rec(choice);
	const type = str(c.type);
	if (type === "function" || type === "custom") {
		const name = str(rec(c.function).name) || str(rec(c.custom).name) || str(c.name);
		if (name === "") return undefined;
		const namespace = str(c.namespace) || str(rec(c.function).namespace) || str(rec(c.custom).namespace);
		return { type: "function", function: { name: namespace === "" ? name : qualifyToolName(namespace, name) } };
	}
	if (type === "auto" || type === "none" || type === "required") return type;
	return undefined;
}

export function requestToChat(body: unknown, ctx: TranslateContext): Rec {
	const b = statelessRequest(body);
	const messages: Rec[] = [];
	const instructions = str(b.instructions);
	if (instructions !== "") messages.push({ role: "system", content: instructions });

	let pendingAssistant: Rec | null = null;
	let pendingReasoning = "";
	const pendingToolCalls: Rec[] = [];
	const flushAssistant = () => {
		if (pendingAssistant) {
			messages.push(pendingAssistant);
			pendingAssistant = null;
		}
	};
	const flushToolCalls = () => {
		if (pendingToolCalls.length === 0) return;
		const assistant: Rec = { role: "assistant", content: null, tool_calls: [...pendingToolCalls] };
		const reasoning = pendingReasoning;
		pendingReasoning = "";
		if (reasoning !== "") assistant.reasoning_content = reasoning;
		messages.push(assistant);
		pendingToolCalls.length = 0;
	};
	const flushReasoning = () => {
		if (pendingReasoning === "") return;
		messages.push({ role: "assistant", content: "", reasoning_content: pendingReasoning });
		pendingReasoning = "";
	};

	for (const itemRaw of inputItems(b)) {
		const item = rec(itemRaw);
		const type = str(item.type) || (str(item.role) !== "" ? "message" : "");
		if (type === "message") {
			flushToolCalls();
			const role = str(item.role);
			if (role !== "assistant") flushReasoning();
			if (role === "assistant") {
				const existing: Rec = pendingAssistant ?? { role: "assistant", content: messageContentToChat(item.content) };
				const reasoning = [pendingReasoning, str(item.reasoning_content), reasoningText(item)]
					.filter((part) => part !== "")
					.join("\n\n");
				pendingReasoning = "";
				if (reasoning !== "") existing.reasoning_content = reasoning;
				pendingAssistant = existing;
				continue;
			}
			flushAssistant();
			const chatRole = role === "system" || role === "developer" ? "system" : role === "assistant" ? "assistant" : "user";
			messages.push({ role: chatRole, content: messageContentToChat(item.content) });
			continue;
		}
		if (type === "reasoning") {
			const text = reasoningText(item);
			if (text !== "") pendingReasoning = pendingReasoning === "" ? text : `${pendingReasoning}\n\n${text}`;
			continue;
		}
		if (type === "function_call" || type === "custom_tool_call") {
			const name = str(item.name);
			const id = callId(item);
			if (name === "" || id === "") continue;
			const namespace = str(item.namespace);
			const argumentsValue =
				type === "custom_tool_call"
					? JSON.stringify({ input: str(item.input) })
					: str(item.arguments) || "{}";
			pendingToolCalls.push({
				id,
				type: "function",
				function: { name: namespace === "" ? name : qualifyToolName(namespace, name), arguments: argumentsValue },
			});
			const reasoning = str(item.reasoning_content);
			if (reasoning !== "") pendingReasoning = pendingReasoning === "" ? reasoning : `${pendingReasoning}\n\n${reasoning}`;
			continue;
		}
		if (type === "function_call_output" || type === "custom_tool_call_output") {
			flushToolCalls();
			flushAssistant();
			messages.push({ role: "tool", tool_call_id: callId(item), content: toolOutputText(item.output) });
			continue;
		}
	}
	flushToolCalls();
	flushAssistant();
	flushReasoning();

	const out: Rec = { model: ctx.model, messages, stream: ctx.stream };
	const maxTokens = num(b.max_output_tokens) ?? num(b.max_tokens);
	if (maxTokens !== null) out.max_tokens = maxTokens;
	if (typeof b.temperature === "number") out.temperature = b.temperature;
	if (typeof b.top_p === "number") out.top_p = b.top_p;
	const format = rec(b.text).format ?? b.response_format;
	if (format !== undefined) out.response_format = format;
	const tools = collectTools(b);
	if (tools.length > 0) {
		out.tools = tools;
		if (b.parallel_tool_calls !== undefined) out.parallel_tool_calls = bool(b.parallel_tool_calls);
		const choice = toolChoice(b);
		if (choice !== undefined) out.tool_choice = choice;
	}
	const effort = str(rec(b.reasoning).effort);
	if (effort !== "") out.reasoning_effort = effort;
	if (b.service_tier !== undefined) out.service_tier = b.service_tier;
	if (b.metadata !== undefined) out.metadata = b.metadata;
	return out;
}
