import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { createAccount, type Account } from "../../src/domain/account.ts";
import { CredentialTimeoutError, credentialFor, ExternalCredentialOwnershipError, InvalidGrantError } from "../../src/credentials/store.ts";
import { CODEX_REFRESH_OWNER_KEY, SWITCHYARD_REFRESH_OWNER } from "../../src/credentials/ownership.ts";
import { openDb } from "../../src/storage/db.ts";
import { deleteAccount, getAccount, upsertAccount } from "../../src/storage/accounts.ts";
import { upsertProvider } from "../../src/storage/providers.ts";
import { loadSecretBox, type SecretBox } from "../../src/storage/secrets.ts";
import type { OAuthFetch } from "../../src/oauth/http.ts";

const NOW = 1_800_000_000_000;

function setup(provider = "claude-code") {
	const db = openDb(":memory:");
	upsertProvider(db, { id: provider }, 1);
	const secrets = loadSecretBox({ SWITCHYARD_SECRET_KEY: Buffer.alloc(32, 7).toString("base64") });
	return { db, secrets };
}

function storeAccount(
	db: ReturnType<typeof openDb>,
	secrets: SecretBox,
	provider: string,
	credential: unknown,
): Account {
	const account = createAccount({
		id: `${provider}-1`,
		provider,
		label: "test",
		secret: secrets.seal(JSON.stringify(credential)),
	});
	return upsertAccount(db, account, NOW);
}

function jsonResponse(status: number, body: unknown): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: { "content-type": "application/json" },
	});
}

test("api-key credentials pass through without a fetch", async () => {
	const { db, secrets } = setup();
	const account = storeAccount(db, secrets, "claude-code", { kind: "api-key", key: "sk-test" });
	let calls = 0;
	const fetchImpl: OAuthFetch = async () => {
		calls++;
		return jsonResponse(500, {});
	};
	const get = credentialFor({ db, secrets, fetch: fetchImpl, now: () => NOW }, account);
	assert.deepEqual(await get(), { kind: "api-key", key: "sk-test" });
	assert.equal(calls, 0);
});

test("unexpired OAuth credentials are returned without refresh", async () => {
	const { db, secrets } = setup();
	const account = storeAccount(db, secrets, "claude-code", {
		kind: "oauth",
		accessToken: "tok",
		refreshToken: "ref",
		expiresAt: NOW + 60 * 60 * 1000,
		meta: {},
	});
	let calls = 0;
	const fetchImpl: OAuthFetch = async () => {
		calls++;
		return jsonResponse(500, {});
	};
	const get = credentialFor({ db, secrets, fetch: fetchImpl, now: () => NOW }, account);
	const cred = await get();
	assert.equal(cred.kind, "oauth");
	if (cred.kind === "oauth") assert.equal(cred.accessToken, "tok");
	assert.equal(calls, 0);
});

test("an access-only OAuth credential can be used until it actually expires", async () => {
	const { db, secrets } = setup("codex");
	try {
		const credential = { kind: "oauth", accessToken: "fixture", refreshToken: null, expiresAt: NOW + 1000, meta: {} };
		const account = storeAccount(db, secrets, "codex", credential);
		const load = credentialFor({ db, secrets, now: () => NOW }, account);
		assert.deepEqual(await load(), credential);
		const expired = credentialFor({ db, secrets, now: () => NOW + 1000 }, account);
		await assert.rejects(expired(), /no refresh token/);
	} finally {
		db.close();
	}
});

test("an externally owned Codex credential never refreshes in Switchyard", async () => {
	const { db, secrets } = setup("codex");
	try {
		const account = storeAccount(db, secrets, "codex", {
			kind: "oauth",
			accessToken: "current",
			refreshToken: "external-ref",
			expiresAt: NOW + 60 * 1000,
			meta: { [CODEX_REFRESH_OWNER_KEY]: "external" },
		});
		let calls = 0;
		const load = credentialFor({
			db,
			secrets,
			now: () => NOW,
			fetch: async () => {
				calls++;
				return jsonResponse(200, { access_token: "should-not-run", refresh_token: "should-not-run", expires_in: 3600 });
			},
		}, account);
		await assert.rejects(load(), (error: unknown) =>
			error instanceof ExternalCredentialOwnershipError && error.code === "external_credential_owner" && /sign in through Switchyard/.test(error.message));
		assert.equal(calls, 0);
	} finally {
		db.close();
	}
});

