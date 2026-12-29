import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, get, type Server } from "node:http";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { DatabaseSync } from "node:sqlite";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../../src/http/app.ts";
import { createCallRecorder } from "../../src/logs/recorder.ts";
import { createBindingCache } from "../../src/routing/bindings.ts";
import { loadSecretBox, type SecretBox } from "../../src/storage/secrets.ts";
import { CODEX_REFRESH_OWNER_KEY, SWITCHYARD_REFRESH_OWNER } from "../../src/credentials/ownership.ts";
import { openDb } from "../../src/storage/db.ts";
import { getAccount, listAccountsByProvider, loadAccountState, saveAccountState } from "../../src/storage/accounts.ts";
import { createAccountState } from "../../src/domain/state.ts";
import { providerId } from "../../src/domain/ids.ts";
import type { SignInFlow, SignedIn } from "../../src/oauth/flow.ts";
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
	flows?: readonly SignInFlow[],
	codexCallback?: Server,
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
		...(flows === undefined ? {} : { flows }),
		...(codexCallback === undefined ? {} : { codexCallback }),
	});
	t.after(() => app.close());
	return { app, db, secrets };
}

type RedirectStart = { kind: "redirect"; authUrl: string; pasteBack: boolean };
type StartResult = { state: string; start: RedirectStart };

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

test("POST /api/oauth/:provider/start returns state and a SignInStart", async (t) => {
	const { app } = await makeApp(t);

	const claude = await start(app, "claude-code");
	assert.equal(claude.start.kind, "redirect");
	assert.equal(claude.start.pasteBack, true);
	const claudeUrl = new URL(claude.start.authUrl);
	assert.equal(claudeUrl.origin + claudeUrl.pathname, "https://claude.ai/oauth/authorize");
	assert.equal(claudeUrl.searchParams.get("client_id"), "9d1c250a-e61b-44d9-88ed-5944d1962f5e");
	assert.equal(claudeUrl.searchParams.get("state"), claude.state);
	assert.equal(claudeUrl.searchParams.get("redirect_uri"), "http://localhost:54545/callback");
	assert.ok(claudeUrl.searchParams.get("code_challenge"));

	const ag = await start(app, "antigravity");
	assert.equal(ag.start.kind, "redirect");
	assert.equal(ag.start.pasteBack, false);
	const agUrl = new URL(ag.start.authUrl);
	assert.equal(agUrl.origin + agUrl.pathname, "https://accounts.google.com/o/oauth2/v2/auth");
	assert.equal(agUrl.searchParams.get("state"), ag.state);
	const redirectUri = agUrl.searchParams.get("redirect_uri") ?? "";
	assert.ok(redirectUri.startsWith("http://localhost"));
	assert.ok(redirectUri.endsWith("/api/oauth/callback"));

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
	const { state } = await start(app, "antigravity");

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
});

