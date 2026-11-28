import assert from "node:assert/strict";
import { test } from "node:test";
import { accountId, modelId, providerId } from "../../src/domain/ids.ts";
import { sealedSecret } from "../../src/domain/account.ts";
import type { OAuthFetch } from "../../src/oauth/http.ts";
import { createCopilotExecutor } from "../../src/providers/copilot.ts";
import type { Credential, ExecuteContext, UpstreamCall } from "../../src/providers/types.ts";

const OAUTH: Credential = {
	kind: "oauth",
	accessToken: "copilot-tok",
	refreshToken: "gh-tok",
	expiresAt: null,
	meta: { base_url: "https://api.individual.githubcopilot.com" },
};

function ctx(credential: Credential = OAUTH): ExecuteContext {
	return {
		account: {
			id: accountId("copilot--octocat"),
			provider: providerId("copilot"),
			label: "copilot",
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
		model: modelId("gpt-5.3-codex"),
		body: { model: "gpt-5.3-codex", messages: [{ role: "user", content: "hi" }] },
		stream: false,
		sessionId: null,
		...overrides,
	};
}

function recorder(
	respond: (url: string) => Response = () => new Response("{}", { status: 200 }),
): { fetchImpl: OAuthFetch; requests: { url: string; headers: Record<string, string>; body: string }[] } {
	const requests: { url: string; headers: Record<string, string>; body: string }[] = [];
	const fetchImpl: OAuthFetch = async (url, init) => {
		requests.push({ url, headers: init.headers, body: String(init.body ?? "") });
		return respond(url);
	};
	return { fetchImpl, requests };
}

test("protocolFor maps compat endpoints to Switchyard protocols", () => {
	const executor = createCopilotExecutor();
	assert.equal(executor.protocolFor(modelId("claude-sonnet-5.5")), "anthropic");
	assert.equal(executor.protocolFor(modelId("gpt-5.3-codex")), "openai-responses");
	assert.equal(executor.protocolFor(modelId("gemini-4-argon")), "openai-chat");
	// Unknown models default to chat completions.
	assert.equal(executor.protocolFor(modelId("some-future-model")), "openai-chat");
});

test("execute posts to the compat endpoint with Copilot CLI headers", async () => {
	const { fetchImpl, requests } = recorder();
	const executor = createCopilotExecutor({ fetch: fetchImpl });
	const res = await executor.execute(
		call({
			protocol: "anthropic",
			model: modelId("claude-sonnet-5.5"),
			body: {
				model: "claude-sonnet-5.5",
				max_tokens: 100,
				messages: [{ role: "user", content: "hi" }],
			},
			stream: true,
		}),
		ctx(),
	);
	assert.equal(res.status, 200);
	assert.equal(requests.length, 1);
	const req = requests[0];
	assert.equal(req.url, "https://api.individual.githubcopilot.com/v1/messages");
	const h = req.headers;
	assert.equal(h.authorization, "Bearer copilot-tok");
	assert.equal(h["user-agent"], `copilot/1.0.114 (${process.platform} v24.22.1) term/unknown client/sdk`);
	assert.equal(h["editor-version"], "copilot/1.0.114");
	assert.equal(h["copilot-integration-id"], "copilot-developer-cli");
	assert.equal(h["x-github-api-version"], "2026-08-01");
	assert.equal(h["x-initiator"], "user");
	assert.equal(h["x-interaction-type"], "conversation-user");
	assert.equal(h["x-stainless-helper-method"], "stream");
	assert.equal(h["anthropic-version"], "2023-06-01");
	assert.ok(h["x-interaction-id"]);
	assert.ok(h["x-agent-task-id"]);
	assert.ok(h["x-client-session-id"]);
	const body = JSON.parse(req.body) as Record<string, unknown>;
	assert.equal(body.stream, true);
});

test("responses route injects store=false, tools=[] and verbosity", async () => {
	const { fetchImpl, requests } = recorder();
	const executor = createCopilotExecutor({ fetch: fetchImpl });
	await executor.execute(
		call({
			protocol: "openai-responses",
			model: modelId("gpt-5.3-codex"),
			body: { model: "gpt-5.3-codex", input: [{ type: "message", role: "user", content: [] }] },
			stream: false,
		}),
		ctx(),
	);
	const req = requests[0];
	assert.equal(req.url, "https://api.individual.githubcopilot.com/responses");
	assert.equal(req.headers["openai-intent"], "conversation-agent");
	assert.equal(req.headers.accept, "application/json");
	const body = JSON.parse(req.body) as Record<string, unknown>;
	assert.equal(body.store, false);
	assert.deepEqual(body.tools, []);
	assert.deepEqual(body.text, { verbosity: "low" });
	// Non-streaming requests without a source stream flag drop the field.
	assert.equal("stream" in body, false);
});

test("chat route applies snippy/tool_choice defaults and developer->system", async () => {
	const { fetchImpl, requests } = recorder();
	const executor = createCopilotExecutor({ fetch: fetchImpl });
	await executor.execute(
		call({
			protocol: "openai-chat",
			model: modelId("gemini-4-argon"),
			body: {
				model: "gemini-4-argon",
				messages: [
					{ role: "developer", content: "sys" },
					{ role: "user", content: "hi" },
				],
				tools: [{ type: "function", function: { name: "f" } }],
			},
			stream: true,
		}),
		ctx(),
	);
	const req = requests[0];
	assert.equal(req.url, "https://api.individual.githubcopilot.com/chat/completions");
	const body = JSON.parse(req.body) as {
		snippy: { enabled: boolean };
		tool_choice: string;
		stream_options: { include_usage: boolean };
		messages: { role: string }[];
	};
	assert.deepEqual(body.snippy, { enabled: false });
	assert.equal(body.tool_choice, "validated");
	assert.equal(body.stream_options.include_usage, true);
	assert.equal(body.messages[0].role, "system");
});

test("agent initiator is detected from trailing tool results", async () => {
	const { fetchImpl, requests } = recorder();
	const executor = createCopilotExecutor({ fetch: fetchImpl });
	await executor.execute(
		call({
			protocol: "openai-chat",
			model: modelId("gemini-4-argon"),
			body: {
				model: "gemini-4-argon",
				messages: [
					{ role: "user", content: "hi" },
					{ role: "assistant", content: null, tool_calls: [{ id: "c1" }] },
					{ role: "tool", tool_call_id: "c1", content: "done" },
				],
			},
		}),
		ctx(),
	);
	assert.equal(requests[0].headers["x-initiator"], "agent");
	assert.equal(requests[0].headers["x-interaction-type"], "conversation-agent");
});

test("untrusted base_url is rejected before any request", async () => {
	const { fetchImpl, requests } = recorder();
	const executor = createCopilotExecutor({ fetch: fetchImpl });
	await assert.rejects(
		executor.execute(call(), ctx({ ...OAUTH, meta: { base_url: "https://evil.example.com" } })),
		/untrusted API endpoint/,
	);
	assert.equal(requests.length, 0);
});

test("listModels filters the /models directory", async () => {
	const { fetchImpl, requests } = recorder(
		() =>
			new Response(
				JSON.stringify({
					data: [
						{ id: "gpt-5.3-codex", policy: { state: "enabled" }, capabilities: { type: "chat" } },
						{ id: "auto" },
						{ id: "disabled-model", policy: { state: "disabled" } },
						{ id: "picker-off", model_picker_enabled: false },
						{ id: "embed-model", capabilities: { type: "embedding" } },
						{ id: "claude-sonnet-5.5" },
					],
				}),
				{ status: 200, headers: { "content-type": "application/json" } },
			),
	);
	const executor = createCopilotExecutor({ fetch: fetchImpl });
	const models = await executor.listModels(ctx());
	assert.deepEqual(models.map(String), ["gpt-5.3-codex", "claude-sonnet-5.5"]);
	assert.equal(requests[0].url, "https://api.individual.githubcopilot.com/models");
	assert.equal(requests[0].headers["copilot-integration-id"], "copilot-sdk");
	assert.equal(requests[0].headers["x-github-api-version"], "2026-09-21");
});
