import assert from "node:assert/strict";
import { test } from "node:test";
import { accountId, modelId, providerId } from "../../src/domain/ids.ts";
import { sealedSecret } from "../../src/domain/account.ts";
import type { OAuthFetch } from "../../src/oauth/http.ts";
import { createKimiExecutor } from "../../src/providers/kimi.ts";
import type { Credential, ExecuteContext, UpstreamCall } from "../../src/providers/types.ts";

const OAUTH: Credential = {
	kind: "oauth",
	accessToken: "kimi-at",
	refreshToken: "kimi-rt",
	expiresAt: null,
	meta: { domain: "kimi.com", device_id: "dev-1", base_url: "https://api.kimi.com/coding" },
};

function ctx(credential: Credential = OAUTH): ExecuteContext {
	return {
		account: {
			id: accountId("kimi--user"),
			provider: providerId("kimi"),
			label: "kimi",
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
		protocol: "openai-chat",
		model: modelId("kimi-k3"),
		body: { model: "kimi-k3", messages: [{ role: "user", content: "hi" }] },
		stream: false,
		sessionId: null,
		...overrides,
	};
}

function recorder(): { fetchImpl: OAuthFetch; requests: { url: string; headers: Record<string, string>; body: string }[] } {
	const requests: { url: string; headers: Record<string, string>; body: string }[] = [];
	const fetchImpl: OAuthFetch = async (url, init) => {
		requests.push({ url, headers: init.headers, body: String(init.body ?? "") });
		return new Response("{}", { status: 200 });
	};
	return { fetchImpl, requests };
}

test("execute posts to /v1/chat/completions with Kimi headers", async () => {
	const { fetchImpl, requests } = recorder();
	const executor = createKimiExecutor({ fetch: fetchImpl });
	const res = await executor.execute(call({ stream: true }), ctx());
	assert.equal(res.status, 200);
	assert.equal(requests.length, 1);
	const req = requests[0];
	assert.equal(req.url, "https://api.kimi.com/coding/v1/chat/completions");
	const h = req.headers;
	assert.equal(h.authorization, "Bearer kimi-at");
	assert.equal(h["user-agent"], "CLIProxyAPI/0.1.0");
	assert.equal(h["x-msh-platform"], "CLIProxyAPI");
	assert.equal(h["x-msh-device-id"], "dev-1");
	assert.equal(h.accept, "text/event-stream");
	const body = JSON.parse(req.body) as Record<string, unknown>;
	assert.equal(body.model, "k3");
});

test("model normalization strips kimi- prefix, [1m] and maps aliases", async () => {
	const { fetchImpl, requests } = recorder();
	const executor = createKimiExecutor({ fetch: fetchImpl });
	await executor.execute(call({ model: modelId("kimi-k2.7-code-highspeed"), body: { model: "kimi-k2.7-code-highspeed", messages: [] } }), ctx());
	assert.equal((JSON.parse(requests[0].body) as { model: string }).model, "kimi-for-coding-highspeed");
	await executor.execute(call({ model: modelId("kimi-k3[1m](1024)"), body: { model: "kimi-k3[1m](1024)", messages: [] } }), ctx());
	assert.equal((JSON.parse(requests[1].body) as { model: string }).model, "k3(1024)");
});

test("tool message links patch reasoning_content and tool_call_id", async () => {
	const { fetchImpl, requests } = recorder();
	const executor = createKimiExecutor({ fetch: fetchImpl });
	await executor.execute(
		call({
			body: {
				model: "kimi-k3",
				messages: [
					{ role: "user", content: "hi" },
					{ role: "assistant", content: "", tool_calls: [{ id: "call-1", type: "function" }] },
					{ role: "tool", content: "result" },
				],
			},
		}),
		ctx(),
	);
	const body = JSON.parse(requests[0].body) as {
		messages: { role: string; reasoning_content?: string; tool_call_id?: string }[];
	};
	assert.equal(body.messages[1].reasoning_content, "[reasoning unavailable]");
	assert.equal(body.messages[2].tool_call_id, "call-1");
});

test("empty assistant messages are dropped", async () => {
	const { fetchImpl, requests } = recorder();
	const executor = createKimiExecutor({ fetch: fetchImpl });
	await executor.execute(
		call({
			body: {
				model: "kimi-k3",
				messages: [
					{ role: "user", content: "hi" },
					{ role: "assistant", content: "" },
					{ role: "user", content: "again" },
				],
			},
		}),
		ctx(),
	);
	const body = JSON.parse(requests[0].body) as { messages: unknown[] };
	assert.equal(body.messages.length, 2);
});

test("temperature is dropped unless it matches the thinking mode", async () => {
	const { fetchImpl, requests } = recorder();
	const executor = createKimiExecutor({ fetch: fetchImpl });
	await executor.execute(
		call({ body: { model: "kimi-k3", messages: [], temperature: 0.2 } }),
		ctx(),
	);
	assert.equal("temperature" in (JSON.parse(requests[0].body) as Record<string, unknown>), false);
	await executor.execute(
		call({ body: { model: "kimi-k3", messages: [], temperature: 1.0 } }),
		ctx(),
	);
	assert.equal((JSON.parse(requests[1].body) as { temperature: number }).temperature, 1.0);
	await executor.execute(
		call({ body: { model: "kimi-k3", messages: [], thinking: { type: "disabled" }, temperature: 0.6 } }),
		ctx(),
	);
	assert.equal((JSON.parse(requests[2].body) as { temperature: number }).temperature, 0.6);
});

test("tool parameter schemas are inlined and forced to type object", async () => {
	const { fetchImpl, requests } = recorder();
	const executor = createKimiExecutor({ fetch: fetchImpl });
	await executor.execute(
		call({
			body: {
				model: "kimi-k3",
				messages: [],
				tools: [
					{
						type: "function",
						function: {
							name: "f",
							parameters: {
								$defs: { s: { type: "string" } },
								properties: { a: { $ref: "#/$defs/s" } },
							},
						},
					},
				],
			},
		}),
		ctx(),
	);
	const body = JSON.parse(requests[0].body) as {
		tools: { function: { parameters: Record<string, unknown> } }[];
	};
	const params = body.tools[0].function.parameters;
	assert.equal(params.type, "object");
	assert.equal(params.$defs, undefined);
	assert.deepEqual(params.properties, { a: { type: "string" } });
});

test("responses protocol posts to /v1/responses", async () => {
	const { fetchImpl, requests } = recorder();
	const executor = createKimiExecutor({ fetch: fetchImpl });
	await executor.execute(
		call({
			protocol: "openai-responses",
			body: { model: "kimi-k3", input: [] },
		}),
		ctx(),
	);
	assert.equal(requests[0].url, "https://api.kimi.com/coding/v1/responses");
});

test("kimi.ai domain selects the .ai base URL", async () => {
	const { fetchImpl, requests } = recorder();
	const executor = createKimiExecutor({ fetch: fetchImpl });
	await executor.execute(
		call(),
		ctx({ ...OAUTH, meta: { domain: "kimi.ai", device_id: "d", base_url: "" } }),
	);
	assert.equal(requests[0].url, "https://api.kimi.ai/coding/v1/chat/completions");
});

test("listModels returns the static Kimi catalog", async () => {
	const executor = createKimiExecutor({ fetch: recorder().fetchImpl });
	const models = await executor.listModels(ctx());
	assert.ok(models.includes(modelId("kimi-k3")));
	assert.ok(models.includes(modelId("kimi-k2.7-code-highspeed")));
	assert.equal(models.length, 12);
});
