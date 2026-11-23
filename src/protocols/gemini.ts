import { createHash } from "node:crypto";
import type { DirectError } from "../domain/errors.ts";
import type { SseEvent } from "./sse.ts";
import type { ChatRequest, ProtocolCodec, Usage } from "./index.ts";
import { arr, rec, str, type Rec } from "./util.ts";
import { requestFromChat, requestToChat } from "./gemini/request.ts";
import {
	responseFromChat,
	responseToChat,
	usageFromGemini,
} from "./gemini/response.ts";
import { geminiStreamToChat } from "./gemini/stream-to-chat.ts";
import { chatStreamToGemini } from "./gemini/stream-from-chat.ts";

function geminiErrorStatus(status: number): string {
	switch (status) {
		case 400:
			return "INVALID_ARGUMENT";
		case 401:
			return "UNAUTHENTICATED";
		case 403:
			return "PERMISSION_DENIED";
		case 404:
			return "NOT_FOUND";
		case 408:
			return "DEADLINE_EXCEEDED";
		case 429:
			return "RESOURCE_EXHAUSTED";
		case 499:
			return "CANCELLED";
		default:
			return status >= 500 ? "INTERNAL" : "UNKNOWN";
	}
}

export function firstUserText(chat: ChatRequest): string {
	for (const msgRaw of arr(chat.messages)) {
		const m = rec(msgRaw);
		if (str(m.role) !== "user") continue;
		const content = m.content;
		if (typeof content === "string") return content;
		const texts: string[] = [];
		for (const partRaw of arr(content)) {
			const p = rec(partRaw);
			const type = str(p.type);
			if (type === "text" || type === "input_text" || type === "output_text") {
				texts.push(str(p.text));
			}
		}
		return texts.join("");
	}
	return "";
}

export function stableSessionId(chat: ChatRequest): string {
	return createHash("sha256").update(firstUserText(chat)).digest("hex").slice(0, 32);
}

export const geminiCodec: ProtocolCodec = {
	requestToChat,
	requestFromChat,
	responseToChat,
	responseFromChat,
	streamToChat: geminiStreamToChat,
	streamFromChat: (model: string) => chatStreamToGemini(model),

	errorBody(e: DirectError): unknown {
		return {
			error: {
				code: e.status,
				message: e.message,
				status: geminiErrorStatus(e.status),
			},
		};
	},

	extractUsage(event: SseEvent): Usage | null {
		if (event.data === "[DONE]") return null;
		try {
			let payload = event.data;
			if (payload.trimStart().startsWith("data:")) {
				payload = payload
					.split("\n")
					.map((line) => (line.startsWith("data:") ? line.slice(5).replace(/^ /, "") : line))
					.join("\n");
			}
			const data = rec(JSON.parse(payload));
			return usageFromGemini(data.usageMetadata);
		} catch {
			return null;
		}
	},
};
