import type { ChatRequest } from "../index.ts";
import { arr, rec, str, type Rec } from "../util.ts";

export function textOfParts(content: unknown): string {
	if (typeof content === "string") return content;
	return arr(content)
		.map((part) => {
			const p = rec(part);
			return str(p.text) || str(p.output_text) || str(p.refusal);
		})
		.filter((t) => t !== "")
		.join("\n");
}

function outputToText(output: unknown): string {
	if (typeof output === "string") return output;
	if (Array.isArray(output)) {
		const text = output
			.map((part) => {
				const p = rec(part);
				return str(p.text) || str(p.output_text);
			})
			.filter((t) => t !== "")
			.join("\n");
		if (text) return text;
	}
	return output === undefined || output === null ? "" : JSON.stringify(output);
}

function messageContentToChat(content: unknown): unknown {
	if (typeof content === "string") return content;
	const parts = arr(content)
		.map((part): Rec | null => {
			const p = rec(part);
			switch (p.type) {
				case "input_text":
				case "output_text":
				case "text":
					return { type: "text", text: str(p.text) };
				case "refusal":
					return { type: "text", text: str(p.refusal) };
				case "input_image":
					return { type: "image_url", image_url: { url: str(p.image_url) } };
				default:
					return null;
			}
		})
		.filter((p): p is Rec => p !== null && str(p.text ?? rec(p.image_url).url) !== "");
	if (parts.length === 1 && parts[0].type === "text") return str(parts[0].text);
	return parts;
}

export function requestToChat(body: unknown): ChatRequest {
	const b = rec(body);
	const messages: Rec[] = [];
	const instructions = str(b.instructions);
	if (instructions) messages.push({ role: "system", content: instructions });

	const rawInput = b.input;
	const items =
		typeof rawInput === "string"
			? [{ type: "message", role: "user", content: [{ type: "input_text", text: rawInput }] }]
			: arr(rawInput);

	let pendingAssistant: Rec | null = null;
	const flushAssistant = () => {
		if (pendingAssistant) {
			messages.push(pendingAssistant);
			pendingAssistant = null;
		}
	};

	for (const itemRaw of items) {
		const item = rec(itemRaw);
		const type = str(item.type) || (item.role ? "message" : "");
		if (type === "message") {
			flushAssistant();
			let role = str(item.role);
			if (role === "agent_message") role = "assistant";
			if (role === "tool") {
				messages.push({
					role: "tool",
					tool_call_id: str(item.tool_call_id),
					content: outputToText(item.output ?? item.content),
				});
				continue;
			}
			const chatRole =
				role === "assistant"
					? "assistant"
					: role === "system" || role === "developer"
						? "system"
						: "user";
			messages.push({ role: chatRole, content: messageContentToChat(item.content) });
			continue;
		}
		if (type === "function_call" || type === "custom_tool_call") {
			const name = str(item.name);
			const callId = str(item.call_id);
			if (!name || !callId) continue;
			if (!pendingAssistant) {
				pendingAssistant = { role: "assistant", content: null, tool_calls: [] };
			}
			(pendingAssistant.tool_calls as Rec[]).push({
				id: callId,
				type: "function",
				function: {
					name,
					arguments:
						type === "custom_tool_call"
							? JSON.stringify({ input: item.input })
							: str(item.arguments) || "{}",
				},
			});
			continue;
		}
		if (type === "function_call_output" || type === "custom_tool_call_output") {
			flushAssistant();
			messages.push({
				role: "tool",
				tool_call_id: str(item.call_id),
				content: outputToText(item.output),
			});
			continue;
		}
	}
	flushAssistant();

	const out: Rec = { messages };
	if (typeof b.max_output_tokens === "number") out.max_tokens = b.max_output_tokens;
	if (typeof b.temperature === "number") out.temperature = b.temperature;
	if (typeof b.top_p === "number") out.top_p = b.top_p;
	if (b.stream !== undefined) out.stream = b.stream;
	const effort = str(rec(b.reasoning).effort);
	if (effort) out.reasoning_effort = effort;

	const tools = arr(b.tools)
		.map((tool): Rec | null => {
			const t = rec(tool);
			const isFunction = str(t.type) === "function" || (t.type === undefined && str(t.name) !== "");
			if (!isFunction) return null;
			const fn: Rec = {
				name: str(t.name),
				description: str(t.description),
				parameters: t.parameters ?? { type: "object", properties: {} },
			};
			if (t.strict !== undefined) fn.strict = t.strict;
			return { type: "function", function: fn };
		})
		.filter((t): t is Rec => t !== null);
	if (tools.length > 0) out.tools = tools;

	const tc = b.tool_choice;
	if (typeof tc === "string") {
		if (tc === "auto" || tc === "none" || tc === "required") out.tool_choice = tc;
	} else {
		const t = rec(tc);
		if (t.type === "function" && str(t.name)) {
			out.tool_choice = { type: "function", function: { name: str(t.name) } };
		} else if (t.type === "allowed_tools") {
			out.tool_choice = "auto";
		}
	}
	if (b.service_tier !== undefined) out.service_tier = b.service_tier;
	if (b.metadata !== undefined) out.metadata = b.metadata;
	return out as ChatRequest;
}

