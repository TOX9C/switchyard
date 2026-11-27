// openai-chat -> openai-chat passthrough translator.
// The request and response bodies pass through unchanged; the stream
// translator forwards SSE events verbatim while detecting termination
// ([DONE] or a choice finish_reason) and capturing usage.

import { get, isObject, parseJson } from "./json.ts";
import type { RawUsage, StreamEnd, StreamTranslator, TranslateContext, Translator } from "../types.ts";
import type { SseEvent } from "../sse.ts";

class OpenAIChatStreamTranslator implements StreamTranslator {
	private terminated = false;
	private lastUsage: unknown = null;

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
		try {
			const root = JSON.parse(payload);
			if (isObject(root)) {
				const usage = root["usage"];
				if (usage !== undefined && usage !== null) this.lastUsage = usage;
				const choices = root["choices"];
				if (Array.isArray(choices)) {
					for (const c of choices) {
						const fr = get(c, "finish_reason");
						if (fr !== null && fr !== undefined) this.terminated = true;
					}
				}
			}
		} catch {
			// non-JSON data passes through untouched
		}
		return [event];
	}

	finish(): StreamEnd {
		const usage: RawUsage | null = this.lastUsage !== null ? { protocol: "openai-chat", usage: this.lastUsage } : null;
		return { events: [], terminated: this.terminated, usage };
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