test("a Switchyard-owned Codex credential keeps normal refresh rotation", async () => {
	const { db, secrets } = setup("codex");
	try {
		const account = storeAccount(db, secrets, "codex", {
			kind: "oauth",
			accessToken: "old",
			refreshToken: "owned-ref",
			expiresAt: NOW + 60 * 1000,
			meta: { [CODEX_REFRESH_OWNER_KEY]: SWITCHYARD_REFRESH_OWNER },
		});
		const load = credentialFor({
			db,
			secrets,
			now: () => NOW,
			fetch: async () => jsonResponse(200, { access_token: "new", refresh_token: "next-ref", expires_in: 3600 }),
		}, account);
		const credential = await load();
		assert.equal(credential.kind, "oauth");
		if (credential.kind !== "oauth") return;
		assert.equal(credential.accessToken, "new");
		assert.equal(credential.refreshToken, "next-ref");
		assert.equal(credential.meta[CODEX_REFRESH_OWNER_KEY], SWITCHYARD_REFRESH_OWNER);
	} finally {
		db.close();
	}
});

test("OAuth credentials expiring within 5 minutes are refreshed and resealed", async () => {
	const { db, secrets } = setup();
	const account = storeAccount(db, secrets, "claude-code", {
		kind: "oauth",
		accessToken: "old",
		refreshToken: "ref-1",
		expiresAt: NOW + 60 * 1000,
		meta: { email: "a@b.c" },
	});
	const bodies: string[] = [];
	const fetchImpl: OAuthFetch = async (url, init) => {
		bodies.push(`${url} ${init.body ?? ""}`);
		return jsonResponse(200, { access_token: "new", refresh_token: "ref-2", expires_in: 3600 });
	};
	const get = credentialFor({ db, secrets, fetch: fetchImpl, now: () => NOW }, account);
	const cred = await get();
	assert.equal(cred.kind, "oauth");
	if (cred.kind === "oauth") {
		assert.equal(cred.accessToken, "new");
		assert.equal(cred.refreshToken, "ref-2");
		assert.equal(cred.expiresAt, NOW + 3_600_000);
		assert.equal(cred.meta.email, "a@b.c");
	}
	assert.equal(bodies.length, 1);
	assert.ok(bodies[0].includes("https://platform.claude.com/v1/oauth/token"));
	// Resealed into storage: the stored plaintext now holds the new token.
	const stored = getAccount(db, account.id);
	assert.ok(stored !== null);
	const reopened = JSON.parse(secrets.open(stored.secret)) as { accessToken?: string };
	assert.equal(reopened.accessToken, "new");
});

test("refresh cannot undo a disable while the vendor request is pending", async () => {
	const { db, secrets } = setup();
	try {
		const account = storeAccount(db, secrets, "claude-code", { kind: "oauth", accessToken: "old", refreshToken: "ref", expiresAt: NOW + 1000, meta: {} });
		const reply = Promise.withResolvers<Response>();
		const pending = credentialFor({ db, secrets, now: () => NOW, fetch: () => reply.promise }, account)();
		upsertAccount(db, { ...account, enabled: false });
		reply.resolve(jsonResponse(200, { access_token: "new", expires_in: 3600 }));
		await assert.rejects(pending, /changed during credential refresh/);
		assert.equal(getAccount(db, account.id)?.enabled, false);
		assert.equal(getAccount(db, account.id)?.secret, account.secret);
	} finally {
		db.close();
	}
});

