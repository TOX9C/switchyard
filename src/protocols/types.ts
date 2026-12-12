import type { SseEvent } from "./sse.ts";

// Wire formats. Antigravity speaks Gemini inside an envelope; its executor
// wraps and unwraps, so translators only target "gemini".
export type Protocol = "openai-chat" | "openai-responses" | "anthropic" | "gemini";
export type ClientProtocol = "openai-chat" | "openai-responses" | "anthropic";

export type TranslateContext = {
	model: string;
	stream: boolean;
	// The client's original request body, reused across attempts. Response and
	// stream translators use it to restore tool details and echo request metadata.
	clientRequest?: unknown;
};

// Raw usage as the upstream reported it. Token accounting reads it later.
export type RawUsage = { protocol: Protocol; usage: unknown };

export type StreamEnd = {
	events: SseEvent[];
	// True when the upstream sent its terminal frame ([DONE], message_stop,
	// response.completed, Gemini finishReason). False means stream_truncated.
	terminated: boolean;
	usage: RawUsage | null;
};

export interface StreamTranslator {
	// True only when the wire protocol guarantees there are no usage trailers.
	readonly complete?: boolean;
	push(event: SseEvent): SseEvent[];
	finish(): StreamEnd;
	// When the client has seen only reasoning so far, a failed attempt can be
	// replayed on another account: returns the events that tell the client a
	// retry follows. Null (or absent) means the output cannot be replayed.
	replayNotice?(reason: string): SseEvent[] | null;
	// When the client has seen answer text but no tool call, a dropped
	// attempt can continue on another account: returns that text so the next
	// request carries it as the assistant's turn. Null means it cannot.
	continuation?(): { content: string } | null;
}

export interface Translator {
	readonly from: ClientProtocol;
	readonly to: Protocol;
	request(body: unknown, ctx: TranslateContext): unknown;
	response(body: unknown, ctx: TranslateContext): { body: unknown; usage: RawUsage | null };
	stream(ctx: TranslateContext): StreamTranslator;
}
