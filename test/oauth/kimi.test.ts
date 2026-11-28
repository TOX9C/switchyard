import assert from "node:assert/strict";
import { test } from "node:test";
import {
	kimiApiBaseUrl,
	kimiSignInFlow,
	KIMI_AI_API_BASE_URL,
	KIMI_API_BASE_URL,
} from "../../src/oauth/kimi.ts";
import { OAuthTokenError, type OAuthFetch } from "../../src/oauth/http.ts";

const NOW = 1_800_000_000_000;
const deps = { now: () => NOW };

function json(status: number, body: unknown): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: { "content-type": "application/json" },
	});
}

const DEVICE_CODE = {
	device_code: "kdc-1",
	user_code: "WXYZ-1234",
	verification_uri: "https://www.kimi.com/code",
	verification_uri_complete: "https://www.kimi.com/code?user_code=WXYZ-1234",
	expires_in: 600,
	interval: 5,
};

function kimiFetch(poll: unknown = {
	access_token: "kimi-at",
	refresh_token: "kimi-rt",
	token_type: "Bearer",
	expires_in: 86400,
	scope: "kimi.code",
}): { fetchImpl: OAuthFetch; calls: { url: string; body: string }[] } {
	const calls: { url: string; body: string }[] = [];
	const fetchImpl: OAuthFetch = async (url, init) => {
		calls.push({ url, body: String(init.body ?? "") });
		if (url === "https://auth.kimi.com/api/oauth/device_authorization") return json(200, DEVICE_CODE);
		if (url === "https://auth.kimi.com/api/oauth/token") return json(200, poll);
		return json(404, {});
	};
	return { fetchImpl, calls };
}

test("domain helpers pick the right hosts", () => {
	assert.equal(kimiApiBaseUrl("kimi.com"), KIMI_API_BASE_URL);
	assert.equal(kimiApiBaseUrl("kimi.ai"), KIMI_AI_API_BASE_URL);
	assert.equal(kimiApiBaseUrl("kimi-ai"), KIMI_AI_API_BASE_URL);
	assert.equal(kimiApiBaseUrl("anything"), KIMI_API_BASE_URL);
});

test("start posts the device authorization form", async () => {
	const { fetchImpl, calls } = kimiFetch();
	const { start, pending } = await kimiSignInFlow.start({ fetch: fetchImpl, now: deps.now }, { redirectUri: "http://x" });
	assert.equal(start.kind, "device");
	if (start.kind !== "device") return;
	assert.equal(start.verificationUri, "https://www.kimi.com/code?user_code=WXYZ-1234");
	assert.equal(start.userCode, "WXYZ-1234");
	assert.equal(start.intervalMs, 5000);
	assert.equal(pending.deviceCode, "kdc-1");
	assert.ok(calls[0].body.includes("client_id=17e5f671-d194-4dfb-9706-5516cb48c098"));
});

test("pollDevice returns pending on authorization_pending, then a credential", async () => {
	const pendingPoll = { error: "authorization_pending" };
	const { fetchImpl } = kimiFetch(pendingPoll);
	const { pending } = await kimiSignInFlow.start({ fetch: fetchImpl, now: deps.now }, { redirectUri: "http://x" });
	assert.equal(await kimiSignInFlow.pollDevice!({ fetch: fetchImpl, now: deps.now }, pending), "pending");

	const ok = kimiFetch();
	const signedIn = await kimiSignInFlow.pollDevice!({ fetch: ok.fetchImpl, now: deps.now }, pending);
	assert.notEqual(signedIn, "pending");
	if (signedIn === "pending") return;
	if (signedIn.credential.kind !== "oauth") assert.fail("expected oauth credential");
	assert.equal(signedIn.credential.accessToken, "kimi-at");
	assert.equal(signedIn.credential.refreshToken, "kimi-rt");
	assert.equal(signedIn.credential.expiresAt, NOW + 86400 * 1000);
	assert.equal(signedIn.credential.meta.base_url, KIMI_API_BASE_URL);
	assert.equal(signedIn.credential.meta.domain, "kimi.com");
	assert.equal(signedIn.credential.meta.type, "kimi");
	assert.equal(signedIn.credential.meta.device_id !== "", true);
	assert.match(signedIn.identity, /^kimi-[0-9a-f]{16}$/);
});

test("pollDevice maps terminal errors", async () => {
	for (const [error, oauthError] of [
		["expired_token", "expired_token"],
		["access_denied", "access_denied"],
	] as const) {
		const { fetchImpl } = kimiFetch({ error });
		const { pending } = await kimiSignInFlow.start({ fetch: fetchImpl, now: deps.now }, { redirectUri: "http://x" });
		await assert.rejects(
			kimiSignInFlow.pollDevice!({ fetch: fetchImpl, now: deps.now }, pending),
			(err: unknown) => err instanceof OAuthTokenError && err.oauthError === oauthError,
		);
	}
});

