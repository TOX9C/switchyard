import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { createCodexExecutor } from "../../src/providers/codex.ts";
import { createQuotaSampler } from "../../src/quota/sampler.ts";
import { createAccountState } from "../../src/domain/state.ts";
import { getAccount, loadAccountState, saveAccountState, upsertAccount } from "../../src/storage/accounts.ts";
import type { OAuthFetch } from "../../src/oauth/http.ts";
import { addAccount, input, makeHarness } from "./helpers.ts";

function setup(t: TestContext, fetch: OAuthFetch, oauthFetch: OAuthFetch, refreshToken: string | null = "original-refresh") {
	const h = makeHarness(t, [createCodexExecutor({ fetch })]);
	h.deps.oauthFetch = oauthFetch;
	const account = addAccount(h.db, h.secrets, { id: "fixture", provider: "codex" });
	const save = (accessToken: string) => upsertAccount(h.db, { ...account, secret: h.secrets.seal(JSON.stringify({
		kind: "oauth", accessToken, refreshToken, expiresAt: Date.now() + 864_000_000, meta: {},
	})) });
	save("original");
	const sampler = createQuotaSampler({ db: h.db, secrets: h.secrets, fetch, oauthFetch });
	const infer = () => h.pipeline.handleJson(input("openai-responses", { model: "codex/test-model", input: "hi" }));
	const stored = () => JSON.parse(h.secrets.open(getAccount(h.db, account.id)!.secret));
	return { ...h, sampler, infer, stored, save };
}

const rotated = () => Response.json({ access_token: "renewed", refresh_token: "next-refresh", expires_in: 3600 });

test("Codex 401s before expiry share a refresh across inference, quota and discovery", async (t) => {
	const seen: string[] = [];
	const reply = Promise.withResolvers<Response>();
	let refreshes = 0;
	const h = setup(t, async (url, init) => {
		const route = new URL(url).pathname.split("/").at(-1);
		seen.push(route + " " + init.headers.authorization);
		if (init.headers.authorization !== "Bearer renewed") return new Response("rejected", { status: 401 });
		if (route === "models") return Response.json({ models: [{ slug: "test-model" }] });
		if (route === "usage") return Response.json({ rate_limit: { primary_window: { used_percent: 0, limit_window_seconds: 18000 } } });
		return new Response('data: {"type":"response.completed","response":{"id":"r","object":"response","status":"completed","output":[]}}\n\n');
	}, async (_url, init) => {
		refreshes++;
		assert.equal(new URLSearchParams(init.body).get("refresh_token"), "original-refresh");
		return reply.promise;
	});
	const pending = Promise.all([h.infer(), h.sampler.tick(), h.pipeline.listModels()]);
	await new Promise(resolve => setImmediate(resolve));
	reply.resolve(rotated());
	const [result, sample, models] = await pending;
	assert.equal(refreshes, 1);
	assert.equal(result.kind === "json" && result.status, 200);
	assert.equal(sample.windows, 1);
	assert.deepEqual(models.map(m => m.id), ["codex/test-model"]);
	assert.deepEqual(seen.sort(), ["models", "responses", "usage"].flatMap(route => [route + " Bearer original", route + " Bearer renewed"]));
	assert.equal(h.stored().refreshToken, "next-refresh");
	assert.equal(loadAccountState(h.db, "fixture").accountReason, null);
});

test("a second Codex HTTP 401 stops recovery and benches the rejected credential", async (t) => {
	let requests = 0, refreshes = 0;
	const h = setup(t, async () => { requests++; return new Response(null, { status: 401 }); },
		async () => { refreshes++; return rotated(); });
	await h.infer();
	assert.equal(requests, 2);
	assert.equal(refreshes, 1);
	assert.equal(loadAccountState(h.db, "fixture").accountReason, "unauthorized");
});

test("Codex quota reports a rejected grant or missing refresh token as a credential failure", async (t) => {
	for (const token of [null, "revoked"]) {
		let refreshes = 0;
		const h = setup(t, async () => new Response(null, { status: 401 }), async () => {
			refreshes++;
			return Response.json({ error: "invalid_grant" }, { status: 400 });
		}, token);
		const sample = await h.sampler.tick();
		assert.equal(sample.errors[0]?.category, "credential");
		assert.equal(refreshes, token === null ? 0 : 1);
		assert.equal(h.stored().accessToken, "original");
	}
});

test("a late 401 cannot refresh or bench a replacement sign-in", async (t) => {
	let refreshes = 0;
	const h = setup(t, async () => {
		h.save("replacement");
		return new Response(null, { status: 401 });
	}, async () => { refreshes++; return rotated(); });
	await h.infer();
	assert.equal(refreshes, 0);
	assert.equal(h.stored().accessToken, "replacement");
	assert.equal(loadAccountState(h.db, "fixture").accountReason, null);
});

test("a successful quota refresh releases an earlier authorization cooldown", async (t) => {
	const h = setup(t, async (_url, init) => init.headers.authorization === "Bearer original"
		? new Response(null, { status: 401 })
		: Response.json({ rate_limit: { primary_window: { used_percent: 0, limit_window_seconds: 18000 } } }),
		async () => rotated());
	saveAccountState(h.db, "fixture", createAccountState({ accountRetryAfter: Date.now() + 60_000, accountReason: "unauthorized" }));
	assert.equal((await h.sampler.tick()).windows, 1);
	assert.equal(loadAccountState(h.db, "fixture").accountReason, null);
});

test("Codex quota limits and errors inside a started response never cause OAuth replay", async (t) => {
	let refreshes = 0, requests = 0;
	const h = setup(t, async (url) => {
		requests++;
		if (url.endsWith("/usage")) return new Response(null, { status: 429 });
		return new Response('data: {"type":"response.failed","response":{"status":"failed","error":{"code":"invalid_api_key","message":"invalid"}}}\n\n');
	}, async () => { refreshes++; return rotated(); });
	assert.equal((await h.sampler.tick()).errors[0]?.category, "read");
	await h.infer();
	assert.equal(requests, 2);
	assert.equal(refreshes, 0);
});

test("a login revoked by OpenAI benches the whole account and records the reason", async (t) => {
	let refreshes = 0;
	const h = setup(t, async () => new Response(null, { status: 401 }), async () => {
		refreshes++;
		return Response.json({ error: { message: "private detail", type: "invalid_request_error", code: "refresh_token_invalidated" } }, { status: 401 });
	});
	await h.infer();
	await h.infer();
	assert.equal(refreshes, 1);
	assert.equal(loadAccountState(h.db, "fixture").accountReason, "unauthorized");
	const row = h.db.prepare("SELECT failure, error_summary FROM call_attempts LIMIT 1").get() as { failure: string; error_summary: string };
	assert.match(row.error_summary, /refresh_token_invalidated/);
	assert.doesNotMatch(row.error_summary, /private detail/);
});
