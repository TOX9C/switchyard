import { test } from "node:test";
import assert from "node:assert/strict";
import { createOAuthService, type OAuthService } from "../../src/oauth/service.ts";
import { BUILTIN_PROVIDERS } from "../../src/providers/registry.ts";
import {
	addConnection,
	makeRepoEnv,
	startMockUpstream,
	type MockUpstream,
	type RepoEnv,
} from "../pipeline/helpers.ts";
import type { Connection, Credential, ProviderDefinition } from "../../src/domain/types.ts";
import { connectionKey, credentialKey } from "../../src/storage/repo.ts";
import { DirectError } from "../../src/domain/errors.ts";

// ---------------------------------------------------------------------------
// Fixture: one node:http mock serves the OAuth token endpoint and the
// Antigravity control-plane calls. deps.endpoints points every URL at it.
// ---------------------------------------------------------------------------

type MockState = {
	tokenStatus: number;
	tokenBody: unknown;
	loadCodeAssistBody: unknown;
	onboardBody: unknown;
	refreshCalls: number;
	exchangeCalls: number;
};

function makeState(): MockState {
	return {
		tokenStatus: 200,
		tokenBody: { access_token: "tok", refresh_token: "rt", expires_in: 3600 },
		loadCodeAssistBody: {},
		onboardBody: { done: true, response: { cloudaicompanionProject: "proj-onboard" } },
		refreshCalls: 0,
		exchangeCalls: 0,
	};
}

async function startOAuthMock(state: MockState): Promise<MockUpstream> {
	const up = await startMockUpstream();
	up.setFallback((_req, res, ctx) => {
		const path = ctx.url.split("?")[0] ?? "";
		const json = (status: number, body: unknown) => {
			res.writeHead(status, { "content-type": "application/json" });
			res.end(JSON.stringify(body));
		};
		if (path === "/token") {
			const params = new URLSearchParams(ctx.body);
			let grant = params.get("grant_type");
			if (grant === null) {
				try {
					grant = String((JSON.parse(ctx.body) as { grant_type?: string }).grant_type ?? "");
				} catch {
					grant = "";
				}
			}
			if (grant === "refresh_token") state.refreshCalls++;
			if (grant === "authorization_code") state.exchangeCalls++;
			json(state.tokenStatus, state.tokenBody);
			return;
		}
		if (path === "/v1internal:loadCodeAssist") {
			json(200, state.loadCodeAssistBody);
			return;
		}
		if (path === "/v1internal:onboardUser") {
			json(200, state.onboardBody);
			return;
		}
		json(404, { error: "unmocked" });
	});
	return up;
}

function endpointsFor(up: MockUpstream) {
	return {
		claudeCode: {
			authorizeUrl: `${up.url}/authorize`,
			tokenUrl: `${up.url}/token`,
			redirectUri: "http://localhost:54545/callback",
		},
		antigravity: {
			authorizeUrl: `${up.url}/authorize`,
			tokenUrl: `${up.url}/token`,
			apiUrl: up.url,
			redirectUri: "http://localhost:51121/oauth-callback",
		},
	};
}

function provider(id: string): ProviderDefinition {
	const p = BUILTIN_PROVIDERS.find((b) => b.id === id);
	assert.ok(p !== undefined);
	return p;
}

function makeService(
	env: RepoEnv,
	up: MockUpstream,
	now: () => number = () => 1_000_000,
	dispatcher?: (c: Connection) => undefined,
): OAuthService {
	return createOAuthService({
		repo: env.repo,
		now,
		dispatcher: dispatcher ?? (() => undefined),
		endpoints: endpointsFor(up),
	});
}

function oauthCredential(
	env: RepoEnv,
	conn: Connection,
	sealed: Record<string, unknown>,
): Credential {
	const cred: Credential = {
		id: "oauth",
		connectionId: connectionKey(conn.providerId, conn.id),
		label: conn.id,
		credentialRef: "oauth",
		priority: 1,
		enabled: true,
	};
	env.repo.upsertCredential(cred, JSON.stringify(sealed));
	return cred;
}

