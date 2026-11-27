import assert from "node:assert/strict";
import { test } from "node:test";
import { accountId, modelId, providerId } from "../../src/domain/ids.ts";
import { sealedSecret } from "../../src/domain/account.ts";
import { createAntigravityExecutor, stableSessionId } from "../../src/providers/antigravity.ts";
import { ANTIGRAVITY_USER_AGENT } from "../../src/oauth/public-clients.ts";
import type { Credential, ExecuteContext, UpstreamCall } from "../../src/providers/types.ts";
import type { OAuthFetch } from "../../src/oauth/http.ts";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

const CREDENTIAL: Credential = {
	kind: "oauth",
	accessToken: "agy-token",
	refreshToken: "rt",
	expiresAt: null,
	meta: { project_id: "proj-9", email: "dev@example.com" },
};

function ctx(credential: Credential = CREDENTIAL): ExecuteContext {
	return {
		account: {
			id: accountId("acc-1"),
			provider: providerId("antigravity"),
			label: "agy",
			priority: 0,
			enabled: true,
			secret: sealedSecret("sealed"),
		},
		credential: async () => credential,
		signal: new AbortController().signal,
	};
}

function call(overrides: Partial<UpstreamCall> = {}): UpstreamCall {
	return {
		protocol: "gemini",
		model: modelId("gemini-3-pro"),
		body: {
			contents: [{ role: "user", parts: [{ text: "hello" }] }],
			generationConfig: { thinkingConfig: { thinkingLevel: "XHIGH" } },
		},
		stream: false,
		sessionId: "sess-1",
		...overrides,
	};
}

async function readAll(stream: ReadableStream<Uint8Array> | null): Promise<string> {
	assert.ok(stream !== null);
	return await new Response(stream).text();
}

test("execute wraps the Gemini body in the Antigravity envelope", async () => {
	const requests: { url: string; headers: Record<string, string>; body: string }[] = [];
	const fetchImpl: OAuthFetch = async (url, init) => {
		requests.push({ url, headers: init.headers, body: String(init.body) });
		return new Response(JSON.stringify({ response: { candidates: [{ content: { parts: [{ text: "hi" }] } }] } }), {
			status: 200,
			headers: { "content-type": "application/json" },
		});
	};
	const executor = createAntigravityExecutor({ fetch: fetchImpl });
	const res = await executor.execute(call(), ctx());
	assert.equal(res.status, 200);
	assert.equal(requests.length, 1);
	const req = requests[0];
	assert.equal(req.url, "https://daily-cloudcode-pa.googleapis.com/v1internal:generateContent");
	assert.equal(req.headers.authorization, "Bearer agy-token");
	assert.equal(req.headers["user-agent"], ANTIGRAVITY_USER_AGENT);

	const envelope = JSON.parse(req.body) as Record<string, unknown>;
	assert.equal(envelope.project, "proj-9");
	assert.equal(envelope.model, "gemini-3-pro");
	assert.equal(envelope.requestType, "agent");
	assert.equal(envelope.userAgent, "antigravity");
	assert.equal(typeof envelope.requestId, "string");
	const request = envelope.request as Record<string, unknown>;
	assert.equal(request.sessionId, "sess-1");
	assert.equal(request.model, undefined);
	assert.equal(request.safetySettings, undefined);
	const generationConfig = request.generationConfig as Record<string, unknown>;
	const thinkingConfig = generationConfig.thinkingConfig as Record<string, unknown>;
	assert.equal(thinkingConfig.thinkingLevel, "high");

	// Non-stream response is unwrapped to plain Gemini JSON.
	const text = await readAll(res.body);
	assert.deepEqual(JSON.parse(text), { candidates: [{ content: { parts: [{ text: "hi" }] } }] });
});

test("streaming requests hit streamGenerateContent and unwrap each SSE data line", async () => {
	const urls: string[] = [];
	const sse =
		'data: {"response":{"candidates":[{"content":{"parts":[{"text":"a"}]}}]}}\n\n' +
		'data: {"response":{"candidates":[{"content":{"parts":[{"text":"b"}]}}],"usageMetadata":{"totalTokenCount":3}}}\n\n' +
		"data: [DONE]\n\n";
	const fetchImpl: OAuthFetch = async (url) => {
		urls.push(url);
		return new Response(encoder.encode(sse), { status: 200, headers: { "content-type": "text/event-stream" } });
	};
	const executor = createAntigravityExecutor({ fetch: fetchImpl });
	const res = await executor.execute(call({ stream: true }), ctx());
	assert.equal(res.status, 200);
	assert.equal(urls[0], "https://daily-cloudcode-pa.googleapis.com/v1internal:streamGenerateContent?alt=sse");
	const text = await readAll(res.body);
	const lines = text.split("\n").filter((l) => l.startsWith("data:"));
	assert.equal(lines.length, 3);
	assert.deepEqual(JSON.parse(lines[0].slice(5).trim()), { candidates: [{ content: { parts: [{ text: "a" }] } }] });
	assert.deepEqual(JSON.parse(lines[1].slice(5).trim()).usageMetadata, { totalTokenCount: 3 });
	assert.equal(lines[2].slice(5).trim(), "[DONE]");
	assert.ok(!text.includes('"response"'));
});

test("image models use the image_gen request type", async () => {
	const bodies: string[] = [];
	const fetchImpl: OAuthFetch = async (_url, init) => {
		bodies.push(String(init.body));
		return new Response("{}", { status: 200 });
	};
	const executor = createAntigravityExecutor({ fetch: fetchImpl });
	await executor.execute(call({ model: modelId("gemini-3.1-flash-image") }), ctx());
	const envelope = JSON.parse(bodies[0]) as Record<string, unknown>;
	assert.equal(envelope.requestType, "image_gen");
	assert.ok(String(envelope.requestId).startsWith("image_gen/"));
});

test("non-2xx responses pass through unwrapped", async () => {
	const errorBody = JSON.stringify({ error: { code: 429, message: "quota" } });
	const fetchImpl: OAuthFetch = async () =>
		new Response(errorBody, { status: 429, headers: { "content-type": "application/json" } });
	const executor = createAntigravityExecutor({ fetch: fetchImpl });
	const res = await executor.execute(call(), ctx());
	assert.equal(res.status, 429);
	assert.equal(await readAll(res.body), errorBody);
});

test("stableSessionId hashes the first user text", () => {
	const id = stableSessionId({ contents: [{ role: "user", parts: [{ text: "hello" }] }] });
	assert.equal(id.length, 32);
	assert.match(id, /^[0-9a-f]+$/);
});

test("listModels returns the fetchAvailableModels keys", async () => {
	const fetchImpl: OAuthFetch = async (url, init) => {
		assert.equal(url, "https://daily-cloudcode-pa.googleapis.com/v1internal:fetchAvailableModels");
		assert.deepEqual(JSON.parse(String(init.body)), { project: "proj-9" });
		return jsonResponse(200, { models: { "gemini-3-pro": {}, "claude-sonnet-4-6": {} } });
	};
	const executor = createAntigravityExecutor({ fetch: fetchImpl });
	const models = await executor.listModels(ctx());
	assert.deepEqual(models.map(String).sort(), ["claude-sonnet-4-6", "gemini-3-pro"]);
});

function jsonResponse(status: number, body: unknown): Response {
	return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}
