import { test } from "node:test";
import assert from "node:assert/strict";
import {
	translateRequest,
	upstreamCodecs,
	type ChatRequest,
} from "../../src/protocols/index.ts";
import {
	antigravityEnvelope,
	stableSessionId,
	type AntigravityContext,
} from "../../src/protocols/antigravity.ts";

type Rec = Record<string, unknown>;

function asRec(v: unknown): Rec {
	return v as Rec;
}

const CTX: AntigravityContext = {
	projectId: "proj-123",
	sessionId: "sess-abc",
	requestId: "req-1",
};

test("antigravity envelope wraps and unwraps", () => {
	const geminiRequest = {
		contents: [{ role: "user", parts: [{ text: "hi" }] }],
		generationConfig: { temperature: 0.5 },
		safetySettings: [{ category: "HARM_CATEGORY_HARASSMENT", threshold: "OFF" }],
		toolConfig: { functionCallingConfig: { mode: "AUTO" } },
	};
	const envelope = asRec(
		antigravityEnvelope(geminiRequest, "gemini-3-flash", CTX),
	);

	assert.equal(envelope.project, "proj-123");
	assert.equal(envelope.model, "gemini-3-flash");
	assert.equal(envelope.requestType, "agent");
	assert.equal(envelope.requestId, "req-1");
	assert.equal(envelope.userAgent, "antigravity");

	const request = asRec(envelope.request);
	assert.equal(request.sessionId, "sess-abc");
	assert.equal(request.safetySettings, undefined);
	assert.deepEqual(request.contents, geminiRequest.contents);
	assert.deepEqual(request.generationConfig, geminiRequest.generationConfig);
	assert.deepEqual(request.toolConfig, geminiRequest.toolConfig);
	assert.equal(request.model, undefined);

	const chat = upstreamCodecs.antigravity.requestToChat(envelope) as ChatRequest;
	const messages = chat.messages as Rec[];
	assert.equal(asRec(messages[0]).role, "user");
	assert.equal(asRec(messages[0]).content, "hi");
});

test("antigravity never rewrites model", () => {
	const chat: ChatRequest = {
		model: "old",
		messages: [{ role: "user", content: "hi" }],
	};
	for (const model of [
		"not-a-real-model-xyz",
		"gemini-3.1-pro-high",
		"vendor/model@v2/extra",
	]) {
		const envelope = asRec(
			upstreamCodecs.antigravity.requestFromChat(chat, model, CTX),
		);
		assert.equal(envelope.model, model);
		assert.equal(asRec(envelope.request).model, undefined);
	}
});

test("stableSessionId is stable and differs per conversation", () => {
	const first = { messages: [{ role: "user", content: "hello there" }] };
	const same = {
		messages: [
			{ role: "system", content: "sys" },
			{ role: "user", content: "hello there" },
			{ role: "assistant", content: "hi" },
			{ role: "user", content: "again" },
		],
	};
	const other = { messages: [{ role: "user", content: "different" }] };

	const id = stableSessionId(first);
	assert.match(id, /^[0-9a-f]{32}$/);
	assert.equal(stableSessionId(same), id);
	assert.notEqual(stableSessionId(other), id);
});

test("translateRequest chat to antigravity carries ctx fields and strips safetySettings", () => {
	const chat: ChatRequest = {
		model: "old",
		messages: [{ role: "user", content: "hi" }],
	};
	const out = asRec(
		translateRequest("openai-chat", "antigravity", chat, "gemini-3-flash", CTX),
	);
	assert.equal(out.project, "proj-123");
	assert.equal(out.requestId, "req-1");
	assert.equal(out.model, "gemini-3-flash");
	const request = asRec(out.request);
	assert.equal(request.sessionId, "sess-abc");
	assert.equal(request.safetySettings, undefined);

	const geminiOut = asRec(
		translateRequest("openai-chat", "gemini", chat, "gemini-3-flash"),
	);
	assert.ok(Array.isArray(geminiOut.safetySettings));
	assert.equal(geminiOut.model, "gemini-3-flash");
});