function addOAuthConnection(env: RepoEnv, providerId: string, id = "main"): Connection {
	env.repo.upsertProvider(provider(providerId));
	return addConnection(env.repo, { providerId, id, proxy: "direct" });
}

test("refresh single-flight", async () => {
	const state = makeState();
	state.tokenBody = {
		access_token: "new-access-token",
		refresh_token: "new-refresh-token",
		expires_in: 3600,
	};
	const up = await startOAuthMock(state);
	const env = makeRepoEnv();
	try {
		const conn = addOAuthConnection(env, "claude-code");
		const cred = oauthCredential(env, conn, {
			accessToken: "old-access",
			refreshToken: "old-refresh",
			expiresAt: 0,
			projectId: null,
		});
		const svc = makeService(env, up);
		const results = await Promise.all(
			Array.from({ length: 5 }, () => svc.accessToken(conn, cred)),
		);
		assert.deepEqual(results, Array(5).fill("new-access-token"));
		assert.equal(state.refreshCalls, 1);
	} finally {
		env.cleanup();
		await up.close();
	}
});

test("refresh failure is explicit", async () => {
	const state = makeState();
	state.tokenStatus = 400;
	state.tokenBody = { error: "invalid_grant", access_token: "LEAKED-UPSTREAM-TOKEN" };
	const up = await startOAuthMock(state);
	const env = makeRepoEnv();
	try {
		const conn = addOAuthConnection(env, "claude-code");
		const cred = oauthCredential(env, conn, {
			accessToken: "old-access",
			refreshToken: "old-refresh-secret",
			expiresAt: 0,
			projectId: null,
		});
		const svc = makeService(env, up);
		await assert.rejects(
			svc.accessToken(conn, cred),
			(e: unknown) => {
				assert.ok(e instanceof DirectError);
				assert.equal(e.status, 502);
				assert.equal(e.code, "UPSTREAM_ERROR");
				assert.ok(e.message.includes("claude-code@main"));
				assert.ok(e.message.includes("HTTP 400"));
				assert.ok(!e.message.includes("LEAKED-UPSTREAM-TOKEN"));
				assert.ok(!e.message.includes("old-refresh-secret"));
				assert.ok(!e.message.includes("old-access"));
				return true;
			},
		);
	} finally {
		env.cleanup();
		await up.close();
	}
});

test("begin and complete login stores sealed tokens without email", async () => {
	const state = makeState();
	state.tokenBody = {
		access_token: "claude-access-1",
		refresh_token: "claude-refresh-1",
		expires_in: 3600,
		account: { email_address: "user@example.com" },
	};
	const up = await startOAuthMock(state);
	const env = makeRepoEnv();
	try {
		const svc = makeService(env, up);
		const { authorizeUrl, state: loginState } = svc.beginLogin("claude-code", "main");
		assert.ok(authorizeUrl.startsWith(`${up.url}/authorize?`));
		assert.ok(authorizeUrl.includes(`state=${loginState}`));
		assert.ok(authorizeUrl.includes("client_id="));

		const result = await svc.completeLogin(loginState, "the-auth-code");
		assert.deepEqual(result, { providerId: "claude-code", connectionId: "main" });
		assert.equal(state.exchangeCalls, 1);

		const conns = env.repo.listConnections("claude-code");
		assert.equal(conns.length, 1);
		assert.equal(conns[0]?.id, "main");
		assert.equal(conns[0]?.label, "main");
		assert.equal(conns[0]?.proxy, "inherit");

		const creds = env.repo.listCredentials(connectionKey("claude-code", "main"));
		assert.equal(creds.length, 1);
		assert.equal(creds[0]?.id, "oauth");
		assert.equal(creds[0]?.label, "main");
		assert.equal(creds[0]?.priority, 1);

		const sealed = JSON.parse(
			env.repo.readSecret(credentialKey(connectionKey("claude-code", "main"), "oauth")),
		) as Record<string, unknown>;
		assert.equal(sealed.accessToken, "claude-access-1");
		assert.equal(sealed.refreshToken, "claude-refresh-1");
		assert.equal(sealed.projectId, null);
		assert.equal(typeof sealed.expiresAt, "number");

		// Raw scan: no plaintext token or email anywhere in the credentials table.
		const rows = env.db
			.prepare("SELECT secret FROM credentials")
			.all() as { secret: string | null }[];
		for (const row of rows) {
			const s = row.secret ?? "";
			assert.ok(!s.includes("claude-access-1"));
			assert.ok(!s.includes("claude-refresh-1"));
			assert.ok(!s.includes("user@example.com"));
		}
	} finally {
		env.cleanup();
		await up.close();
	}
});

