import { test } from "node:test";
import assert from "node:assert/strict";
import { createClaudeCodeAdapter } from "../../src/providers/claude-code.ts";
import type { OAuthService } from "../../src/oauth/service.ts";
import { BUILTIN_PROVIDERS } from "../../src/providers/registry.ts";
import { DEFAULT_KEY_POLICY } from "../../src/domain/types.ts";
import type { Credential } from "../../src/domain/types.ts";
import type { ResolvedRoute } from "../../src/pipeline/resolve.ts";

const SENTINEL = "You are Claude Code, Anthropic's official CLI for Claude.";

const OAUTH_STUB: OAuthService = {
	accessToken: () => Promise.resolve("oauth-access-token"),
	projectId: () => null,
	ensureProjectId: async () => null,
	beginLogin: () => ({ authorizeUrl: "", state: "" }),
	completeLogin: () => Promise.resolve({ providerId: "", connectionId: "" }),
};

const CREDENTIAL: Credential = {
	id: "oauth",
	connectionId: "claude-code/main",
	label: "main",
	credentialRef: "oauth",
	priority: 1,
	enabled: true,
};

function route(clientProtocol: ResolvedRoute["clientProtocol"]): ResolvedRoute {
	const p = BUILTIN_PROVIDERS.find((b) => b.id === "claude-code");
	assert.ok(p !== undefined);
	const conn = {
		id: "main",
		providerId: p.id,
		label: "main",
		keyPolicy: { ...DEFAULT_KEY_POLICY },
		proxy: "direct",
	};
	return {
		providerId: p.id,
		connectionId: "main",
		model: "claude-sonnet-4-5",
		clientProtocol,
		upstreamProtocol: "anthropic",
		connection: conn,
		connectionKey: "claude-code/main",
		provider: p,
		upstreamBaseUrl: "http://127.0.0.1:9/v1",
		pool: [conn],
		affinityKey: null,
	};
}

test("claude request carries required identity headers", async () => {
	const adapter = createClaudeCodeAdapter(OAUTH_STUB);
	const prepared = await adapter.prepareRequest({
		route: route("anthropic"),
		credential: CREDENTIAL,
		secret: () => {
			throw new Error("secret() must not be called for oauth adapters");
		},
		clientBody: {
			model: "claude-sonnet-4-5",
			max_tokens: 64,
			system: [
				{ type: "text", text: "x-anthropic-billing-header: cc_version=0.0.0.0; cc_entrypoint=cli; cch=00000;" },
				{ type: "text", text: SENTINEL },
				{ type: "text", text: "real system prompt", cache_control: { type: "ephemeral" } },
			],
			messages: [{ role: "user", content: "hi" }],
		},
		stream: true,
		attempt: 1,
	});

	assert.equal(prepared.url, "http://127.0.0.1:9/v1/messages?beta=true");
	assert.equal(prepared.headers["authorization"], "Bearer oauth-access-token");
	assert.equal(prepared.headers["anthropic-version"], "2023-06-01");
	assert.ok(prepared.headers["anthropic-beta"]?.includes("oauth-2025-04-20"));
	assert.ok(prepared.headers["anthropic-beta"]?.includes("claude-code-20250219"));
	assert.ok(prepared.headers["anthropic-beta"]?.includes("fine-grained-tool-streaming-2025-05-14"));
	assert.equal(prepared.headers["user-agent"], "claude-cli/2.1.280 (external, cli)");
	assert.equal(prepared.headers["x-app"], "cli");
	assert.equal(prepared.headers["x-stainless-runtime"], "node");
	assert.equal(prepared.headers["x-stainless-lang"], "js");
	assert.equal(prepared.headers["x-stainless-helper-method"], "stream");
	assert.equal(prepared.headers["anthropic-dangerous-direct-browser-access"], "true");

	const body = JSON.parse(prepared.body) as {
		system: { type: string; text: string; cache_control?: unknown }[];
		stream: boolean;
		model: string;
	};
	// Idempotent: stale billing/sentinel blocks are stripped, exactly one pair
	// is prepended, and the remaining system block keeps its cache_control.
	assert.equal(body.system.length, 3);
	assert.ok(body.system[0]?.text.startsWith("x-anthropic-billing-header: cc_version=2.1.280.1e2"));
	assert.equal(body.system[0]?.cache_control, undefined);
	assert.equal(body.system[1]?.text, SENTINEL);
	assert.equal(body.system[1]?.cache_control, undefined);
	assert.equal(body.system[2]?.text, "real system prompt");
	assert.deepEqual(body.system[2]?.cache_control, { type: "ephemeral" });
	assert.equal(body.stream, true);
	assert.equal(body.model, "claude-sonnet-4-5");
});

test("claude request from openai-chat client gets system blocks", async () => {
	const adapter = createClaudeCodeAdapter(OAUTH_STUB);
	const prepared = await adapter.prepareRequest({
		route: route("openai-chat"),
		credential: CREDENTIAL,
		secret: () => "unused",
		clientBody: {
			model: "claude-sonnet-4-5",
			messages: [
				{ role: "system", content: "be terse" },
				{ role: "user", content: "hi" },
			],
		},
		stream: false,
		attempt: 1,
	});
	const body = JSON.parse(prepared.body) as {
		system: { type: string; text: string }[];
		stream: boolean;
	};
	assert.equal(body.system.length, 3);
	assert.ok(body.system[0]?.text.startsWith("x-anthropic-billing-header:"));
	assert.equal(body.system[1]?.text, SENTINEL);
	assert.equal(body.system[2]?.text, "be terse");
	assert.equal(body.stream, false);
});
