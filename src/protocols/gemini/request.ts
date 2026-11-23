import type { ChatRequest } from "../index.ts";
import { argsString, arr, num, parseArgs, rec, str, type Rec } from "../util.ts";

const DEFAULT_SAFETY_SETTINGS: Rec[] = [
	{ category: "HARM_CATEGORY_HARASSMENT", threshold: "OFF" },
	{ category: "HARM_CATEGORY_HATE_SPEECH", threshold: "OFF" },
	{ category: "HARM_CATEGORY_SEXUALLY_EXPLICIT", threshold: "OFF" },
	{ category: "HARM_CATEGORY_DANGEROUS_CONTENT", threshold: "OFF" },
	{ category: "HARM_CATEGORY_CIVIC_INTEGRITY", threshold: "BLOCK_NONE" },
];

function dataUrl(url: string): Rec | null {
	const m = /^data:([^;,]+);base64,(.*)$/s.exec(url);
	if (!m) return null;
	return { inlineData: { mime_type: m[1], data: m[2] } };
}

function audioMime(format: string): string {
	switch (format) {
		case "":
		case "wav":
			return "audio/wav";
		case "mp3":
			return "audio/mpeg";
		case "ogg":
			return "audio/ogg";
		case "flac":
			return "audio/flac";
		case "aac":
			return "audio/aac";
		case "webm":
			return "audio/webm";
		case "pcm16":
			return "audio/pcm";
		default:
			return `audio/${format}`;
	}
}

function contentParts(content: unknown): Rec[] {
	if (typeof content === "string") {
		return content === "" ? [] : [{ text: content }];
	}
	const parts: Rec[] = [];
	for (const partRaw of arr(content)) {
		const p = rec(partRaw);
		const type = str(p.type);
		if (type === "text" && str(p.text) !== "") {
			parts.push({ text: str(p.text) });
		} else if (type === "image_url") {
			const inline = dataUrl(str(rec(p.image_url).url));
			if (inline) parts.push(inline);
		} else if (type === "input_audio") {
			const audio = rec(p.input_audio);
			const data = str(audio.data);
			if (data !== "") {
				parts.push({
					inlineData: { mime_type: audioMime(str(audio.format)), data },
				});
			}
		} else if (type === "file") {
			const file = rec(p.file);
			const inline = dataUrl(str(file.file_data));
			if (inline) parts.push(inline);
		}
	}
	return parts;
}

function contentTexts(content: unknown): string[] {
	if (typeof content === "string") return content === "" ? [] : [content];
	const texts: string[] = [];
	for (const partRaw of arr(content)) {
		const p = rec(partRaw);
		const type = str(p.type);
		if (type === "text" || type === "input_text" || type === "output_text") {
			const t = str(p.text);
			if (t !== "") texts.push(t);
		}
	}
	return texts;
}

function toolResultValue(content: unknown): unknown {
	if (content === undefined || content === null) return "";
	if (typeof content === "string") return content;
	if (Array.isArray(content)) {
		const texts = contentTexts(content);
		if (texts.length > 0) return texts.join("\n");
	}
	return content;
}

function thoughtSignatureOf(toolCall: Rec): string {
	for (const path of [
		"extra_content.google.thought_signature",
		"function.extra_content.google.thought_signature",
		"thoughtSignature",
		"thought_signature",
	]) {
		let value: unknown = toolCall;
		for (const key of path.split(".")) value = rec(value)[key];
		if (typeof value === "string" && value !== "") return value;
	}
	return "";
}

