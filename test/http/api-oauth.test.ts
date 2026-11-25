import { test } from "node:test";
import assert from "node:assert/strict";
import { DirectError } from "../../src/domain/errors.ts";
import type { OAuthService } from "../../src/oauth/service.ts";
import { makeHttpEnv, postJson, type HttpEnv } from "./helpers.ts";

function stubOAuth(over: Partial<OAuthService> = {}): OAuthService {
	return {
		accessToken: async () => "tok",
		projectId: () => null,
		ensureProjectId: async () => null,
		beginLogin: (providerId, connectionId) => ({
			authorizeUrl: `https://auth.example/authorize?provider=${providerId}&connection=${connectionId}`,
			state: "state-123",
		}),
		completeLogin: async () => ({ providerId: "claude-code", connectionId: "work" }),
		...over,
	};
}

async function oauthEnv(over: Partial<OAuthService> = {}): Promise<HttpEnv> {
	return makeHttpEnv({ oauth: stubOAuth(over) });
}

test("oauth begin returns authorize url and state", async (t) => {
	const env = await oauthEnv();
	t.after(() => env.cleanup());

	const res = await postJson(env.base, "/api/oauth/claude-code/begin", {
		connectionId: "work",
	});
	assert.equal(res.status, 200);
	const body = (await res.json()) as { authorizeUrl: string; state: string };
	assert.equal(body.state, "state-123");
	assert.ok(body.authorizeUrl.includes("claude-code"));
	assert.ok(body.authorizeUrl.includes("work"));
});

test("oauth begin rejects unknown provider and missing connectionId", async (t) => {
	const env = await oauthEnv();
	t.after(() => env.cleanup());

	const bad = await postJson(env.base, "/api/oauth/gemini/begin", {
		connectionId: "work",
	});
	assert.equal(bad.status, 400);
	assert.equal(((await bad.json()) as { error: { code: string } }).error.code, "INVALID_REQUEST");

	const missing = await postJson(env.base, "/api/oauth/claude-code/begin", {});
	assert.equal(missing.status, 400);
});

test("oauth complete returns provider and connection", async (t) => {
	const env = await oauthEnv();
	t.after(() => env.cleanup());

	const res = await postJson(env.base, "/api/oauth/complete", {
		state: "state-123",
		callback: "http://localhost:54545/callback?code=abc&state=state-123",
	});
	assert.equal(res.status, 200);
	assert.deepEqual(await res.json(), {
		providerId: "claude-code",
		connectionId: "work",
	});
});

test("oauth complete maps errors to status", async (t) => {
	const env = await oauthEnv({
		completeLogin: async (state) => {
			if (state === "bad") {
				throw new DirectError(400, "INVALID_REQUEST", "OAuth login state is unknown or expired");
			}
			throw new DirectError(503, "UPSTREAM_ERROR", "token endpoint unreachable");
		},
	});
	t.after(() => env.cleanup());

	const bad = await postJson(env.base, "/api/oauth/complete", {
		state: "bad",
		callback: "code-only",
	});
	assert.equal(bad.status, 400);
	const badBody = (await bad.json()) as { error: { code: string; message: string } };
	assert.equal(badBody.error.code, "INVALID_REQUEST");
	assert.ok(badBody.error.message.includes("unknown or expired"));

	const down = await postJson(env.base, "/api/oauth/complete", {
		state: "other",
		callback: "code-only",
	});
	assert.equal(down.status, 503);
	assert.equal(((await down.json()) as { error: { code: string } }).error.code, "UPSTREAM_ERROR");
});

test("oauth routes return 503 without an oauth service", async (t) => {
	const env = await makeHttpEnv();
	t.after(() => env.cleanup());

	const begin = await postJson(env.base, "/api/oauth/claude-code/begin", {
		connectionId: "work",
	});
	assert.equal(begin.status, 503);
	const complete = await postJson(env.base, "/api/oauth/complete", {
		state: "s",
		callback: "c",
	});
	assert.equal(complete.status, 503);
});

test("cross-site guard applies to oauth mutations", async (t) => {
	const env = await oauthEnv();
	t.after(() => env.cleanup());

	for (const path of ["/api/oauth/claude-code/begin", "/api/oauth/complete"]) {
		const cross = await postJson(env.base, path, { connectionId: "work", state: "s", callback: "c" }, {
			"sec-fetch-site": "cross-site",
		});
		assert.equal(cross.status, 403, path);
		const evil = await postJson(env.base, path, { connectionId: "work" }, {
			origin: "https://evil.example",
		});
		assert.equal(evil.status, 403, `${path} origin`);
	}

	const ok = await postJson(env.base, "/api/oauth/claude-code/begin", {
		connectionId: "work",
	});
	assert.equal(ok.status, 200);
});
