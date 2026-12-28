import assert from "node:assert/strict";
import { test } from "node:test";
import {
	CODEX_ENDPOINTS,
	codexAuthorizeUrl,
	codexSignInFlow,
	exchangeCodexCode,
	parseCodexAuthJson,
	parseCodexIdToken,
	refreshCodexToken,
} from "../../src/oauth/codex.ts";
import { OAuthTokenError, type OAuthFetch } from "../../src/oauth/http.ts";
import type { FlowDeps } from "../../src/oauth/flow.ts";
import { CODEX_REFRESH_OWNER_KEY, EXTERNAL_REFRESH_OWNER, SWITCHYARD_REFRESH_OWNER } from "../../src/credentials/ownership.ts";

function jsonResponse(status: number, body: unknown): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: { "content-type": "application/json" },
	});
}

function makeJwt(claims: Record<string, unknown>): string {
	const payload = Buffer.from(JSON.stringify(claims), "utf8").toString("base64url");
	return `header.${payload}.signature`;
}

const ID_TOKEN = makeJwt({
	email: "dev@example.com",
	"https://api.openai.com/auth": {
		chatgpt_account_id: "acc_123",
		chatgpt_plan_type: "plus",
		chatgpt_user_id: "user_456",
	},
});

const DEPS: FlowDeps = { fetch: async () => jsonResponse(500, {}), now: () => 1_000_000 };

test("authorize URL carries the codex_cli_simplified_flow parameters", () => {
	const url = new URL(codexAuthorizeUrl("state-1", "challenge-1"));
	assert.equal(url.origin + url.pathname, CODEX_ENDPOINTS.authorizeUrl);
	assert.equal(url.searchParams.get("client_id"), CODEX_ENDPOINTS.clientId);
	assert.equal(url.searchParams.get("redirect_uri"), CODEX_ENDPOINTS.redirectUri);
	assert.equal(url.searchParams.get("scope"), "openid email profile offline_access");
	assert.equal(url.searchParams.get("state"), "state-1");
	assert.equal(url.searchParams.get("code_challenge"), "challenge-1");
	assert.equal(url.searchParams.get("code_challenge_method"), "S256");
	assert.equal(url.searchParams.get("prompt"), "login");
	assert.equal(url.searchParams.get("id_token_add_organizations"), "true");
	assert.equal(url.searchParams.get("codex_cli_simplified_flow"), "true");
});

test("exchange posts a form grant and parses the id_token claims", async () => {
	const seen: { url: string; body: string; headers: Record<string, string> }[] = [];
	const fetchImpl: OAuthFetch = async (url, init) => {
		seen.push({ url, body: String(init.body), headers: init.headers });
		return jsonResponse(200, {
			access_token: "at",
			refresh_token: "rt",
			id_token: ID_TOKEN,
			expires_in: 3600,
		});
	};
	const tokens = await exchangeCodexCode(fetchImpl, { code: "the-code", codeVerifier: "verifier" });
	assert.equal(tokens.accessToken, "at");
	assert.equal(tokens.refreshToken, "rt");
	assert.equal(tokens.idToken, ID_TOKEN);
	assert.equal(seen.length, 1);
	assert.equal(seen[0]!.url, CODEX_ENDPOINTS.tokenUrl);
	const params = new URLSearchParams(seen[0]!.body);
	assert.equal(params.get("grant_type"), "authorization_code");
	assert.equal(params.get("client_id"), CODEX_ENDPOINTS.clientId);
	assert.equal(params.get("code"), "the-code");
	assert.equal(params.get("redirect_uri"), CODEX_ENDPOINTS.redirectUri);
	assert.equal(params.get("code_verifier"), "verifier");
});

test("start returns a paste-back redirect and completeRedirect finishes sign-in", async () => {
	const fetchImpl: OAuthFetch = async (url, init) => {
		const params = new URLSearchParams(String(init.body));
		assert.equal(params.get("grant_type"), "authorization_code");
		return jsonResponse(200, {
			access_token: "at-1",
			refresh_token: "rt-1",
			id_token: ID_TOKEN,
			expires_in: 3600,
		});
	};
	const deps: FlowDeps = { fetch: fetchImpl, now: () => 5_000 };
	const { start, pending } = await codexSignInFlow.start(deps, { redirectUri: "http://x/cb" });
	assert.equal(start.kind, "redirect");
	if (start.kind !== "redirect") return;
	assert.equal(start.pasteBack, true);
	const authUrl = new URL(start.authUrl);
	assert.equal(authUrl.searchParams.get("redirect_uri"), CODEX_ENDPOINTS.redirectUri);
	const state = authUrl.searchParams.get("state");
	assert.ok(state !== null && state !== "");

	const signed = await codexSignInFlow.completeRedirect!(deps, pending, { code: "code-1", state });
	assert.equal(signed.identity, "acc_123");
	assert.equal(signed.email, "dev@example.com");
	assert.equal(signed.credential.kind, "oauth");
	if (signed.credential.kind !== "oauth") return;
	assert.equal(signed.credential.accessToken, "at-1");
	assert.equal(signed.credential.refreshToken, "rt-1");
	assert.equal(signed.credential.expiresAt, 5_000 + 3600_000);
	assert.equal(signed.credential.meta.account_id, "acc_123");
	assert.equal(signed.credential.meta.plan_type, "plus");
	assert.equal(signed.credential.meta.id_token, ID_TOKEN);
	assert.equal(signed.credential.meta[CODEX_REFRESH_OWNER_KEY], SWITCHYARD_REFRESH_OWNER);
});

