import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";
import { modelId, providerId } from "../../src/domain/ids.ts";
import { createDevinExecutor } from "../../src/providers/devin.ts";
import { devinRequestParts } from "../../src/providers/devin-request.ts";
import {
	bytesField,
	PbReader,
	varintField,
} from "../../src/providers/devin-proto.ts";
import {
	wrapConnectEnvelope,
	CONNECT_FLAG_END_STREAM,
} from "../../src/providers/devin-wire.ts";
import { resolveDevinChatModelUID } from "../../src/providers/devin-models.ts";
import type { Credential, ExecuteContext, UpstreamCall } from "../../src/providers/types.ts";
import type { OAuthFetch } from "../../src/oauth/http.ts";

const OAUTH: Credential = {
	kind: "oauth",
	accessToken: "devin-session-token$tok",
	refreshToken: null,
	expiresAt: null,
	meta: {},
};

function ctx(credential: Credential = OAUTH): ExecuteContext {
	return {
		account: {
			id: "acc-1" as never,
			provider: providerId("devin"),
			label: "devin",
			priority: 0,
			enabled: true,
			secret: "sealed" as never,
		},
		credential: async () => credential,
		signal: new AbortController().signal,
	};
}

function call(overrides: Partial<UpstreamCall> = {}): UpstreamCall {
	return {
		protocol: "openai-chat",
		model: modelId("swe-2"),
		body: { model: "swe-2", messages: [{ role: "user", content: "hi" }] },
		stream: false,
		sessionId: null,
		...overrides,
	};
}

function concat(parts: Uint8Array[]): Uint8Array {
	const total = parts.reduce((n, p) => n + p.length, 0);
	const out = new Uint8Array(total);
	let o = 0;
	for (const p of parts) {
		out.set(p, o);
		o += p.length;
	}
	return out;
}

// Build a Connect stream: data frames + EOS trailer.
function connectStream(frames: Uint8Array[], trailer: unknown = {}): Uint8Array {
	const parts = frames.map((f) => wrapConnectEnvelope(f));
	const trailerBytes = new TextEncoder().encode(JSON.stringify(trailer));
	parts.push(wrapConnectEnvelope(trailerBytes, CONNECT_FLAG_END_STREAM));
	return concat(parts);
}

function framePayload(fields: { text?: string; thinking?: string; stop?: number; usage?: Uint8Array }): Uint8Array {
	const parts: Uint8Array[] = [];
	if (fields.text !== undefined) parts.push(bytesField(3, fields.text));
	if (fields.thinking !== undefined) parts.push(bytesField(9, fields.thinking));
	if (fields.stop !== undefined) parts.push(varintField(5, fields.stop));
	if (fields.usage !== undefined) parts.push(bytesField(7, fields.usage));
	return concat(parts);
}

function usagePayload(prompt: number, completion: number): Uint8Array {
	return concat([varintField(2, prompt), varintField(3, completion)]);
}

function streamResponse(bytes: Uint8Array): Response {
	return new Response(bytes as unknown as BodyInit, { status: 200, headers: { "content-type": "application/connect+proto" } });
}

async function readAll(response: { body: ReadableStream<Uint8Array> | null }): Promise<string> {
	if (response.body === null) return "";
	const reader = response.body.getReader();
	const chunks: Uint8Array[] = [];
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		if (value !== undefined) chunks.push(value);
	}
	const total = chunks.reduce((n, c) => n + c.length, 0);
	const merged = new Uint8Array(total);
	let o = 0;
	for (const c of chunks) {
		merged.set(c, o);
		o += c.length;
	}
	return new TextDecoder().decode(merged);
}

function recordingFetch(handler: (url: string, init: { body?: string }) => Response) {
	const calls: { url: string; init: { method: string; headers: Record<string, string>; body?: string } }[] = [];
	const fetchImpl: OAuthFetch = async (url, init) => {
		calls.push({ url, init });
		return handler(url, init);
	};
	return { fetchImpl, calls };
}

