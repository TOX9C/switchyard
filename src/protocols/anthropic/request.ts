import type { ChatRequest } from "../index.ts";
import { arr, num, rec, str, type Rec } from "../util.ts";

function textOf(content: unknown): string {
	if (typeof content === "string") return content;
	if (Array.isArray(content)) {
		return content
			.map((part) => {
				const p = rec(part);
				return p.type === "text" || p.type === "input_text" || p.type === "output_text"
					? str(p.text)
					: "";
			})
			.filter((t) => t !== "")
			.join("\n");
	}
	return "";
}

function toolResultText(content: unknown): string {
	if (typeof content === "string") return content;
	if (Array.isArray(content)) {
		return content
			.map((part) => {
				const p = rec(part);
				if (p.type === "text") return str(p.text);
				if (p.type === "tool_result") return textOf(p.content);
				return "";
			})
			.filter((t) => t !== "")
			.join("\n");
	}
	return content === undefined || content === null ? "" : JSON.stringify(content);
}

function imageUrlToAnthropic(url: string): Rec | null {
	const dataUrl = /^data:([^;,]+);base64,(.*)$/s.exec(url);
	if (dataUrl) {
		return { type: "image", source: { type: "base64", media_type: dataUrl[1], data: dataUrl[2] } };
	}
	return { type: "image", source: { type: "url", url } };
}

function messageToChat(msg: unknown): Rec[] {
	const m = rec(msg);
	const role = m.role === "assistant" ? "assistant" : "user";
	const content = m.content;
	if (typeof content === "string") return [{ role, content }];

	const texts: string[] = [];
	const parts: Rec[] = [];
	const toolCalls: Rec[] = [];
	const toolResults: Rec[] = [];
	const reasoning: string[] = [];
	for (const block of arr(content)) {
		const b = rec(block);
		switch (b.type) {
			case "text":
				texts.push(str(b.text));
				parts.push({ type: "text", text: str(b.text) });
				break;
			case "image": {
				const source = rec(b.source);
				const url =
					source.type === "base64"
						? `data:${str(source.media_type)};base64,${str(source.data)}`
						: str(source.url);
				if (url) parts.push({ type: "image_url", image_url: { url } });
				break;
			}
			case "tool_use":
				if (role === "assistant") {
					toolCalls.push({
						id: str(b.id),
						type: "function",
						function: {
							name: str(b.name),
							arguments:
								typeof b.input === "string" ? str(b.input) : JSON.stringify(b.input ?? {}),
						},
					});
				}
				break;
			case "tool_result":
				toolResults.push({
					role: "tool",
					tool_call_id: str(b.tool_use_id),
					content: toolResultText(b.content),
				});
				break;
			case "thinking":
				if (role === "assistant") reasoning.push(str(b.thinking));
				break;
		}
	}

	const out: Rec[] = [...toolResults];
	const hasImage = parts.some((p) => p.type === "image_url");
	const hasContent = texts.length > 0 || hasImage;
	if (hasContent || toolCalls.length > 0 || reasoning.length > 0) {
		const message: Rec = {
			role,
			content: hasImage
				? parts.filter((p) => !(p.type === "text" && p.text === ""))
				: texts.join("\n"),
		};
		if (toolCalls.length > 0) message.tool_calls = toolCalls;
		if (reasoning.length > 0) message.reasoning_content = reasoning.join("\n\n");
		out.push(message);
	}
	return out;
}

function systemToText(system: unknown): string {
	if (typeof system === "string") return system;
	return arr(system)
		.map((block) => str(rec(block).text))
		.filter((t) => t !== "")
		.join("\n\n");
}

export function requestToChat(body: unknown): ChatRequest {
	const b = rec(body);
	const messages: Rec[] = [];
	const system = systemToText(b.system);
	if (system) messages.push({ role: "system", content: system });
	for (const msg of arr(b.messages)) messages.push(...messageToChat(msg));

	const out: Rec = { messages };
	if (typeof b.max_tokens === "number") out.max_tokens = b.max_tokens;
	if (typeof b.temperature === "number") out.temperature = b.temperature;
	else if (typeof b.top_p === "number") out.top_p = b.top_p;
	if (b.stream !== undefined) out.stream = b.stream;
	const stops = arr(b.stop_sequences).filter(
		(s): s is string => typeof s === "string" && s !== "",
	);
	if (stops.length > 0) out.stop = stops;

	const tools = arr(b.tools)
		.map((tool): Rec | null => {
			const t = rec(tool);
			const name = str(t.name);
			if (!name) return null;
			return {
				type: "function",
				function: {
					name,
					description: str(t.description),
					parameters: t.input_schema ?? { type: "object", properties: {} },
				},
			};
		})
		.filter((t): t is Rec => t !== null);
	if (tools.length > 0) out.tools = tools;

	const choice = rec(b.tool_choice);
	const choiceType = str(choice.type);
	if (choiceType === "auto") out.tool_choice = "auto";
	else if (choiceType === "any") out.tool_choice = "required";
	else if (choiceType === "none") out.tool_choice = "none";
	else if (choiceType === "tool" && str(choice.name)) {
		out.tool_choice = { type: "function", function: { name: str(choice.name) } };
	}
	if (choice.disable_parallel_tool_use === true) out.parallel_tool_calls = false;

	const userId = str(rec(b.metadata).user_id);
	if (userId) out.user = userId;
	if (b.thinking !== undefined) out.thinking = b.thinking;
	return out as ChatRequest;
}