test("pollDevice expires after the device code deadline", async () => {
	const { fetchImpl } = kimiFetch();
	const { pending } = await kimiSignInFlow.start({ fetch: fetchImpl, now: deps.now }, { redirectUri: "http://x" });
	const late = { ...pending, expiresAt: NOW - 1 };
	await assert.rejects(
		kimiSignInFlow.pollDevice!({ fetch: fetchImpl, now: deps.now }, late),
		/expired/,
	);
});

test("refresh posts a refresh_token grant", async () => {
	const { fetchImpl, calls } = kimiFetch({
		access_token: "new-at",
		refresh_token: "new-rt",
		expires_in: 3600,
	});
	const credential = {
		kind: "oauth" as const,
		accessToken: "old-at",
		refreshToken: "old-rt",
		expiresAt: NOW,
		meta: { domain: "kimi.com", device_id: "dev-1" },
	};
	const next = await kimiSignInFlow.refresh({ fetch: fetchImpl, now: deps.now }, credential);
	assert.equal(next.accessToken, "new-at");
	assert.equal(next.refreshToken, "new-rt");
	assert.equal(next.expiresAt, NOW + 3600 * 1000);
	assert.ok(calls[0].body.includes("grant_type=refresh_token"));
	assert.ok(calls[0].body.includes("refresh_token=old-rt"));
});

test("refresh fails without a refresh token", async () => {
	const { fetchImpl } = kimiFetch();
	await assert.rejects(
		kimiSignInFlow.refresh(
			{ fetch: fetchImpl, now: deps.now },
			{ kind: "oauth", accessToken: "x", refreshToken: null, expiresAt: null, meta: {} },
		),
		/missing refresh token/,
	);
});

test("importToken parses the vendor CLI auth JSON", async () => {
	const { fetchImpl } = kimiFetch();
	const raw = JSON.stringify({
		access_token: "imp-at",
		refresh_token: "imp-rt",
		token_type: "Bearer",
		scope: "kimi.code",
		device_id: "dev-9",
		expired: "2030-01-01T00:00:00Z",
		type: "kimi-ai",
		domain: "kimi.ai",
		base_url: "https://api.kimi.ai/coding",
	});
	const signedIn = await kimiSignInFlow.importToken!({ fetch: fetchImpl, now: deps.now }, raw);
	if (signedIn.credential.kind !== "oauth") assert.fail("expected oauth credential");
	assert.equal(signedIn.credential.accessToken, "imp-at");
	assert.equal(signedIn.credential.refreshToken, "imp-rt");
	assert.equal(signedIn.credential.expiresAt, Date.parse("2030-01-01T00:00:00Z"));
	assert.equal(signedIn.credential.meta.domain, "kimi.ai");
	assert.equal(signedIn.credential.meta.type, "kimi-ai");
	assert.equal(signedIn.credential.meta.base_url, "https://api.kimi.ai/coding");
	assert.equal(signedIn.credential.meta.device_id, "dev-9");
});

test("importToken accepts a bare access token", async () => {
	const { fetchImpl } = kimiFetch();
	const signedIn = await kimiSignInFlow.importToken!({ fetch: fetchImpl, now: deps.now }, "bare-token");
	if (signedIn.credential.kind !== "oauth") assert.fail("expected oauth credential");
	assert.equal(signedIn.credential.accessToken, "bare-token");
	assert.equal(signedIn.credential.refreshToken, null);
	assert.equal(signedIn.credential.meta.domain, "kimi.com");
});

test("importToken rejects bad input", async () => {
	const { fetchImpl } = kimiFetch();
	await assert.rejects(kimiSignInFlow.importToken!({ fetch: fetchImpl, now: deps.now }, "  "), /empty/);
	await assert.rejects(kimiSignInFlow.importToken!({ fetch: fetchImpl, now: deps.now }, "{bad"), /not valid JSON/);
	await assert.rejects(
		kimiSignInFlow.importToken!({ fetch: fetchImpl, now: deps.now }, JSON.stringify({ refresh_token: "r" })),
		/no access_token/,
	);
});

test("importToken refuses a base_url outside Kimi's API hosts", async () => {
	const { fetchImpl } = kimiFetch();
	for (const base_url of ["https://evil.example/coding", "http://api.kimi.com/coding", "https://api.kimi.com.evil.example/coding"]) {
		await assert.rejects(
			kimiSignInFlow.importToken!({ fetch: fetchImpl, now: deps.now }, JSON.stringify({ access_token: "a", base_url })),
			/not a Kimi API host/,
		);
	}
});
