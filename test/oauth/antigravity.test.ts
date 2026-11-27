import assert from "node:assert/strict";
import { test } from "node:test";
import {
	ANTIGRAVITY_ENDPOINTS,
	antigravityAuthorizeUrl,
	discoverAntigravityProject,
	exchangeAntigravityCode,
	refreshAntigravityToken,
} from "../../src/oauth/antigravity.ts";
import { ANTIGRAVITY_CLIENT } from "../../src/oauth/public-clients.ts";
import { generatePkce } from "../../src/oauth/pkce.ts";
import type { OAuthFetch } from "../../src/oauth/http.ts";

function jsonResponse(status: number, body: unknown): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: { "content-type": "application/json" },
	});
}

test("authorize URL carries PKCE, offline access and all scopes", () => {
	const { state, codeChallenge } = generatePkce();
	const url = new URL(antigravityAuthorizeUrl(ANTIGRAVITY_ENDPOINTS, state, codeChallenge));
	assert.equal(url.origin + url.pathname, ANTIGRAVITY_CLIENT.authorizeUrl);
	assert.equal(url.searchParams.get("access_type"), "offline");
	assert.equal(url.searchParams.get("prompt"), "consent");
	assert.equal(url.searchParams.get("client_id"), ANTIGRAVITY_CLIENT.clientId);
	assert.equal(url.searchParams.get("redirect_uri"), ANTIGRAVITY_CLIENT.redirectUri);
	assert.equal(url.searchParams.get("response_type"), "code");
	assert.equal(url.searchParams.get("state"), state);
	assert.equal(url.searchParams.get("code_challenge"), codeChallenge);
	assert.equal(url.searchParams.get("code_challenge_method"), "S256");
	assert.equal(url.searchParams.get("scope"), ANTIGRAVITY_CLIENT.scopes.join(" "));
});

test("exchange posts the authorization_code form to the Google token endpoint", async () => {
	const seen: { url: string; body: string; contentType: string | null }[] = [];
	const fetchImpl: OAuthFetch = async (url, init) => {
		seen.push({ url, body: String(init.body), contentType: init.headers["content-type"] ?? null });
		return jsonResponse(200, { access_token: "at", refresh_token: "rt", expires_in: 3600 });
	};
	const token = await exchangeAntigravityCode(fetchImpl, ANTIGRAVITY_ENDPOINTS, {
		code: "auth-code",
		codeVerifier: "verifier-123",
	});
	assert.equal(token.accessToken, "at");
	assert.equal(token.refreshToken, "rt");
	assert.equal(seen.length, 1);
	assert.equal(seen[0].url, ANTIGRAVITY_CLIENT.tokenUrl);
	assert.equal(seen[0].contentType, "application/x-www-form-urlencoded");
	const params = new URLSearchParams(seen[0].body);
	assert.equal(params.get("grant_type"), "authorization_code");
	assert.equal(params.get("code"), "auth-code");
	assert.equal(params.get("code_verifier"), "verifier-123");
	assert.equal(params.get("client_secret"), ANTIGRAVITY_CLIENT.clientSecret);
});

test("refresh posts the refresh_token form", async () => {
	const bodies: string[] = [];
	const fetchImpl: OAuthFetch = async (url, init) => {
		bodies.push(String(init.body));
		return jsonResponse(200, { access_token: "new-at", expires_in: 1800 });
	};
	const token = await refreshAntigravityToken(fetchImpl, ANTIGRAVITY_ENDPOINTS, { refreshToken: "rt-1" });
	assert.equal(token.accessToken, "new-at");
	assert.equal(token.expiresIn, 1800);
	const params = new URLSearchParams(bodies[0]);
	assert.equal(params.get("grant_type"), "refresh_token");
	assert.equal(params.get("refresh_token"), "rt-1");
});

test("project discovery returns the loadCodeAssist project directly", async () => {
	const urls: string[] = [];
	const fetchImpl: OAuthFetch = async (url) => {
		urls.push(url);
		return jsonResponse(200, { cloudaicompanionProject: "proj-direct" });
	};
	const project = await discoverAntigravityProject("token", ANTIGRAVITY_ENDPOINTS, { fetch: fetchImpl });
	assert.equal(project, "proj-direct");
	assert.deepEqual(urls, ["https://daily-cloudcode-pa.googleapis.com/v1internal:loadCodeAssist"]);
});

test("project discovery falls back to onboardUser polling", async () => {
	const urls: string[] = [];
	const fetchImpl: OAuthFetch = async (url, init) => {
		urls.push(url);
		if (url.endsWith("loadCodeAssist")) return jsonResponse(200, { allowedTiers: [{ id: "free-tier", isDefault: true }] });
		assert.equal(url.endsWith("onboardUser"), true);
		const body = JSON.parse(String(init.body)) as { tier_id?: string };
		assert.equal(body.tier_id, "free-tier");
		return jsonResponse(200, { done: true, response: { projectId: "proj-onboarded" } });
	};
	const sleeps: number[] = [];
	const project = await discoverAntigravityProject("token", ANTIGRAVITY_ENDPOINTS, {
		fetch: fetchImpl,
		sleep: async (ms) => {
			sleeps.push(ms);
		},
	});
	assert.equal(project, "proj-onboarded");
	assert.equal(urls.length, 2);
	assert.deepEqual(sleeps, []);
});
