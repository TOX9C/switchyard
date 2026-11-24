import { test } from "node:test";
import assert from "node:assert/strict";
import { createCompatibleAdapter } from "../../src/providers/compatible.ts";
import type { ProviderDefinition, UpstreamProtocol } from "../../src/domain/types.ts";
import type { ResolvedRoute } from "../../src/pipeline/resolve.ts";
import { DEFAULT_KEY_POLICY } from "../../src/domain/types.ts";
import type { Credential } from "../../src/domain/types.ts";
import {
	jsonScript,
	startMockUpstream,
	type MockUpstream,
} from "../pipeline/helpers.ts";

const CREDENTIAL: Credential = {
	id: "k1",
	connectionId: "p/main",
	label: "key-1",
	credentialRef: "ref-k1",
	priority: 1,
	enabled: true,
};

function provider(
	kind: ProviderDefinition["kind"],
	upstreamProtocol: UpstreamProtocol,
): ProviderDefinition {
	return {
		id: "custom",
		name: "Custom",
		kind,
		baseUrl: "http://127.0.0.1:9/v1",
		defaultUpstreamProtocol: upstreamProtocol,
	};
}

function routeFor(p: ProviderDefinition, up: UpstreamProtocol): ResolvedRoute {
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
		upstreamProtocol: up,
		connection: conn,
		connectionKey: `${p.id}/main`,
		provider: p,
		upstreamBaseUrl: "http://127.0.0.1:9/v1",
		pool: [conn],
		affinityKey: null,
	};
}

test("compatible kinds hit the right path and auth header", async () => {
	const adapter = createCompatibleAdapter();
	const cases: {
		kind: ProviderDefinition["kind"];
		up: UpstreamProtocol;
		path: string;
		authHeader: string;
		authValue: string;
	}[] = [
		{
			kind: "openai-compatible",
			up: "openai-chat",
			path: "/chat/completions",
			authHeader: "authorization",
			authValue: "Bearer sec-1",
		},
		{
			kind: "openai-responses-compatible",
			up: "openai-responses",
			path: "/responses",
			authHeader: "authorization",
			authValue: "Bearer sec-1",
		},
		{
			kind: "anthropic-compatible",
			up: "anthropic",
			path: "/messages",
			authHeader: "x-api-key",
			authValue: "sec-1",
		},
	];
	for (const c of cases) {
		const p = provider(c.kind, c.up);
		const prepared = await adapter.prepareRequest({
			route: routeFor(p, c.up),
			credential: CREDENTIAL,
			secret: () => "sec-1",
			clientBody: { model: "m", messages: [{ role: "user", content: "hi" }] },
			stream: false,
			attempt: 1,
		});
		assert.equal(prepared.url, `http://127.0.0.1:9/v1${c.path}`, c.kind);
		assert.equal(prepared.headers[c.authHeader], c.authValue, c.kind);
		if (c.up === "anthropic") {
			assert.equal(prepared.headers["anthropic-version"], "2023-06-01");
			assert.equal(prepared.headers["authorization"], undefined);
		}
	}
});

test("listModels returns route-ready ids", async () => {
	const mock: MockUpstream = await startMockUpstream();
	try {
		mock.setScript(
			"sec-L",
			jsonScript(200, { data: [{ id: "org/model-a" }, { id: "plain-b" }] }),
		);
		const adapter = createCompatibleAdapter();
		assert.ok(adapter.listModels !== undefined);
		const ids = await adapter.listModels({
			provider: provider("openai-compatible", "openai-chat"),
			baseUrl: `${mock.url}/v1`,
			secret: () => "sec-L",
			dispatcher: undefined,
			signal: new AbortController().signal,
		});
		assert.deepEqual(ids, ["org/model-a", "plain-b"]);
		assert.equal(mock.requests.length, 1);
		assert.equal(mock.requests[0]?.url, "/v1/models");
		assert.equal(mock.requests[0]?.secret, "sec-L");
	} finally {
		await mock.close();
	}
});

test("listModels uses x-api-key for anthropic-compatible", async () => {
	const mock = await startMockUpstream();
	try {
		mock.setScript("sec-A", jsonScript(200, { data: [{ id: "claude-x" }] }));
		const adapter = createCompatibleAdapter();
		assert.ok(adapter.listModels !== undefined);
		const ids = await adapter.listModels({
			provider: provider("anthropic-compatible", "anthropic"),
			baseUrl: `${mock.url}/v1`,
			secret: () => "sec-A",
			dispatcher: undefined,
			signal: new AbortController().signal,
		});
		assert.deepEqual(ids, ["claude-x"]);
		// The mock captures x-api-key as the request's secret.
		assert.equal(mock.requests[0]?.secret, "sec-A");
	} finally {
		await mock.close();
	}
});