export function chatContentBlocks(content: unknown): Rec[] {
	if (typeof content === "string") {
		return content === "" ? [] : [{ type: "text", text: content }];
	}
	const blocks: Rec[] = [];
	for (const part of arr(content)) {
		const p = rec(part);
		if (p.type === "text" && str(p.text) !== "") blocks.push({ type: "text", text: str(p.text) });
		else if (p.type === "image_url") {
			const image = imageUrlToAnthropic(str(rec(p.image_url).url));
			if (image) blocks.push(image);
		}
	}
	return blocks;
}

export function parseArguments(raw: unknown): unknown {
	if (typeof raw !== "string" || raw === "") return {};
	try {
		return JSON.parse(raw);
	} catch {
		return {};
	}
}

export function requestFromChat(chat: ChatRequest, model: string): unknown {
	const groups: { role: string; blocks: Rec[] }[] = [];
	const ensure = (role: string) => {
		const last = groups[groups.length - 1];
		if (!last || last.role !== role) groups.push({ role, blocks: [] });
		return groups[groups.length - 1];
	};
	const systemParts: string[] = [];

	for (const msg of arr(chat.messages)) {
		const m = rec(msg);
		const role = str(m.role);
		if (role === "system" || role === "developer") {
			const text = textOf(m.content);
			if (text) systemParts.push(text);
			continue;
		}
		if (role === "tool") {
			const group = ensure("user");
			const content = m.content;
			group.blocks.push({
				type: "tool_result",
				tool_use_id: str(m.tool_call_id),
				content: typeof content === "string" ? content : toolResultText(content),
			});
			continue;
		}
		const anthropicRole = role === "assistant" ? "assistant" : "user";
		const group = ensure(anthropicRole);
		if (anthropicRole === "assistant") {
			const reasoning = str(m.reasoning_content);
			if (reasoning) {
				const thinking: Rec = { type: "thinking", thinking: reasoning };
				if (typeof m.reasoning_signature === "string") {
					thinking.signature = m.reasoning_signature;
				}
				group.blocks.push(thinking);
			}
		}
		group.blocks.push(...chatContentBlocks(m.content));
		for (const tc of arr(m.tool_calls)) {
			const call = rec(tc);
			const fn = rec(call.function);
			group.blocks.push({
				type: "tool_use",
				id: str(call.id),
				name: str(fn.name),
				input: parseArguments(fn.arguments),
			});
		}
	}

	const out: Rec = {
		model,
		max_tokens: num(chat.max_tokens) ?? num(chat.max_completion_tokens) ?? 8192,
		messages: groups
			.filter((g) => g.blocks.length > 0)
			.map((g) => ({ role: g.role, content: g.blocks })),
	};
	if (systemParts.length > 0) out.system = systemParts.join("\n\n");
	if (typeof chat.temperature === "number") out.temperature = chat.temperature;
	else if (typeof chat.top_p === "number") out.top_p = chat.top_p;
	const stop = chat.stop;
	const stops = Array.isArray(stop) ? stop : stop === undefined ? [] : [stop];
	const stopSeq = stops.filter((s): s is string => typeof s === "string" && s !== "");
	if (stopSeq.length > 0) out.stop_sequences = stopSeq;
	if (typeof chat.stream === "boolean") out.stream = chat.stream;
	if (chat.thinking !== undefined) out.thinking = chat.thinking;

	const tools = arr(chat.tools)
		.map((tool): Rec | null => {
			const t = rec(tool);
			const fn = rec(t.function);
			const name = str(fn.name) || str(t.name);
			if (!name) return null;
			return {
				name,
				description: str(fn.description) || str(t.description),
				input_schema:
					fn.parameters ??
					t.parameters ??
					t.input_schema ?? { type: "object", properties: {} },
			};
		})
		.filter((t): t is Rec => t !== null);
	if (tools.length > 0) out.tools = tools;

	const tc = chat.tool_choice;
	let choice: Rec | null = null;
	if (typeof tc === "string") {
		if (tc === "auto" || tc === "none") choice = { type: tc };
		else if (tc === "required") choice = { type: "any" };
	} else {
		const t = rec(tc);
		const fn = rec(t.function);
		const name = str(fn.name) || str(t.name);
		if (t.type === "function" && name) choice = { type: "tool", name };
		else if (t.type === "allowed_tools") choice = { type: "auto" };
	}
	if (chat.parallel_tool_calls === false) {
		choice = choice ?? { type: "auto" };
		choice.disable_parallel_tool_use = true;
	}
	if (choice) out.tool_choice = choice;

	const user = str(chat.user);
	if (user) out.metadata = { user_id: user };
	return out;
}
