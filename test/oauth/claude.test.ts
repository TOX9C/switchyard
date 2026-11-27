import assert from "node:assert/strict";
import { test } from "node:test";
import { claudeAuthorizeUrl, CLAUDE_ENDPOINTS, exchangeClaudeCode, refreshClaudeCode } from "../../src/oauth/claude.ts";
import { CLAUDE_CODE_CLIENT } from "../../src/oauth/public-clients.ts";
import { codeChallengeS256, generateCodeVerifier, generatePkce, generateState } from "../../src/oauth/pkce.ts";
import type { OAuthFetch } from "../../src/oauth/http.ts";

function jsonResponse(status: number, body: unknown): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: { "content-type": "application/json" },
	});
}

test("PKCE verifier is 128 base64url chars and challenge is S256", () => {
	const verifier = generateCodeVerifier();
	assert.equal(verifier.length, 128);
	assert.match(verifier, /^[A-Za-z0-9_-]+$/);
	const challenge = codeChallengeS256(verifier);
	assert.match(challenge, /^[A-Za-z0-9_-]+$/);
	assert.notEqual(challenge, verifier);
	const { state, codeVerifier, codeChallenge } = generatePkce();
	assert.equal(state.length, 43);
	assert.equal(codeVerifier.length, 128);
	assert.equal(codeChallenge, codeChallengeS256(codeVerifier));
	assert.equal(generateState().length, 43);
});

test("authorize URL has the Claude Code shape", () => {
	const { state, codeChallenge } = generatePkce();
	const url = new URL(claudeAuthorizeUrl(CLAUDE_ENDPOINTS, state, codeChallenge));
	assert.equal(url.origin + url.pathname, CLAUDE_CODE_CLIENT.authorizeUrl);
	assert.equal(url.searchParams.get("code"), "true");
	assert.equal(url.searchParams.get("client_id"), CLAUDE_CODE_CLIENT.clientId);
	assert.equal(url.searchParams.get("response_type"), "code");
	assert.equal(url.searchParams.get("redirect_uri"), CLAUDE_CODE_CLIENT.redirectUri);
	assert.equal(url.searchParams.get("scope"), CLAUDE_CODE_CLIENT.authorizeScope);
	assert.equal(url.searchParams.get("code_challenge"), codeChallenge);
	assert.equal(url.searchParams.get("code_challenge_method"), "S256");
	assert.equal(url.searchParams.get("state"), state);
});

test("exchange posts JSON with code, state and verifier", async () => {
	const seen: { url: string; body: Record<string, unknown>; headers: Record<string, string> }[] = [];
	const fetchImpl: OAuthFetch = async (url, init) => {
		seen.push({ url, body: JSON.parse(String(init.body)) as Record<string, unknown>, headers: init.headers });
		return jsonResponse(200, { access_token: "at", refresh_token: "rt", expires_in: 3600 });
	};
	const token = await exchangeClaudeCode(fetchImpl, CLAUDE_ENDPOINTS, {
		code: "the-code",
		state: "the-state",
		codeVerifier: "the-verifier",
	});
	assert.equal(token.accessToken, "at");
	assert.equal(token.refreshToken, "rt");
	assert.equal(seen[0].url, CLAUDE_CODE_CLIENT.tokenUrl);
	assert.equal(seen[0].headers["user-agent"], "axios/1.15.2");
	assert.deepEqual(seen[0].body, {
		grant_type: "authorization_code",
		code: "the-code",
		redirect_uri: CLAUDE_CODE_CLIENT.redirectUri,
		client_id: CLAUDE_CODE_CLIENT.clientId,
		code_verifier: "the-verifier",
		state: "the-state",
	});
});

test("refresh posts JSON with the refresh scope", async () => {
	const bodies: Record<string, unknown>[] = [];
	const fetchImpl: OAuthFetch = async (_url, init) => {
		bodies.push(JSON.parse(String(init.body)) as Record<string, unknown>);
		return jsonResponse(200, { access_token: "fresh" });
	};
	const token = await refreshClaudeCode(fetchImpl, CLAUDE_ENDPOINTS, { refreshToken: "rt-1" });
	assert.equal(token.accessToken, "fresh");
	assert.equal(token.refreshToken, null);
	assert.deepEqual(bodies[0], {
		client_id: CLAUDE_CODE_CLIENT.clientId,
		grant_type: "refresh_token",
		refresh_token: "rt-1",
		scope: CLAUDE_CODE_CLIENT.scope,
	});
});