test("completeRedirect rejects a state mismatch", async () => {
	const deps: FlowDeps = { fetch: async () => jsonResponse(200, {}), now: () => 0 };
	const { pending } = await codexSignInFlow.start(deps, { redirectUri: "" });
	await assert.rejects(
		codexSignInFlow.completeRedirect!(deps, pending, { code: "c", state: "wrong" }),
		/state mismatch/,
	);
});

test("refresh posts the refresh grant and merges new claims into meta", async () => {
	const seen: string[] = [];
	const fetchImpl: OAuthFetch = async (url, init) => {
		seen.push(String(init.body));
		return jsonResponse(200, {
			access_token: "at-2",
			refresh_token: "rt-2",
			id_token: ID_TOKEN,
			expires_in: 7200,
		});
	};
	const deps: FlowDeps = { fetch: fetchImpl, now: () => 10_000 };
	const credential = await codexSignInFlow.refresh(deps, {
		kind: "oauth",
		accessToken: "at-1",
		refreshToken: "rt-1",
		expiresAt: 1,
		meta: { account_id: "acc_old", custom: "keep" },
	});
	assert.equal(credential.kind, "oauth");
	if (credential.kind !== "oauth") return;
	assert.equal(credential.accessToken, "at-2");
	assert.equal(credential.refreshToken, "rt-2");
	assert.equal(credential.expiresAt, 10_000 + 7200_000);
	assert.equal(credential.meta.custom, "keep");
	const params = new URLSearchParams(seen[0]!);
	assert.equal(params.get("grant_type"), "refresh_token");
	assert.equal(params.get("refresh_token"), "rt-1");
	assert.equal(params.get("scope"), "openid profile email");
});

test("refresh surfaces invalid_grant as OAuthTokenError", async () => {
	const fetchImpl: OAuthFetch = async () =>
		jsonResponse(400, { error: "invalid_grant", error_description: "token revoked" });
	const deps: FlowDeps = { fetch: fetchImpl, now: () => 0 };
	await assert.rejects(
		codexSignInFlow.refresh(deps, {
			kind: "oauth",
			accessToken: "at",
			refreshToken: "rt",
			expiresAt: null,
			meta: {},
		}),
		(error: unknown) => error instanceof OAuthTokenError && error.oauthError === "invalid_grant",
	);
});

test("refreshCodexToken rejects an incomplete token response", async () => {
	const fetchImpl: OAuthFetch = async () => jsonResponse(200, { access_token: "at", expires_in: 3600 });
	await assert.rejects(refreshCodexToken(fetchImpl, { refreshToken: "rt" }), /incomplete/);
});

test("importToken parses ~/.codex/auth.json and derives identity from id_token", async () => {
	const accessToken = makeJwt({ exp: 1_800_000_000 });
	const authJson = JSON.stringify({
		id_token: ID_TOKEN,
		access_token: accessToken,
		refresh_token: "rt-file",
		account_id: "acc_file",
		email: "file@example.com",
		expired: "2030-01-01T00:00:00Z",
		plan_type: "pro",
		type: "codex",
	});
	const signed = await codexSignInFlow.importToken!(DEPS, authJson);
	assert.equal(signed.identity, "acc_123");
	assert.equal(signed.email, "dev@example.com");
	assert.equal(signed.credential.kind, "oauth");
	if (signed.credential.kind !== "oauth") return;
	assert.equal(signed.credential.accessToken, accessToken);
	assert.equal(signed.credential.refreshToken, "rt-file");
	assert.equal(signed.credential.expiresAt, Date.parse("2030-01-01T00:00:00Z"));
	assert.equal(signed.credential.meta.plan_type, "pro");
	assert.equal(signed.credential.meta[CODEX_REFRESH_OWNER_KEY], EXTERNAL_REFRESH_OWNER);
});

