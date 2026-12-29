import assert from "node:assert/strict";
import { test } from "node:test";
import { streamErrorEvent } from "../../src/pipeline/errors.ts";

const QUEUE = 'router policy class "default" queue max_wait_ms limit reached (current=15000, limit=15000)';

// OMP decides whether to retry a failed stream from the error event alone:
// a numeric status, or a code it knows (service_unavailable), marks it
// transient. Without either, NVIDIA's queue message reads as permanent.
test("openai-chat stream error carries the HTTP status and a retryable code", () => {
	const event = streamErrorEvent("openai-chat", 503, QUEUE, 0, false);
	const body = JSON.parse(event.data) as { error: Record<string, unknown> };
	assert.equal(body.error.status, 503);
	assert.equal(body.error.code, "service_unavailable");
	assert.equal(body.error.message, QUEUE);
});

test("openai-chat stream error keeps the status for other upstream failures", () => {
	for (const status of [429, 500, 502, 529]) {
		const body = JSON.parse(streamErrorEvent("openai-chat", status, "x", 0, false).data) as { error: Record<string, unknown> };
		assert.equal(body.error.status, status);
	}
});

test("openai stream errors expose an absolute reset time for rate limits", () => {
	const resetAt = 1_800_000_000;
	const chat = JSON.parse(streamErrorEvent("openai-chat", 429, "limited", 0, false, resetAt).data) as {
		error: Record<string, unknown>;
	};
	assert.equal(chat.error.resets_at, resetAt);

	const responses = JSON.parse(streamErrorEvent("openai-responses", 429, "limited", 0, true, resetAt).data) as {
		response: { error: Record<string, unknown> };
	};
	assert.equal(responses.response.error.resets_at, resetAt);
});

test("non-rate-limit stream errors do not expose a reset time", () => {
	const body = JSON.parse(streamErrorEvent("openai-chat", 503, "busy", 0, false, 1_800_000_000).data) as {
		error: Record<string, unknown>;
	};
	assert.equal("resets_at" in body.error, false);
});
