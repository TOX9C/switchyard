import assert from "node:assert/strict";
import { test } from "node:test";
import { copilotSignInFlow } from "../../src/oauth/copilot.ts";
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
	device_code: "dc-1",
	user_code: "ABCD-EFGH",
	verification_uri: "https://github.com/login/device",
	expires_in: 900,
	interval: 5,
};

function happyFetch(overrides: {
	poll?: unknown;
	account?: unknown;
	token?: unknown;
} = {}): { fetchImpl: OAuthFetch; calls: { url: string; init: { method: string; body?: string } }[] } {
	const calls: { url: string; init: { method: string; body?: string } }[] = [];
	const fetchImpl: OAuthFetch = async (url, init) => {
		calls.push({ url, init });
		if (url === "https://github.com/login/device/code") return json(200, DEVICE_CODE);
		if (url === "https://github.com/login/oauth/access_token") {
			return json(200, overrides.poll ?? { access_token: "gh-token" });
		}
		if (url === "https://api.github.com/user") {
			return json(200, overrides.account ?? { id: 42, login: "octocat" });
		}
		if (url === "https://api.github.com/copilot_internal/v2/token") {
			return json(
				200,
				overrides.token ?? {
					token: "copilot-token",
					expires_at: Math.floor(NOW / 1000) + 1800,
					endpoints: { api: "https://api.individual.githubcopilot.com" },
				},
			);
		}
		return json(404, { error: "unexpected" });
	};
	return { fetchImpl, calls };
}

test("start returns a device sign-in", async () => {
	const { fetchImpl, calls } = happyFetch();
	const { start, pending } = await copilotSignInFlow.start({ fetch: fetchImpl, now: deps.now }, { redirectUri: "http://x" });
	assert.equal(start.kind, "device");
	if (start.kind !== "device") return;
	assert.equal(start.verificationUri, "https://github.com/login/device");
	assert.equal(start.userCode, "ABCD-EFGH");
	assert.equal(start.intervalMs, 5000);
	assert.equal(pending.deviceCode, "dc-1");
	const init = calls[0].init;
	assert.equal(init.method, "POST");
	assert.ok(String(init.body).includes("client_id=Iv1.b507a08c87ecfe98"));
	assert.ok(String(init.body).includes("scope=read%3Auser"));
});

test("start rejects a malformed device response", async () => {
	const fetchImpl: OAuthFetch = async () => json(200, { device_code: "x" });
	await assert.rejects(
		copilotSignInFlow.start({ fetch: fetchImpl, now: deps.now }, { redirectUri: "http://x" }),
		/malformed|invalid device authorization/,
	);
});

test("pollDevice stays pending, then signs in and exchanges the Copilot token", async () => {
	const { fetchImpl, calls } = happyFetch({ poll: { error: "authorization_pending" } });
	const { pending } = await copilotSignInFlow.start({ fetch: fetchImpl, now: deps.now }, { redirectUri: "http://x" });
	assert.equal(await copilotSignInFlow.pollDevice!({ fetch: fetchImpl, now: deps.now }, pending), "pending");

	const approved = happyFetch();
	const signedIn = await copilotSignInFlow.pollDevice!(
		{ fetch: approved.fetchImpl, now: deps.now },
		pending,
	);
	assert.notEqual(signedIn, "pending");
	if (signedIn === "pending") return;
	assert.equal(signedIn.credential.kind, "oauth");
	if (signedIn.credential.kind !== "oauth") return;
	assert.equal(signedIn.credential.accessToken, "copilot-token");
	assert.equal(signedIn.credential.refreshToken, "gh-token");
	assert.equal(signedIn.credential.expiresAt, (Math.floor(NOW / 1000) + 1800) * 1000);
	assert.equal(signedIn.credential.meta.base_url, "https://api.individual.githubcopilot.com");
	assert.equal(signedIn.credential.meta.account_id, "42");
	assert.equal(signedIn.identity, "gh-42");
	assert.equal(signedIn.label, "octocat");
	const urls = approved.calls.map((c) => c.url);
	assert.deepEqual(urls.slice(-3), [
		"https://github.com/login/oauth/access_token",
		"https://api.github.com/user",
		"https://api.github.com/copilot_internal/v2/token",
	]);
	void calls;
});

test("pollDevice throws on access_denied", async () => {
	const { fetchImpl } = happyFetch({ poll: { error: "access_denied" } });
	const { pending } = await copilotSignInFlow.start({ fetch: fetchImpl, now: deps.now }, { redirectUri: "http://x" });
	await assert.rejects(
		copilotSignInFlow.pollDevice!({ fetch: fetchImpl, now: deps.now }, pending),
		(error: unknown) => error instanceof OAuthTokenError && error.oauthError === "access_denied",
	);
});

test("importToken accepts a bare GitHub token or a JSON blob", async () => {
	const { fetchImpl, calls } = happyFetch();
	const bare = await copilotSignInFlow.importToken!({ fetch: fetchImpl, now: deps.now }, "ghp_secret");
	assert.equal(bare.credential.kind === "oauth" && bare.credential.accessToken, "copilot-token");
	const jsonToken = await copilotSignInFlow.importToken!(
		{ fetch: fetchImpl, now: deps.now },
		JSON.stringify({ oauth_token: "gho_other" }),
	);
	assert.equal(jsonToken.identity, "gh-42");
	assert.equal(calls.filter((c) => c.url.endsWith("/user")).length, 2);
	await assert.rejects(
		copilotSignInFlow.importToken!({ fetch: fetchImpl, now: deps.now }, "  "),
		/empty token import/,
	);
	await assert.rejects(
		copilotSignInFlow.importToken!({ fetch: fetchImpl, now: deps.now }, "{\"foo\":1}"),
		/no token field/,
	);
});

test("refresh re-exchanges the GitHub token", async () => {
	const { fetchImpl, calls } = happyFetch({
		token: { token: "fresh-copilot", expires_at: Math.floor(NOW / 1000) + 600, endpoints: {} },
	});
	const credential = {
		kind: "oauth" as const,
		accessToken: "old",
		refreshToken: "gh-token",
		expiresAt: NOW - 1000,
		meta: { base_url: "https://api.individual.githubcopilot.com" },
	};
	const next = await copilotSignInFlow.refresh({ fetch: fetchImpl, now: deps.now }, credential);
	assert.equal(next.accessToken, "fresh-copilot");
	assert.equal(next.refreshToken, "gh-token");
	// No endpoints.api: falls back to the trusted default.
	assert.equal(next.meta.base_url, "https://api.individual.githubcopilot.com");
	assert.deepEqual(calls.map((c) => c.url), ["https://api.github.com/copilot_internal/v2/token"]);
});

test("refresh fails without a GitHub refresh token", async () => {
	const { fetchImpl } = happyFetch();
	await assert.rejects(
		copilotSignInFlow.refresh(
			{ fetch: fetchImpl, now: deps.now },
			{ kind: "oauth", accessToken: "x", refreshToken: null, expiresAt: null, meta: {} },
		),
		/missing GitHub credential/,
	);
});
