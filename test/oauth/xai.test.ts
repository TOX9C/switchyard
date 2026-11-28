import assert from "node:assert/strict";
import { test } from "node:test";
import {
	createXaiFlow,
	discoverXaiEndpoints,
	parseXaiJwtIdentity,
	requestXaiDeviceCode,
	XAI_CLIENT_ID,
	XAI_SCOPE,
} from "../../src/oauth/xai.ts";
import { OAuthTokenError, type OAuthFetch } from "../../src/oauth/http.ts";
import type { FlowDeps, Pending } from "../../src/oauth/flow.ts";
import type { OAuthCredential } from "../../src/oauth/flow.ts";

function jsonResponse(status: number, body: unknown): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: { "content-type": "application/json" },
	});
}

const DISCOVERY = {
	device_authorization_endpoint: "https://auth.x.ai/device/code",
	token_endpoint: "https://auth.x.ai/oauth/token",
};

function deps(fetchImpl: OAuthFetch, now = 1_000_000): FlowDeps {
	return { fetch: fetchImpl, now: () => now };
}

function jwt(payload: Record<string, unknown>): string {
	const enc = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
	return `${enc({ alg: "none" })}.${enc(payload)}.sig`;
}

test("discover validates https endpoints on x.ai", async () => {
	const fetchImpl: OAuthFetch = async () => jsonResponse(200, DISCOVERY);
	const ep = await discoverXaiEndpoints(fetchImpl);
	assert.equal(ep.tokenEndpoint, "https://auth.x.ai/oauth/token");
	const bad: OAuthFetch = async () =>
		jsonResponse(200, { ...DISCOVERY, token_endpoint: "https://evil.example.com/token" });
	await assert.rejects(() => discoverXaiEndpoints(bad), /not on x\.ai/);
});

test("start runs discovery then device authorization", async () => {
	const urls: string[] = [];
	const fetchImpl: OAuthFetch = async (url, init) => {
		urls.push(url);
		if (url.includes("openid-configuration")) return jsonResponse(200, DISCOVERY);
		assert.equal(init.method, "POST");
		const form = new URLSearchParams(String(init.body));
		assert.equal(form.get("client_id"), XAI_CLIENT_ID);
		assert.equal(form.get("scope"), XAI_SCOPE);
		return jsonResponse(200, {
			device_code: "dev-code",
			user_code: "ABCD-1234",
			verification_uri: "https://x.ai/device",
			verification_uri_complete: "https://x.ai/device?user_code=ABCD-1234",
			expires_in: 900,
			interval: 5,
		});
	};
	const { start, pending } = await createXaiFlow().start(deps(fetchImpl), { redirectUri: "http://x/cb" });
	assert.equal(start.kind, "device");
	if (start.kind !== "device") return;
	assert.equal(start.userCode, "ABCD-1234");
	assert.equal(start.verificationUri, "https://x.ai/device?user_code=ABCD-1234");
	assert.equal(start.intervalMs, 5000);
	assert.equal(start.expiresAt, 1_000_000 + 900_000);
	assert.equal(pending["deviceCode"], "dev-code");
	assert.equal(pending["tokenEndpoint"], "https://auth.x.ai/oauth/token");
	assert.equal(urls.length, 2);
});

test("requestXaiDeviceCode requires device_code, user_code and a verification URI", async () => {
	const fetchImpl: OAuthFetch = async () => jsonResponse(200, { device_code: "x" });
	await assert.rejects(
		() =>
			requestXaiDeviceCode(fetchImpl, {
				deviceAuthorizationEndpoint: "https://auth.x.ai/device/code",
				tokenEndpoint: "https://auth.x.ai/oauth/token",
			}),
		/missing required fields/,
	);
});

test("pollDevice returns pending on authorization_pending then SignedIn on success", async () => {
	const idToken = jwt({ email: "grok@example.com", sub: "sub-1" });
	let polls = 0;
	const fetchImpl: OAuthFetch = async () => {
		polls++;
		if (polls === 1) return jsonResponse(400, { error: "authorization_pending" });
		return jsonResponse(200, {
			access_token: "at-1",
			refresh_token: "rt-1",
			id_token: idToken,
			token_type: "Bearer",
			expires_in: 3600,
		});
	};
	const flow = createXaiFlow();
	const pending: Pending = {
		deviceCode: "dev-code",
		tokenEndpoint: "https://auth.x.ai/oauth/token",
		expiresAt: 2_000_000,
	};
	const d = deps(fetchImpl);
	assert.equal(await flow.pollDevice!(d, pending), "pending");
	const signed = await flow.pollDevice!(d, pending);
	assert.notEqual(signed, "pending");
	if (signed === "pending") return;
	assert.equal(signed.credential.accessToken, "at-1");
	assert.equal(signed.credential.refreshToken, "rt-1");
	assert.equal(signed.credential.expiresAt, 1_000_000 + 3_600_000);
	assert.equal(signed.credential.meta["token_endpoint"], "https://auth.x.ai/oauth/token");
	assert.equal(signed.credential.meta["email"], "grok@example.com");
	assert.equal(signed.email, "grok@example.com");
	assert.equal(signed.identity, "grok@example.com");
});