test("Codex imports from the loopback callback and reports success only after saving", { timeout: 5000 }, async (t) => {
	const callback = createServer();
	const { promise: tokenReady, resolve: returned } = Promise.withResolvers<void>();
	const { promise: exchangeStarted, resolve: exchanged } = Promise.withResolvers<void>();
	const { app, db, secrets } = await makeApp(t, async (url, init) => {
		assert.equal(url, "https://auth.openai.com/oauth/token");
		const form = new URLSearchParams(init.body);
		assert.equal(form.get("code"), "openai-code");
		assert.equal(form.get("redirect_uri"), "http://localhost:1455/auth/callback");
		assert.ok(form.get("code_verifier"));
		exchanged();
		await tokenReady;
		return jsonResponse(200, { access_token: "access-token-secret", refresh_token: "refresh-token-secret", expires_in: 3600 });
	}, undefined, callback);
	t.after(() => { returned(); callback.close(); });
	const abort = AbortSignal.timeout(3000);
	callback.listen(0, "127.0.0.1");
	await once(callback, "listening");
	const address = callback.address();
	assert.ok(address !== null && typeof address === "object");
	const root = `http://127.0.0.1:${address.port}`;
	const { state } = await start(app, "codex");
	const poll = () => app.inject({ method: "POST", url: "/api/oauth/codex/poll", payload: { state } });
	assert.deepEqual((await poll()).json(), { status: "pending" });

	const claude = await start(app, "claude-code");
	const redirect = (value: string) => `${root}/auth/callback?code=openai-code&state=${encodeURIComponent(value)}`;
	assert.equal((await fetch(redirect(claude.state))).status, 400);
	assert.equal((await fetch(redirect("unknown"))).status, 400);
	const invalidHost = get(redirect("unknown"), { headers: { host: "not-loopback.test" }, signal: abort });
	const [invalidResponse] = await once(invalidHost, "response");
	invalidResponse.resume();
	assert.equal(invalidResponse.statusCode, 421);
	const result = fetch(redirect(state), { signal: abort });
	try {
		await Promise.race([exchangeStarted, result.then(() => assert.fail("callback returned before token exchange"))]);
		assert.deepEqual((await poll()).json(), { status: "pending" });
		assert.deepEqual(listAccountsByProvider(db, "codex"), []);
		const fallback = await app.inject({ method: "POST", url: "/api/oauth/codex/complete", payload: { state, code: "openai-code" } });
		assert.equal(fallback.statusCode, 409);
	} finally {
		returned();
	}
	const response = await result;
	assert.equal(response.status, 200);
	assert.equal(response.headers.get("referrer-policy"), "no-referrer");
	assert.ok(!(await response.text()).includes("openai-code"));

	const done = await poll();
	assert.equal(done.statusCode, 200);
	const { status, accountId } = done.json();
	assert.equal(status, "done");
	assert.ok(!done.body.includes("access-token-secret"));
	const account = getAccount(db, accountId);
	assert.ok(account !== null && secrets.open(account.secret).includes("refresh-token-secret"));
	assert.equal(account === null ? null : JSON.parse(secrets.open(account.secret)).meta[CODEX_REFRESH_OWNER_KEY], SWITCHYARD_REFRESH_OWNER);
	assert.equal((await fetch(redirect(state))).status, 400);

	const manual = await start(app, "codex");
	const pasted = await app.inject({
		method: "POST", url: "/api/oauth/codex/complete",
		payload: { state: manual.state, code: redirect(manual.state) },
	});
	assert.equal(pasted.statusCode, 200, pasted.body);
	const manualPoll = await app.inject({ method: "POST", url: "/api/oauth/codex/poll", payload: { state: manual.state } });
	assert.equal(manualPoll.json().accountId, pasted.json().accountId);
	assert.equal((await fetch(redirect(manual.state))).status, 400);
});

