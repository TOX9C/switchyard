// openai-chat request body -> Devin prompt/tool model mapping, ported from
// cliproxy/internal/runtime/executor/devin_executor.go's
// parseInteractionsPayload equivalent @ 47f18e4.
import type { DevinPrompt, DevinTool } from "./devin-wire.ts";

export type Rec = Record<string, unknown>;

export function isRecord(value: unknown): value is Rec {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function messageText(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	const parts: string[] = [];
	for (const part of content) {
		if (typeof part === "string") {
			parts.push(part);
		} else if (isRecord(part) && part["type"] === "text" && typeof part["text"] === "string") {
			parts.push(part["text"]);
		}
	}
	return parts.join("\n");
}

function messageImages(content: unknown): { base64Data: string; mimeType: string }[] {
	if (!Array.isArray(content)) return [];
	const images: { base64Data: string; mimeType: string }[] = [];
	for (const part of content) {
		if (!isRecord(part) || part["type"] !== "image_url") continue;
		const imageUrl = part["image_url"];
		const url = isRecord(imageUrl) && typeof imageUrl["url"] === "string" ? imageUrl["url"] : "";
		const match = /^data:([^;,]+)?(;base64)?,(.*)$/s.exec(url);
		if (match === null || match[2] === undefined) continue;
		images.push({ base64Data: match[3], mimeType: match[1] === undefined || match[1] === "" ? "image/png" : match[1] });
	}
	return images;
}

function parseToolCalls(content: unknown): DevinPrompt["toolCalls"] {
	if (!Array.isArray(content)) return undefined;
	const calls: NonNullable<DevinPrompt["toolCalls"]> = [];
	for (const raw of content) {
		if (!isRecord(raw)) continue;
		const fn = isRecord(raw["function"]) ? raw["function"] : {};
		calls.push({
			id: typeof raw["id"] === "string" ? raw["id"] : "",
			name: typeof fn["name"] === "string" ? fn["name"] : "",
			arguments: typeof fn["arguments"] === "string" ? fn["arguments"] : "",
		});
	}
	return calls.length === 0 ? undefined : calls;
}

export type DevinRequestParts = {
	systemPrompt: string;
	prompts: DevinPrompt[];
	tools: DevinTool[];
	temperature: number | null;
	maxTokens: number;
	sessionID: string;
	effort: string;
};

// parseInteractionsPayload equivalent for the openai-chat body shape.
export function devinRequestParts(body: Rec): DevinRequestParts {
	const systemParts: string[] = [];
	const prompts: DevinPrompt[] = [];
	const messages = Array.isArray(body["messages"]) ? body["messages"] : [];
	for (const raw of messages) {
		if (!isRecord(raw)) continue;
		const role = typeof raw["role"] === "string" ? raw["role"] : "";
		const content = raw["content"];
		if (role === "system" || role === "developer") {
			const text = messageText(content);
			if (text !== "") systemParts.push(text);
			continue;
		}
		if (role === "user") {
			prompts.push({ source: 1, content: messageText(content), images: messageImages(content) });
			continue;
		}
		if (role === "assistant") {
			const prompt: DevinPrompt = { source: 2, content: messageText(content) };
			const toolCalls = parseToolCalls(raw["tool_calls"]);
			if (toolCalls !== undefined) prompt.toolCalls = toolCalls;
			prompts.push(prompt);
			continue;
		}
		if (role === "tool") {
			prompts.push({
				source: 4,
				content: messageText(content),
				toolCallId: typeof raw["tool_call_id"] === "string" ? raw["tool_call_id"] : "",
			});
		}
	}
	const tools: DevinTool[] = [];
	if (Array.isArray(body["tools"])) {
		for (const raw of body["tools"]) {
			if (!isRecord(raw)) continue;
			const fn = isRecord(raw["function"]) ? raw["function"] : raw;
			const name = typeof fn["name"] === "string" ? fn["name"] : "";
			if (name === "") continue;
			const parameters = fn["parameters"];
			tools.push({
				name,
				description: typeof fn["description"] === "string" ? fn["description"] : "",
				parameters:
					parameters === undefined || parameters === null
						? "{}"
						: typeof parameters === "string"
							? parameters
							: JSON.stringify(parameters),
			});
		}
	}
	const temperature = typeof body["temperature"] === "number" ? body["temperature"] : null;
	const maxTokensRaw =
		typeof body["max_completion_tokens"] === "number"
			? body["max_completion_tokens"]
			: typeof body["max_tokens"] === "number"
				? body["max_tokens"]
				: 0;
	const sessionID = typeof body["session_id"] === "string" ? body["session_id"] : "";
	const effortRaw = body["reasoning_effort"] ?? body["thinking_level"];
	return {
		systemPrompt: systemParts.join("\n"),
		prompts,
		tools,
		temperature,
		maxTokens: maxTokensRaw,
		sessionID,
		effort: typeof effortRaw === "string" ? effortRaw : "",
	};
}