test("a caller can cancel its wait without cancelling another closure's refresh", async (t) => {
	const { db, secrets } = setup();
	t.after(() => db.close());
	const account = storeAccount(db, secrets, "claude-code", { kind: "oauth", accessToken: "old", refreshToken: "ref", expiresAt: NOW, meta: {} });
	const reply = Promise.withResolvers<Response>();
	let calls = 0;
	let upstreamSignal: AbortSignal | null | undefined;
	const fetch: OAuthFetch = (_url, init) => {
		calls++;
		upstreamSignal = init.signal;
		return reply.promise;
	};
	const deps = { db, secrets, fetch, now: () => NOW };
	const abort = new AbortController();
	const first = credentialFor(deps, account, abort.signal)();
	const second = credentialFor(deps, account)();
	const rejected = assert.rejects(first, { name: "AbortError" });
	abort.abort();
	try {
		await Promise.race([rejected, setImmediate().then(() => assert.fail("caller did not stop waiting"))]);
		assert.equal(upstreamSignal?.aborted, false);
	} finally {
		reply.resolve(jsonResponse(200, { access_token: "new", expires_in: 3600 }));
		await Promise.allSettled([first, second, rejected]);
	}
	assert.equal(calls, 1);
	assert.deepEqual(await second, { kind: "oauth", accessToken: "new", refreshToken: "ref", expiresAt: NOW + 3600_000, meta: {} });
});

test("a hung shared refresh expires and cannot publish a late result", async (t) => {
	const { db, secrets } = setup();
	t.after(() => db.close());
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const account = storeAccount(db, secrets, "claude-code", { kind: "oauth", accessToken: "old", refreshToken: "ref", expiresAt: NOW, meta: {} });
	const reply = Promise.withResolvers<Response>();
	let upstreamSignal: AbortSignal | null | undefined;
	const deps = { db, secrets, now: () => NOW };
	const pending = credentialFor({ ...deps, fetch: (_url, init) => {
		upstreamSignal = init.signal;
		return reply.promise;
	} }, account)();
	const rejected = assert.rejects(pending, CredentialTimeoutError);
	t.mock.timers.tick(30_000);
	try {
		await Promise.race([rejected, setImmediate().then(() => assert.fail("shared refresh did not time out"))]);
		assert.equal(upstreamSignal?.aborted, true);
	} finally {
		reply.resolve(jsonResponse(200, { access_token: "late", expires_in: 3600 }));
		await Promise.allSettled([pending, rejected]);
		await setImmediate();
	}
	assert.equal(getAccount(db, account.id)?.secret, account.secret);
	const next = await credentialFor({ ...deps, fetch: async () => jsonResponse(200, { access_token: "new", expires_in: 3600 }) }, account)();
	assert.equal(next.kind === "oauth" && next.accessToken, "new");
});

test("a replacement version can refresh while the old refresh later reports invalid_grant", async (t) => {
	const { db, secrets } = setup("codex");
	t.after(() => db.close());
	const original = { kind: "oauth", accessToken: "old", refreshToken: "old-ref", expiresAt: NOW, meta: {} };
	const account = storeAccount(db, secrets, "codex", original);
	const reply = Promise.withResolvers<Response>();
	const started = Promise.withResolvers<void>();
	const fetch: OAuthFetch = async (_url, init) => {
		if (new URLSearchParams(String(init.body)).get("refresh_token") === "old-ref") {
			started.resolve();
			return reply.promise;
		}
		return jsonResponse(200, { access_token: "replacement-refreshed", refresh_token: "replacement-refreshed-ref", expires_in: 3600 });
	};
	const get = credentialFor({ db, secrets, fetch, now: () => NOW }, account);
	const pending = get();
	await started.promise;
	storeAccount(db, secrets, "codex", { ...original, accessToken: "replacement", refreshToken: "replacement-ref" });
	const replacement = await get();
	assert.equal(replacement.kind === "oauth" && replacement.accessToken, "replacement-refreshed");
	reply.resolve(jsonResponse(400, { error: "invalid_grant" }));
	const stale = await pending;
	assert.equal(stale.kind === "oauth" && stale.accessToken, "replacement-refreshed");
	assert.equal(stale.kind === "oauth" && stale.refreshToken, "replacement-refreshed-ref");
});

test("separate credential closures share one refresh", async (t) => {
	const { db, secrets } = setup();
	t.after(() => db.close());
	const account = storeAccount(db, secrets, "claude-code", {
		kind: "oauth",
		accessToken: "old",
		refreshToken: "ref",
		expiresAt: NOW + 1000,
		meta: {},
	});
	const reply = Promise.withResolvers<Response>();
	let calls = 0;
	const fetch: OAuthFetch = () => {
		calls++;
		return reply.promise;
	};
	const deps = { db, secrets, fetch, now: () => NOW };
	const pending = Promise.allSettled([credentialFor(deps, account)(), credentialFor({ ...deps }, account)()]);
	reply.resolve(jsonResponse(200, { access_token: "new", expires_in: 3600 }));
	const result = await pending;
	assert.equal(calls, 1);
	assert.deepEqual(result, Array(2).fill({ status: "fulfilled", value: {
		kind: "oauth", accessToken: "new", refreshToken: "ref", expiresAt: NOW + 3600_000, meta: {},
	} }));
});