test("complete login rejects unknown state", async () => {
	const state = makeState();
	const up = await startOAuthMock(state);
	const env = makeRepoEnv();
	try {
		const svc = makeService(env, up);
		await assert.rejects(svc.completeLogin("no-such-state", "code"), (e: unknown) => {
			assert.ok(e instanceof DirectError);
			assert.equal(e.status, 400);
			return true;
		});
		assert.equal(state.exchangeCalls, 0);

		// Expired pending logins are rejected too.
		let now = 1_000_000;
		const svc2 = makeService(env, up, () => now);
		const { state: s } = svc2.beginLogin("claude-code", "main");
		now += 16 * 60_000;
		await assert.rejects(svc2.completeLogin(s, "code"), (e: unknown) => {
			assert.ok(e instanceof DirectError);
			assert.equal(e.status, 400);
			return true;
		});
		assert.equal(state.exchangeCalls, 0);
	} finally {
		env.cleanup();
		await up.close();
	}
});

test("claude code paste form code#state is accepted", async () => {
	const state = makeState();
	state.tokenBody = {
		access_token: "paste-access",
		refresh_token: "paste-refresh",
		expires_in: 3600,
	};
	const up = await startOAuthMock(state);
	const env = makeRepoEnv();
	try {
		const svc = makeService(env, up);
		const { state: loginState } = svc.beginLogin("claude-code", "main");
		await svc.completeLogin(loginState, `the-code#${loginState}`);
		assert.equal(state.exchangeCalls, 1);
		const exchange = up.requests.find((r) => r.url === "/token");
		assert.ok(exchange !== undefined);
		const body = JSON.parse(exchange.body) as Record<string, unknown>;
		assert.equal(body.code, "the-code");
		assert.equal(body.grant_type, "authorization_code");
		assert.ok(typeof body.code_verifier === "string");
	} finally {
		env.cleanup();
		await up.close();
	}
});

test("antigravity login discovers project id", async () => {
	const state = makeState();
	state.loadCodeAssistBody = {}; // no project -> forces onboardUser
	state.onboardBody = {
		done: true,
		response: { cloudaicompanionProject: "proj-discovered" },
	};
	state.tokenBody = {
		access_token: "ag-access",
		refresh_token: "ag-refresh",
		expires_in: 3600,
	};
	const up = await startOAuthMock(state);
	const env = makeRepoEnv();
	try {
		const svc = makeService(env, up);
		const { authorizeUrl, state: loginState } = svc.beginLogin("antigravity", "ag-main");
		assert.ok(authorizeUrl.startsWith(`${up.url}/authorize?`));
		assert.ok(authorizeUrl.includes("access_type=offline"));
		assert.ok(authorizeUrl.includes("prompt=consent"));

		await svc.completeLogin(
			loginState,
			`${up.url}/oauth-callback?code=ag-code&state=${loginState}`,
		);

		const paths = up.requests.map((r) => r.url.split("?")[0]);
		assert.ok(paths.includes("/v1internal:loadCodeAssist"));
		assert.ok(paths.includes("/v1internal:onboardUser"));

		const sealed = JSON.parse(
			env.repo.readSecret(credentialKey(connectionKey("antigravity", "ag-main"), "oauth")),
		) as Record<string, unknown>;
		assert.equal(sealed.projectId, "proj-discovered");
		assert.equal(sealed.accessToken, "ag-access");
	} finally {
		env.cleanup();
		await up.close();
	}
});

