import assert from "node:assert/strict";
import { test } from "node:test";
import { accountId, modelId, providerId } from "../../src/domain/ids.ts";
import { sealedSecret } from "../../src/domain/account.ts";
import { createCodexExecutor } from "../../src/providers/codex.ts";
import { shapeCodexRequestBody } from "../../src/providers/codex-wire.ts";
import type { Credential, ExecuteContext, UpstreamCall } from "../../src/providers/types.ts";
import type { OAuthFetch } from "../../src/oauth/http.ts";

const OAUTH: Credential = {
	kind: "oauth",
	accessToken: "at-test",
	refreshToken: "rt",
	expiresAt: null,
	meta: { account_id: "acc_123", email: "dev@example.com", plan_type: "plus" },
};

function ctx(credential: Credential = OAUTH): ExecuteContext {
	return {
		account: {
			id: accountId("acc-1"),
			provider: providerId("codex"),
			label: "codex",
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
		protocol: "openai-responses",
		model: modelId("gpt-5.5"),
		body: { model: "gpt-5.5", input: [{ type: "message", role: "user", content: "hi" }] },
		stream: true,
		sessionId: null,
		...overrides,
	};
}

type Seen = { url: string; headers: Record<string, string>; body: Record<string, unknown> };

function recordingFetch(res: Response | (() => Response)): { fetchImpl: OAuthFetch; seen: Seen[] } {
	const seen: Seen[] = [];
	const fetchImpl: OAuthFetch = async (url, init) => {
		seen.push({
			url,
			headers: init.headers,
			body: JSON.parse(String(init.body)) as Record<string, unknown>,
		});
		return typeof res === "function" ? res() : res;
	};
	return { fetchImpl, seen };
}

test("execute posts shaped body to the ChatGPT codex backend with codex headers", async () => {
	const sse = 'data: {"type":"response.completed","response":{"id":"r1","status":"completed","output":[],"usage":{"total_tokens":3}}}\n\n';
	const { fetchImpl, seen } = recordingFetch(() => new Response(sse, { status: 200 }));
	const executor = createCodexExecutor({ fetch: fetchImpl });
	const res = await executor.execute(
		call({
			body: {
				model: "gpt-5.5",
				stream_options: { include_usage: true },
				max_output_tokens: 4,
				parallel_tool_calls: true,
				input: [{ type: "message", id: "msg abc", role: "user", content: "hi" }],
			},
			sessionId: "sess-1",
		}),
		ctx(),
	);
	assert.equal(res.status, 200);
	assert.equal(seen.length, 1);
	const req = seen[0]!;
	assert.equal(req.url, "https://chatgpt.com/backend-api/codex/responses");
	const h = req.headers;
	assert.equal(h.authorization, "Bearer at-test");
	assert.equal(h.originator, "codex-tui");
	assert.equal(h["chatgpt-account-id"], "acc_123");
	assert.equal(h["x-codex-routing-hint"], "model=gpt-5.5");
	assert.equal(h["session-id"], "sess-1");
	assert.match(h["user-agent"], /^codex-tui\//);

	const body = req.body;
	assert.equal(body.stream, true);
	assert.equal(body.instructions, "");
	assert.equal(body.max_output_tokens, 16);
	assert.equal("stream_options" in body, false);
	assert.equal("parallel_tool_calls" in body, false);
	assert.equal(body.prompt_cache_key, "sess-1");
	const input = body.input as Record<string, unknown>[];
	assert.equal(input[0]!.id, "msg_abc");
});

test("Codex preserves serial calls for tools supplied in input", async () => {
	const { fetchImpl, seen } = recordingFetch(() => new Response("data: {}\n\n"));
	const executor = createCodexExecutor({ fetch: fetchImpl });
	const additional = { type: "additional_tools", tools: [{ type: "function", name: "lookup", parameters: { type: "object" } }] };
	const response = await executor.execute(call({ body: { input: [additional], tools: [], parallel_tool_calls: false } }), ctx());
	assert.equal(seen[0]?.body.parallel_tool_calls, false);
	assert.deepEqual(seen[0]?.body.input, [additional]);
	await readAll(response.body!);
});

test("Codex HTTP rejects a previous response ID without dispatching upstream", async () => {
	const { fetchImpl, seen } = recordingFetch(() => new Response("", { status: 200 }));
	const executor = createCodexExecutor({ fetch: fetchImpl });
	const response = await executor.execute(call({ body: { input: "hi", previous_response_id: "resp_1" } }), ctx());
	assert.equal(response.status, 400);
	assert.match(await readAll(response.body!), /previous_response_id/);
	assert.equal(seen.length, 0);
});

async function readAll(stream: ReadableStream<Uint8Array>): Promise<string> {
	const reader = stream.getReader();
	const chunks: Uint8Array[] = [];
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		chunks.push(value);
	}
	const total = chunks.reduce((n, c) => n + c.length, 0);
	const merged = new Uint8Array(total);
	let offset = 0;
	for (const chunk of chunks) {
		merged.set(chunk, offset);
		offset += chunk.length;
	}
	return new TextDecoder().decode(merged);
}

test("stream patch rebuilds response.output from output_item.done", async () => {
	const sse = [
		'data: {"type":"response.output_item.done","output_index":0,"item":{"id":"msg_1","type":"message"}}',
		"",
		'data: {"type":"response.completed","response":{"id":"r1","status":"completed","output":[]}}',
		"",
		"",
	].join("\n");
	const { fetchImpl } = recordingFetch(() => new Response(sse, { status: 200 }));
	const executor = createCodexExecutor({ fetch: fetchImpl });
	const res = await executor.execute(call(), ctx());
	const text = await readAll(res.body!);
	const completed = text
		.split("\n")
		.find((line) => line.includes("response.completed"));
	assert.ok(completed !== undefined);
	const event = JSON.parse(completed!.slice(5).trim()) as {
		response: { output: { id: string }[] };
	};
	assert.equal(event.response.output.length, 1);
	assert.equal(event.response.output[0]!.id, "msg_1");
});

test("non-stream call aggregates the SSE terminal event into JSON", async () => {
	const sse = [
		'data: {"type":"response.output_item.done","output_index":0,"item":{"id":"msg_9","type":"message"}}',
		"",
		'data: {"type":"response.completed","response":{"id":"r2","status":"completed","output":[],"usage":{"total_tokens":7}}}',
		"",
		"",
	].join("\n");
	const { fetchImpl } = recordingFetch(() => new Response(sse, { status: 200 }));
	const executor = createCodexExecutor({ fetch: fetchImpl });
	const res = await executor.execute(call({ stream: false }), ctx());
	assert.equal(res.status, 200);
	const body = JSON.parse(await readAll(res.body!)) as {
		id: string;
		output: { id: string }[];
		usage: { total_tokens: number };
	};
	assert.equal(body.id, "r2");
	assert.equal(body.output[0]!.id, "msg_9");
	assert.equal(body.usage.total_tokens, 7);
});

test("non-stream surfaces upstream terminal failures with a mapped status", async () => {
	const sse = 'data: {"type":"error","error":{"type":"invalid_request_error","message":"bad input"}}\n\n';
	const { fetchImpl } = recordingFetch(() => new Response(sse, { status: 200 }));
	const executor = createCodexExecutor({ fetch: fetchImpl });
	const res = await executor.execute(call({ stream: false }), ctx());
	assert.equal(res.status, 400);
});

test("Codex aggregation classifies code-only and nested terminal failures", async () => {
	for (const [error, status, expected] of [
		[{ code: "invalid_request", message: "bad input" }, undefined, 400],
		[{ code: "previous_response_not_found" }, 404, 400],
		[{ type: "invalid_request_error", code: "invalid_api_key" }, undefined, 401],
		[{ type: "invalid_request_error", code: "insufficient_quota" }, undefined, 429],
		[{ type: "invalid_request_error", code: "model_not_found" }, undefined, 404],
		[{ status: 429.5 }, 403, 403],
	] as const) {
		const payload = { status, response: { status: "failed", error } };
		const sse = `event: response.failed\ndata: ${JSON.stringify(payload)}\n\n`;
		const { fetchImpl } = recordingFetch(() => new Response(sse));
		const res = await createCodexExecutor({ fetch: fetchImpl }).execute(call({ stream: false }), ctx());
		assert.equal(res.status, expected, JSON.stringify(payload));
		assert.deepEqual(JSON.parse(await readAll(res.body!)).error, error);
	}
});

test("non-2xx upstream responses pass through untouched", async () => {
	const { fetchImpl } = recordingFetch(() => new Response('{"error":{"message":"nope"}}', { status: 429 }));
	const executor = createCodexExecutor({ fetch: fetchImpl });
	const res = await executor.execute(call(), ctx());
	assert.equal(res.status, 429);
});

test("api-key credentials hit api.openai.com without ChatGPT headers", async () => {
	const { fetchImpl, seen } = recordingFetch(() => new Response("data: {}\n\n", { status: 200 }));
	const executor = createCodexExecutor({ fetch: fetchImpl });
	const credential: Credential = { kind: "api-key", key: "sk-test" };
	const res = await executor.execute(call(), ctx(credential));
	assert.equal(res.status, 200);
	assert.equal(seen[0]!.url, "https://api.openai.com/v1/responses");
	const h = seen[0]!.headers;
	assert.equal(h.authorization, "Bearer sk-test");
	assert.equal(h.originator, undefined);
	assert.equal(h["chatgpt-account-id"], undefined);
	assert.equal(h["x-codex-routing-hint"], undefined);
});

test("meta.base_url outside OpenAI's hosts is refused before any request", async () => {
	const { fetchImpl, seen } = recordingFetch(() => new Response("data: {}\n\n", { status: 200 }));
	const executor = createCodexExecutor({ fetch: fetchImpl });
	const credential: Credential = {
		kind: "oauth",
		accessToken: "at",
		refreshToken: null,
		expiresAt: null,
		meta: { base_url: "https://example.com/backend/" },
	};
	await assert.rejects(executor.execute(call(), ctx(credential)), /not an allowed https host/);
	assert.equal(seen.length, 0);
});

test("listModels returns the codex catalog and protocolFor is openai-responses", async () => {
	const executor = createCodexExecutor({ fetch: async () => new Response("{}") });
	assert.equal(executor.provider, "codex");
	assert.equal(executor.protocolFor(modelId("gpt-5.5")), "openai-responses");
	const models = await executor.listModels(ctx({ kind: "api-key", key: "key" }));
	assert.ok(models.includes(modelId("gpt-5.5")));
	assert.ok(models.includes(modelId("gpt-6-sol")));
});

test("listModels fetches the live ChatGPT codex catalog for OAuth accounts", async () => {
	const seen: { url: string; method: string | undefined; headers: Record<string, string> }[] = [];
	const executor = createCodexExecutor({
		fetch: async (url, init) => {
			seen.push({ url, method: init.method, headers: init.headers });
			return Response.json({ models: [{ slug: "gpt-6.3-sol" }, { slug: "gpt-6.3-luna" }, { slug: "" }, { display_name: "no slug" }] });
		},
	});
	const models = await executor.listModels(ctx());
	assert.deepEqual(models, [modelId("gpt-6.3-sol"), modelId("gpt-6.3-luna")]);
	assert.equal(seen.length, 1);
	assert.equal(seen[0]!.url, "https://chatgpt.com/backend-api/codex/models?client_version=99.0.0");
	assert.equal(seen[0]!.method, "GET");
	assert.equal(seen[0]!.headers.authorization, "Bearer at-test");
	assert.equal(seen[0]!.headers["chatgpt-account-id"], "acc_123");
	assert.equal(seen[0]!.headers.originator, "codex-tui");
});

test("listModels rejects OAuth discovery when the live catalog fails", async () => {
	for (const fetchImpl of [
		async () => new Response("nope", { status: 403 }),
		async () => new Response("not json", { status: 200 }),
		async () => Response.json({ models: [] }),
		async (): Promise<Response> => { throw new Error("network down"); },
	] satisfies OAuthFetch[]) {
		await assert.rejects(createCodexExecutor({ fetch: fetchImpl }).listModels(ctx()));
	}
});

test("listModels propagates aborts instead of falling back", async () => {
	const controller = new AbortController();
	controller.abort();
	const executor = createCodexExecutor({ fetch: async (_url, init) => { init.signal?.throwIfAborted(); return Response.json({ models: [] }); } });
	await assert.rejects(executor.listModels({ ...ctx(), signal: controller.signal }));
});

test("listModels uses the static catalog for api-key accounts", async () => {
	let calls = 0;
	const executor = createCodexExecutor({ fetch: async () => { calls += 1; return Response.json({}); } });
	const models = await executor.listModels(ctx({ kind: "api-key", key: "sk-test" }));
	assert.equal(calls, 0);
	assert.ok(models.includes(modelId("gpt-5.5")));
});

test("shapeCodexRequestBody reconciles web_search_call history", () => {
	const shaped = shapeCodexRequestBody(
		{
			model: "gpt-5.5",
			input: [{ type: "web_search_call", id: "ws_1" }],
			tools: [{ type: "function", name: "f" }],
		},
		null,
	);
	const tools = shaped.tools as { type: string }[];
	assert.equal(tools.at(-1)!.type, "web_search");
});

test("shapeCodexRequestBody keeps stream_options.reasoning_summary_delivery", () => {
	const shaped = shapeCodexRequestBody(
		{ model: "m", stream_options: { include_usage: true, reasoning_summary_delivery: "auto" } },
		null,
	);
	assert.deepEqual(shaped.stream_options, { reasoning_summary_delivery: "auto" });
});

test("shapeCodexRequestBody always sends store=false", () => {
	assert.equal(shapeCodexRequestBody({ model: "m", input: [] }, null).store, false);
	assert.equal(shapeCodexRequestBody({ model: "m", input: [], store: true }, null).store, false);
});

test("shapeCodexRequestBody wraps string input as a user message list", () => {
	const shaped = shapeCodexRequestBody({ model: "m", input: "hello" }, null);
	assert.deepEqual(shaped.input, [
		{ type: "message", role: "user", content: [{ type: "input_text", text: "hello" }] },
	]);
});

test("shapeCodexRequestBody normalizes Codex input_audio payloads and MIME aliases", () => {
	const canonical = { type: "input_audio", audio_url: "data:audio/wav;base64,UklGRg==" };
	const shaped = shapeCodexRequestBody(
		{
			model: "gpt-6.3-astra",
			input: [
				{
					type: "message",
					role: "user",
					content: [
						canonical,
						{ type: "input_audio", audio_url: "data:audio/mp3;base64,SUQzAw==" },
						{ type: "input_audio", audio_url: "data:audio/m4a;base64,AAAAIGZ0eXA=" },
						{ type: "input_audio", input_audio: { data: "T2dnUw==", format: "ogg" } },
						{ type: "input_audio", data: "GkXfoQ==", format: "webm" },
					],
				},
				{
					type: "custom_tool_call_output",
					call_id: "call_1",
					output: [{ type: "input_audio", input_audio: { data: "UklGRg==", format: "wav" } }],
				},
			],
		},
		null,
	);
	const input = shaped.input as Record<string, unknown>[];
	assert.deepEqual(input[0]!.content, [
		canonical,
		{ type: "input_audio", audio_url: "data:audio/mpeg;base64,SUQzAw==" },
		{ type: "input_audio", audio_url: "data:audio/mp4;base64,AAAAIGZ0eXA=" },
		{ type: "input_audio", audio_url: "data:audio/ogg;base64,T2dnUw==" },
		{ type: "input_audio", audio_url: "data:audio/webm;base64,GkXfoQ==" },
	]);
	assert.strictEqual((input[0]!.content as unknown[])[0], canonical);
	assert.deepEqual(input[1]!.output, [{ type: "input_audio", audio_url: "data:audio/wav;base64,UklGRg==" }]);
});

test("shapeCodexRequestBody preserves video_read tools and input_video_reference parts", () => {
	const videoTool = { type: "video_read", execution: "server" };
	const videoRef = { type: "input_video_reference", execution: "server", file_id: "file-abc123" };
	const shaped = shapeCodexRequestBody(
		{
			model: "gpt-6.3-astra",
			tools: [videoTool],
			input: [{ type: "message", role: "user", content: [videoRef, { type: "input_text", text: "Describe" }] }],
		},
		null,
	);
	assert.deepEqual(shaped.tools, [videoTool]);
	assert.deepEqual((shaped.input as Record<string, unknown>[])[0]!.content, [videoRef, { type: "input_text", text: "Describe" }]);
});