for (const [provider, status] of [["claude-code", 400], ["claude-code", 403], ["kimi", 401]] as const) {
	test(`${provider} HTTP ${status} invalid_grant refresh rejection throws InvalidGrantError`, async () => {
		const { db, secrets } = setup(provider);
		const account = storeAccount(db, secrets, provider, {
			kind: "oauth",
			accessToken: "old",
			refreshToken: "dead",
			expiresAt: NOW + 1000,
			meta: {},
		});
		const fetchImpl: OAuthFetch = async () => jsonResponse(status, provider === "kimi" ? {} : { error: "invalid_grant" });
		const get = credentialFor({ db, secrets, fetch: fetchImpl, now: () => NOW }, account);
		await assert.rejects(get(), InvalidGrantError);
	});
}

test("antigravity accounts refresh against the Google token endpoint", async () => {
	const { db, secrets } = setup("agy");
	const account = storeAccount(db, secrets, "agy", {
		kind: "oauth",
		accessToken: "old",
		refreshToken: "gref",
		expiresAt: NOW + 1000,
		meta: { project_id: "proj-1" },
	});
	const seen: string[] = [];
	const fetchImpl: OAuthFetch = async (url, init) => {
		seen.push(url);
		assert.ok(String(init.body).includes("grant_type=refresh_token"));
		assert.ok(String(init.body).includes("refresh_token=gref"));
		return jsonResponse(200, { access_token: "gnew", expires_in: 3600 });
	};
	const get = credentialFor({ db, secrets, fetch: fetchImpl, now: () => NOW }, account);
	const cred = await get();
	if (cred.kind === "oauth") assert.equal(cred.accessToken, "gnew");
	assert.deepEqual(seen, ["https://oauth2.googleapis.com/token"]);
});

test("separate Antigravity credential closures share project discovery and persist the project", async (t) => {
	const { db, secrets } = setup("agy");
	t.after(() => db.close());
	const account = storeAccount(db, secrets, "agy", { kind: "oauth", accessToken: "tok", refreshToken: "ref", expiresAt: null, meta: {} });
	const reply = Promise.withResolvers<Response>();
	const paths: string[] = [];
	const fetch: OAuthFetch = (url) => {
		paths.push(new URL(url).pathname);
		return reply.promise;
	};
	const deps = { db, secrets, fetch, now: () => NOW };
	const first = credentialFor(deps, account);
	const pending = Promise.allSettled([first(), credentialFor({ ...deps }, account)()]);
	reply.resolve(jsonResponse(200, { cloudaicompanionProject: "project-fixture" }));
	const result = await pending;
	assert.deepEqual(paths, ["/v1internal:loadCodeAssist"]);
	const credential = { kind: "oauth", accessToken: "tok", refreshToken: "ref", expiresAt: null, meta: { project_id: "project-fixture" } };
	assert.deepEqual(result, Array(2).fill({ status: "fulfilled", value: credential }));
	assert.deepEqual(await first(), credential);
	assert.equal(paths.length, 1);
});

for (const change of ["are removed after load", "rotate during polling"] as const) {
	test(`Antigravity discovery stops when credentials ${change}`, async (t) => {
		const { db, secrets } = setup("agy");
		t.after(() => db.close());
		const original = { kind: "oauth", accessToken: "old", refreshToken: "ref", expiresAt: null, meta: {} };
		const account = storeAccount(db, secrets, "agy", original);
		const paths: string[] = [];
		const fetch: OAuthFetch = async (url) => {
			paths.push(new URL(url).pathname);
			if (paths.length === 1) {
				if (change === "are removed after load") deleteAccount(db, account.id);
				return jsonResponse(200, { allowedTiers: [{ id: "free-tier", isDefault: true }] });
			}
			return jsonResponse(200, paths.length === 2 ? { done: false } : { done: true, response: { projectId: "fixture" } });
		};
		const get = credentialFor({ db, secrets, fetch, now: () => NOW, sleep: async () => {
			if (change === "rotate during polling") storeAccount(db, secrets, "agy", { ...original, accessToken: "replacement" });
		} }, account);
		await assert.rejects(get(), /changed during credential refresh/);
		assert.deepEqual(paths, change === "are removed after load"
			? ["/v1internal:loadCodeAssist"]
			: ["/v1internal:loadCodeAssist", "/v1internal:onboardUser"]);
	});
}