test("importToken accepts the nested Codex CLI auth file and uses the access-token exp", async () => {
	const accessToken = makeJwt({ exp: 1_900_000_000 });
	const signed = await codexSignInFlow.importToken!(DEPS, JSON.stringify({
		auth_mode: "chatgpt",
		tokens: {
			access_token: accessToken,
			refresh_token: "dummy-refresh",
			id_token: ID_TOKEN,
			account_id: "acc_nested",
		},
		last_refresh: "2026-01-01T00:00:00Z",
	}));
	assert.equal(signed.identity, "acc_123");
	assert.equal(signed.email, "dev@example.com");
	assert.equal(signed.credential.kind, "oauth");
	if (signed.credential.kind !== "oauth") return;
	assert.equal(signed.credential.accessToken, accessToken);
	assert.equal(signed.credential.refreshToken, "dummy-refresh");
	assert.equal(signed.credential.expiresAt, 1_900_000_000_000);
	assert.equal(signed.credential.meta.id_token, ID_TOKEN);
	assert.equal(signed.credential.meta[CODEX_REFRESH_OWNER_KEY], EXTERNAL_REFRESH_OWNER);
});

test("importToken accepts legacy nested files without auth_mode or id_token", async () => {
	const signed = await codexSignInFlow.importToken!(DEPS, JSON.stringify({
		tokens: { access_token: "dummy-access", account_id: "acc_nested" },
	}));
	assert.equal(signed.identity, "acc_nested");
});

test("importToken falls back to account_id when id_token is absent", async () => {
	const authJson = JSON.stringify({ access_token: "at", account_id: "acc_only", email: "a@b.c", tokens: {} });
	const signed = await codexSignInFlow.importToken!(DEPS, authJson);
	assert.equal(signed.identity, "acc_only");
	assert.equal(signed.email, "a@b.c");
});

test("importToken rejects files without an access token", async () => {
	await assert.rejects(codexSignInFlow.importToken!(DEPS, JSON.stringify({ refresh_token: "rt" })), /access_token/);
	await assert.rejects(codexSignInFlow.importToken!(DEPS, "not json"), /not valid JSON/);
});

test("parseCodexAuthJson rejects blank or unsupported access tokens", () => {
	for (const data of [
		{ access_token: " \t" },
		{ auth_mode: "chatgpt", tokens: { access_token: 123 } },
		{ auth_mode: "chatgpt", tokens: { access_token: " " }, access_token: "dummy-flat" },
		{ auth_mode: "chatgpt", tokens: { access_token: "dummy\nmalformed" } },
		{ access_token: "dummy token" },
		{ access_token: "====" },
		{ access_token: "bad=padding" },
		{ auth_mode: "apikey", OPENAI_API_KEY: "dummy-api-key" },
		{ auth_mode: "apikey", tokens: { access_token: "dummy-access" } },
		{ auth_mode: "apikey", access_token: "dummy-flat" },
	]) {
		assert.throws(() => parseCodexAuthJson(JSON.stringify(data)), /access_token|auth mode/);
	}
});

test("parseCodexIdToken tolerates malformed tokens", () => {
	assert.equal(parseCodexIdToken(null), null);
	assert.equal(parseCodexIdToken("a.b"), null);
	assert.equal(parseCodexIdToken("a.!!!.c"), null);
	const claims = parseCodexIdToken(ID_TOKEN);
	assert.equal(claims?.email, "dev@example.com");
	assert.equal(claims?.accountId, "acc_123");
	assert.equal(claims?.planType, "plus");
});

test("parseCodexAuthJson keeps a null refresh token and expiry", () => {
	const parsed = parseCodexAuthJson(JSON.stringify({ access_token: "at" }));
	assert.equal(parsed.accessToken, "at");
	assert.equal(parsed.refreshToken, null);
	assert.equal(parsed.expiresAt, null);
});

test("parseCodexAuthJson falls back from invalid explicit expiry to access-token exp", () => {
	const parsed = parseCodexAuthJson(JSON.stringify({
		access_token: makeJwt({ exp: 1_900_000_000 }),
		expired: "not a timestamp",
	}));
	assert.equal(parsed.expiresAt, 1_900_000_000_000);
});

test("parseCodexAuthJson ignores unusable exp, ID-token exp and last_refresh", () => {
	const unusableTokens = ["dummy-access", "a.invalid-payload.c", ...["1900000000", -1, 0, 1e20].map((exp) => makeJwt({ exp }))];
	for (const accessToken of unusableTokens) {
		const parsed = parseCodexAuthJson(JSON.stringify({
			access_token: accessToken,
			id_token: makeJwt({ exp: 1_900_000_000 }),
			last_refresh: "2026-01-01T00:00:00Z",
		}));
		assert.equal(parsed.expiresAt, null);
	}
});
