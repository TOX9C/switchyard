import assert from "node:assert/strict";
import { test } from "node:test";
import {
	accountHealth,
	attentionItems,
	dismissAttentionNotices,
	poolHealth,
	pruneDismissedNotices,
	splitFigure,
	visibleAttentionItems,
} from "../../ui/screens/overview-model.ts";
import type { OverviewResponse, PoolProjection, QuotaAccountView } from "../../ui/api/types.ts";

const NOW = 1_800_000_000_000;
const HOUR = 3_600_000;

function pool(over: Partial<PoolProjection> & { used: (number | null)[] }): PoolProjection {
	const { used, ...rest } = over;
	return {
		providerId: "antigravity",
		pool: "antigravity:gemini",
		accountCount: used.length,
		usedFraction: 0,
		remainingFraction: used.length,
		burnPerHour: null,
		emptyAt: null,
		nextResetAt: null,
		periodMs: 7 * 24 * HOUR,
		latestAt: 0,
		staleAt: NOW + HOUR,
		accounts: used.map((u, i) => ({ accountId: `a${i}`, usedFraction: u, burnPerHour: null, resetAt: null })),
		...rest,
	};
}

function overview(over: Partial<OverviewResponse> = {}): OverviewResponse {
	return {
		generatedAt: NOW,
		accounts: { broken: [], benched: [], modelBenches: [] },
		failedCalls: { lastHour: 0, latest: [] },
		exhaustedPools: [],
		today: { requests: 0, failures: 0, inputTokens: 0, outputTokens: 0, totalTokens: 0 },
		...over,
	};
}

test("pool percent is the mean remaining fraction, never a sum", () => {
	const [p] = poolHealth([pool({ used: [0, 0, 0, 0, 0, 0, 0] })], NOW);
	assert.equal(p?.remaining, 1);
	const [q] = poolHealth([pool({ used: [0.5, 0, 1, 0.5] })], NOW);
	assert.equal(q?.remaining, 0.5);
});

test("pool remaining ignores accounts with unknown usage and clamps out-of-range values", () => {
	const [p] = poolHealth([pool({ used: [null, 1.4, -0.2] })], NOW);
	assert.equal(p?.remaining, 0.5);
	assert.equal(p?.accountCount, 3);
	const [q] = poolHealth([pool({ used: [null, null] })], NOW);
	assert.equal(q?.remaining, null);
	assert.equal(q?.tone, "dim");
});

test("pools sort tightest first and carry a tone", () => {
	const rows = poolHealth([
		pool({ pool: "antigravity:gemini", used: [0] }),
		pool({ pool: "antigravity:gemini:weekly", used: [0.9] }),
		pool({ pool: "antigravity:other", used: [1] }),
		pool({ pool: "antigravity:claude-gpt", used: [null] }),
		pool({ pool: "antigravity:stale", used: [1], staleAt: NOW }),
	], NOW);
	assert.deepEqual(
		rows.map((r) => [r.name, r.tone]),
		[
			["Other", "bad"],
			["Gemini weekly", "warn"],
			["Gemini", "ok"],
			["Claude + GPT", "dim"],
			["Stale", "dim"],
		],
	);
});

test("accountHealth reports the tightest pool-level window per account", () => {
	const accounts: QuotaAccountView[] = [
		{
			accountId: "acct-1",
			providerId: "antigravity",
			label: "work",
			latestAt: NOW,
			windows: [
				{ pool: "antigravity:gemini", model: null, usedFraction: 0.2, remaining: null, limit: null, resetAt: NOW + HOUR, at: NOW },
				{ pool: "antigravity:gemini:weekly", model: null, usedFraction: 0.7, remaining: null, limit: null, resetAt: NOW + 5 * HOUR, at: NOW },
				{ pool: "antigravity:gemini", model: "gemini-2.5-flash", usedFraction: 0.99, remaining: null, limit: null, resetAt: null, at: NOW },
			],
		},
		{ accountId: "acct-2", providerId: "antigravity", label: null, latestAt: null, windows: [] },
	];
	const rows = accountHealth(accounts, NOW);
	const first = rows[0];
	assert.ok(first !== undefined);
	assert.equal(first.label, "work");
	assert.ok(Math.abs((first.remaining ?? 0) - 0.3) < 1e-9);
	assert.equal(first.tightestPool, "Gemini weekly");
	assert.equal(first.resetAt, NOW + 5 * HOUR);
	assert.equal(rows[1]?.label, "acct-2");
	assert.equal(rows[1]?.remaining, null);
	assert.equal(rows[1]?.snapshot, "missing");
});

