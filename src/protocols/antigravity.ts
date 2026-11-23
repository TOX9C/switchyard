import { randomUUID } from "node:crypto";
import type { DirectError } from "../domain/errors.ts";
import type { SseEvent } from "./sse.ts";
import type {
	ChatChunk,
	ChatRequest,
	ProtocolCodec,
	StreamTransform,
	Usage,
} from "./index.ts";
import { rec, type Rec } from "./util.ts";
import { geminiCodec, stableSessionId } from "./gemini.ts";

export { stableSessionId };

export type AntigravityContext = {
	projectId: string;
	sessionId: string;
	requestId: string;
};

export function antigravityEnvelope(
	geminiRequest: unknown,
	model: string,
	ctx: AntigravityContext,
): unknown {
	const inner = rec(geminiRequest);
	const request: Rec = { ...inner, sessionId: ctx.sessionId };
	delete request.model;
	delete request.safetySettings;
	return {
		project: ctx.projectId,
		model,
		requestType: "agent",
		requestId: ctx.requestId,
		userAgent: "antigravity",
		request,
	};
}

function unwrapEnvelope(body: unknown): unknown {
	const b = rec(body);
	const inner = b.request;
	return typeof inner === "object" && inner !== null ? inner : body;
}

export const antigravityCodec: ProtocolCodec & {
	requestFromChat(
		chat: ChatRequest,
		model: string,
		ctx?: AntigravityContext,
	): unknown;
} = {
	requestToChat(body: unknown): ChatRequest {
		return geminiCodec.requestToChat(unwrapEnvelope(body));
	},

	requestFromChat(
		chat: ChatRequest,
		model: string,
		ctx?: AntigravityContext,
	): unknown {
		const geminiRequest = geminiCodec.requestFromChat(chat, model);
		return antigravityEnvelope(
			geminiRequest,
			model,
			ctx ?? {
				projectId: "",
				sessionId: stableSessionId(chat),
				requestId: randomUUID(),
			},
		);
	},

	responseToChat(json: unknown) {
		const j = rec(json);
		const inner = j.response;
		return geminiCodec.responseToChat(
			typeof inner === "object" && inner !== null ? inner : json,
		);
	},

	responseFromChat(chat: Record<string, unknown>, model: string): unknown {
		return { response: geminiCodec.responseFromChat(chat, model) };
	},

	streamToChat(): StreamTransform<SseEvent, ChatChunk> {
		return geminiCodec.streamToChat();
	},

	streamFromChat(model: string): StreamTransform<ChatChunk, SseEvent> {
		return geminiCodec.streamFromChat(model);
	},

	errorBody(e: DirectError): unknown {
		return geminiCodec.errorBody(e);
	},

	extractUsage(event: SseEvent): Usage | null {
		return geminiCodec.extractUsage(event);
	},
};
