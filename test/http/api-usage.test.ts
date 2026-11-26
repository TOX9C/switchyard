import { test } from "node:test";
import assert from "node:assert/strict";
import type { UsageDelta } from "../../src/domain/types.ts";
import { makeHttpEnv } from "./helpers.ts";
import { addConnection, addProvider } from "../pipeline/helpers.ts";

// Fixed clock: 2026-11-24T12:00:00Z is 15:00 in Asia/Baghdad (UTC+3), so the
// local day is 2026-11-24 and the local month starts 2026-11-01.
const NOW = Date.UTC(2026, 10, 24, 12, 0, 0);

function delta(day: string, over: Partial<UsageDelta> = {}): UsageDelta {
	return {
		day,
		providerId: "acme",
		connectionId: "main",
		providerLabel: "Acme",
		connectionLabel: "Main",
		model: "m",
		clientProtocol: "openai-chat",
		inputTokens: 10,
		outputTokens: 5,
		cachedInputTokens: 0,
		reasoningTokens: 0,
		...over,
	};
}

function seedUsage(repo: import("../../src/storage/repo.ts").Repo) {
	repo.addUsage(delta("2026-10-20", { inputTokens: 100, outputTokens: 50 }), false);
	repo.addUsage(delta("2026-11-05", { inputTokens: 10, outputTokens: 5 }), false);
	repo.addUsage(delta("2026-11-24", { inputTokens: 20, outputTokens: 10 }), false);
	repo.addUsage(
		delta("2026-11-24", {
			model: "m2",
			clientProtocol: "anthropic",
			inputTokens: 1,
			outputTokens: 2,
		}),
		false,
	);
}

test("usage ranges today, month, all", async (t) => {
	const env = await makeHttpEnv({
		now: () => NOW,
		tz: "Asia/Baghdad",
		seed: seedUsage,
	});
	t.after(() => env.cleanup());

	const today = await fetch(`${env.base}/api/usage?range=today`);
	assert.equal(today.status, 200);
	const todayBody = (await today.json()) as {
		range: { fromDay: string; toDay: string };
		totals: { requests: number; inputTokens: number; outputTokens: number };
	};
	assert.deepEqual(todayBody.range, { fromDay: "2026-11-24", toDay: "2026-11-24" });
	assert.equal(todayBody.totals.requests, 2);
	assert.equal(todayBody.totals.inputTokens, 21);
	assert.equal(todayBody.totals.outputTokens, 12);

	const month = await fetch(`${env.base}/api/usage?range=month`);
	assert.equal(month.status, 200);
	const monthBody = (await month.json()) as {
		range: { fromDay: string; toDay: string };
		totals: { requests: number; inputTokens: number };
	};
	assert.deepEqual(monthBody.range, { fromDay: "2026-11-01", toDay: "2026-11-24" });
	assert.equal(monthBody.totals.requests, 3);
	assert.equal(monthBody.totals.inputTokens, 31);

	const all = await fetch(`${env.base}/api/usage?range=all`);
	assert.equal(all.status, 200);
	const allBody = (await all.json()) as {
		range: string;
		totals: { requests: number; inputTokens: number };
	};
	assert.equal(allBody.range, "all");
	assert.equal(allBody.totals.requests, 4);
	assert.equal(allBody.totals.inputTokens, 131);
});

test("usage breakdown by provider and model", async (t) => {
	const env = await makeHttpEnv({
		now: () => NOW,
		tz: "Asia/Baghdad",
		seed: (repo) => {
			seedUsage(repo);
			repo.addUsage(
				delta("2026-11-24", {
					providerId: "other",
					providerLabel: "Other",
					connectionId: "alt",
					connectionLabel: "Alt",
					model: "mx",
					inputTokens: 7,
					outputTokens: 3,
				}),
				false,
			);
		},
	});
	t.after(() => env.cleanup());

	const byProvider = await fetch(`${env.base}/api/usage?range=month&by=provider`);
	assert.equal(byProvider.status, 200);
	const provBody = (await byProvider.json()) as {
		totals: { requests: number };
		rows: { key: string; label: string; requests: number; inputTokens: number }[];
	};
	assert.equal(provBody.totals.requests, 4);
	assert.equal(provBody.rows.length, 2);
	// sorted by total tokens desc: acme has 31+12 tokens vs other 10
	assert.equal(provBody.rows[0]!.key, "acme");
	assert.equal(provBody.rows[0]!.label, "Acme");
	assert.equal(provBody.rows[1]!.key, "other");

	const byModel = await fetch(`${env.base}/api/usage?range=today&by=model`);
	const modelBody = (await byModel.json()) as {
		rows: { key: string; requests: number }[];
	};
	assert.deepEqual(
		modelBody.rows.map((r) => r.key).sort(),
		["m", "m2", "mx"],
	);
});

test("usage rejects invalid params", async (t) => {
	const env = await makeHttpEnv({ now: () => NOW, tz: "Asia/Baghdad" });
	t.after(() => env.cleanup());

	for (const path of [
		"/api/usage",
		"/api/usage?range=bogus",
		"/api/usage?range=today&by=bogus",
		"/api/usage?range=today&by=provider&by=model",
	]) {
		const res = await fetch(`${env.base}${path}`);
		assert.equal(res.status, 400, path);
		const body = (await res.json()) as { error: { code: string } };
		assert.equal(typeof body.error.code, "string");
	}
});

