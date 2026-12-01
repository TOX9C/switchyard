// Builds the readable conversation view for the log detail Payloads tab from
// raw client request/response JSON. Pure and protocol-agnostic: shapes are
// detected structurally (OpenAI chat `messages`, Anthropic `messages`+`system`,
// Responses `input`/`output`). Capped artifact sections arrive as the
// "[omitted: ...]" marker string and surface as an explicit note, never blank.

export const ARTIFACT_OMITTED = "[omitted: call log artifact size limit exceeded]";

export type TurnRole = "system" | "developer" | "user" | "assistant" | "tool";

export type ToolCallView = { id: string; name: string; args: string };

export type Turn = {
	id: string;
	role: TurnRole;
	text: string;
	reasoning?: string;
	toolCalls?: ToolCallView[];
	toolCallId?: string;
	name?: string;
	images?: number;
};

export type PayloadSection = {
	key: string;
	title: string;
	json: (() => string) | null;
	omitted: boolean;
};

type RawPart = Record<string, unknown>;

function isRecord(v: unknown): v is RawPart {
	return typeof v === "object" && v !== null && !Array.isArray(v);
}

function partText(part: unknown): { text: string; images: number } {
	if (typeof part === "string") return { text: part, images: 0 };
	if (!isRecord(part)) return { text: "", images: 0 };
	const type = part.type;
	if (type === "text" || type === "input_text" || type === "output_text") {
		return { text: typeof part.text === "string" ? part.text : "", images: 0 };
	}
	if (
		type === "image_url" ||
		type === "image" ||
		type === "input_image" ||
		type === "image_url_placeholder"
	) {
		return { text: "", images: 1 };
	}
	if (type === "thinking" || type === "reasoning") {
		const t = part.thinking ?? part.text ?? part.summary;
		return { text: typeof t === "string" ? t : "", images: 0 };
	}
	return { text: "", images: 0 };
}

function contentParts(content: unknown): { text: string; images: number } {
	if (typeof content === "string") return { text: content, images: 0 };
	if (Array.isArray(content)) {
		let text = "";
		let images = 0;
		for (const part of content) {
			const p = partText(part);
			text += p.text;
			images += p.images;
		}
		return { text, images };
	}
	return { text: "", images: 0 };
}

function toolCallsOf(msg: RawPart): ToolCallView[] {
	const calls: ToolCallView[] = [];
	const raw = msg.tool_calls;
	if (Array.isArray(raw)) {
		for (const c of raw) {
			if (!isRecord(c)) continue;
			const fn = isRecord(c.function) ? c.function : c;
			calls.push({
				id: typeof c.id === "string" ? c.id : "",
				name: typeof fn.name === "string" ? fn.name : "tool",
				args: typeof fn.arguments === "string" ? fn.arguments : JSON.stringify(fn.arguments ?? fn.input ?? {}),
			});
		}
	}
	// Anthropic-style tool_use blocks inside content.
	const content = msg.content;
	if (Array.isArray(content)) {
		for (const part of content) {
			if (isRecord(part) && part.type === "tool_use") {
				calls.push({
					id: typeof part.id === "string" ? part.id : "",
					name: typeof part.name === "string" ? part.name : "tool",
					args: JSON.stringify(part.input ?? {}),
				});
			}
		}
	}
	return calls;
}

function reasoningOf(msg: RawPart): string | undefined {
	if (typeof msg.reasoning_content === "string" && msg.reasoning_content !== "") {
		return msg.reasoning_content;
	}
	const content = msg.content;
	if (Array.isArray(content)) {
		const parts: string[] = [];
		for (const part of content) {
			if (isRecord(part) && (part.type === "thinking" || part.type === "reasoning")) {
				const t = part.thinking ?? part.text;
				if (typeof t === "string" && t !== "") parts.push(t);
			}
		}
		if (parts.length > 0) return parts.join("\n");
	}
	return undefined;
}

function messageToTurn(msg: RawPart, index: number | string): Turn[] {
	const role = typeof msg.role === "string" ? msg.role : "user";
	const { text, images } = contentParts(msg.content);
	const reasoning = reasoningOf(msg);
	const toolCalls = toolCallsOf(msg);
	const toolCallId = typeof msg.tool_call_id === "string" ? msg.tool_call_id : undefined;
	const name = typeof msg.name === "string" ? msg.name : undefined;

	// Anthropic tool_result blocks live inside a user message's content.
	const toolResults: Turn[] = [];
	if (Array.isArray(msg.content)) {
		for (const part of msg.content) {
			if (isRecord(part) && part.type === "tool_result") {
				toolResults.push({
					id: `t${index}-tr${toolResults.length}`,
					role: "tool",
					toolCallId: typeof part.tool_use_id === "string" ? part.tool_use_id : undefined,
					name,
					text: contentParts(part.content).text || JSON.stringify(part.content ?? ""),
				});
			}
		}
	}
	const hasContent = text !== "" || reasoning !== undefined || toolCalls.length > 0 || images > 0;
	if (!hasContent) return toolResults;
	if (role === "tool" || toolCallId !== undefined) {
		const turn: Turn = {
			id: `m${index}`,
			role: "tool",
			toolCallId,
			name,
			text,
		};
		return [turn, ...toolResults];
	}
	const mapped: TurnRole =
		role === "assistant" ? "assistant"
		: role === "system" ? "system"
		: role === "developer" ? "developer"
		: "user";
	const turn: Turn = { id: `m${index}`, role: mapped, text };
	if (reasoning !== undefined) turn.reasoning = reasoning;
	if (toolCalls.length > 0) turn.toolCalls = toolCalls;
	if (images > 0) turn.images = images;
	return [turn, ...toolResults];
}