test("pollDevice maps slow_down to pending and terminal errors to throws", async () => {
	const flow = createXaiFlow();
	const pending: Pending = { deviceCode: "d", tokenEndpoint: "https://auth.x.ai/oauth/token", expiresAt: 2_000_000 };
	const slow: OAuthFetch = async () => jsonResponse(400, { error: "slow_down" });
	assert.equal(await flow.pollDevice!(deps(slow), pending), "pending");
	const denied: OAuthFetch = async () => jsonResponse(400, { error: "access_denied" });
	await assert.rejects(() => flow.pollDevice!(deps(denied), pending), (e: unknown) => {
		assert.ok(e instanceof OAuthTokenError);
		assert.equal(e.oauthError, "access_denied");
		return true;
	});
	const expiredPending: Pending = { ...pending, expiresAt: 10 };
	await assert.rejects(() => flow.pollDevice!(deps(slow), expiredPending), /expired/);
});

test("refresh posts refresh_token grant and preserves meta", async () => {
	const seen: { url: string; body: string }[] = [];
	const fetchImpl: OAuthFetch = async (url, init) => {
		seen.push({ url, body: String(init.body) });
		return jsonResponse(200, { access_token: "at-2", refresh_token: "rt-2", expires_in: 1800 });
	};
	const credential: OAuthCredential = {
		kind: "oauth",
		accessToken: "at-1",
		refreshToken: "rt-1",
		expiresAt: 1,
		meta: { token_endpoint: "https://auth.x.ai/oauth/token", email: "grok@example.com", base_url: "https://api.x.ai/v1" },
	};
	const fresh = await createXaiFlow().refresh(deps(fetchImpl), credential);
	assert.equal(fresh.accessToken, "at-2");
	assert.equal(fresh.refreshToken, "rt-2");
	assert.equal(fresh.expiresAt, 1_000_000 + 1_800_000);
	assert.equal(fresh.meta["email"], "grok@example.com");
	assert.match(seen[0].body, /grant_type=refresh_token/);
	assert.match(seen[0].body, /refresh_token=rt-1/);
});

test("refresh throws OAuthTokenError on invalid_grant", async () => {
	const fetchImpl: OAuthFetch = async () => jsonResponse(400, { error: "invalid_grant" });
	const credential: OAuthCredential = {
		kind: "oauth",
		accessToken: "at",
		refreshToken: "rt",
		expiresAt: null,
		meta: { token_endpoint: "https://auth.x.ai/oauth/token" },
	};
	await assert.rejects(() => createXaiFlow().refresh(deps(fetchImpl), credential), (e: unknown) => {
		assert.ok(e instanceof OAuthTokenError);
		assert.equal(e.oauthError, "invalid_grant");
		return true;
	});
});

test("refresh falls back to discovery when token_endpoint is missing", async () => {
	const urls: string[] = [];
	const fetchImpl: OAuthFetch = async (url) => {
		urls.push(url);
		if (url.includes("openid-configuration")) return jsonResponse(200, DISCOVERY);
		return jsonResponse(200, { access_token: "at-9", expires_in: 60 });
	};
	const credential: OAuthCredential = {
		kind: "oauth",
		accessToken: "at",
		refreshToken: "rt",
		expiresAt: null,
		meta: {},
	};
	const fresh = await createXaiFlow().refresh(deps(fetchImpl), credential);
	assert.equal(fresh.accessToken, "at-9");
	assert.equal(fresh.refreshToken, "rt"); // upstream keeps the old refresh token
	assert.equal(urls[0], "https://auth.x.ai/.well-known/openid-configuration");
	assert.equal(urls[1], "https://auth.x.ai/oauth/token");
});

test("importToken parses a CLIProxyAPI xai auth file", async () => {
	const flow = createXaiFlow();
	const raw = JSON.stringify({
		type: "xai",
		access_token: "at-file",
		refresh_token: "rt-file",
		id_token: jwt({ email: "file@example.com", sub: "s1" }),
		expires_in: 3600,
		email: "file@example.com",
		sub: "s1",
		base_url: "https://api.x.ai/v1",
		token_endpoint: "https://auth.x.ai/oauth/token",
		auth_kind: "oauth",
	});
	const signed = await flow.importToken!(deps(async () => jsonResponse(200, {})), raw);
	assert.equal(signed.credential.accessToken, "at-file");
	assert.equal(signed.credential.refreshToken, "rt-file");
	assert.equal(signed.email, "file@example.com");
	assert.equal(signed.identity, "file@example.com");
	assert.equal(signed.credential.meta["token_endpoint"], "https://auth.x.ai/oauth/token");
	await assert.rejects(() => flow.importToken!(deps(async () => jsonResponse(200, {})), "not json"), /expected/);
	await assert.rejects(
		() => flow.importToken!(deps(async () => jsonResponse(200, {})), JSON.stringify({ refresh_token: "x" })),
		/missing access_token/,
	);
});

test("parseXaiJwtIdentity decodes payload only", () => {
	assert.deepEqual(parseXaiJwtIdentity(jwt({ email: "a@b.c", sub: "s" })), { email: "a@b.c", subject: "s" });
	assert.deepEqual(parseXaiJwtIdentity("bad"), { email: "", subject: "" });
});

test("token import refuses endpoints outside xAI's hosts", async () => {
	for (const extra of [
		{ token_endpoint: "https://evil.example/oauth/token" },
		{ base_url: "https://evil.example/v1" },
		{ base_url: "http://api.x.ai/v1" },
	]) {
		const raw = JSON.stringify({ access_token: "a", refresh_token: "r", ...extra });
		await assert.rejects(createXaiFlow().importToken!({ fetch: async () => new Response("{}"), now: () => 0 }, raw));
	}
});