export function requestFromChat(chat: ChatRequest, model: string): unknown {
	const contents: Rec[] = [];
	const systemParts: Rec[] = [];
	const toolNames = new Map<string, string>();
	let seenConversation = false;

	const hasFunctionResponse = (parts: Rec[]): boolean =>
		parts.some((p) => rec(p.functionResponse) !== undefined && Object.keys(rec(p.functionResponse)).length > 0);

	const pushContent = (role: string, parts: Rec[]): void => {
		if (parts.length === 0) return;
		const last = contents[contents.length - 1];
		if (
			last &&
			last.role === role &&
			!hasFunctionResponse(last.parts as Rec[]) &&
			!hasFunctionResponse(parts)
		) {
			(last.parts as Rec[]).push(...parts);
		} else {
			contents.push({ role, parts: [...parts] });
		}
	};

	for (const msgRaw of arr(chat.messages)) {
		const m = rec(msgRaw);
		const role = str(m.role);
		if (role === "system" || role === "developer") {
			if (!seenConversation) {
				for (const text of contentTexts(m.content)) systemParts.push({ text });
			} else {
				pushContent(
					"user",
					contentTexts(m.content).map((text) => ({ text })),
				);
			}
			continue;
		}
		seenConversation = true;
		if (role === "tool") {
			const callId = str(m.tool_call_id);
			const name = toolNames.get(callId) || callId;
			const response: Rec = { name, response: { result: toolResultValue(m.content) } };
			if (callId) response.id = callId;
			pushContent("user", [{ functionResponse: response }]);
			continue;
		}
		if (role === "assistant") {
			const parts: Rec[] = [];
			const reasoning = str(m.reasoning_content);
			if (reasoning !== "") parts.push({ text: reasoning, thought: true });
			parts.push(...contentParts(m.content));
			for (const tcRaw of arr(m.tool_calls)) {
				const tc = rec(tcRaw);
				const fn = rec(tc.function);
				const name = str(fn.name);
				if (name === "") continue;
				const callId = str(tc.id);
				if (callId) toolNames.set(callId, name);
				const functionCall: Rec = { name, args: parseArgs(fn.arguments) };
				if (callId) functionCall.id = callId;
				const part: Rec = { functionCall };
				const signature = thoughtSignatureOf(tc);
				if (signature !== "") part.thoughtSignature = signature;
				parts.push(part);
			}
			pushContent("model", parts);
			continue;
		}
		pushContent("user", contentParts(m.content));
	}

	const out: Rec = { model, contents };
	if (systemParts.length > 0) out.systemInstruction = { role: "user", parts: systemParts };

	const gc: Rec = {};
	const temperature = num(chat.temperature);
	if (temperature !== null) gc.temperature = temperature;
	const topP = num(chat.top_p);
	if (topP !== null) gc.topP = topP;
	const topK = num(chat.top_k);
	if (topK !== null) gc.topK = topK;
	const maxOutput = num(chat.max_tokens) ?? num(chat.max_completion_tokens);
	if (maxOutput !== null) gc.maxOutputTokens = maxOutput;
	const stop = chat.stop;
	const stops = Array.isArray(stop) ? stop : stop === undefined ? [] : [stop];
	const stopSeq = stops.filter((s): s is string => typeof s === "string" && s !== "");
	if (stopSeq.length > 0) gc.stopSequences = stopSeq;
	const n = num(chat.n);
	if (n !== null && n > 1) gc.candidateCount = n;

	const responseFormat = rec(chat.response_format);
	const rfType = str(responseFormat.type);
	if (rfType === "json_object") {
		gc.responseMimeType = "application/json";
	} else if (rfType === "json_schema") {
		gc.responseMimeType = "application/json";
		const schema = rec(rec(responseFormat.json_schema).schema);
		if (Object.keys(schema).length > 0) gc.responseJsonSchema = schema;
	}

	const effort = str(chat.reasoning_effort).toLowerCase();
	if (effort !== "") {
		gc.thinkingConfig =
			effort === "auto" ? { thinkingBudget: -1 } : { thinkingLevel: effort };
	}
	if (Object.keys(gc).length > 0) out.generationConfig = gc;

	const declarations: Rec[] = [];
	for (const toolRaw of arr(chat.tools)) {
		const tool = rec(toolRaw);
		const fn = rec(tool.function);
		const name = str(fn.name) || str(tool.name);
		if (name === "") continue;
		declarations.push({
			name,
			description: str(fn.description) || str(tool.description),
			parametersJsonSchema:
				fn.parameters ?? tool.parameters ?? tool.input_schema ?? { type: "object", properties: {} },
		});
	}
	if (declarations.length > 0) out.tools = [{ functionDeclarations: declarations }];

	let mode: string | null = null;
	let allowedNames: string[] | null = null;
	const choice = chat.tool_choice;
	if (typeof choice === "string") {
		if (choice === "auto") mode = "AUTO";
		else if (choice === "none") mode = "NONE";
		else if (choice === "required") mode = "ANY";
	} else {
		const t = rec(choice);
		const fn = rec(t.function);
		const name = str(fn.name) || str(t.name);
		if (name !== "") {
			mode = "ANY";
			allowedNames = [name];
		}
	}
	if (chat.parallel_tool_calls === false) {
		mode = "NONE";
		allowedNames = null;
	}
	if (mode !== null) {
		const functionCallingConfig: Rec = { mode };
		if (allowedNames !== null) functionCallingConfig.allowedFunctionNames = allowedNames;
		out.toolConfig = { functionCallingConfig };
	}

	out.safetySettings = DEFAULT_SAFETY_SETTINGS.map((s) => ({ ...s }));
	return out;
}