const HOUR = 60 * 60 * 1000;

function codexAccount(expiresAt: number) {
	const { db, secrets } = setup("codex");
	const account = storeAccount(db, secrets, "codex", {
		kind: "oauth", accessToken: "old", refreshToken: "ref", expiresAt, meta: {},
	});
	return { db, secrets, account };
}

for (const [hours, expected] of [[97, 0], [95, 1]] as const) {
	test(`a Codex login with ${hours}h left is ${expected ? "renewed" : "left alone"}`, async () => {
		const { db, secrets, account } = codexAccount(NOW + hours * HOUR);
		let calls = 0;
		const fetch: OAuthFetch = async () => {
			calls++;
			return jsonResponse(200, { access_token: "new", refresh_token: "ref-2", expires_in: 864_000 });
		};
		const load = credentialFor({ db, secrets, fetch, now: () => NOW }, account);
		await load();
		const loaded = await load();
		assert.equal(calls, expected);
		assert.equal(loaded.kind === "oauth" && loaded.accessToken, expected ? "new" : "old");
	});
}

test("a failed early Codex renewal keeps the working token and waits before retrying", async () => {
	for (const status of [503, 401]) {
		const { db, secrets, account } = codexAccount(NOW + 95 * HOUR);
		let now = NOW, calls = 0;
		const deps = { db, secrets, now: () => now, fetch: (async () => { calls++; return jsonResponse(status, {}); }) as OAuthFetch };
		for (let i = 0; i < 2; i++) {
			const loaded = await credentialFor(deps, account)();
			assert.equal(loaded.kind === "oauth" && loaded.accessToken, "old");
		}
		assert.equal(calls, 1);
		now += 31 * 60_000;
		await credentialFor(deps, account)();
		assert.equal(calls, 2);
		// Once the token is about to expire there is nothing left to fall back to.
		now = NOW + 95 * HOUR - 60_000;
		await assert.rejects(credentialFor(deps, account)());
	}
});

test("a rejected Codex token is renewed at once, even while early renewal is waiting", async () => {
	const { db, secrets, account } = codexAccount(NOW + 95 * HOUR);
	let calls = 0;
	const fetch: OAuthFetch = async () => { calls++; return jsonResponse(503, {}); };
	const load = credentialFor({ db, secrets, fetch, now: () => NOW }, account);
	await load();
	await assert.rejects(load("unauthorized"));
	assert.equal(calls, 2);
});

test("requests sharing a failed early Codex renewal all keep the working token", async () => {
	const { db, secrets, account } = codexAccount(NOW + 95 * HOUR);
	const reply = Promise.withResolvers<Response>();
	let calls = 0;
	const deps = { db, secrets, now: () => NOW, fetch: (async () => { calls++; return reply.promise; }) as OAuthFetch };
	const pending = Promise.all([credentialFor(deps, account)(), credentialFor(deps, account)()]);
	reply.resolve(jsonResponse(503, {}));
	assert.deepEqual((await pending).map(c => c.kind === "oauth" && c.accessToken), ["old", "old"]);
	assert.equal(calls, 1);
});

test("a short-lived Codex token does not renew on every request", async () => {
	const { db, secrets, account } = codexAccount(NOW + 95 * HOUR);
	let calls = 0;
	const fetch: OAuthFetch = async () => {
		calls++;
		return jsonResponse(200, { access_token: "new", refresh_token: "ref-2", expires_in: 3600 });
	};
	const load = credentialFor({ db, secrets, fetch, now: () => NOW }, account);
	await load();
	await load();
	assert.equal(calls, 1);
});