function userContentParts(content: unknown): Rec[] {
	if (typeof content === "string") return [{ type: "input_text", text: content }];
	return arr(content)
		.map((part): Rec | null => {
			const p = rec(part);
			if (p.type === "text") return { type: "input_text", text: str(p.text) };
			if (p.type === "image_url") {
				const url = str(rec(p.image_url).url);
				return url ? { type: "input_image", image_url: url } : null;
			}
			if (p.type === "file") return { type: "input_file", ...rec(p.file) };
			return null;
		})
		.filter((p): p is Rec => p !== null);
}

export function requestFromChat(chat: ChatRequest, model: string): unknown {
	const systemParts: string[] = [];
	const input: Rec[] = [];
	for (const msgRaw of arr(chat.messages)) {
		const msg = rec(msgRaw);
		const role = str(msg.role);
		if (role === "system" || role === "developer") {
			const text = textOfParts(msg.content);
			if (text) systemParts.push(text);
			continue;
		}
		if (role === "tool") {
			input.push({
				type: "function_call_output",
				call_id: str(msg.tool_call_id),
				output: textOfParts(msg.content),
			});
			continue;
		}
		if (role === "assistant") {
			const reasoning = str(msg.reasoning_content);
			if (reasoning) {
				input.push({
					type: "reasoning",
					summary: [{ type: "summary_text", text: reasoning }],
				});
			}
			const text = textOfParts(msg.content);
			if (text) {
				input.push({
					type: "message",
					role: "assistant",
					content: [{ type: "output_text", text, annotations: [] }],
				});
			}
			for (const tcRaw of arr(msg.tool_calls)) {
				const tc = rec(tcRaw);
				const fn = rec(tc.function);
				input.push({
					type: "function_call",
					call_id: str(tc.id),
					name: str(fn.name),
					arguments: str(fn.arguments) || "{}",
				});
			}
			continue;
		}
		input.push({ type: "message", role: "user", content: userContentParts(msg.content) });
	}

	const out: Rec = { model, input: input.length > 0 ? input : "..." };
	if (systemParts.length > 0) out.instructions = systemParts.join("\n\n");
	if (typeof chat.max_tokens === "number") out.max_output_tokens = chat.max_tokens;
	if (typeof chat.temperature === "number") out.temperature = chat.temperature;
	if (typeof chat.top_p === "number") out.top_p = chat.top_p;
	if (typeof chat.stream === "boolean") out.stream = chat.stream;
	if (typeof chat.reasoning_effort === "string") {
		out.reasoning = { effort: chat.reasoning_effort };
	}

	const tools = arr(chat.tools)
		.map((tool): Rec | null => {
			const t = rec(tool);
			const fn = rec(t.function);
			const name = str(fn.name) || str(t.name);
			if (!name) return null;
			const out2: Rec = {
				type: "function",
				name,
				description: str(fn.description) || str(t.description),
				parameters: fn.parameters ?? t.parameters ?? { type: "object", properties: {} },
			};
			const strict = fn.strict ?? t.strict;
			if (strict !== undefined) out2.strict = strict;
			return out2;
		})
		.filter((t): t is Rec => t !== null);
	if (tools.length > 0) out.tools = tools;

	const tc = chat.tool_choice;
	if (typeof tc === "string") {
		if (tc === "auto" || tc === "none" || tc === "required") out.tool_choice = tc;
	} else {
		const t = rec(tc);
		const fn = rec(t.function);
		const name = str(fn.name) || str(t.name);
		if (t.type === "function" && name) out.tool_choice = { type: "function", name };
		else if (t.type === "allowed_tools") out.tool_choice = "auto";
	}
	if (chat.service_tier !== undefined) out.service_tier = chat.service_tier;
	if (chat.metadata !== undefined) out.metadata = chat.metadata;
	return out;
}