test("hourly usage defaults to today and rejects a bad day", async (t) => {
	const env = await makeHttpEnv({
		now: () => NOW,
		tz: "Asia/Baghdad",
		seed: (repo) => {
			repo.addUsage({ ...delta("2026-11-24"), hour: 15 }, false);
			repo.addUsage({ ...delta("2026-11-24"), hour: 15 }, true);
			repo.addUsage({ ...delta("2026-11-23"), hour: 3 }, false);
		},
	});
	t.after(() => env.cleanup());
	const res = await fetch(`${env.base}/api/usage/hourly`);
	assert.equal(res.status, 200);
	const body = (await res.json()) as { day: string; hours: Array<{ hour: number; requests: number; errors: number }> };
	assert.equal(body.day, "2026-11-24");
	assert.equal(body.hours.length, 24);
	assert.deepEqual([body.hours[15]?.requests, body.hours[15]?.errors], [2, 1]);
	const other = (await (await fetch(`${env.base}/api/usage/hourly?day=2026-11-23`)).json()) as { hours: Array<{ requests: number }> };
	assert.equal(other.hours[3]?.requests, 1);
	assert.equal((await fetch(`${env.base}/api/usage/hourly?day=nope`)).status, 400);
});

test("settings API reads, patches, validates, and clears turned-off accounts when auto-disable goes off", async (t) => {
	const env = await makeHttpEnv({
		seed: (repo) => {
			addProvider(repo, { id: "antigravity" });
			addConnection(repo, { id: "a1", providerId: "antigravity" });
			repo.putSetting("account.disabled.antigravity/a1", { reason: "x", at: 1, dismissed: false });
		},
	});
	t.after(() => env.cleanup());
	const get = (await (await fetch(`${env.base}/api/settings`)).json()) as { affinityMinutes: number };
	assert.equal(get.affinityMinutes, 5);
	const put = await fetch(`${env.base}/api/settings`, {
		method: "PUT",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ affinityMinutes: 15, autoDisableAccounts: false }),
	});
	assert.equal(put.status, 200);
	const body = (await put.json()) as { affinityMinutes: number; autoDisableAccounts: boolean };
	assert.equal(body.affinityMinutes, 15);
	assert.equal(body.autoDisableAccounts, false);
	assert.equal(env.repo.getSetting("account.disabled.antigravity/a1"), null);
	const bad = await fetch(`${env.base}/api/settings`, {
		method: "PUT",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ affinityMinutes: -1 }),
	});
	assert.equal(bad.status, 400);
});

test("usage tree ranks providers and models for a range", async (t) => {
	const env = await makeHttpEnv({
		now: () => NOW,
		tz: "Asia/Baghdad",
		seed: (repo) => {
			repo.addUsage({ ...delta("2026-11-24", { model: "a" }), latencyMs: 1000 }, false);
			repo.addUsage({ ...delta("2026-11-24", { model: "b" }), latencyMs: 3000 }, false);
			repo.addUsage({ ...delta("2026-11-24", { model: "b" }), latencyMs: 1000 }, false);
			repo.addUsage(delta("2026-10-01", { model: "old" }), false);
		},
	});
	t.after(() => env.cleanup());
	const body = (await (await fetch(`${env.base}/api/usage/tree?range=today`)).json()) as {
		range: unknown;
		tree: { total: { requests: number }; providers: Array<{ id: string; models: Array<{ model: string; stats: { requests: number; avgLatencyMs: number } }> }> };
	};
	assert.equal(body.tree.total.requests, 3);
	assert.deepEqual(body.tree.providers[0]?.models.map((m) => [m.model, m.stats.requests, m.stats.avgLatencyMs]), [["b", 2, 2000], ["a", 1, 1000]]);
	const all = (await (await fetch(`${env.base}/api/usage/tree?range=all`)).json()) as { tree: { total: { requests: number } } };
	assert.equal(all.tree.total.requests, 4);
	assert.equal((await fetch(`${env.base}/api/usage/tree?range=week`)).status, 400);
});

test("usage keys lists each upstream key for the range, busiest first", async (t) => {
	const key = (day: string, id: string, failed: boolean, at = NOW) => ({
		day,
		at,
		providerId: "acme",
		connectionId: "main",
		connectionLabel: "Main",
		credentialId: id,
		credentialLabel: `label-${id}`,
		failed,
		inputTokens: failed ? null : 100,
		outputTokens: failed ? null : 40,
		genMs: failed ? null : 2000,
		genOutputTokens: failed ? null : 40,
	});
	const env = await makeHttpEnv({
		now: () => NOW,
		tz: "Asia/Baghdad",
		seed: (repo) => {
			repo.addKeyUsage(key("2026-10-01", "k1", false));
			repo.addKeyUsage(key("2026-11-24", "k2", false));
			repo.addKeyUsage(key("2026-11-24", "k2", true));
			repo.addKeyUsage(key("2026-11-24", "k3", false));
		},
	});
	t.after(() => env.cleanup());

	const res = await fetch(`${env.base}/api/usage/keys?range=today`);
	assert.equal(res.status, 200);
	const body = (await res.json()) as {
		keys: Array<{ credentialLabel: string; attempts: number; failures: number; outputTokens: number; tps: number | null }>;
	};
	assert.deepEqual(
		body.keys.map((k) => [k.credentialLabel, k.attempts, k.failures, k.outputTokens, k.tps]),
		[
			["label-k2", 2, 1, 40, 20],
			["label-k3", 1, 0, 40, 20],
		],
	);
	const all = (await (await fetch(`${env.base}/api/usage/keys?range=all`)).json()) as { keys: unknown[] };
	assert.equal(all.keys.length, 3);
	assert.equal((await fetch(`${env.base}/api/usage/keys?range=week`)).status, 400);
});