test("refresh keeps old refresh token when response omits it", async () => {
	const state = makeState();
	state.tokenBody = { access_token: "rotated-access", expires_in: 3600 };
	const up = await startOAuthMock(state);
	const env = makeRepoEnv();
	try {
		const conn = addOAuthConnection(env, "claude-code");
		const cred = oauthCredential(env, conn, {
			accessToken: "old-access",
			refreshToken: "keep-this-refresh",
			expiresAt: 0,
			projectId: null,
		});
		const svc = makeService(env, up);
		const token = await svc.accessToken(conn, cred);
		assert.equal(token, "rotated-access");
		const sealed = JSON.parse(
			env.repo.readSecret(credentialKey(connectionKey(conn.providerId, conn.id), "oauth")),
		) as Record<string, unknown>;
		assert.equal(sealed.refreshToken, "keep-this-refresh");
		assert.equal(sealed.accessToken, "rotated-access");
	} finally {
		env.cleanup();
		await up.close();
	}
});

test("oauth refresh honors connection dispatcher", async () => {
	const state = makeState();
	state.tokenBody = { access_token: "via-dispatcher", refresh_token: "rt2", expires_in: 3600 };
	const up = await startOAuthMock(state);
	const env = makeRepoEnv();
	try {
		const conn = addOAuthConnection(env, "claude-code");
		const cred = oauthCredential(env, conn, {
			accessToken: "old",
			refreshToken: "rt",
			expiresAt: 0,
			projectId: null,
		});
		const seen: Connection[] = [];
		const svc = createOAuthService({
			repo: env.repo,
			now: () => 1_000_000,
			dispatcher: (c) => {
				seen.push(c);
				return undefined;
			},
			endpoints: endpointsFor(up),
		});
		const token = await svc.accessToken(conn, cred);
		assert.equal(token, "via-dispatcher");
		assert.equal(seen.length, 1);
		assert.equal(seen[0]?.id, "main");
		assert.equal(seen[0]?.providerId, "claude-code");
		assert.equal(state.refreshCalls, 1);
	} finally {
		env.cleanup();
		await up.close();
	}
});

test("accessToken returns stored token while fresh", async () => {
	const state = makeState();
	const up = await startOAuthMock(state);
	const env = makeRepoEnv();
	try {
		const conn = addOAuthConnection(env, "claude-code");
		const cred = oauthCredential(env, conn, {
			accessToken: "fresh-access",
			refreshToken: "rt",
			expiresAt: 1_000_000 + 10 * 60_000, // > 5 min out
			projectId: null,
		});
		const svc = makeService(env, up);
		assert.equal(await svc.accessToken(conn, cred), "fresh-access");
		assert.equal(state.refreshCalls, 0);
	} finally {
		env.cleanup();
		await up.close();
	}
});

test("projectId reads sealed antigravity project", async () => {
	const state = makeState();
	const up = await startOAuthMock(state);
	const env = makeRepoEnv();
	try {
		const conn = addOAuthConnection(env, "antigravity", "ag1");
		const cred = oauthCredential(env, conn, {
			accessToken: "a",
			refreshToken: "r",
			expiresAt: 9e15,
			projectId: "proj-sealed",
		});
		const svc = makeService(env, up);
		assert.equal(await svc.projectId(conn, cred), "proj-sealed");
		const cc = addOAuthConnection(env, "claude-code", "cc1");
		const ccred = oauthCredential(env, cc, {
			accessToken: "a",
			refreshToken: "r",
			expiresAt: 9e15,
			projectId: null,
		});
		assert.equal(await svc.projectId(cc, ccred), null);
	} finally {
		env.cleanup();
		await up.close();
	}
});

test("missing expires_in assumes one hour instead of forcing refresh every call", async () => {
	const state = makeState();
	state.tokenBody = { access_token: "no-expiry-access", refresh_token: "rt" };
	const up = await startOAuthMock(state);
	const env = makeRepoEnv();
	try {
		const conn = addOAuthConnection(env, "claude-code");
		const cred = oauthCredential(env, conn, {
			accessToken: "old-access",
			refreshToken: "rt",
			expiresAt: 0,
			projectId: null,
		});
		const svc = makeService(env, up);
		await svc.accessToken(conn, cred);
		const sealed = JSON.parse(
			env.repo.readSecret(credentialKey(connectionKey(conn.providerId, conn.id), "oauth")),
		) as { expiresAt: number };
		assert.equal(sealed.expiresAt, 1_000_000 + 3_600_000);
	} finally {
		env.cleanup();
		await up.close();
	}
});

