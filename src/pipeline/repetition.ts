// Breaks the self-copying loop Kimi falls into on long agent runs.
//
// Kimi K3.1 Pro sometimes writes the same sentence in front of every tool
// call. The client sends each copy back in the history, and every copy makes
// the next one more likely: on 2026-11-29 one paragraph was repeated in front
// of ~70 tool calls over 2.5 hours. Only the first copy carries information,
// so later assistant turns that repeat earlier text verbatim and also make a
// tool call are sent upstream without that text. Thinking and tool calls are
// kept. Turns without a tool call are left alone, since they are answers.

type ChatMessage = Readonly<Record<string, unknown>>;

function assistantText(message: ChatMessage): string | null {
	const content = message.content;
	if (typeof content === "string") return content.trim();
	if (!Array.isArray(content)) return null;
	const parts = content as ReadonlyArray<Record<string, unknown>>;
	if (!parts.every((part) => part.type === "text" && typeof part.text === "string")) return null;
	return parts.map((part) => part.text as string).join("").trim();
}

function hasToolCalls(message: ChatMessage): boolean {
	return Array.isArray(message.tool_calls) && message.tool_calls.length > 0;
}

// Returns a new request body; the original is left untouched. Bodies that
// are not chat requests, or that repeat nothing, are returned as-is.
export function withoutRepeatedAssistantText(body: unknown): unknown {
	if (typeof body !== "object" || body === null || Array.isArray(body)) return body;
	const messages = (body as { messages?: unknown }).messages;
	if (!Array.isArray(messages)) return body;

	const seen = new Set<string>();
	let changed = false;
	const deduped = (messages as ChatMessage[]).map((message) => {
		if (message.role !== "assistant") return message;
		const text = assistantText(message);
		if (text === null || text === "") return message;
		if (!seen.has(text)) {
			seen.add(text);
			return message;
		}
		if (!hasToolCalls(message)) return message;
		changed = true;
		return { ...message, content: null };
	});
	return changed ? { ...body, messages: deduped } : body;
}
