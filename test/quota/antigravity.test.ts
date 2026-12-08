import assert from "node:assert/strict";
import { test } from "node:test";
import type { Account } from "../../src/domain/account.ts";
import { createAccount, sealedSecret } from "../../src/domain/account.ts";
import type { UpstreamFetch } from "../../src/net/egress.ts";
import { readAntigravityQuota } from "../../src/quota/antigravity.ts";
import type { QuotaReadContext } from "../../src/quota/types.ts";

const MODELS_RESPONSE = {
	models: {
		"gemini-3-pro": {
			quotaInfo: { remainingFraction: 0.4, resetTime: "2026-11-28T00:00:00Z" },
		},
		"claude-sonnet-4": {
			quotaInfo: { remainingFraction: 0.9, resetTime: "2026-11-29T00:00:00Z" },
		},
		"internal-model": {
			isInternal: true,
			quotaInfo: { remainingFraction: 0.1, resetTime: "2026-11-28T00:00:00Z" },
		},
		"no-quota": {},
	},
};

const SUMMARY_RESPONSE = {
	groups: [
		{
			displayName: "Gemini Models",
			buckets: [
				{ window: "weekly", remainingFraction: 0.55, resetTime: "2026-12-01T00:00:00Z" },
				{ displayName: "Session limit remaining", remainingFraction: 0.8, resetTime: "2026-11-27T18:00:00Z" },
			],
		},
		{
			displayName: "Claude and GPT models",
			buckets: [{ window: "weekly", remainingFraction: 0.3, resetTime: "2026-12-02T00:00:00Z" }],
		},
	],
};

function account(): Account {
	return createAccount({
		id: "agy--personal--oauth",
		provider: "antigravity",
		label: "Personal",
		secret: sealedSecret("sealed"),
	});
}

function ctxWith(fetchImpl: UpstreamFetch): QuotaReadContext {
	return {
		account: account(),
		credential: {
			kind: "oauth",
			accessToken: "token-1",
			refreshToken: null,
			expiresAt: null,
			meta: { project_id: "proj-1" },
		},
		fetch: fetchImpl,
		signal: new AbortController().signal,
	};
}

function stubFetch(): { fetch: UpstreamFetch; calls: string[] } {
	const calls: string[] = [];
	const fetch: UpstreamFetch = async (url) => {
		calls.push(url);
		const body = url.includes("retrieveUserQuotaSummary") ? SUMMARY_RESPONSE : MODELS_RESPONSE;
		return {
			status: 200,
			headers: new Headers(),
			body: null,
			text: async () => JSON.stringify(body),
		};
	};
	return { fetch, calls };
}

test("antigravity reader returns per-model and group-limit windows", async () => {
	const { fetch, calls } = stubFetch();
	const windows = await readAntigravityQuota(ctxWith(fetch));
	assert.equal(calls.length, 2);
	assert.ok(calls[0]!.endsWith("/v1internal:fetchAvailableModels"));
	assert.ok(calls[1]!.endsWith("/v1internal:retrieveUserQuotaSummary"));

	const modelGemini = windows.find((w) => w.model === "gemini-3-pro");
	assert.ok(modelGemini !== undefined);
	assert.equal(modelGemini.pool, "antigravity:gemini");
	assert.ok(Math.abs(modelGemini.usedFraction! - 0.6) < 1e-9);
	assert.ok(Math.abs(modelGemini.remaining! - 0.4) < 1e-9);
	assert.equal(modelGemini.resetAt, Date.parse("2026-11-28T00:00:00Z"));

	const modelClaude = windows.find((w) => w.model === "claude-sonnet-4");
	assert.equal(modelClaude?.pool, "antigravity:claude-gpt");
	assert.ok(Math.abs(modelClaude!.usedFraction! - 0.1) < 1e-9);

	// Group limits: family pools with the window label, no model.
	const weeklyGemini = windows.find((w) => w.pool === "antigravity:gemini:weekly");
	assert.ok(weeklyGemini !== undefined);
	assert.equal(weeklyGemini.model, null);
	assert.ok(Math.abs(weeklyGemini.usedFraction! - 0.45) < 1e-9);
	const session = windows.find((w) => w.pool === "antigravity:gemini:session");
	assert.ok(session !== undefined);
	assert.ok(Math.abs(session.usedFraction! - 0.2) < 1e-9);
	const weeklyClaude = windows.find((w) => w.pool === "antigravity:claude-gpt:weekly");
	assert.ok(weeklyClaude !== undefined);
	assert.ok(Math.abs(weeklyClaude.usedFraction! - 0.7) < 1e-9);

	// isInternal and quotaInfo-less models produce no windows.
	assert.equal(windows.filter((w) => w.model === "internal-model").length, 0);
	assert.equal(windows.filter((w) => w.model === "no-quota").length, 0);
});

test("antigravity reader still returns model windows when the summary call fails", async () => {
	const fetch: UpstreamFetch = async (url) => ({
		status: url.includes("retrieveUserQuotaSummary") ? 500 : 200,
		headers: new Headers(),
		body: null,
		text: async () => (url.includes("retrieveUserQuotaSummary") ? "err" : JSON.stringify(MODELS_RESPONSE)),
	});
	const windows = await readAntigravityQuota(ctxWith(fetch));
	assert.ok(windows.every((w) => w.model !== null));
	assert.equal(windows.length, 2);
});

test("antigravity reader rejects api-key credentials and missing project", async () => {
	const { fetch } = stubFetch();
	const base = ctxWith(fetch);
	await assert.rejects(
		readAntigravityQuota({ ...base, credential: { kind: "api-key", key: "k" } }),
		/OAuth credential/,
	);
	await assert.rejects(
		readAntigravityQuota({
			...base,
			credential: { kind: "oauth", accessToken: "t", refreshToken: null, expiresAt: null, meta: {} },
		}),
		/project_id/,
	);
});

test("antigravity reader surfaces upstream HTTP errors", async () => {
	const fetch: UpstreamFetch = async () => ({
		status: 401,
		headers: new Headers(),
		body: null,
		text: async () => "unauthorized",
	});
	await assert.rejects(readAntigravityQuota(ctxWith(fetch)), /HTTP 401/);
});

