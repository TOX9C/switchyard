import { test } from "node:test";
import assert from "node:assert/strict";
import {
	type AccountChecker,
	markUnhealthy,
} from "../../src/accounts/health.ts";
import { createQuotaFetcher } from "../../src/quota/fetch.ts";
import { createQuotaStore } from "../../src/quota/store.ts";
import type { QuotaWindow } from "../../src/quota/types.ts";
import type { ProviderAdapter } from "../../src/providers/adapter.ts";
import { addConnection, addCredential, addProvider } from "../pipeline/helpers.ts";
import { makeHttpEnv, postJson } from "./helpers.ts";

const WIN: QuotaWindow = {
	scope: "*",
	label: "5-hour",
	fractionLeft: 0.4,
	resetAt: null,
};

function seed(env: { repo: Parameters<typeof addProvider>[0] }, providerId = "ag") {
	addProvider(env.repo, { id: providerId, baseUrl: "http://127.0.0.1:9" });
	const conn = addConnection(env.repo, { id: "main", providerId });
	addCredential(env.repo, conn, "k1", "sec-1");
	return conn;
}

async function getJson<T>(base: string, path: string): Promise<{ status: number; body: T }> {
	const res = await fetch(`${base}${path}`);
	return { status: res.status, body: (await res.json()) as T };
}

test("GET /api/quota returns per-connection windows; 503 without a fetcher", async (t) => {
	const adapter: ProviderAdapter = {
		prepareRequest: async () => {
			throw new Error("unused");
		},
		fetchQuota: async () => [WIN],
	};
	const env = await makeHttpEnv({
		adapters: { forProvider: () => adapter },
		extras: ({ repo, adapters, now }) => {
			const store = createQuotaStore();
			return {
				quotaStore: store,
				quotaFetcher: createQuotaFetcher({
					repo,
					adapters,
					dispatcher: () => undefined,
					store,
					now,
					minIntervalMs: 0,
				}),
			};
		},
	});
	t.after(() => env.cleanup());
	seed(env);

	const { status, body } = await getJson<{
		accounts: {
			providerId: string;
			connectionId: string;
			label: string;
			windows: QuotaWindow[];
			error: string | null;
		}[];
	}>(env.base, "/api/quota");
	assert.equal(status, 200);
	assert.equal(body.accounts.length, 1);
	assert.equal(body.accounts[0]?.providerId, "ag");
	assert.equal(body.accounts[0]?.connectionId, "main");
	assert.equal(body.accounts[0]?.label, "Main");
	assert.deepEqual(body.accounts[0]?.windows, [WIN]);
	assert.equal(body.accounts[0]?.error, null);

	const bare = await makeHttpEnv();
	t.after(() => bare.cleanup());
	const res = await fetch(`${bare.base}/api/quota`);
	assert.equal(res.status, 503);
	assert.equal(
		((await res.json()) as { error: { code: string } }).error.code,
		"UNAVAILABLE",
	);
});

test("notifications list disabled accounts and dismiss marks them", async (t) => {
	const env = await makeHttpEnv();
	t.after(() => env.cleanup());
	seed(env, "nvidia");

	let list = await getJson<{
		notifications: {
			id: string;
			providerId: string;
			connectionId: string;
			reason: string;
			at: number;
			dismissed: boolean;
		}[];
	}>(env.base, "/api/notifications");
	assert.equal(list.status, 200);
	assert.equal(list.body.notifications.length, 0);

	markUnhealthy(env.repo, "nvidia/main", "sign-in renewal failed (HTTP 401)", 1234);
	list = await getJson(env.base, "/api/notifications");
	assert.equal(list.body.notifications.length, 1);
	const n = list.body.notifications[0]!;
	assert.equal(n.id, "nvidia/main");
	assert.equal(n.providerId, "nvidia");
	assert.equal(n.connectionId, "main");
	assert.match(n.reason, /401/);
	assert.equal(n.at, 1234);
	assert.equal(n.dismissed, false);

	const bad = await postJson(env.base, "/api/notifications/dismiss", {});
	assert.equal(bad.status, 400);
	const missing = await postJson(env.base, "/api/notifications/dismiss", {
		id: "nvidia/ghost",
	});
	assert.equal(missing.status, 404);

	const ok = await postJson(env.base, "/api/notifications/dismiss", {
		id: "nvidia/main",
	});
	assert.equal(ok.status, 200);
	assert.deepEqual(await ok.json(), { ok: true });

	list = await getJson(env.base, "/api/notifications");
	assert.equal(list.body.notifications[0]?.dismissed, true);
	// Dismissing does not re-enable the account.
	const prov = await getJson<{
		id: string;
		connections: { id: string; disabled: { reason: string; at: number } | null }[];
	}[]>(env.base, "/api/providers");
	const nvidia = prov.body.find((p) => p.id === "nvidia");
	assert.equal(nvidia?.connections[0]?.disabled?.reason, "sign-in renewal failed (HTTP 401)");
});

test("GET /api/providers exposes connection.disabled for unhealthy accounts", async (t) => {
	const env = await makeHttpEnv();
	t.after(() => env.cleanup());
	seed(env, "nvidia");
	markUnhealthy(env.repo, "nvidia/main", "model listing failed (HTTP 403)", 77);

	const res = await fetch(`${env.base}/api/providers`);
	assert.equal(res.status, 200);
	const providers = (await res.json()) as {
		id: string;
		connections: { id: string; disabled: { reason: string; at: number } | null }[];
	}[];
	const nvidia = providers.find((p) => p.id === "nvidia");
	assert.ok(nvidia !== undefined);
	const conn = nvidia.connections.find((c) => c.id === "main");
	assert.deepEqual(conn?.disabled, {
		reason: "model listing failed (HTTP 403)",
		at: 77,
	});
});

