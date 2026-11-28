import assert from "node:assert/strict";
import { test } from "node:test";
import {
	createDevinFlow,
	devinAuthorizeUrl,
	DEVIN_API_BASE_URL,
	formatDevinSessionToken,
} from "../../src/oauth/devin.ts";
import { OAuthTokenError, type OAuthFetch } from "../../src/oauth/http.ts";
import type { FlowDeps, OAuthCredential, Pending } from "../../src/oauth/flow.ts";

function jsonResponse(status: number, body: unknown): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: { "content-type": "application/json" },
	});
}

function deps(fetchImpl: OAuthFetch, now = 5_000): FlowDeps {
	return { fetch: fetchImpl, now: () => now };
}

test("start returns a pasteBack redirect URL with PKCE params", async () => {
	const { start, pending } = await createDevinFlow().start(deps(async () => jsonResponse(200, {})), {
		redirectUri: "http://127.0.0.1:1/callback",
	});
	assert.equal(start.kind, "redirect");
	if (start.kind !== "redirect") return;
	assert.equal(start.pasteBack, true);
	const url = new URL(start.authUrl);
	assert.equal(url.origin + url.pathname, "https://app.devin.ai/auth/cli/continue");
	assert.equal(url.searchParams.get("prompt"), "select_account");
	assert.equal(url.searchParams.get("code_challenge_method"), "S256");
	assert.equal(url.searchParams.get("cli_pkce_marker"), "1");
	assert.ok((url.searchParams.get("code_challenge") ?? "").length > 20);
	assert.ok((url.searchParams.get("state") ?? "").length > 20);
	assert.equal(typeof pending["codeVerifier"], "string");
	assert.equal(pending["state"], url.searchParams.get("state"));
});

test("authorize URL omits redirect_uri for the headless variant", () => {
	const url = new URL(devinAuthorizeUrl("challenge", "state"));
	assert.equal(url.searchParams.get("redirect_uri"), null);
	assert.equal(url.searchParams.get("code_challenge"), "challenge");
});

test("completeRedirect exchanges the code and builds identity", async () => {
	const seen: { url: string; body: Record<string, unknown> }[] = [];
	const fetchImpl: OAuthFetch = async (url, init) => {
		let body: Record<string, unknown> = {};
		try {
			body = JSON.parse(String(init.body)) as Record<string, unknown>;
		} catch {
			// non-JSON bodies (proto) are ignored
		}
		seen.push({ url, body });
		if (url === `${DEVIN_API_BASE_URL}/auth/cli/token`) {
			assert.equal(init.method, "POST");
			return jsonResponse(200, { token: "devin-session-token$abc" });
		}
		if (url === `${DEVIN_API_BASE_URL}/v3/self`) {
			return jsonResponse(200, { user_name: "dev-user", user_id: "u-1", org_id: "org-1" });
		}
		// GetUserStatus proto call: return empty proto (no fields) -> defaults.
		return new Response(new Uint8Array(0), { status: 200 });
	};
	const flow = createDevinFlow();
	const { pending } = await flow.start(deps(fetchImpl), { redirectUri: "" });
	const signed = await flow.completeRedirect!(deps(fetchImpl), pending, {
		code: "the-code",
		state: pending["state"] as string,
	});
	assert.equal(signed.credential.accessToken, "devin-session-token$abc");
	assert.equal(signed.credential.refreshToken, null);
	assert.equal(signed.credential.expiresAt, null);
	assert.equal(signed.identity, "dev-user");
	assert.equal(signed.credential.meta["user_id"], "u-1");
	assert.equal(signed.credential.meta["base_url"], "https://server.codeium.com");
	const exchange = seen.find((s) => s.url.endsWith("/auth/cli/token"));
	assert.ok(exchange !== undefined);
	assert.equal(exchange.body["code"], "the-code");
	assert.equal(exchange.body["code_verifier"], pending["codeVerifier"]);
});

test("completeRedirect accepts a pasted redirect URL and rejects state mismatch", async () => {
	const fetchImpl: OAuthFetch = async (url) => {
		if (url.endsWith("/auth/cli/token")) return jsonResponse(200, { token: "tok" });
		if (url.endsWith("/v3/self")) return jsonResponse(200, {});
		return new Response(new Uint8Array(0), { status: 200 });
	};
	const flow = createDevinFlow();
	const { pending } = await flow.start(deps(fetchImpl), { redirectUri: "" });
	const pasted = `https://app.devin.ai/auth/cli/continue?code=abc123&state=${pending["state"]}`;
	const signed = await flow.completeRedirect!(deps(fetchImpl), pending, { code: pasted, state: null });
	assert.equal(signed.credential.accessToken, "tok");
	await assert.rejects(
		() => flow.completeRedirect!(deps(fetchImpl), pending, { code: "c", state: "wrong" }),
		/state mismatch/,
	);
});

test("completeRedirect surfaces exchange failures", async () => {
	const fetchImpl: OAuthFetch = async () => jsonResponse(400, { error: "bad" });
	const flow = createDevinFlow();
	const { pending } = await flow.start(deps(fetchImpl), { redirectUri: "" });
	await assert.rejects(
		() => flow.completeRedirect!(deps(fetchImpl), pending, { code: "x", state: null }),
		/token exchange failed/,
	);
});

test("refresh returns the credential unchanged", async () => {
	const credential: OAuthCredential = {
		kind: "oauth",
		accessToken: "devin-session-token$x",
		refreshToken: null,
		expiresAt: null,
		meta: { user_name: "u" },
	};
	const fresh = await createDevinFlow().refresh(deps(async () => jsonResponse(200, {})), credential);
	assert.equal(fresh, credential);
});

test("importToken accepts a raw session token and a JSON bundle", async () => {
	const fetchImpl: OAuthFetch = async (url) => {
		if (url.endsWith("/v3/self")) return jsonResponse(200, { user_name: "json-user", user_id: "uj" });
		return new Response(new Uint8Array(0), { status: 200 });
	};
	const flow = createDevinFlow();
	const raw = await flow.importToken!(deps(fetchImpl), "eyJhbGciOi.token");
	assert.equal(raw.credential.accessToken, "devin-session-token$eyJhbGciOi.token");
	assert.equal(raw.identity, "json-user");
	const bundle = await flow.importToken!(
		deps(fetchImpl),
		JSON.stringify({ session_token: "devin-session-token$zzz", user_name: "file-user" }),
	);
	assert.equal(bundle.identity, "file-user");
	assert.equal(bundle.credential.meta["user_name"], "file-user");
	await assert.rejects(() => flow.importToken!(deps(fetchImpl), "   "), /empty token/);
	await assert.rejects(
		() => flow.importToken!(deps(fetchImpl), JSON.stringify({ foo: 1 })),
		/missing session token/,
	);
});

test("formatDevinSessionToken applies the prefix only when needed", () => {
	assert.equal(formatDevinSessionToken("devin-session-token$x"), "devin-session-token$x");
	assert.equal(formatDevinSessionToken("eyJabc"), "devin-session-token$eyJabc");
	assert.equal(formatDevinSessionToken("plain"), "plain");
});

test("type Pending is exercised", () => {
	const p: Pending = { a: 1 };
	assert.equal(p["a"], 1);
});
