import type { DirectError } from "../domain/errors.ts";
import type { SseEvent } from "./sse.ts";
import type { ProtocolCodec, Usage } from "./index.ts";
import { requestFromChat, requestToChat } from "./anthropic/request.ts";
import { responseFromChat, responseToChat, usageFromAnthropic } from "./anthropic/response.ts";
import { anthropicStreamToChat } from "./anthropic/stream-to-chat.ts";
import { chatStreamToAnthropic } from "./anthropic/stream-from-chat.ts";
import { rec, str, type Rec } from "./util.ts";

export const anthropicCodec: ProtocolCodec = {
	requestToChat,
	requestFromChat,
	responseToChat,
	responseFromChat,
	streamToChat: anthropicStreamToChat,
	streamFromChat: chatStreamToAnthropic,

	errorBody(e: DirectError): unknown {
		const type =
			e.status === 400
				? "invalid_request_error"
				: e.status === 401
					? "authentication_error"
					: e.status === 403
						? "permission_error"
						: e.status === 404
							? "not_found_error"
							: e.status === 429
								? "rate_limit_error"
								: "api_error";
		return { type: "error", error: { type, message: e.message } };
	},

	extractUsage(event: SseEvent): Usage | null {
		let data: Rec;
		try {
			data = rec(JSON.parse(event.data));
		} catch {
			return null;
		}
		const type = str(data.type);
		if (type === "message_start") {
			return usageFromAnthropic(rec(rec(data.message).usage));
		}
		if (type === "message_delta") {
			return usageFromAnthropic(data.usage);
		}
		return null;
	},
};