test("POST .../check runs the account checker and reports health", async (t) => {
	const checker: AccountChecker = {
		check: async () => "unhealthy",
		checkDetail: async () => ({
			result: "unhealthy",
			added: null,
			total: null,
			error: null,
		}),
		checkAll: async () => {},
	};
	const env = await makeHttpEnv({
		extras: () => ({ accountChecker: checker }),
	});
	t.after(() => env.cleanup());
	seed(env, "antigravity");
	markUnhealthy(env.repo, "antigravity/main", "sign-in renewal failed", 55);

	const res = await postJson(
		env.base,
		"/api/providers/antigravity/connections/main/check",
		{},
	);
	assert.equal(res.status, 200);
	assert.deepEqual(await res.json(), {
		result: "unhealthy",
		disabled: { reason: "sign-in renewal failed", at: 55 },
	});

	const missing = await postJson(
		env.base,
		"/api/providers/nvidia/connections/main/check",
		{},
	);
	assert.equal(missing.status, 404);
});

test("models refresh routes OAuth providers through the account checker", async (t) => {
	const adapter: ProviderAdapter = {
		prepareRequest: async () => {
			throw new Error("unused");
		},
		listModels: async () => ["should-not-be-used"],
	};
	let detailResult: "healthy" | "unhealthy" | "unknown" = "healthy";
	const checker: AccountChecker = {
		check: async () => detailResult,
		checkDetail: async () => ({
			result: detailResult,
			added: 3,
			total: 5,
			error:
				detailResult === "unhealthy"
					? { status: 502, code: "UPSTREAM_ERROR", message: "listing failed" }
					: null,
		}),
		checkAll: async () => {},
	};
	const env = await makeHttpEnv({
		adapters: { forProvider: () => adapter },
		extras: () => ({ accountChecker: checker }),
	});
	t.after(() => env.cleanup());
	seed(env, "antigravity");

	const ok = await postJson(
		env.base,
		"/api/providers/antigravity/connections/main/models/refresh",
		{},
	);
	assert.equal(ok.status, 200);
	assert.deepEqual(await ok.json(), { added: 3, total: 5 });

	detailResult = "unhealthy";
	const bad = await postJson(
		env.base,
		"/api/providers/antigravity/connections/main/models/refresh",
		{},
	);
	assert.equal(bad.status, 502);
	assert.equal(
		((await bad.json()) as { error: { code: string } }).error.code,
		"UPSTREAM_ERROR",
	);

	detailResult = "unknown";
	const unk = await postJson(
		env.base,
		"/api/providers/antigravity/connections/main/models/refresh",
		{},
	);
	assert.equal(unk.status, 502);
});

test("GET /api/quota/pools sums accounts into pools with history and projection", async (t) => {
	let fraction = 0.8;
	const adapter: ProviderAdapter = {
		prepareRequest: async () => {
			throw new Error("unused");
		},
		fetchQuota: async () => [{ scope: "*", label: "7-day", fractionLeft: fraction, resetAt: 50 * 3_600_000, kind: "limit" }],
	};
	let now = 10 * 3_600_000;
	const env = await makeHttpEnv({
		now: () => now,
		adapters: { forProvider: () => adapter },
		extras: ({ repo, adapters }) => {
			const store = createQuotaStore();
			return {
				quotaStore: store,
				quotaFetcher: createQuotaFetcher({ repo, adapters, dispatcher: () => undefined, store, now: () => now, minIntervalMs: 0 }),
			};
		},
	});
	t.after(() => env.cleanup());
	seed(env, "opencode-go");
	env.repo.addQuotaSamples("opencode-go/main", 8 * 3_600_000, [{ poolId: "opencode-go:7-day", fraction: 1 }]);

	const { status, body } = await getJson<{
		pools: Array<{ id: string; label: string; remaining: number; capacity: number; burnPerHour: number | null; recorded: [number, number][]; nextReset: { at: number; add: number } | null; accounts: { label: string }[] }>;
	}>(env.base, `/api/quota/pools?from=0&to=${100 * 3_600_000}&burn=3&future=same`);
	assert.equal(status, 200);
	assert.equal(body.pools.length, 1);
	const p = body.pools[0]!;
	assert.equal(p.id, "opencode-go:7-day");
	assert.equal(p.label, "OpenCode Go · 7-day");
	assert.equal(p.capacity, 100);
	assert.equal(p.remaining, 80);
	// 100% at 8h -> 80% at 10h inside a 3h window: 20 points over 2h.
	assert.equal(p.burnPerHour, 10);
	assert.equal(p.nextReset?.at, 50 * 3_600_000);
	assert.equal(p.accounts[0]?.label, "Main");
	assert.equal((await fetch(`${env.base}/api/quota/pools?burn=7`)).status, 400);
	fraction = 0.5;
});

test("GET /api/quota/pools rejects ranges outside 30 days back and 60 days ahead", async (t) => {
	const env = await makeHttpEnv({
		now: () => 1_000_000_000_000,
		extras: ({ repo, adapters, now }) => {
			const store = createQuotaStore();
			return { quotaStore: store, quotaFetcher: createQuotaFetcher({ repo, adapters, dispatcher: () => undefined, store, now, minIntervalMs: 0 }) };
		},
	});
	t.after(() => env.cleanup());
	const D = 86_400_000;
	const now = 1_000_000_000_000;
	assert.equal((await fetch(`${env.base}/api/quota/pools?from=${now - 31 * D}&to=${now}`)).status, 400);
	assert.equal((await fetch(`${env.base}/api/quota/pools?from=${now}&to=${now + 61 * D}`)).status, 400);
	assert.equal((await fetch(`${env.base}/api/quota/pools?from=${now - D}&to=${now + D}`)).status, 200);
});