test("callback state that does not match the pending login is rejected", async () => {
	const state = makeState();
	const up = await startOAuthMock(state);
	const env = makeRepoEnv();
	try {
		const svc = makeService(env, up);
		const { state: s1 } = svc.beginLogin("claude-code", "main");
		await assert.rejects(
			svc.completeLogin(s1, `${up.url}/callback?code=attacker-code&state=someone-else`),
			(e: unknown) => e instanceof DirectError && e.status === 400,
		);
		const { state: s2 } = svc.beginLogin("claude-code", "main");
		await assert.rejects(
			svc.completeLogin(s2, "attacker-code#someone-else"),
			(e: unknown) => e instanceof DirectError && e.status === 400,
		);
		const { state: s3 } = svc.beginLogin("antigravity", "ag-main");
		await assert.rejects(
			svc.completeLogin(s3, `${up.url}/oauth-callback?code=attacker-code`),
			(e: unknown) => e instanceof DirectError && e.status === 400,
		);
		assert.equal(state.exchangeCalls, 0);
	} finally {
		env.cleanup();
		await up.close();
	}
});

test("callback url state alone identifies the pending login", async () => {
	const state = makeState();
	const up = await startOAuthMock(state);
	const env = makeRepoEnv();
	try {
		const svc = makeService(env, up);
		const { state: s } = svc.beginLogin("claude-code", "main");
		await svc.completeLogin("", `${up.url}/callback?code=c&state=${s}`);
		assert.equal(state.exchangeCalls, 1);
	} finally {
		env.cleanup();
		await up.close();
	}
});

test("antigravity login uses PKCE", async () => {
	const state = makeState();
	state.loadCodeAssistBody = { cloudaicompanionProject: "proj-pkce" };
	const up = await startOAuthMock(state);
	const env = makeRepoEnv();
	try {
		const svc = makeService(env, up);
		const { authorizeUrl, state: s } = svc.beginLogin("antigravity", "ag-main");
		const q = new URL(authorizeUrl).searchParams;
		assert.equal(q.get("code_challenge_method"), "S256");
		assert.ok((q.get("code_challenge") ?? "").length >= 43);
		await svc.completeLogin(s, `${up.url}/oauth-callback?code=ag-code&state=${s}`);
		const exchange = up.requests.find((r) => r.url === "/token");
		assert.ok(exchange !== undefined);
		const form = new URLSearchParams(exchange.body);
		assert.ok((form.get("code_verifier") ?? "").length >= 43);
	} finally {
		env.cleanup();
		await up.close();
	}
});

test("ensureProjectId discovers and seals a missing antigravity project", async () => {
	const state = makeState();
	state.loadCodeAssistBody = { cloudaicompanionProject: "proj-found" };
	const up = await startOAuthMock(state);
	const env = makeRepoEnv();
	try {
		const conn = addOAuthConnection(env, "antigravity", "ag1");
		const cred = oauthCredential(env, conn, {
			accessToken: "a",
			refreshToken: "r",
			expiresAt: 9e15,
			projectId: "",
		});
		const svc = makeService(env, up);
		assert.equal(await svc.ensureProjectId(conn, cred), "proj-found");
		// Sealed now, so the plain read sees it without another discovery.
		assert.equal(svc.projectId(conn, cred), "proj-found");
		state.loadCodeAssistBody = { cloudaicompanionProject: "proj-other" };
		assert.equal(await svc.ensureProjectId(conn, cred), "proj-found");
		const cc = addOAuthConnection(env, "claude-code", "cc1");
		const ccred = oauthCredential(env, cc, {
			accessToken: "a",
			refreshToken: "r",
			expiresAt: 9e15,
			projectId: null,
		});
		assert.equal(await svc.ensureProjectId(cc, ccred), null);
	} finally {
		env.cleanup();
		await up.close();
	}
});
