import { test } from "node:test";
import assert from "node:assert/strict";
import {
	BUILTIN_PROVIDERS,
	createAdapterRegistry,
	seedBuiltinModels,
} from "../../src/providers/registry.ts";
import { DEFAULT_KEY_POLICY } from "../../src/domain/types.ts";
import type {
	Credential,
	ProviderDefinition,
	UpstreamProtocol,
} from "../../src/domain/types.ts";
import type { ResolvedRoute } from "../../src/pipeline/resolve.ts";
import { makeRepoEnv } from "../pipeline/helpers.ts";
import type { OAuthService } from "../../src/oauth/service.ts";

const OAUTH_STUB: OAuthService = {
	accessToken: () => Promise.resolve("oauth-token"),
	projectId: () => "proj-1",
	ensureProjectId: async () => "proj-1",
	beginLogin: () => ({ authorizeUrl: "", state: "" }),
	completeLogin: () => Promise.resolve({ providerId: "", connectionId: "" }),
};

const REGISTRY_DEPS = {
	sessionId: "ses_testsession000000",
	newId: () => "msg_testrequest00000",
	oauth: OAUTH_STUB,
};

const CREDENTIAL: Credential = {
	id: "k1",
	connectionId: "p/main",
	label: "key-1",
	credentialRef: "ref-k1",
	priority: 1,
	enabled: true,
};

function routeFor(
	p: ProviderDefinition,
	upstreamProtocol: UpstreamProtocol,
	upstreamBaseUrl = "http://127.0.0.1:9/v1",
): ResolvedRoute {
	const conn = {
		id: "main",
		providerId: p.id,
		label: "Main",
		keyPolicy: { ...DEFAULT_KEY_POLICY },
		proxy: "direct",
	};
	return {
		providerId: p.id,
		connectionId: "main",
		model: "m",
		clientProtocol: "openai-chat",
		upstreamProtocol,
		connection: conn,
		connectionKey: `${p.id}/main`,
		provider: p,
		upstreamBaseUrl,
		pool: [conn],
		affinityKey: null,
	};
}

function builtin(id: string): ProviderDefinition {
	const p = BUILTIN_PROVIDERS.find((b) => b.id === id);
	assert.ok(p !== undefined, `builtin provider ${id} missing`);
	return p;
}

test("builtin providers are exactly five and amd is not one of them", () => {
	assert.equal(BUILTIN_PROVIDERS.length, 5);
	assert.deepEqual(
		BUILTIN_PROVIDERS.map((p) => p.id).sort(),
		["antigravity", "claude-code", "nvidia", "opencode-go", "opencode-zen"],
	);
	assert.ok(!BUILTIN_PROVIDERS.some((p) => p.id === "amd"));
});

test("unknown compatible kinds use the compatible adapter", () => {
	const reg = createAdapterRegistry(REGISTRY_DEPS);
	const kinds = [
		"openai-compatible",
		"openai-responses-compatible",
		"anthropic-compatible",
	] as const;
	for (const kind of kinds) {
		const p: ProviderDefinition = {
			id: "custom",
			name: "Custom",
			kind,
			baseUrl: "http://127.0.0.1:9/v1",
			defaultUpstreamProtocol: "openai-chat",
		};
		const adapter = reg.forProvider(p);
		assert.equal(typeof adapter.listModels, "function", `${kind} should list models`);
	}
});