test("execute posts Connect-RPC frames to GetChatMessage with Devin headers", async () => {
	const { fetchImpl, calls } = recordingFetch(() => streamResponse(connectStream([framePayload({ text: "ok", stop: 2 })])));
	const executor = createDevinExecutor({ fetch: fetchImpl });
	const res = await executor.execute(call(), ctx());
	assert.equal(res.status, 200);
	assert.equal(calls.length, 1);
	assert.equal(calls[0].url, "https://server.codeium.com/exa.api_server_pb.ApiServerService/GetChatMessage");
	const h = calls[0].init.headers;
	assert.equal(h["authorization"], "Basic devin-session-token$tok-devin-session-token$tok");
	assert.equal(h["content-type"], "application/connect+proto");
	assert.equal(h["connect-protocol-version"], "1");
	assert.ok(h["sentry-trace"] !== undefined);
	// Decode the Connect envelope and inspect the protobuf request.
	const body = calls[0].init.body;
	const bytes = (body as unknown) instanceof Uint8Array
		? (body as unknown as Uint8Array)
		: new TextEncoder().encode(String(body ?? ""));
	assert.equal(bytes[0], 0x00); // ConnectFlagData
	const len = new DataView(bytes.buffer, bytes.byteOffset + 1, 4).getUint32(0, false);
	const proto = bytes.subarray(5, 5 + len);
	// Top-level field 21 = chat_model_uid "swe-2-high" (default effort for swe-2).
	const r = new PbReader(proto);
	let modelUid = "";
	let sawMetadata = false;
	while (!r.done) {
		const t = r.tag();
		if (t === null) break;
		if (t.wire === 2) {
			const s = r.bytes();
			if (s === null) break;
			if (t.num === 21) modelUid = new TextDecoder().decode(s);
			if (t.num === 1) sawMetadata = true;
		} else if (!r.skip(t.wire)) break;
	}
	assert.equal(modelUid, "swe-2-high");
	assert.equal(sawMetadata, true);
	// Non-stream aggregates frames into chat.completion JSON.
	const json = JSON.parse(await readAll(res)) as {
		object: string;
		choices: { message: { role: string; content: string }; finish_reason: string }[];
	};
	assert.equal(json.object, "chat.completion");
	assert.equal(json.choices[0].message.content, "ok");
	assert.equal(json.choices[0].finish_reason, "stop");
});

test("system messages become the system prompt and tools are encoded", async () => {
	const { fetchImpl, calls } = recordingFetch(() => streamResponse(connectStream([framePayload({ text: "done" })])));
	const executor = createDevinExecutor({ fetch: fetchImpl });
	await executor.execute(
		call({
			body: {
				model: "swe-2",
				messages: [
					{ role: "system", content: "be brief" },
					{ role: "user", content: "hi" },
					{ role: "assistant", content: "hello", tool_calls: [{ id: "c1", type: "function", function: { name: "f", arguments: "{}" } }] },
					{ role: "tool", tool_call_id: "c1", content: "result" },
				],
				tools: [{ type: "function", function: { name: "f", description: "d", parameters: { type: "object" } } }],
				temperature: 0.5,
				max_tokens: 100,
			},
		}),
		ctx(),
	);
	const parts = devinRequestParts({
		messages: [
			{ role: "system", content: "be brief" },
			{ role: "user", content: "hi" },
		],
		tools: [{ type: "function", function: { name: "f", description: "d", parameters: { type: "object" } } }],
	});
	assert.equal(parts.systemPrompt, "be brief");
	assert.equal(parts.tools[0].name, "f");
	assert.equal(parts.tools[0].parameters, JSON.stringify({ type: "object" }));
	void calls;
});

