// Ported from CLIProxyAPI internal/translator/claude/openai/responses @ 47f18e4
import { arr, bool, callId, inputItems, num, qualifyToolName, rec, reasoningText, sanitizeToolName, statelessRequest, str, textOfParts, toolDescription, toolName, toolParameters, type Rec } from "./util.ts";
import type { TranslateContext } from "../types.ts";

function sanitizeClaudeID(id: string): string {
	const cleaned = id.replace(/[^a-zA-Z0-9_-]/g, "_");
	return cleaned === "" ? "toolu_1" : cleaned.slice(0, 64);
}

function imageSource(part: Rec): Rec | null {
	const url = str(part.image_url) || str(rec(part.image_url).url) || str(part.url);
	if (url === "") return null;
	if (url.startsWith("data:")) {
		const match = /^data:([^;,]+)?(;base64)?,(.*)$/s.exec(url);
		if (!match || match[3] === "") return null;
		return { type: "base64", media_type: match[1] || "application/octet-stream", data: match[3] };
	}
	return { type: "url", url };
}

function fileSource(part: Rec): Rec | null {
	const data = str(part.file_data);
	const url = str(part.url) || str(part.file_url);
	const fileID = str(part.file_id);
	if (data !== "") {
		const match = /^data:([^;,]+)?(;base64)?,(.*)$/s.exec(data);
		if (match && match[3] !== "") {
			return { type: "base64", media_type: match[1] || str(part.mime_type) || "application/octet-stream", data: match[3] };
		}
	}
	if (url !== "") return { type: "url", url };
	if (fileID !== "") return { type: "file", file_id: fileID };
	return null;
}

function toolResultContent(output: unknown): Rec {
	const content = typeof output === "string" ? [{ type: "text", text: output }] : arr(output).map((part) => {
		const p = rec(part);
		return { type: "text", text: str(p.text) || str(p.output_text) || textOfParts(p) };
	}).filter((part) => str(part.text) !== "");
	if (content.length === 1) return { content: str(rec(content[0]).text) };
	return { content: content.length > 0 ? content : "" };
}

function parseToolInput(item: Rec, custom: boolean): unknown {
	if (custom) return { input: str(item.input) };
	const args = str(item.arguments);
	if (args === "") return {};
	try {
		const parsed: unknown = JSON.parse(args);
		return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) ? parsed : {};
	} catch {
		return {};
	}
}

function collectClaudeTools(body: Rec): Rec[] {
	const tools: Rec[] = [];
	const add = (tool: unknown, namespace = "") => {
		const t = rec(tool);
		const type = str(t.type);
		if (type === "namespace") {
			const ns = str(t.name);
			for (const child of arr(t.tools ?? t.children)) add(child, ns);
			return;
		}
		if (type !== "" && type !== "function" && type !== "custom") return;
		const name = toolName(t);
		if (name === "") return;
		const qualified = namespace === "" ? name : qualifyToolName(namespace, name);
		const custom = type === "custom";
		tools.push({
			name: sanitizeToolName(qualified),
			description: toolDescription(t),
			input_schema: custom
				? { type: "object", properties: { input: { type: "string" } }, required: ["input"] }
				: (toolParameters(t) ?? { type: "object", properties: {} }),
		});
	};
	for (const tool of arr(body.tools)) add(tool);
	for (const item of arr(body.input)) {
		const entry = rec(item);
		if (str(entry.type) === "additional_tools") for (const tool of arr(entry.tools)) add(tool);
	}
	return tools;
}

function claudeToolChoice(body: Rec, toolCount: number): Rec | undefined {
	const choice = body.tool_choice;
	if (toolCount === 0) return undefined;
	if (typeof choice === "string") {
		if (choice === "none") return { type: "none" };
		if (choice === "required") return { type: "any" };
		if (choice === "auto") return { type: "auto" };
		return undefined;
	}
	const c = rec(choice);
	const type = str(c.type);
	if (type === "none") return { type: "none" };
	if (type === "required" || type === "any") return { type: "any" };
	if (type === "auto") return { type: "auto" };
	if (type === "function" || type === "custom") {
		const name = str(rec(c.function).name) || str(rec(c.custom).name) || str(c.name);
		const namespace = str(c.namespace) || str(rec(c.function).namespace) || str(rec(c.custom).namespace);
		if (name === "") return undefined;
		return { type: "tool", name: sanitizeToolName(namespace === "" ? name : qualifyToolName(namespace, name)) };
	}
	return undefined;
}

function thinkingConfig(effort: string): { thinking?: Rec; output_config?: Rec } {
	const level = effort.toLowerCase();
	if (level === "" || level === "none") return level === "none" ? { thinking: { type: "disabled" } } : {};
	if (level === "auto") return { thinking: { type: "adaptive" } };
	return { thinking: { type: "adaptive" }, output_config: { effort: level } };
}

