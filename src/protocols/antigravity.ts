import { DirectError } from "../domain/errors.ts";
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

// Antigravity's Gemini models answer 400 to thinking levels MINIMAL, XHIGH and
// NONE but accept low/medium/high/max (measured 2026-11-26), so map each
// rejected effort to the nearest accepted one. Gemini's own API takes MINIMAL,
// so this belongs here rather than in the shared Gemini codec.
const EFFORT_CLAMP: Readonly<Record<string, string>> = {
	minimal: "low",
	none: "low",
	xhigh: "high",
};

function clampEffort(chat: ChatRequest): ChatRequest {
	const effort = chat.reasoning_effort;
	if (typeof effort !== "string") return chat;
	const clamped = EFFORT_CLAMP[effort.toLowerCase()];
	return clamped === undefined ? chat : { ...chat, reasoning_effort: clamped };
}

function unwrapEnvelope(body: unknown): unknown {
	const b = rec(body);
	const inner = b.request;
	return typeof inner === "object" && inner !== null ? inner : body;
}

// Antigravity wraps each stream payload as {"response": <gemini payload>}.
function unwrapStreamEvent(e: SseEvent): SseEvent {
	if (e.data === "[DONE]") return e;
	try {
		const inner = rec(JSON.parse(e.data)).response;
		return typeof inner === "object" && inner !== null ? { ...e, data: JSON.stringify(inner) } : e;
	} catch {
		return e;
	}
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
		const geminiRequest = geminiCodec.requestFromChat(clampEffort(chat), model);
		if (ctx === undefined || ctx.projectId === "") {
			throw new DirectError(500, "UPSTREAM_ERROR", "Antigravity request needs a context with a project ID");
		}
		return antigravityEnvelope(geminiRequest, model, ctx);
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
		const inner = geminiCodec.streamToChat();
		return {
			push: (e) => inner.push(unwrapStreamEvent(e)),
			end: () => inner.end(),
		};
	},

	streamFromChat(model: string): StreamTransform<ChatChunk, SseEvent> {
		return geminiCodec.streamFromChat(model);
	},

	errorBody(e: DirectError): unknown {
		return geminiCodec.errorBody(e);
	},

	extractUsage(event: SseEvent): Usage | null {
		return geminiCodec.extractUsage(unwrapStreamEvent(event));
	},
};
