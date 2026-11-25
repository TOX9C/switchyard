import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { createAntigravityAdapter } from "../../src/providers/antigravity.ts";
import type { OAuthService } from "../../src/oauth/service.ts";
import { BUILTIN_PROVIDERS } from "../../src/providers/registry.ts";
import { DEFAULT_KEY_POLICY } from "../../src/domain/types.ts";
import type { Credential } from "../../src/domain/types.ts";
import type { ResolvedRoute } from "../../src/pipeline/resolve.ts";
import { codecs } from "../../src/protocols/index.ts";
import { stableSessionId } from "../../src/protocols/antigravity.ts";
import { DirectError } from "../../src/domain/errors.ts";

const OAUTH_STUB: OAuthService = {
	accessToken: () => Promise.resolve("ag-access-token"),
	projectId: () => "proj-9",
	ensureProjectId: async () => "proj-9",
	beginLogin: () => ({ authorizeUrl: "", state: "" }),
	completeLogin: () => Promise.resolve({ providerId: "", connectionId: "" }),
};

const CREDENTIAL: Credential = {
	id: "oauth",
	connectionId: "antigravity/main",
	label: "main",
	credentialRef: "oauth",
	priority: 1,
	enabled: true,
};

function route(stream = true): ResolvedRoute {
	const p = BUILTIN_PROVIDERS.find((b) => b.id === "antigravity");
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
		model: "gemini-3-flash-exact",
		clientProtocol: "openai-chat",
		upstreamProtocol: "antigravity",
		connection: conn,
		connectionKey: "antigravity/main",
		provider: p,
		upstreamBaseUrl: "http://127.0.0.1:9",
		pool: [conn],
		affinityKey: null,
	};
}

const CLIENT_BODY = {
	model: "client-side-name",
	messages: [{ role: "user", content: "hello antigravity" }],
};

test("antigravity request uses project id, stable session id, and exact model", async () => {
	const adapter = createAntigravityAdapter(OAUTH_STUB);
	const r = route(true);
	const prepared = await adapter.prepareRequest({
		route: r,
		credential: CREDENTIAL,
		secret: () => {
			throw new Error("secret() must not be called for oauth adapters");
		},
		clientBody: CLIENT_BODY,
		stream: true,
		attempt: 1,
	});

	assert.equal(prepared.url, "http://127.0.0.1:9/v1internal:streamGenerateContent?alt=sse");
	assert.equal(prepared.headers["authorization"], "Bearer ag-access-token");
	assert.ok(prepared.headers["user-agent"]?.startsWith("antigravity/hub/"));

	const body = JSON.parse(prepared.body) as Record<string, unknown>;
	assert.equal(body.model, "gemini-3-flash-exact");
	assert.equal(body.project, "proj-9");
	assert.equal(body.requestType, "agent");
	assert.equal(typeof body.requestId, "string");
	const request = body.request as Record<string, unknown>;
	assert.equal(typeof request.sessionId, "string");

	const expectedSession = stableSessionId(
		codecs["openai-chat"].requestToChat(CLIENT_BODY),
	);
	assert.equal(request.sessionId, expectedSession);

	// A second attempt on the same conversation keeps the session id but gets
	// a fresh request id.
	const again = await adapter.prepareRequest({
		route: r,
		credential: CREDENTIAL,
		secret: () => "unused",
		clientBody: CLIENT_BODY,
		stream: true,
		attempt: 2,
	});
	const body2 = JSON.parse(again.body) as Record<string, unknown>;
	assert.equal((body2.request as Record<string, unknown>).sessionId, expectedSession);
	assert.notEqual(body2.requestId, body.requestId);
});

test("antigravity non-stream url and missing project error", async () => {
	const adapter = createAntigravityAdapter(OAUTH_STUB);
	const prepared = await adapter.prepareRequest({
		route: route(false),
		credential: CREDENTIAL,
		secret: () => "unused",
		clientBody: CLIENT_BODY,
		stream: false,
		attempt: 1,
	});
	assert.equal(prepared.url, "http://127.0.0.1:9/v1internal:generateContent");

	const noProject = createAntigravityAdapter({
		...OAUTH_STUB,
		projectId: () => null,
		ensureProjectId: async () => null,
	});
	await assert.rejects(
		noProject.prepareRequest({
			route: route(false),
			credential: CREDENTIAL,
			secret: () => "unused",
			clientBody: CLIENT_BODY,
			stream: false,
			attempt: 1,
		}),
		(e: unknown) => e instanceof DirectError && e.status === 502,
	);
});

test("antigravity listModels returns account model ids", async () => {
	const hits: { url: string; body: string; auth: string | undefined }[] = [];
	const server = createServer((req: IncomingMessage, res: ServerResponse) => {
		const chunks: Buffer[] = [];
		req.on("data", (c: Buffer) => chunks.push(c));
		req.on("end", () => {
			hits.push({
				url: req.url ?? "",
				body: Buffer.concat(chunks).toString("utf8"),
				auth: req.headers.authorization,
			});
			res.writeHead(200, { "content-type": "application/json" });
			res.end(
				JSON.stringify({
					models: {
						"gemini-3-flash": { displayName: "Flash" },
						"gemini-3.1-pro": { displayName: "Pro" },
					},
					webSearchModelIds: ["gemini-3-flash"],
				}),
			);
		});
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const port = (server.address() as AddressInfo).port;
	try {
		const adapter = createAntigravityAdapter(OAUTH_STUB);
		assert.ok(adapter.listModels !== undefined);
		const p = BUILTIN_PROVIDERS.find((b) => b.id === "antigravity");
		assert.ok(p !== undefined);
		const ids = await adapter.listModels({
			provider: p,
			baseUrl: `http://127.0.0.1:${port}`,
			secret: () =>
				JSON.stringify({
					accessToken: "sealed-access",
					refreshToken: "sealed-refresh",
					expiresAt: 1,
					projectId: "proj-9",
				}),
			dispatcher: undefined,
			signal: new AbortController().signal,
		});
		assert.deepEqual(ids, ["gemini-3-flash", "gemini-3.1-pro"]);
		assert.equal(hits.length, 1);
		assert.equal(hits[0]?.url, "/v1internal:fetchAvailableModels");
		assert.equal(hits[0]?.auth, "Bearer sealed-access");
		assert.deepEqual(JSON.parse(hits[0]?.body ?? "{}"), { project: "proj-9" });
	} finally {
		server.closeAllConnections();
		await new Promise<void>((resolve) => server.close(() => resolve()));
	}
});
