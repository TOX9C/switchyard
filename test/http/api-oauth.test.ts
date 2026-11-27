import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { DatabaseSync } from "node:sqlite";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../../src/http/app.ts";
import { createCallRecorder } from "../../src/logs/recorder.ts";
import { createBindingCache } from "../../src/routing/bindings.ts";
import { loadSecretBox, type SecretBox } from "../../src/storage/secrets.ts";
import { openDb } from "../../src/storage/db.ts";
import { getAccount, listAccountsByProvider } from "../../src/storage/accounts.ts";
import type { OAuthFetch } from "../../src/oauth/http.ts";
import { TEST_SECRET_ENV } from "../pipeline/helpers.ts";

const NOW = 1_800_000_000_000;

function jsonResponse(status: number, body: unknown): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: { "content-type": "application/json" },
	});
}

function tempDb(t: TestContext): { db: DatabaseSync; dataDir: string; secrets: SecretBox } {
	const dir = mkdtempSync(join(tmpdir(), "switchyard-api-oauth-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	return {
		db: openDb(join(dir, "switchyard.sqlite")),
		dataDir: join(dir, "data"),
		secrets: loadSecretBox(TEST_SECRET_ENV),
	};
}

async function makeApp(
	t: TestContext,
	oauthFetch?: OAuthFetch,
): Promise<{ app: FastifyInstance; db: DatabaseSync; secrets: SecretBox }> {
	const { db, dataDir, secrets } = tempDb(t);
	const app = await buildApp({
		db,
		secrets,
		executors: new Map(),
		recorder: createCallRecorder({ db, dataDir }),
		bindings: createBindingCache({ ttlMs: () => 300_000 }),
		dataDir,
		now: () => NOW,
		...(oauthFetch === undefined ? {} : { oauthFetch }),
	});
	t.after(() => app.close());
	return { app, db, secrets };
}

type StartResult = { authUrl: string; state: string; redirectUri: string };

async function start(app: FastifyInstance, provider: string): Promise<StartResult> {
	const res = await app.inject({ method: "POST", url: `/api/oauth/${provider}/start`, payload: {} });
	assert.equal(res.statusCode, 200, res.body);
	return res.json() as StartResult;
}

// Token endpoint answers with tokens; profile/userinfo endpoints answer with
// account metadata. Anything else fails loudly.
function stubOAuthFetch(profile: Record<string, unknown>): { fetchImpl: OAuthFetch; calls: string[] } {
	const calls: string[] = [];
	const fetchImpl: OAuthFetch = async (url) => {
		calls.push(url);
		if (url.includes("oauth/token") || url.includes("oauth2.googleapis.com/token")) {
			return jsonResponse(200, {
				access_token: "access-token-secret",
				refresh_token: "refresh-token-secret",
				expires_in: 3600,
			});
		}
		if (url.includes("profile") || url.includes("userinfo")) {
			return jsonResponse(200, profile);
		}
		return jsonResponse(404, { error: "unstubbed url" });
	};
	return { fetchImpl, calls };
}

test("POST /api/oauth/:provider/start returns authUrl, state and redirectUri", async (t) => {
	const { app } = await makeApp(t);

	const claude = await start(app, "claude-code");
	const claudeUrl = new URL(claude.authUrl);
	assert.equal(claudeUrl.origin + claudeUrl.pathname, "https://claude.ai/oauth/authorize");
	assert.equal(claudeUrl.searchParams.get("client_id"), "9d1c250a-e61b-44d9-88ed-5944d1962f5e");
	assert.equal(claudeUrl.searchParams.get("state"), claude.state);
	assert.equal(claudeUrl.searchParams.get("redirect_uri"), "http://localhost:54545/callback");
	assert.equal(claude.redirectUri, "http://localhost:54545/callback");
	assert.ok(claudeUrl.searchParams.get("code_challenge"));

	const ag = await start(app, "antigravity");
	const agUrl = new URL(ag.authUrl);
	assert.equal(agUrl.origin + agUrl.pathname, "https://accounts.google.com/o/oauth2/v2/auth");
	assert.equal(agUrl.searchParams.get("state"), ag.state);
	assert.ok(ag.redirectUri.startsWith("http://localhost"));
	assert.ok(ag.redirectUri.endsWith("/api/oauth/callback"));
	assert.equal(agUrl.searchParams.get("redirect_uri"), ag.redirectUri);

	const missing = await app.inject({ method: "POST", url: "/api/oauth/nvidia/start", payload: {} });
	assert.equal(missing.statusCode, 404);
});

test("claude-code complete exchanges the code and creates an OAuth account", async (t) => {
	const { fetchImpl, calls } = stubOAuthFetch({
		email: "dev@example.com",
		account: { uuid: "acct-1" },
		organization: { uuid: "org-1" },
	});
	const { app, db, secrets } = await makeApp(t, fetchImpl);
	const { state } = await start(app, "claude-code");

	const res = await app.inject({
		method: "POST",
		url: "/api/oauth/claude-code/complete",
		payload: { state, code: "the-auth-code" },
	});
	assert.equal(res.statusCode, 200, res.body);
	const body = res.json() as { provider: string; accountId: string; label: string; email: string | null };
	assert.equal(body.provider, "claude-code");
	assert.equal(body.email, "dev@example.com");
	assert.ok(calls.some((u) => u.includes("platform.claude.com/v1/oauth/token")));
	assert.ok(calls.some((u) => u.includes("api.anthropic.com/api/oauth/profile")));

	const accounts = listAccountsByProvider(db, "claude-code");
	assert.equal(accounts.length, 1);
	const account = accounts[0];
	assert.equal(account.label, "dev@example.com");
	const opened = secrets.open(account.secret);
	assert.ok(opened.includes("access-token-secret"));
	assert.ok(opened.includes("refresh-token-secret"));
	// Nothing secret leaks into the response.
	assert.ok(!res.body.includes("access-token-secret"));
	assert.ok(!res.body.includes("refresh-token-secret"));
});

test("complete accepts a pasted redirect URL and the code#state form", async (t) => {
	const { app } = await makeApp(t, stubOAuthFetch({ email: "p@example.com" }).fetchImpl);
	const { state } = await start(app, "claude-code");

	// Full redirect URL carrying its own state.
	const pasted = await app.inject({
		method: "POST",
		url: "/api/oauth/claude-code/complete",
		payload: {
			code: `http://localhost:54545/callback?code=pasted-code&state=${encodeURIComponent(state)}`,
		},
	});
	assert.equal(pasted.statusCode, 200, pasted.body);

	// Claude's `code#state` paste form, explicit state in the body.
	const second = await start(app, "claude-code");
	const frag = await app.inject({
		method: "POST",
		url: "/api/oauth/claude-code/complete",
		payload: { state: second.state, code: `frag-code#${second.state}` },
	});
	assert.equal(frag.statusCode, 200, frag.body);
});

test("complete rejects unknown, expired, mismatched and malformed input", async (t) => {
	const { app } = await makeApp(t, stubOAuthFetch({ email: "x@example.com" }).fetchImpl);
	const { state } = await start(app, "claude-code");

	const cases: Array<[Record<string, unknown>, number]> = [
		[{ state: "bogus", code: "c" }, 400],
		[{ state, code: "" }, 400],
		[{ code: "c" }, 400],
		[{ state, code: "http://localhost:54545/callback?error=access_denied" }, 400],
		[{ state, code: "http://localhost:54545/callback" }, 400],
		[{ state: "different-state", code: `http://localhost:54545/callback?code=c&state=${state}` }, 400],
	];
	for (const [payload, status] of cases) {
		const res = await app.inject({ method: "POST", url: "/api/oauth/claude-code/complete", payload });
		assert.equal(res.statusCode, status, JSON.stringify(payload));
	}

	const wrongProvider = await app.inject({ method: "POST", url: "/api/oauth/nvidia/complete", payload: { state, code: "c" } });
	assert.equal(wrongProvider.statusCode, 404);

	// A state is single-use.
	const first = await app.inject({
		method: "POST",
		url: "/api/oauth/claude-code/complete",
		payload: { state, code: "final-code" },
	});
	assert.equal(first.statusCode, 200, first.body);
	const replay = await app.inject({
		method: "POST",
		url: "/api/oauth/claude-code/complete",
		payload: { state, code: "final-code" },
	});
	assert.equal(replay.statusCode, 400);
});

test("antigravity: browser callback at /api/oauth/callback completes sign-in", async (t) => {
	const { fetchImpl } = stubOAuthFetch({ email: "ag@example.com", name: "AG User" });
	const { app, db, secrets } = await makeApp(t, fetchImpl);
	const { state, redirectUri } = await start(app, "antigravity");

	const res = await app.inject({
		method: "GET",
		url: `/api/oauth/callback?code=browser-code&state=${encodeURIComponent(state)}`,
	});
	assert.equal(res.statusCode, 200);
	assert.match(res.headers["content-type"] ?? "", /text\/html/);
	assert.ok(res.body.includes("Signed in"));
	assert.ok(res.body.includes("ag@example.com"));

	const accounts = listAccountsByProvider(db, "antigravity");
	assert.equal(accounts.length, 1);
	const opened = secrets.open(accounts[0].secret);
	assert.ok(opened.includes("access-token-secret"));
	assert.ok(opened.includes("refresh-token-secret"));

	// redirectUri was the URL the provider sent the browser to.
	assert.ok(redirectUri.endsWith("/api/oauth/callback"));
});

test("GET /api/oauth/callback renders an error page for bad input", async (t) => {
	const { app } = await makeApp(t, stubOAuthFetch({}).fetchImpl);

	const missing = await app.inject({ method: "GET", url: "/api/oauth/callback" });
	assert.equal(missing.statusCode, 400);
	assert.match(missing.body, /Sign-in failed/);

	const providerError = await app.inject({
		method: "GET",
		url: "/api/oauth/callback?error=access_denied&state=s",
	});
	assert.equal(providerError.statusCode, 400);
	assert.ok(providerError.body.includes("access_denied"));

	const unknown = await app.inject({ method: "GET", url: "/api/oauth/callback?code=c&state=unknown" });
	assert.equal(unknown.statusCode, 400);
});

test("re-login with the same OAuth email updates the existing account", async (t) => {
	const { fetchImpl } = stubOAuthFetch({ email: "same@example.com" });
	const { app, db } = await makeApp(t, fetchImpl);

	const first = await start(app, "claude-code");
	const one = await app.inject({
		method: "POST",
		url: "/api/oauth/claude-code/complete",
		payload: { state: first.state, code: "code-1" },
	});
	assert.equal(one.statusCode, 200, one.body);
	const accountId = (one.json() as { accountId: string }).accountId;

	const second = await start(app, "claude-code");
	const two = await app.inject({
		method: "POST",
		url: "/api/oauth/claude-code/complete",
		payload: { state: second.state, code: "code-2" },
	});
	assert.equal(two.statusCode, 200, two.body);
	assert.equal((two.json() as { accountId: string }).accountId, accountId);

	const accounts = listAccountsByProvider(db, "claude-code");
	assert.equal(accounts.length, 1);
	assert.equal(getAccount(db, accountId)?.label, "same@example.com");
});
