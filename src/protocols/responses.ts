import type { DirectError } from "../domain/errors.ts";
import type { SseEvent } from "./sse.ts";
import type { ProtocolCodec, Usage } from "./index.ts";
import { requestFromChat, requestToChat } from "./responses/request.ts";
import {
	responseFromChat,
	responseToChat,
	usageFromResponses,
} from "./responses/response.ts";
import { responsesStreamToChat } from "./responses/stream-to-chat.ts";
import { chatStreamToResponses } from "./responses/stream-from-chat.ts";
import { rec, str, type Rec } from "./util.ts";

export const responsesCodec: ProtocolCodec = {
	requestToChat,
	requestFromChat,
	responseToChat,
	responseFromChat,
	streamToChat: responsesStreamToChat,
	streamFromChat: chatStreamToResponses,

	errorBody(e: DirectError): unknown {
		return { error: { message: e.message, code: e.code } };
	},

	extractUsage(event: SseEvent): Usage | null {
		let data: Rec;
		try {
			data = rec(JSON.parse(event.data));
		} catch {
			return null;
		}
		const type = str(data.type);
		if (
			type === "response.completed" ||
			type === "response.incomplete" ||
			type === "response.failed"
		) {
			return usageFromResponses(rec(data.response).usage);
		}
		return null;
	},
};