export function requestToChat(body: unknown): ChatRequest {
	const b = rec(body);
	const messages: Rec[] = [];

	const systemParts = arr(rec(b.systemInstruction).parts);
	const systemTexts = systemParts
		.map((p) => str(rec(p).text))
		.filter((t) => t !== "");
	if (systemTexts.length > 0) {
		messages.push({ role: "system", content: systemTexts.join("\n\n") });
	}

	for (const contentRaw of arr(b.contents)) {
		const content = rec(contentRaw);
		const geminiRole = str(content.role);
		const role = geminiRole === "model" ? "assistant" : "user";
		const texts: string[] = [];
		const reasoning: string[] = [];
		const toolCalls: Rec[] = [];
		const toolMessages: Rec[] = [];
		const imageParts: Rec[] = [];
		let hasImage = false;

		for (const partRaw of arr(content.parts)) {
			const part = rec(partRaw);
			const fc = rec(part.functionCall);
			if (Object.keys(fc).length > 0) {
				const id = str(fc.id) || `call_${str(fc.name)}_${toolCalls.length}`;
				toolCalls.push({
					id,
					type: "function",
					function: { name: str(fc.name), arguments: argsString(fc.args) },
				});
				continue;
			}
			const fr = rec(part.functionResponse);
			if (Object.keys(fr).length > 0) {
				const result = rec(fr.response).result;
				toolMessages.push({
					role: "tool",
					tool_call_id: str(fr.id) || str(fr.name),
					content: typeof result === "string" ? result : argsString(result),
				});
				continue;
			}
			const inline = rec(part.inlineData);
			if (Object.keys(inline).length > 0) {
				const mime = str(inline.mime_type) || "application/octet-stream";
				imageParts.push({
					type: "image_url",
					image_url: { url: `data:${mime};base64,${str(inline.data)}` },
				});
				hasImage = true;
				continue;
			}
			const text = str(part.text);
			if (text === "") continue;
			if (part.thought === true) reasoning.push(text);
			else texts.push(text);
		}

		messages.push(...toolMessages);
		const hasContent = texts.length > 0 || hasImage;
		if (!hasContent && toolCalls.length === 0 && reasoning.length === 0) continue;
		const message: Rec = {
			role,
			content: hasImage
				? [
						...texts.filter((t) => t !== "").map((t) => ({ type: "text", text: t })),
						...imageParts,
					]
				: texts.join(""),
		};
		if (reasoning.length > 0) message.reasoning_content = reasoning.join("\n\n");
		if (toolCalls.length > 0) message.tool_calls = toolCalls;
		messages.push(message);
	}

	const out: Rec = { messages };
	const gc = rec(b.generationConfig);
	const maxOut = num(gc.maxOutputTokens);
	if (maxOut !== null) out.max_tokens = maxOut;
	const temperature = num(gc.temperature);
	if (temperature !== null) out.temperature = temperature;
	const topP = num(gc.topP);
	if (topP !== null) out.top_p = topP;
	const topK = num(gc.topK);
	if (topK !== null) out.top_k = topK;
	const stops = arr(gc.stopSequences).filter(
		(s): s is string => typeof s === "string" && s !== "",
	);
	if (stops.length > 0) out.stop = stops;
	const candidateCount = num(gc.candidateCount);
	if (candidateCount !== null && candidateCount > 1) out.n = candidateCount;
	if (str(gc.responseMimeType) === "application/json") {
		const schema = rec(gc.responseJsonSchema);
		out.response_format =
			Object.keys(schema).length > 0
				? { type: "json_schema", json_schema: { schema } }
				: { type: "json_object" };
	}
	const thinking = rec(gc.thinkingConfig);
	const thinkingLevel = str(thinking.thinkingLevel);
	if (thinkingLevel !== "") out.reasoning_effort = thinkingLevel;
	else if (num(thinking.thinkingBudget) === -1) out.reasoning_effort = "auto";

	const declarations = arr(rec(arr(b.tools)[0]).functionDeclarations);
	const tools = declarations
		.map((dRaw): Rec | null => {
			const d = rec(dRaw);
			const name = str(d.name);
			if (name === "") return null;
			return {
				type: "function",
				function: {
					name,
					description: str(d.description),
					parameters:
						rec(d.parametersJsonSchema ?? d.parameters ?? d.parameters_json_schema),
				},
			};
		})
		.filter((t): t is Rec => t !== null);
	if (tools.length > 0) out.tools = tools;

	const fcc = rec(rec(b.toolConfig).functionCallingConfig);
	const mode = str(fcc.mode);
	const allowed = arr(fcc.allowedFunctionNames).filter(
		(s): s is string => typeof s === "string" && s !== "",
	);
	if (mode === "NONE") out.tool_choice = "none";
	else if (mode === "ANY") {
		out.tool_choice =
			allowed.length === 1
				? { type: "function", function: { name: allowed[0] } }
				: "required";
	}
	else if (mode === "AUTO" || mode === "VALIDATED") out.tool_choice = "auto";

	return out as ChatRequest;
}