function inputItems(request: RawPart): unknown[] {
	if (Array.isArray(request.messages)) return request.messages;
	if (Array.isArray(request.input)) return request.input;
	return [];
}

function requestTurns(request: unknown): Turn[] {
	if (!isRecord(request)) {
		return [{ id: "raw", role: "system", text: typeof request === "string" ? request : JSON.stringify(request) }];
	}
	const turns: Turn[] = [];
	// Anthropic-style top-level system prompt.
	const system = request.system;
	if (typeof system === "string" && system !== "") {
		turns.push({ id: "sys", role: "system", text: system });
	} else if (Array.isArray(system)) {
		const text = system.map((p) => partText(p).text).join("\n");
		if (text !== "") turns.push({ id: "sys", role: "system", text });
	}
	const items = inputItems(request);
	items.forEach((item, i) => {
		if (!isRecord(item)) return;
		// Responses API function_call_output → tool turn.
		if (item.type === "function_call_output") {
			turns.push({
				id: `m${i}`,
				role: "tool",
				toolCallId: typeof item.call_id === "string" ? item.call_id : undefined,
				text: typeof item.output === "string" ? item.output : JSON.stringify(item.output ?? ""),
			});
			return;
		}
		// Responses API message items carry role/content like chat messages.
		if (item.type === "message" || item.role !== undefined || item.content !== undefined) {
			turns.push(...messageToTurn(item, i));
		}
	});
	return turns;
}

function responseTurns(response: unknown): Turn[] {
	if (!isRecord(response)) return [];
	// OpenAI chat completions.
	if (Array.isArray(response.choices)) {
		const turns: Turn[] = [];
		response.choices.forEach((choice, i) => {
			if (!isRecord(choice) || !isRecord(choice.message)) return;
			turns.push(...messageToTurn({ ...choice.message, role: "assistant" }, `r${i}`));
		});
		if (turns.length > 0) return turns;
	}
	// Anthropic messages: {content:[...]}.
	if (Array.isArray(response.content) && response.content.every((p) => isRecord(p) && typeof p.type === "string")) {
		return messageToTurn({ role: "assistant", content: response.content }, "resp");
	}
	// Responses API: {output:[...]}.
	if (Array.isArray(response.output)) {
		const turns: Turn[] = [];
		response.output.forEach((item, i) => {
			if (!isRecord(item)) return;
			if (item.type === "message" || item.role !== undefined) {
				turns.push(...messageToTurn({ ...item, role: item.role ?? "assistant" }, `o${i}`));
			} else if (item.type === "function_call") {
				turns.push({
					id: `o${i}`,
					role: "assistant",
					toolCalls: [{
						id: typeof item.call_id === "string" ? item.call_id : typeof item.id === "string" ? item.id : "",
						name: typeof item.name === "string" ? item.name : "tool",
						args: typeof item.arguments === "string" ? item.arguments : JSON.stringify(item.arguments ?? {}),
					}],
					text: "",
				});
			}
		});
		if (turns.length > 0) return turns;
	}
	// Error body or unknown shape: surface a single muted turn.
	const err = isRecord(response.error) ? response.error : null;
	if (err !== null) {
		const msg = typeof err.message === "string" ? err.message : JSON.stringify(err);
		return [{ id: "err", role: "system", text: `Upstream error: ${msg}` }];
	}
	return [];
}

export function buildConversation(
	clientRequest: unknown,
	clientResponse: unknown,
): { request: Turn[]; reply: Turn[] } {
	return { request: requestTurns(clientRequest), reply: responseTurns(clientResponse) };
}

function pretty(value: unknown): string {
	try {
		return JSON.stringify(value, null, 2);
	} catch {
		return String(value);
	}
}

export function payloadSections(artifact: {
	clientRequest: unknown;
	attempts: ReadonlyArray<{ upstreamRequest: unknown; upstreamResponse: unknown }>;
	clientResponse: unknown;
}): PayloadSection[] {
	const sections: PayloadSection[] = [];
	const push = (key: string, title: string, value: unknown) => {
		const omitted = typeof value === "string" && value.startsWith("[omitted:");
		let cached: { json: string } | null = null;
		const json = omitted ? null : () => {
			if (cached === null) cached = { json: pretty(value) };
			return cached.json;
		};
		sections.push({ key, title, json, omitted });
	};
	push("client-request", "Client request", artifact.clientRequest);
	artifact.attempts.forEach((attempt, i) => {
		push(`attempt-${i}-request`, `Attempt ${i + 1} · upstream request`, attempt.upstreamRequest);
		push(`attempt-${i}-response`, `Attempt ${i + 1} · upstream response`, attempt.upstreamResponse);
	});
	push("client-response", "Client response", artifact.clientResponse);
	return sections;
}
