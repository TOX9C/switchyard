// Rewrites an OpenAI-chat upstream request after a stream was dropped
// mid-answer, so the retry continues the turn instead of repeating it.
//
// NVIDIA delivers a tool call only once its arguments are fully generated
// and closes a stream after ~300 s of silence, so a large tool call is lost
// every time. Replaying the dropped request 2026-11-29: the unchanged request
// was cut again at 300.0 s; with this note all three samples wrote one file
// of 9–12 k chars and finished in 128–193 s.

export const TRUNCATION_NOTE =
	"[switchyard] Your previous response was cut off and any tool call in it was lost: the upstream provider only " +
	"delivers a tool call after its arguments are fully generated, and it drops the connection after about 5 minutes " +
	"without output. Retry now, but keep every tool call's arguments under about 8,000 characters: make one tool " +
	"call per response, and write a large file in pieces (create it with the first part, then append or edit the " +
	"rest in later calls).";

export type RetryWith = { assistantContent: string | null };

type ChatMessage = Readonly<Record<string, unknown>>;

// Returns a new request body; the original is left untouched. Bodies that
// are not chat requests are returned as-is.
export function withTruncationNote(body: unknown, retry: RetryWith): unknown {
	if (typeof body !== "object" || body === null || Array.isArray(body)) return body;
	const messages = (body as { messages?: unknown }).messages;
	if (!Array.isArray(messages)) return body;
	const partial: ChatMessage[] =
		retry.assistantContent === null ? [] : [{ role: "assistant", content: retry.assistantContent }];
	return {
		...body,
		messages: [...(messages as ChatMessage[]), ...partial, { role: "user", content: TRUNCATION_NOTE }],
	};
}
