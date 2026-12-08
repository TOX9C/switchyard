import assert from "node:assert/strict";
import { test } from "node:test";
import { createAccount, sealedSecret } from "../../src/domain/account.ts";
import type { UpstreamFetch } from "../../src/net/egress.ts";
import { readClaudeCodeQuota } from "../../src/quota/claude-code.ts";
import type { QuotaReadContext } from "../../src/quota/types.ts";

const USAGE_RESPONSE = {
	five_hour: { utilization: 35, resets_at: "2026-11-27T20:00:00Z" },
	seven_day: { utilization: 80, resets_at: "2026-12-04T00:00:00Z" },
	seven_day_opus: { utilization: 12, resets_at: "2026-12-04T00:00:00Z" },
	seven_day_null_field: null,
	extra_usage: { is_enabled: true },
	limits: [{ kind: "session", percent: 10 }],
};

function ctx(fetchImpl: UpstreamFetch): QuotaReadContext {
	return {
		account: createAccount({
			id: "claude-code--main--oauth",
			provider: "claude-code",
			label: "Main",
			secret: sealedSecret("sealed"),
		}),
		credential: {
			kind: "oauth",
			accessToken: "sk-ant-oat-1",
			refreshToken: null,
			expiresAt: null,
			meta: {},
		},
		fetch: fetchImpl,
		signal: new AbortController().signal,
	};
}

test("claude-code reader maps utilization windows to pools", async () => {
	let seenUrl = "";
	let seenAuth = "";
	const fetch: UpstreamFetch = async (url, init) => {
		seenUrl = url;
		seenAuth = init.headers["authorization"] ?? "";
		return {
			status: 200,
			headers: new Headers(),
			body: null,
			text: async () => JSON.stringify(USAGE_RESPONSE),
		};
	};
	const windows = await readClaudeCodeQuota(ctx(fetch));
	assert.equal(seenUrl, "https://api.anthropic.com/api/oauth/usage");
	assert.equal(seenAuth, "Bearer sk-ant-oat-1");

	const fiveHour = windows.find((w) => w.pool === "claude-code:5-hour");
	assert.ok(fiveHour !== undefined);
	assert.equal(fiveHour.model, null);
	assert.ok(Math.abs(fiveHour.usedFraction! - 0.35) < 1e-9);
	assert.ok(Math.abs(fiveHour.remaining! - 0.65) < 1e-9);
	assert.equal(fiveHour.resetAt, Date.parse("2026-11-27T20:00:00Z"));

	const sevenDay = windows.find((w) => w.pool === "claude-code:7-day");
	assert.ok(Math.abs(sevenDay!.usedFraction! - 0.8) < 1e-9);
	const opus = windows.find((w) => w.pool === "claude-code:7-day-opus");
	assert.ok(Math.abs(opus!.usedFraction! - 0.12) < 1e-9);

	// null entries, the limits array and extra_usage produce no windows.
	assert.equal(windows.length, 3);
});

test("claude-code reader clamps utilization and handles missing resets", async () => {
	const fetch: UpstreamFetch = async () => ({
		status: 200,
		headers: new Headers(),
		body: null,
		text: async () =>
			JSON.stringify({ five_hour: { utilization: 140 }, seven_day: { utilization: -5, resets_at: "not-a-date" } }),
	});
	const windows = await readClaudeCodeQuota(ctx(fetch));
	assert.equal(windows.length, 2);
	assert.equal(windows[0]!.usedFraction, 1);
	assert.equal(windows[0]!.resetAt, null);
	assert.equal(windows[1]!.usedFraction, 0);
});

test("claude-code reader rejects api-key credentials and HTTP errors", async () => {
	const fetch: UpstreamFetch = async () => ({
		status: 429,
		headers: new Headers(),
		body: null,
		text: async () => "rate limited",
	});
	await assert.rejects(readClaudeCodeQuota(ctx(fetch)), /HTTP 429/);
	const base = ctx(fetch);
	await assert.rejects(
		readClaudeCodeQuota({ ...base, credential: { kind: "api-key", key: "k" } }),
		/OAuth credential/,
	);
});
