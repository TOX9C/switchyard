import assert from "node:assert/strict";
import { test } from "node:test";
import { accountId, modelId, providerId } from "../../src/domain/ids.ts";
import { sealedSecret } from "../../src/domain/account.ts";
import { createClaudeCodeExecutor } from "../../src/providers/claude-code.ts";
import type { Credential, ExecuteContext, UpstreamCall } from "../../src/providers/types.ts";
import type { OAuthFetch } from "../../src/oauth/http.ts";

const OAUTH: Credential = {
	kind: "oauth",
	accessToken: "sk-ant-oat-test",
	refreshToken: "rt",
	expiresAt: null,
	meta: { email: "dev@example.com" },
};

function ctx(credential: Credential = OAUTH): ExecuteContext {
	return {
		account: {
			id: accountId("acc-1"),
			provider: providerId("claude-code"),
			label: "claude",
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
		protocol: "anthropic",
		model: modelId("claude-sonnet-4-6"),
		body: {
			model: "claude-sonnet-4-6",
			max_tokens: 1024,
			messages: [{ role: "user", content: "hi" }],
		},
		stream: true,
		sessionId: null,
		...overrides,
	};
}

test("execute posts to /v1/messages?beta=true with Claude Code headers", async () => {
	const requests: { url: string; headers: Record<string, string>; body: string }[] = [];
	const fetchImpl: OAuthFetch = async (url, init) => {
		requests.push({ url, headers: init.headers, body: String(init.body) });
		return new Response("event: message_start\ndata: {}\n\n", { status: 200 });
	};
	const executor = createClaudeCodeExecutor({ fetch: fetchImpl });
	const res = await executor.execute(call(), ctx());
	assert.equal(res.status, 200);
	assert.equal(requests.length, 1);
	const req = requests[0];
	assert.equal(req.url, "https://api.anthropic.com/v1/messages?beta=true");

	const h = req.headers;
	assert.equal(h.authorization, "Bearer sk-ant-oat-test");
	assert.equal(h["anthropic-version"], "2023-06-01");
	assert.equal(h["user-agent"], "claude-cli/2.1.280 (external, cli)");
	assert.equal(h["x-app"], "cli");
	assert.equal(h["x-stainless-lang"], "js");
	assert.equal(h["x-stainless-runtime"], "node");
	assert.equal(h["x-stainless-package-version"], "0.112.1");
	assert.ok(h["x-stainless-arch"] === "arm64" || h["x-stainless-arch"] === "x64");
	assert.ok(h["anthropic-beta"].includes("claude-code-20250219"));
	assert.ok(h["anthropic-beta"].includes("oauth-2025-04-20"));
	assert.ok(h["anthropic-beta"].includes("interleaved-thinking-2025-05-14"));
	assert.equal(h["anthropic-dangerous-direct-browser-access"], "true");

	const body = JSON.parse(req.body) as Record<string, unknown>;
	assert.equal(body.stream, true);
	assert.equal(body.model, "claude-sonnet-4-6");
});

test("system preamble injects billing line and sentinel exactly once", async () => {
	const bodies: string[] = [];
	const fetchImpl: OAuthFetch = async (_url, init) => {
		bodies.push(String(init.body));
		return new Response("{}", { status: 200 });
	};
	const executor = createClaudeCodeExecutor({ fetch: fetchImpl });
	const base = {
		model: "claude-sonnet-4-6",
		max_tokens: 10,
		messages: [{ role: "user", content: "hi" }],
		system: [{ type: "text", text: "client instructions" }],
	};
	await executor.execute(call({ body: base, stream: false }), ctx());
	await executor.execute(
		call({
			body: {
				...base,
				system: [
					{ type: "text", text: "x-anthropic-billing-header: cc_version=old; cc_entrypoint=cli; cch=00000;" },
					{ type: "text", text: "You are Claude Code, Anthropic's official CLI for Claude." },
					{ type: "text", text: "client instructions" },
				],
			},
			stream: false,
		}),
		ctx(),
	);
	for (const raw of bodies) {
		const body = JSON.parse(raw) as { system: { text: string }[] };
		assert.equal(body.system.length, 3);
		assert.ok(body.system[0].text.startsWith("x-anthropic-billing-header: cc_version=2.1.280.1e2"));
		assert.ok(body.system[0].text.includes("cc_entrypoint=cli"));
		assert.equal(body.system[1].text, "You are Claude Code, Anthropic's official CLI for Claude.");
		assert.equal(body.system[2].text, "client instructions");
	}
});

test("api-key credentials use x-api-key and drop the oauth beta", async () => {
	const requests: { headers: Record<string, string> }[] = [];
	const fetchImpl: OAuthFetch = async (_url, init) => {
		requests.push({ headers: init.headers });
		return new Response("{}", { status: 200 });
	};
	const executor = createClaudeCodeExecutor({ fetch: fetchImpl });
	await executor.execute(
		call(),
		ctx({ kind: "api-key", key: "sk-ant-api" }),
	);
	const h = requests[0].headers;
	assert.equal(h["x-api-key"], "sk-ant-api");
	assert.equal(h.authorization, undefined);
	assert.ok(!h["anthropic-beta"].includes("oauth-2025-04-20"));
});

test("listModels parses the /v1/models response", async () => {
	const fetchImpl: OAuthFetch = async (url) => {
		assert.equal(url, "https://api.anthropic.com/v1/models?limit=1000");
		return new Response(JSON.stringify({ data: [{ id: "claude-opus-4-6" }, { id: "claude-sonnet-4-6" }] }), {
			status: 200,
		});
	};
	const executor = createClaudeCodeExecutor({ fetch: fetchImpl });
	const models = await executor.listModels(ctx());
	assert.deepEqual(models.map(String).sort(), ["claude-opus-4-6", "claude-sonnet-4-6"]);
});
