import assert from "node:assert/strict";
import { test } from "node:test";
import { createAccount, sealedSecret } from "../../src/domain/account.ts";
import type { UpstreamFetch } from "../../src/net/egress.ts";
import type { Credential } from "../../src/providers/types.ts";
import { readCodexQuota } from "../../src/quota/codex.ts";
import type { QuotaReadContext } from "../../src/quota/types.ts";

// Shaped like codex-rs RateLimitStatusPayload (GET /backend-api/wham/usage).
const USAGE_RESPONSE = {
	plan_type: "business",
	rate_limit: {
		allowed: true,
		limit_reached: false,
		primary_window: { used_percent: 42, limit_window_seconds: 18_000, reset_after_seconds: 600, reset_at: 1_800_000_600 },
		secondary_window: { used_percent: 84, limit_window_seconds: 604_800, reset_after_seconds: 9_000, reset_at: 1_800_009_000 },
	},
	credits: { has_credits: false, unlimited: false, balance: "0" },
	additional_rate_limits: [
		{
			limit_name: "GPT-5.3-Codex-Spark",
			metered_feature: "codex_bengalfox",
			rate_limit: {
				allowed: true,
				limit_reached: false,
				primary_window: { used_percent: 70, limit_window_seconds: 18_000, reset_after_seconds: 0, reset_at: 1_800_000_900 },
				secondary_window: null,
			},
		},
	],
};

const OAUTH: Credential = {
	kind: "oauth",
	accessToken: "chatgpt-at-1",
	refreshToken: null,
	expiresAt: null,
	meta: { account_id: "acct-123" },
};

function ctx(fetchImpl: UpstreamFetch, credential: Credential = OAUTH): QuotaReadContext {
	return {
		account: createAccount({ id: "codex--work--oauth", provider: "codex", label: "Work", secret: sealedSecret("sealed") }),
		credential,
		fetch: fetchImpl,
		signal: new AbortController().signal,
	};
}

function respond(status: number, body: unknown): UpstreamFetch {
	return async () => ({ status, headers: new Headers(), body: null, text: async () => JSON.stringify(body) });
}

test("codex reader maps the ChatGPT usage windows to pools", async () => {
	let seenUrl = "";
	let seenHeaders: Record<string, string> = {};
	const fetch: UpstreamFetch = async (url, init) => {
		seenUrl = url;
		seenHeaders = init.headers;
		return respond(200, USAGE_RESPONSE)(url, init);
	};
	const windows = await readCodexQuota(ctx(fetch));
	assert.equal(seenUrl, "https://chatgpt.com/backend-api/wham/usage");
	assert.equal(seenHeaders["authorization"], "Bearer chatgpt-at-1");
	assert.equal(seenHeaders["chatgpt-account-id"], "acct-123");

	assert.deepEqual(
		windows.map((w) => [w.pool, w.model, w.usedFraction, w.limit, w.resetAt]),
		[
			["codex:codex:5h", null, 0.42, null, 1_800_000_600_000],
			["codex:codex:weekly", null, 0.84, null, 1_800_009_000_000],
			["codex:gpt-5-3-codex-spark:5h", null, 0.7, null, 1_800_000_900_000],
		],
	);
	for (const w of windows) assert.ok(Math.abs(w.remaining! - (1 - w.usedFraction!)) < 1e-9);
});

test("codex reader names uncommon window lengths by their duration", async () => {
	const body = {
		plan_type: "pro",
		rate_limit: {
			allowed: true,
			limit_reached: true,
			primary_window: { used_percent: 100, limit_window_seconds: 3_600, reset_after_seconds: 0, reset_at: 1_800_000_000 },
			secondary_window: { used_percent: 5, limit_window_seconds: 2_592_000, reset_after_seconds: 0, reset_at: 1_800_000_000 },
		},
	};
	const windows = await readCodexQuota(ctx(respond(200, body)));
	assert.deepEqual(
		windows.map((w) => [w.pool, w.usedFraction]),
		[
			["codex:codex:1h", 1],
			["codex:codex:30d", 0.05],
		],
	);
});

test("codex reader reports no windows when the plan has no rate limit", async () => {
	const windows = await readCodexQuota(ctx(respond(200, { plan_type: "enterprise", rate_limit: null })));
	assert.deepEqual(windows, []);
});

test("codex reader skips api-key accounts, which have no ChatGPT usage", async () => {
	let called = false;
	const fetch: UpstreamFetch = async () => {
		called = true;
		throw new Error("unexpected fetch");
	};
	const windows = await readCodexQuota(ctx(fetch, { kind: "api-key", key: "sk-1" }));
	assert.deepEqual(windows, []);
	assert.equal(called, false);
});

test("codex reader surfaces HTTP failures", async () => {
	await assert.rejects(readCodexQuota(ctx(respond(401, { detail: "nope" }))), /codex: quota fetch failed \(HTTP 401\)/);
});