test("a window whose reset time has passed is stale, not full or exhausted", () => {
	const rows = accountHealth(
		[
			{
				accountId: "a",
				providerId: "p",
				label: "a",
				latestAt: NOW,
				windows: [{ pool: "p:x", model: null, usedFraction: 1, remaining: 0, limit: null, resetAt: NOW - 1, at: NOW - HOUR }],
			},
		],
		NOW,
	);
	assert.equal(rows[0]?.remaining, null);
	assert.equal(rows[0]?.snapshot, "stale");
});

test("attention is empty when nothing is wrong", () => {
	assert.deepEqual(attentionItems(overview(), NOW), []);
});

test("attention lists broken and benched accounts, model benches, exhausted pools and failures", () => {
	const items = attentionItems(
		overview({
			accounts: {
				broken: [{ accountId: "b1", provider: "antigravity", label: "dead", reason: "auth", until: NOW + HOUR }],
				benched: [
					{ accountId: "b1", provider: "antigravity", label: "dead", reason: "auth", until: NOW + HOUR },
					{ accountId: "b2", provider: "antigravity", label: "tired", reason: null, until: NOW + 2 * HOUR },
				],
				modelBenches: [{ accountId: "b3", provider: "antigravity", label: "m", reason: "429", until: NOW + HOUR, model: "gemini-pro" }],
			},
			exhaustedPools: [
				{ providerId: "antigravity", accountId: "x", accountLabel: "xa", pool: "antigravity:gemini:weekly", model: null, usedFraction: 1, remaining: 0, resetAt: NOW + 3 * HOUR, at: NOW },
			],
			failedCalls: {
				lastHour: 1,
				latest: [{ id: "call-9", startedAt: NOW - 60_000, provider: "nvidia", model: "glm", accountLabel: "k1", status: 500, failure: "upstream", errorSummary: null }],
			},
		}),
		NOW,
	);
	assert.deepEqual(
		items.map((i) => [i.kind, i.tone, i.title]),
		[
			["account", "bad", "dead"],
			["account", "warn", "tired"],
			["model", "warn", "m · gemini-pro"],
			["exhausted", "warn", "Gemini weekly"],
			["failed", "bad", "glm"],
		],
	);
	assert.match(items[0]?.detail ?? "", /broken · auth · until in 1h/);
	assert.match(items[3]?.detail ?? "", /xa · resets in 3h/);
	assert.equal(items[4]?.href, "#/logs?call=call-9");
});

test("attention shows two rows when collapsed and every row when expanded", () => {
	const items = attentionItems(
		overview({
			accounts: {
				broken: [],
				benched: [
					{ accountId: "a", provider: "nvidia", label: "a", reason: null, until: NOW + HOUR },
					{ accountId: "b", provider: "nvidia", label: "b", reason: null, until: NOW + HOUR },
					{ accountId: "c", provider: "nvidia", label: "c", reason: null, until: NOW + HOUR },
				],
				modelBenches: [],
			},
		}),
		NOW,
	);
	assert.deepEqual(visibleAttentionItems(items, false).map((i) => i.accountId), ["a", "b"]);
	assert.deepEqual(visibleAttentionItems(items, true), items);
});

test("clear-all dismissal covers hidden notices and prunes keys after they disappear", () => {
	const items = attentionItems(
		overview({
			accounts: {
				broken: [],
				benched: [{ accountId: "a", provider: "nvidia", label: "a", reason: null, until: NOW + HOUR }],
				modelBenches: [],
			},
			failedCalls: {
				lastHour: 2,
				latest: [
					{ id: "one", startedAt: NOW - 60_000, provider: "nvidia", model: "m", accountLabel: "a", status: 500, failure: "upstream", errorSummary: null },
					{ id: "two", startedAt: NOW - 60_000, provider: "nvidia", model: "m", accountLabel: "a", status: 500, failure: "upstream", errorSummary: null },
				],
			},
		}),
		NOW,
	);
	const dismissed = dismissAttentionNotices(items, new Set());
	assert.deepEqual(dismissed, new Set(["call:one", "call:two"]));
	assert.deepEqual(items.filter((item) => !dismissed.has(item.key)).map((item) => item.key), ["acct:a"]);
	assert.deepEqual(pruneDismissedNotices(items, dismissed), dismissed);
	assert.deepEqual(pruneDismissedNotices(items.filter((item) => item.key !== "call:one"), dismissed), new Set(["call:two"]));
});

test("splitFigure separates the unit so it can be set smaller", () => {
	assert.deepEqual(splitFigure("14.3M"), ["14.3", "M"]);
	assert.deepEqual(splitFigure("$4.46"), ["$4", ".46"]);
	assert.deepEqual(splitFigure("86"), ["86", ""]);
	assert.deepEqual(splitFigure("<$0.01"), ["<$0.01", ""]);
	assert.deepEqual(splitFigure("—"), ["—", ""]);
});