test("stream calls emit chat.completion.chunk SSE", async () => {
	const frames = [
		framePayload({ text: "Hello" }),
		framePayload({ text: " world", stop: 2, usage: usagePayload(10, 5) }),
	];
	const { fetchImpl } = recordingFetch(() => streamResponse(connectStream(frames)));
	const executor = createDevinExecutor({ fetch: fetchImpl });
	const res = await executor.execute(call({ stream: true }), ctx());
	const sse = await readAll(res);
	assert.match(sse, /data: \{"id":"chatcmpl-/);
	assert.match(sse, /"content":"Hello"/);
	assert.match(sse, /"content":" world"/);
	assert.match(sse, /"finish_reason":"stop"/);
	assert.match(sse, /"prompt_tokens":10/);
	assert.ok(sse.trimEnd().endsWith("data: [DONE]"));
});

test("Devin SSE pauses Connect body reads when the caller stops reading and cancels on close", { timeout: 2_000 }, async () => {
	let pulled = 0;
	let cancelled = false;
	const frames = ["first", "second", "third", "fourth", "fifth"];
	const source = new ReadableStream<Uint8Array>({
		pull(controller) {
			const text = frames[pulled++];
			if (text !== undefined) controller.enqueue(wrapConnectEnvelope(framePayload({ text })));
		},
		cancel() { cancelled = true; },
	});
	const { fetchImpl } = recordingFetch(() => new Response(source));
	const executor = createDevinExecutor({ fetch: fetchImpl });
	const res = await executor.execute(call({ stream: true }), ctx());
	const reader = res.body!.getReader();
	await reader.read(); // assistant role
	const first = await reader.read();
	assert.match(new TextDecoder().decode(first.value), /"content":"first"/);
	await nextTurn();
	assert.ok(pulled < frames.length, "the upstream must not run ahead of the SSE reader");
	await reader.cancel();
	assert.equal(cancelled, true);
});

test("closing Devin SSE during a split frame cancels the upstream reader", { timeout: 2_000 }, async () => {
	const readingRemainder = Promise.withResolvers<void>();
	let cancelled = false;
	const frame = wrapConnectEnvelope(framePayload({ text: "first" }));
	const source = new ReadableStream<Uint8Array>({
		start(controller) { controller.enqueue(frame.subarray(0, 2)); },
		pull() { readingRemainder.resolve(); },
		cancel() { cancelled = true; },
	}, { highWaterMark: 0 });
	const { fetchImpl } = recordingFetch(() => new Response(source));
	const res = await createDevinExecutor({ fetch: fetchImpl }).execute(call({ stream: true }), ctx());
	const reader = res.body!.getReader();
	await reader.read(); // assistant role
	const pending = reader.read();
	await readingRemainder.promise;
	await reader.cancel();
	assert.deepEqual(await pending, { value: undefined, done: true });
	assert.equal(cancelled, true);
});

test("Devin refuses to complete without an intact Connect EOS trailer", { timeout: 2000 }, async () => {
	const data = wrapConnectEnvelope(framePayload({ text: "partial", stop: 2 }));
	const eos = wrapConnectEnvelope(new TextEncoder().encode("{}"), CONNECT_FLAG_END_STREAM);
	for (const trailerBytes of [0, 3, eos.length - 1]) {
		const fetchImpl: OAuthFetch = async () => {
			const chunks = [data, eos.subarray(0, trailerBytes)];
			return new Response(new ReadableStream<Uint8Array>({
				pull(controller) {
					const next = chunks.shift();
					if (next === undefined) controller.close();
					else controller.enqueue(next);
				},
			}));
		};
		const executor = createDevinExecutor({ fetch: fetchImpl });
		const unary = await executor.execute(call(), ctx());
		assert.equal(unary.status, 502);
		const failed = JSON.parse(await readAll(unary));
		assert.match(failed.error.message, /truncated|end.stream/i);
		assert.equal(failed.choices, undefined);
		const sse = await readAll(await executor.execute(call({ stream: true }), ctx()));
		assert.match(sse, /"content":"partial"/);
		assert.match(sse, /"error":/);
		assert.doesNotMatch(sse, /\[DONE\]|"finish_reason":"stop"/);
	}
});

test("Devin rejects invalid Connect EOS JSON without completing the turn", async () => {
	const data = wrapConnectEnvelope(framePayload({ text: "partial", stop: 2 }));
	for (const trailer of ['{"error":', "[]", '{"error":false}', '{"metadata":false}', '{"metadata":{"foo":[false]}}', ""]) {
		const eos = wrapConnectEnvelope(new TextEncoder().encode(trailer), CONNECT_FLAG_END_STREAM);
		const { fetchImpl } = recordingFetch(() => streamResponse(concat([data, eos])));
		const executor = createDevinExecutor({ fetch: fetchImpl });
		const unary = await executor.execute(call(), ctx());
		assert.equal(unary.status, 502, trailer);
		assert.match(JSON.parse(await readAll(unary)).error.message, /malformed Connect end-stream trailer/i);
		const sse = await readAll(await executor.execute(call({ stream: true }), ctx()));
		assert.match(sse, /"content":"partial"/);
		assert.match(sse, /"error":.*malformed Connect end-stream trailer/i);
		assert.doesNotMatch(sse, /\[DONE\]|"finish_reason":"stop"/);
	}
});

test("tool call frames become tool_calls in the completion", async () => {
	// Field 6 = tool call delta submessage {1:id,2:name,3:arguments}.
	const tc = concat([bytesField(1, "call_1"), bytesField(2, "my_tool"), bytesField(3, "{\"a\":1}")]);
	const payload = concat([bytesField(6, tc), varintField(5, 10)]);
	const { fetchImpl } = recordingFetch(() => streamResponse(connectStream([payload])));
	const executor = createDevinExecutor({ fetch: fetchImpl });
	const res = await executor.execute(call(), ctx());
	const json = JSON.parse(await readAll(res)) as {
		choices: { message: { tool_calls?: { function: { name: string; arguments: string } }[] }; finish_reason: string }[];
	};
	assert.equal(json.choices[0].message.tool_calls?.[0].function.name, "my_tool");
	assert.equal(json.choices[0].finish_reason, "tool_calls");
});

test("trailer errors surface as an error payload", async () => {
	const bytes = connectStream([], { error: { code: "resource_exhausted", message: "quota" } });
	const { fetchImpl } = recordingFetch(() => streamResponse(bytes));
	const executor = createDevinExecutor({ fetch: fetchImpl });
	const res = await executor.execute(call(), ctx());
	assert.equal(res.status, 429);
	const body = await readAll(res);
	assert.match(body, /quota/);
});

test("api-key credentials also work (session token from key)", async () => {
	const { fetchImpl, calls } = recordingFetch(() => streamResponse(connectStream([framePayload({ text: "k" })])));
	const executor = createDevinExecutor({ fetch: fetchImpl });
	await executor.execute(call(), ctx({ kind: "api-key", key: "plain-key" }));
	assert.equal(calls[0].init.headers["authorization"], "Basic plain-key-plain-key");
});

test("listModels parses GetCliModelConfigs uids and falls back when empty", async () => {
	// Response: repeated field 1 configs; each {22: uid}.
	const cfg1 = concat([bytesField(1, "SWE-2"), bytesField(22, "swe-2-high")]);
	const cfg2 = concat([bytesField(1, "Claude"), bytesField(22, "claude-opus-5-5-high")]);
	const body = concat([bytesField(1, cfg1), bytesField(1, cfg2)]);
	const { fetchImpl, calls } = recordingFetch(() => new Response(body as unknown as BodyInit, { status: 200 }));
	const executor = createDevinExecutor({ fetch: fetchImpl });
	const models = await executor.listModels(ctx());
	assert.deepEqual(models.map(String), ["swe-2-high", "claude-opus-5-5-high"]);
	assert.ok(calls[0].url.endsWith("/exa.api_server_pb.ApiServerService/GetCliModelConfigs"));

	const empty = recordingFetch(() => new Response(new Uint8Array(0), { status: 200 }));
	const fallback = await createDevinExecutor({ fetch: empty.fetchImpl }).listModels(ctx());
	assert.ok(fallback.length > 50);
	assert.ok(fallback.map(String).includes("swe-2"));
});

test("protobuf byte fields preserve UTF-8, nesting, and length boundaries", () => {
	const cases = [
		{ field: bytesField(1, "hello"), expected: [0x0a, 0x05, 0x68, 0x65, 0x6c, 0x6c, 0x6f] },
		{ field: bytesField(1, "hé🌍"), expected: [0x0a, 0x07, 0x68, 0xc3, 0xa9, 0xf0, 0x9f, 0x8c, 0x8d] },
		{ field: bytesField(3, bytesField(3, "🌍")), expected: [0x1a, 0x06, 0x1a, 0x04, 0xf0, 0x9f, 0x8c, 0x8d] },
	];
	for (const { field, expected } of cases) assert.deepEqual(field, Uint8Array.from(expected));

	for (const [length, prefix] of [
		[127, [0x0a, 0x7f]],
		[128, [0x0a, 0x80, 0x01]],
		[16383, [0x0a, 0xff, 0x7f]],
		[16384, [0x0a, 0x80, 0x80, 0x01]],
	] as const) {
		const value = "a".repeat(length);
		const field = bytesField(1, value);
		assert.deepEqual(field.subarray(0, prefix.length), Uint8Array.from(prefix));
		assert.equal(field.length, prefix.length + length);
		assert.equal(new TextDecoder().decode(field.subarray(prefix.length)), value);
	}
});

test("resolveDevinChatModelUID maps efforts to upstream UIDs", () => {
	assert.equal(resolveDevinChatModelUID(""), "swe-2-high");
	assert.equal(resolveDevinChatModelUID("swe-2"), "swe-2-high");
	assert.equal(resolveDevinChatModelUID("swe-2", "max"), "swe-2-max");
	assert.equal(resolveDevinChatModelUID("swe-2-high"), "swe-2-high"); // already suffixed
	assert.equal(resolveDevinChatModelUID("devin/claude-opus-5-5", "low"), "claude-opus-5-5-low");
	assert.equal(resolveDevinChatModelUID("claude-opus-4-6", "high"), "claude-opus-4-6-thinking");
	assert.equal(resolveDevinChatModelUID("unknown-model"), "unknown-model");
	assert.equal(resolveDevinChatModelUID("swe-2", "high-fast"), "swe-2-high-fast");
});
