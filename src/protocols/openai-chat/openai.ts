// openai-chat -> openai-chat passthrough translator.
// The request and response bodies pass through unchanged; the stream
// translator forwards SSE events verbatim while detecting termination
// ([DONE] or a choice finish_reason) and capturing usage.

import { get, isObject, parseJson } from "./json.ts";
import type { RawUsage, StreamEnd, StreamTranslator, TranslateContext, Translator } from "../types.ts";
import type { SseEvent } from "../sse.ts";

type PendingToolCall = {
	readonly choiceIndex: number;
	readonly id: string;
	readonly name: string;
	readonly args: string;
};

// Delta keys that carry no answer: a stream that has only sent these can be
// replayed without the client seeing a duplicated answer.
const NON_ANSWER_DELTA_KEYS: ReadonlySet<string> = new Set(["role", "reasoning_content", "reasoning"]);

function isFilled(value: unknown): boolean {
	return value !== undefined && value !== null && value !== "";
}

function isCompleteToolCall(call: PendingToolCall): boolean {
	if (call.id === "" || call.name === "") return false;
	try {
		return isObject(JSON.parse(call.args));
	} catch {
		return false;
	}
}

class OpenAIChatStreamTranslator implements StreamTranslator {
	private terminated = false;
	private lastUsage: unknown = null;
	private toolCalls: ReadonlyMap<string, PendingToolCall> = new Map();
	private lastChunk: Record<string, unknown> | null = null;
	private lastToolChunk: Record<string, unknown> | null = null;
	private endsOnToolCall = false;
	private answered = false;
	// Set when the client saw output a continuation cannot reproduce:
	// non-JSON data, extra choices, or answer fields other than content.
	private opaque = false;
	private content = "";

	push(event: SseEvent): SseEvent[] {
		const data = event.data.trim();
		if (data === "[DONE]") {
			this.terminated = true;
			return [event];
		}
		let payload = data;
		if (payload.startsWith("data:")) payload = payload.slice(5).trim();
		if (payload === "" || payload === "[DONE]") {
			if (payload === "[DONE]") this.terminated = true;
			return payload === "" ? [] : [event];
		}
		let root: unknown;
		try {
			root = JSON.parse(payload);
		} catch {
			// Non-JSON data passes through untouched, and we can no longer
			// tell what the client saw.
			this.answered = true;
			this.opaque = true;
			return [event];
		}
		if (isObject(root)) this.observe(root);
		return [event];
	}

	private observe(root: Record<string, unknown>): void {
		this.lastChunk = root;
		const usage = root["usage"];
		if (usage !== undefined && usage !== null) this.lastUsage = usage;
		const choices = root["choices"];
		if (!Array.isArray(choices)) return;
		for (const c of choices) {
			const fr = get(c, "finish_reason");
			if (fr !== null && fr !== undefined) this.terminated = true;
			const choiceIndex = typeof get(c, "index") === "number" ? (get(c, "index") as number) : 0;
			const delta = get(c, "delta");
			if (isObject(delta)) {
				for (const [key, value] of Object.entries(delta)) {
					if (NON_ANSWER_DELTA_KEYS.has(key) || !isFilled(value)) continue;
					this.answered = true;
					if (key !== "content" && key !== "tool_calls") this.opaque = true;
				}
				const text = delta["content"];
				if (typeof text === "string") {
					if (choiceIndex === 0) this.content += text;
					else if (text !== "") this.opaque = true;
				}
			}
			const calls = get(delta, "tool_calls");
			if (Array.isArray(calls)) {
				this.endsOnToolCall = true;
				this.lastToolChunk = root;
				this.toolCalls = calls.reduce(
					(acc: Map<string, PendingToolCall>, raw: unknown) => {
						const toolIndex = typeof get(raw, "index") === "number" ? (get(raw, "index") as number) : 0;
						const key = `${choiceIndex}:${toolIndex}`;
						const prev = acc.get(key) ?? { choiceIndex, id: "", name: "", args: "" };
						const id = get(raw, "id");
						const name = get(raw, "function.name");
						const args = get(raw, "function.arguments");
						return new Map(acc).set(key, {
							choiceIndex,
							id: typeof id === "string" ? id : prev.id,
							name: typeof name === "string" ? name : prev.name,
							args: typeof args === "string" ? prev.args + args : prev.args,
						});
					},
					new Map(this.toolCalls),
				);
			} else if (isFilled(get(delta, "content")) || isFilled(get(delta, "reasoning_content"))) {
				this.endsOnToolCall = false;
			}
		}
	}

	replayNotice(reason: string): SseEvent[] | null {
		if (this.answered || this.terminated) return null;
		const chunk = {
			id: this.lastChunk?.["id"] ?? "chatcmpl-switchyard",
			object: "chat.completion.chunk",
			created: this.lastChunk?.["created"] ?? Math.floor(Date.now() / 1000),
			model: this.lastChunk?.["model"] ?? "",
			choices: [
				{ index: 0, delta: { reasoning_content: `\n\n[switchyard: ${reason}; retrying]\n\n` }, finish_reason: null },
			],
		};
		return [{ event: null, data: JSON.stringify(chunk) }];
	}

	continuation(): { content: string } | null {
		if (this.terminated || this.opaque || this.toolCalls.size > 0 || this.content === "") return null;
		return { content: this.content };
	}

	finish(): StreamEnd {
		const usage: RawUsage | null = this.lastUsage !== null ? { protocol: "openai-chat", usage: this.lastUsage } : null;
		return { events: this.recoverToolCallEnd(), terminated: this.terminated, usage };
	}

	// Some OpenAI-compatible upstreams (NVIDIA Kimi) close cleanly after the
	// final tool argument but omit finish_reason and [DONE]. Recover only
	// when every call is complete; partial arguments stay stream_truncated.
	private recoverToolCallEnd(): SseEvent[] {
		if (this.terminated || !this.endsOnToolCall || this.lastToolChunk === null) return [];
		const calls = [...this.toolCalls.values()];
		if (calls.length === 0 || !calls.every(isCompleteToolCall)) return [];
		const choiceIndexes = [...new Set(calls.map((call) => call.choiceIndex))];
		const choices = choiceIndexes.map((index) => ({ index, delta: {}, finish_reason: "tool_calls" }));
		this.terminated = true;
		return [
			{ event: null, data: JSON.stringify({ ...this.lastToolChunk, choices }) },
			{ event: null, data: "[DONE]" },
		];
	}
}

export const openaiChatTranslator: Translator = {
	from: "openai-chat",
	to: "openai-chat",
	request(_body, _ctx) {
		return _body;
	},
	response(body, _ctx) {
		const parsed = typeof body === "string" ? parseJson(body) : body;
		const usageRaw = get(parsed, "usage");
		const usage: RawUsage | null = usageRaw !== undefined && usageRaw !== null
			? { protocol: "openai-chat", usage: usageRaw }
			: null;
		return { body, usage };
	},
	stream(_ctx): StreamTranslator {
		return new OpenAIChatStreamTranslator();
	},
};