test("oauth builtins use the task-10 adapters", async () => {
	const reg = createAdapterRegistry(REGISTRY_DEPS);
	const cc = reg.forProvider(builtin("claude-code"));
	const ccPrep = await cc.prepareRequest({
		route: routeFor(builtin("claude-code"), "anthropic"),
		credential: CREDENTIAL,
		secret: () => "unused",
		clientBody: { model: "m", max_tokens: 8, messages: [{ role: "user", content: "hi" }] },
		stream: false,
		attempt: 1,
	});
	assert.ok(ccPrep.url.endsWith("/messages?beta=true"));
	assert.equal(ccPrep.headers["authorization"], "Bearer oauth-token");

	const ag = reg.forProvider(builtin("antigravity"));
	const agPrep = await ag.prepareRequest({
		route: routeFor(builtin("antigravity"), "antigravity"),
		credential: CREDENTIAL,
		secret: () => "unused",
		clientBody: { model: "m", messages: [{ role: "user", content: "hi" }] },
		stream: false,
		attempt: 1,
	});
	assert.ok(agPrep.url.endsWith("/v1internal:generateContent"));
	const agBody = JSON.parse(agPrep.body) as { project?: string };
	assert.equal(agBody.project, "proj-1");
});

test("seedBuiltinModels is idempotent", () => {
	const env = makeRepoEnv();
	try {
		seedBuiltinModels(env.repo);
		const before = {
			providers: env.repo.listProviders().length,
			models: Object.fromEntries(
				env.repo.listProviders().map((p) => [p.id, env.repo.listModels(p.id).length]),
			),
		};
		seedBuiltinModels(env.repo);
		assert.equal(env.repo.listProviders().length, before.providers);
		for (const p of env.repo.listProviders()) {
			assert.equal(env.repo.listModels(p.id).length, before.models[p.id]);
		}
	} finally {
		env.cleanup();
	}
});

test("opencode model table seeds protocol overrides", () => {
	const env = makeRepoEnv();
	try {
		seedBuiltinModels(env.repo);
		const goArgon = env.repo
			.listModels("opencode-go")
			.find((m) => m.model === "gemini-4-argon");
		assert.ok(goArgon !== undefined);
		assert.equal(goArgon.upstreamProtocol, "gemini");
		assert.equal(goArgon.upstreamBaseUrl, "https://opencode.ai/inference/go/v1");
		assert.equal(goArgon.connectionId, null);
		assert.equal(goArgon.source, "manual");
		assert.equal(goArgon.enabled, true);

		const goClaude = env.repo
			.listModels("opencode-go")
			.find((m) => m.model === "qwen3.7-plus");
		assert.ok(goClaude !== undefined);
		assert.equal(goClaude.upstreamProtocol, "anthropic");
		assert.equal(goClaude.upstreamBaseUrl, null);

		const zenResponses = env.repo
			.listModels("opencode-zen")
			.find((m) => m.model === "gpt-5.6-sol");
		assert.ok(zenResponses !== undefined);
		assert.equal(zenResponses.upstreamProtocol, "openai-responses");

		// Default-format models are not seeded.
		assert.equal(
			env.repo.listModels("opencode-go").some((m) => m.model === "glm-5.2"),
			false,
		);
	} finally {
		env.cleanup();
	}
});

test("nvidia keeps slash model id verbatim", async () => {
	const p = builtin("nvidia");
	assert.equal(p.baseUrl, "https://integrate.api.nvidia.com/v1");
	const adapter = createAdapterRegistry(REGISTRY_DEPS).forProvider(p);
	const route = routeFor(p, "openai-chat", "http://127.0.0.1:9/v1");
	route.model = "moonshotai/kimi-k3.1-pro";
	const prepared = await adapter.prepareRequest({
		route,
		credential: CREDENTIAL,
		secret: () => "nvapi-test",
		clientBody: {
			model: "client-side-name",
			messages: [{ role: "user", content: "hi" }],
		},
		stream: false,
		attempt: 1,
	});
	assert.equal(prepared.url, "http://127.0.0.1:9/v1/chat/completions");
	const body = JSON.parse(prepared.body) as { model?: string };
	assert.equal(body.model, "moonshotai/kimi-k3.1-pro");
});

test("api-key builtins can list models from their upstream", () => {
	const reg = createAdapterRegistry(REGISTRY_DEPS);
	for (const id of ["nvidia", "opencode-go", "opencode-zen"]) {
		assert.equal(typeof reg.forProvider(builtin(id)).listModels, "function", id);
	}
});