test("Codex keeps paste-back available without a loopback listener", async (t) => {
	const { app, db } = await makeApp(t, stubOAuthFetch({}).fetchImpl);
	const login = await start(app, "codex");
	assert.equal(login.start.pasteBack, true);
	const done = await app.inject({
		method: "POST", url: "/api/oauth/codex/complete",
		payload: { state: login.state, code: `http://localhost:1455/auth/callback?code=manual&state=${login.state}` },
	});
	assert.equal(done.statusCode, 200, done.body);
	assert.equal(listAccountsByProvider(db, "codex").length, 1);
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

test("methods a flow does not implement return 400", async (t) => {
	const { app } = await makeApp(t, stubOAuthFetch({}).fetchImpl);
	// antigravity has no device-code or token-import methods; the 400 fires
	// before any pending-state lookup.
	const poll = await app.inject({ method: "POST", url: "/api/oauth/antigravity/poll", payload: { state: "s" } });
	assert.equal(poll.statusCode, 400);
	const imp = await app.inject({ method: "POST", url: "/api/oauth/antigravity/import", payload: { text: "{}" } });
	assert.equal(imp.statusCode, 400);
});

// ---- Generic routes driven by a fake SignInFlow ----

function fakeSignedIn(code: string): SignedIn {
	return {
		credential: {
			kind: "oauth",
			accessToken: `at-${code}`,
			refreshToken: "rt",
			expiresAt: NOW + 3_600_000,
			meta: {},
		},
		identity: "fake-user",
		label: "Fake User",
		email: "fake@example.com",
	};
}

function makeFakeFlow(overrides: Partial<SignInFlow> = {}): SignInFlow {
	let n = 0;
	return {
		provider: providerId("fake-oauth"),
		async start() {
			n += 1;
			return {
				start: { kind: "redirect", authUrl: "https://fake.example/authorize", pasteBack: true },
				pending: { state: `fake-state-${n}`, verifier: "v" },
			};
		},
		async completeRedirect(_deps, _pending, input) {
			return fakeSignedIn(input.code);
		},
		async pollDevice(_deps, pending) {
			return pending["verifier"] === "done" ? fakeSignedIn("poll") : "pending";
		},
		async importToken(_deps, raw) {
			return fakeSignedIn(raw.trim());
		},
		async refresh(deps, credential) {
			return { ...credential, accessToken: "refreshed", expiresAt: deps.now() + 3_600_000 };
		},
		...overrides,
	};
}

test("fake flow: start/complete round-trips through the generic routes", async (t) => {
	const { app, db, secrets } = await makeApp(t, undefined, [makeFakeFlow()]);
	const res = await app.inject({ method: "POST", url: "/api/oauth/fake-oauth/start", payload: {} });
	assert.equal(res.statusCode, 200, res.body);
	const { state, start: sig } = res.json() as { state: string; start: { kind: string; authUrl: string; pasteBack: boolean } };
	assert.equal(sig.kind, "redirect");
	assert.equal(sig.pasteBack, true);

	const done = await app.inject({
		method: "POST",
		url: "/api/oauth/fake-oauth/complete",
		payload: { state, code: "abc" },
	});
	assert.equal(done.statusCode, 200, done.body);
	const body = done.json() as { accountId: string; email: string | null };
	assert.equal(body.email, "fake@example.com");
	const accounts = listAccountsByProvider(db, "fake-oauth");
	assert.equal(accounts.length, 1);
	assert.ok(secrets.open(accounts[0].secret).includes("at-abc"));
});

test("fake flow: device poll stays pending then completes", async (t) => {
	let polls = 0;
	const flow = makeFakeFlow({
		async pollDevice() {
			polls += 1;
			return polls >= 2 ? fakeSignedIn("device") : "pending";
		},
	});
	const { app } = await makeApp(t, undefined, [flow]);
	const { state } = (await app.inject({ method: "POST", url: "/api/oauth/fake-oauth/start", payload: {} })).json() as { state: string };

	const first = await app.inject({ method: "POST", url: "/api/oauth/fake-oauth/poll", payload: { state } });
	assert.equal(first.statusCode, 200);
	assert.deepEqual(first.json(), { status: "pending" });

	const second = await app.inject({ method: "POST", url: "/api/oauth/fake-oauth/poll", payload: { state } });
	assert.equal(second.statusCode, 200, second.body);
	assert.equal((second.json() as { status: string }).status, "done");
	// A finished device login cannot be polled again.
	const third = await app.inject({ method: "POST", url: "/api/oauth/fake-oauth/poll", payload: { state } });
	assert.equal(third.statusCode, 400);
});

test("fake flow: import accepts raw token text", async (t) => {
	const { app, db } = await makeApp(t, undefined, [makeFakeFlow()]);
	const res = await app.inject({
		method: "POST",
		url: "/api/oauth/fake-oauth/import",
		payload: { text: "  imported-token  " },
	});
	assert.equal(res.statusCode, 200, res.body);
	assert.equal((res.json() as { accountId: string }).accountId.length > 0, true);
	assert.equal(listAccountsByProvider(db, "fake-oauth").length, 1);
});

test("Codex re-import does not inherit the previous access token's expiry or refresh token", async (t) => {
	const { app, db, secrets } = await makeApp(t);
	const nested = { tokens: { access_token: "fresh-token", account_id: "fixture-account" }, email: "fixture@example.com" };
	const old = { access_token: "old-token", account_id: "fixture-account", email: nested.email, refresh_token: "old-refresh", expired: "2020-01-01T00:00:00Z" };
	for (const file of [old, nested]) {
		const res = await app.inject({ method: "POST", url: "/api/oauth/codex/import", payload: { text: JSON.stringify(file) } });
		assert.equal(res.statusCode, 200, res.body);
	}
	const accounts = listAccountsByProvider(db, "codex");
	assert.equal(accounts.length, 1);
	const credential = JSON.parse(secrets.open(accounts[0]!.secret));
	assert.equal(credential.accessToken, "fresh-token");
	assert.equal(credential.refreshToken, null);
	assert.equal(credential.expiresAt, null);
});

test("reconnecting Codex clears only an old authorization cooldown", async (t) => {
	const { app, db } = await makeApp(t);
	const login = async (access_token: string) => {
		const text = JSON.stringify({ access_token, email: "fixture@example.com" });
		const res = await app.inject({ method: "POST", url: "/api/oauth/codex/import", payload: { text } });
		assert.equal(res.statusCode, 200);
		return res.json().accountId as string;
	};
	const id = await login("old");
	for (const accountReason of ["unauthorized", "payment_required"] as const) {
		saveAccountState(db, id, createAccountState({ accountRetryAfter: NOW + 60_000, accountReason }));
		assert.equal(await login("new-" + accountReason), id);
		assert.equal(loadAccountState(db, id).accountReason, accountReason === "unauthorized" ? null : accountReason);
	}
});
