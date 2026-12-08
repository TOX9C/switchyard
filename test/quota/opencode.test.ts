import assert from "node:assert/strict";
import { test } from "node:test";
import { createAccount, sealedSecret } from "../../src/domain/account.ts";
import type { UpstreamFetch } from "../../src/net/egress.ts";
import { readOpencodeQuota } from "../../src/quota/opencode.ts";
import type { QuotaReadContext } from "../../src/quota/types.ts";

const USAGE_RESPONSE = {
	usage: {
		rolling: { status: "ok", percent: 25, resetsAt: "2026-11-27T23:00:00Z" },
		weekly: { status: "ok", percent: 60, resetsAt: "2026-12-01T00:00:00Z" },
		monthly: { status: "rate-limited", percent: 100, resetsAt: "2026-12-15T00:00:00Z" },
	},
};

function ctx(fetchImpl: UpstreamFetch, provider = "opencode-go"): QuotaReadContext {
	return {
		account: createAccount({
			id: `${provider}--main--key`,
			provider,
			label: "Main",
			secret: sealedSecret("sealed"),
		}),
		credential: { kind: "api-key", key: "oc-key-1" },
		fetch: fetchImpl,
		signal: new AbortController().signal,
	};
}

test("opencode reader maps rolling/weekly/monthly windows", async () => {
	let seenAuth = "";
	let seenSession = "";
	const fetch: UpstreamFetch = async (url, init) => {
		assert.equal(url, "https://opencode.ai/zen/go/v1/usage");
		seenAuth = init.headers["authorization"] ?? "";
		seenSession = init.headers["x-opencode-session"] ?? "";
		return {
			status: 200,
			headers: new Headers(),
			body: null,
			text: async () => JSON.stringify(USAGE_RESPONSE),
		};
	};
	const windows = await readOpencodeQuota(ctx(fetch), "opencode-go");
	assert.equal(seenAuth, "Bearer oc-key-1");
	assert.match(seenSession, /^ses_[0-9a-f]{12}[0-9A-Za-z]{14}$/);

	const rolling = windows.find((w) => w.pool === "opencode-go:rolling");
	assert.ok(Math.abs(rolling!.usedFraction! - 0.25) < 1e-9);
	assert.equal(rolling!.resetAt, Date.parse("2026-11-27T23:00:00Z"));
	const weekly = windows.find((w) => w.pool === "opencode-go:weekly");
	assert.ok(Math.abs(weekly!.usedFraction! - 0.6) < 1e-9);
	// rate-limited forces 100% used regardless of the reported percent.
	const monthly = windows.find((w) => w.pool === "opencode-go:monthly");
	assert.equal(monthly!.usedFraction, 1);
	assert.equal(windows.length, 3);
});

test("opencode zen uses provider-scoped pool names", async () => {
	const fetch: UpstreamFetch = async () => ({
		status: 200,
		headers: new Headers(),
		body: null,
		text: async () => JSON.stringify(USAGE_RESPONSE),
	});
	const windows = await readOpencodeQuota(ctx(fetch, "opencode-zen"), "opencode-zen");
	assert.ok(windows.every((w) => w.pool.startsWith("opencode-zen:")));
});

test("opencode reader returns empty on malformed payloads and rejects oauth", async () => {
	const fetch: UpstreamFetch = async () => ({
		status: 200,
		headers: new Headers(),
		body: null,
		text: async () => JSON.stringify({ usage: { rolling: { status: "weird" } } }),
	});
	assert.deepEqual(await readOpencodeQuota(ctx(fetch), "opencode-go"), []);
	const base = ctx(fetch);
	await assert.rejects(
		readOpencodeQuota(
			{ ...base, credential: { kind: "oauth", accessToken: "t", refreshToken: null, expiresAt: null, meta: {} } },
			"opencode-go",
		),
		/API key/,
	);
});
