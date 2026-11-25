import { test } from "node:test";
import assert from "node:assert/strict";
import { createQuotaFetcher } from "../../src/quota/fetch.ts";
import { createQuotaStore } from "../../src/quota/store.ts";
import type { QuotaWindow } from "../../src/quota/types.ts";
import type { ProviderAdapter } from "../../src/providers/adapter.ts";
import {
	addConnection,
	addCredential,
	addProvider,
	makeRepoEnv,
	type RepoEnv,
} from "../pipeline/helpers.ts";

const WIN: QuotaWindow = {
	scope: "*",
	label: "5-hour",
	fractionLeft: 0.5,
	resetAt: null,
};

function makeFetcher(
	env: RepoEnv,
	adapter: ProviderAdapter,
	over: { now?: () => number; minIntervalMs?: number } = {},
) {
	const store = createQuotaStore();
	let now = over.now?.() ?? 1_000_000;
	const fetcher = createQuotaFetcher({
		repo: env.repo,
		adapters: { forProvider: () => adapter },
		dispatcher: () => undefined,
		store,
		now: () => now,
		minIntervalMs: over.minIntervalMs ?? 60_000,
	});
	return {
		store,
		fetcher,
		advance: (ms: number) => {
			now += ms;
		},
		setNow: (v: number) => {
			now = v;
		},
	};
}

function seedQuotaConnection(env: RepoEnv) {
	addProvider(env.repo, { id: "prov", baseUrl: "http://127.0.0.1:9" });
	const conn = addConnection(env.repo, { id: "main", providerId: "prov" });
	addCredential(env.repo, conn, "k1", "sec-quota");
	return conn;
}

function okAdapter(calls: unknown[]): ProviderAdapter {
	return {
		prepareRequest: async () => {
			throw new Error("unused");
		},
		fetchQuota: async (a) => {
			calls.push(a);
			return [WIN];
		},
	};
}

test("fetcher returns null without fetchQuota or enabled credential", async () => {
	const env = makeRepoEnv();
	try {
		seedQuotaConnection(env);
		const { fetcher } = makeFetcher(env, {
			prepareRequest: async () => {
				throw new Error("unused");
			},
		});
		assert.equal(await fetcher.refresh("prov", "main"), null);

		const conn2 = addConnection(env.repo, { id: "nocreds", providerId: "prov" });
		void conn2;
		const { fetcher: f2 } = makeFetcher(env, okAdapter([]));
		assert.equal(await f2.refresh("prov", "nocreds"), null);
		assert.equal(await f2.refresh("prov", "ghost"), null);
		assert.equal(await f2.refresh("nope", "main"), null);
	} finally {
		env.cleanup();
	}
});

test("fetcher dedupes in-flight fetches per connection", async () => {
	const env = makeRepoEnv();
	try {
		seedQuotaConnection(env);
		let calls = 0;
		let release!: (w: QuotaWindow[]) => void;
		const gate = new Promise<QuotaWindow[]>((r) => {
			release = r;
		});
		const { fetcher } = makeFetcher(env, {
			prepareRequest: async () => {
				throw new Error("unused");
			},
			fetchQuota: async () => {
				calls++;
				return gate;
			},
		});
		const p1 = fetcher.refresh("prov", "main");
		const p2 = fetcher.refresh("prov", "main", { force: true });
		release([WIN]);
		const [s1, s2] = await Promise.all([p1, p2]);
		assert.equal(calls, 1);
		assert.deepEqual(s1, s2);
		assert.equal(s1?.windows.length, 1);
	} finally {
		env.cleanup();
	}
});

test("fetcher respects minIntervalMs unless forced", async () => {
	const env = makeRepoEnv();
	try {
		seedQuotaConnection(env);
		const calls: unknown[] = [];
		const fx = makeFetcher(env, okAdapter(calls));
		const s1 = await fx.fetcher.refresh("prov", "main");
		assert.ok(s1 !== null);
		fx.advance(30_000);
		const s2 = await fx.fetcher.refresh("prov", "main");
		assert.equal(calls.length, 1);
		assert.equal(s2, s1);
		const s3 = await fx.fetcher.refresh("prov", "main", { force: true });
		assert.equal(calls.length, 2);
		assert.notEqual(s3, s1);
		// Past the interval a plain refresh fetches again.
		fx.advance(60_001);
		await fx.fetcher.refresh("prov", "main");
		assert.equal(calls.length, 3);
	} finally {
		env.cleanup();
	}
});

test("fetcher failure keeps previous windows and records a sanitized error", async () => {
	const env = makeRepoEnv();
	try {
		seedQuotaConnection(env);
		let fail = false;
		const { fetcher, store } = makeFetcher(env, {
			prepareRequest: async () => {
				throw new Error("unused");
			},
			fetchQuota: async (a) => {
				if (fail) {
					throw new Error(`quota endpoint said no for ${a.secret()}`);
				}
				return [WIN];
			},
		});
		const ok = await fetcher.refresh("prov", "main");
		assert.equal(ok?.error, null);
		fail = true;
		const bad = await fetcher.refresh("prov", "main", { force: true });
		assert.ok(bad !== null);
		assert.deepEqual(bad.windows, [WIN]);
		assert.ok(bad.error !== null && bad.error.length > 0);
		assert.ok(!bad.error.includes("sec-quota"), "secret must be redacted");
		assert.equal(store.get("prov/main")?.error, bad.error);
	} finally {
		env.cleanup();
	}
});

test("refreshAll covers every eligible connection in parallel", async () => {
	const env = makeRepoEnv();
	try {
		addProvider(env.repo, { id: "prov", baseUrl: "http://127.0.0.1:9" });
		const c1 = addConnection(env.repo, { id: "one", providerId: "prov" });
		const c2 = addConnection(env.repo, { id: "two", providerId: "prov" });
		addCredential(env.repo, c1, "k1", "s1");
		addCredential(env.repo, c2, "k2", "s2");
		const calls: string[] = [];
		const { fetcher } = makeFetcher(env, {
			prepareRequest: async () => {
				throw new Error("unused");
			},
			fetchQuota: async (a) => {
				calls.push(a.credential.id);
				return [WIN];
			},
		});
		const snaps = await fetcher.refreshAll();
		assert.equal(snaps.length, 2);
		assert.deepEqual(calls.sort(), ["k1", "k2"]);
		assert.deepEqual(
			snaps.map((s) => s.connectionKey).sort(),
			["prov/one", "prov/two"],
		);
	} finally {
		env.cleanup();
	}
});

test("a successful fetch records one sample per pool; a failed one records nothing", async () => {
	const env = makeRepoEnv();
	try {
		seedQuotaConnection(env);
		const ok = makeFetcher(env, okAdapter([]));
		await ok.fetcher.refresh("prov", "main", { force: true });
		assert.deepEqual(env.repo.quotaSamples("prov:5-hour", 0), [
			{ connectionKey: "prov/main", at: 1_000_000, fraction: 0.5 },
		]);
		const failing = makeFetcher(env, {
			prepareRequest: async () => {
				throw new Error("unused");
			},
			fetchQuota: async () => {
				throw new Error("boom");
			},
		});
		failing.setNow(2_000_000);
		await failing.fetcher.refresh("prov", "main", { force: true });
		assert.equal(env.repo.quotaSamples("prov:5-hour", 0).length, 1);
	} finally {
		env.cleanup();
	}
});