export function requestToClaude(body: unknown, ctx: TranslateContext): Rec {
	const b = statelessRequest(body);
	const system: Rec[] = [];
	const messages: Rec[] = [];
	let pendingRole = "";
	let pendingParts: Rec[] = [];
	const flush = () => {
		if (pendingRole === "" || pendingParts.length === 0) return;
		const content = pendingParts.length === 1 && pendingParts[0].type === "text" ? str(pendingParts[0].text) : pendingParts;
		messages.push({ role: pendingRole, content });
		pendingRole = "";
		pendingParts = [];
	};
	const append = (role: string, parts: Rec[]) => {
		if (parts.length === 0) return;
		if (pendingRole !== "" && pendingRole !== role) flush();
		pendingRole = role;
		pendingParts.push(...parts);
	};
	const appendSystem = (text: string) => {
		if (text.trim() !== "") system.push({ type: "text", text });
	};
	const instructions = str(b.instructions);
	if (instructions !== "") appendSystem(instructions);

	for (const itemRaw of inputItems(b)) {
		const item = rec(itemRaw);
		const type = str(item.type) || (str(item.role) !== "" ? "message" : "");
		if (type === "message") {
			const role = str(item.role);
			if (role === "system" || role === "developer") {
				appendSystem(textOfParts(item.content));
				continue;
			}
			const parts = arr(item.content).map((part): Rec | null => {
				const p = rec(part);
				switch (str(p.type)) {
					case "input_text":
					case "output_text":
					case "text":
						return str(p.text) === "" ? null : { type: "text", text: str(p.text) };
					case "refusal":
						return str(p.refusal) === "" ? null : { type: "text", text: str(p.refusal) };
					case "input_image": {
						const source = imageSource(p);
						return source ? { type: "image", source } : null;
					}
					case "input_file": {
						const source = fileSource(p);
						return source ? { type: "document", source } : null;
					}
					default:
						return null;
				}
			}).filter((part): part is Rec => part !== null);
			if (typeof item.content === "string" && item.content !== "") parts.unshift({ type: "text", text: item.content });
			append(role === "assistant" ? "assistant" : "user", parts);
			continue;
		}
		if (type === "reasoning") {
			const text = reasoningText(item);
			const thinking: Rec = { type: "thinking", thinking: text };
			const signature = str(item.encrypted_content);
			if (signature !== "") thinking.signature = signature;
			append("assistant", [thinking]);
			continue;
		}
		if (type === "function_call" || type === "custom_tool_call") {
			const name = str(item.name);
			const id = callId(item);
			if (name === "" || id === "") continue;
			const namespace = str(item.namespace);
			append("assistant", [{
				type: "tool_use",
				id: sanitizeClaudeID(id),
				name: sanitizeToolName(namespace === "" ? name : qualifyToolName(namespace, name)),
				input: parseToolInput(item, type === "custom_tool_call"),
			}]);
			continue;
		}
		if (type === "function_call_output" || type === "custom_tool_call_output") {
			const id = callId(item);
			if (id === "") {
				append("user", [{ type: "text", text: textOfParts(item.output) || "(empty)" }]);
				continue;
			}
			const result = toolResultContent(item.output);
			const toolResult: Rec = { type: "tool_result", tool_use_id: sanitizeClaudeID(id), ...result };
			if (str(item.status) === "incomplete") toolResult.is_error = true;
			append("user", [toolResult]);
		}
	}
	flush();

	const tools = collectClaudeTools(b);
	const choice = claudeToolChoice(b, tools.length) ?? (tools.length > 0 && b.parallel_tool_calls === false ? { type: "auto" } : undefined);
	const out: Rec = {
		model: ctx.model,
		max_tokens: num(b.max_output_tokens) ?? (ctx.model.toLowerCase().includes("fable") ? 64000 : 32000),
		messages,
		stream: ctx.stream,
	};
	if (system.length > 0) out.system = system;
	if (tools.length > 0) out.tools = tools;
	if (choice) {
		if (b.parallel_tool_calls === false && choice.type !== "none") {
			choice.disable_parallel_tool_use = true;
		}
		out.tool_choice = choice;
	}
	const effort = str(rec(b.reasoning).effort);
	const thinking = thinkingConfig(effort);
	if (thinking.thinking) out.thinking = thinking.thinking;
	if (thinking.output_config) out.output_config = thinking.output_config;
	if (typeof b.temperature === "number") out.temperature = b.temperature;
	if (typeof b.top_p === "number") out.top_p = b.top_p;
	if (b.service_tier === "priority") out.speed = "fast";
	const format = rec(b.text).format;
	if (rec(format).type === "json_schema") out.output_config = { ...(rec(out.output_config)), format: { type: "json_schema", schema: rec(format).schema } };
	return out;
}
