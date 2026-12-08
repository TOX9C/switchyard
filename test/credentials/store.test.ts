import assert from "node:assert/strict";
import { test } from "node:test";
import { createAccount, type Account } from "../../src/domain/account.ts";
import { credentialFor, InvalidGrantError } from "../../src/credentials/store.ts";
import { openDb } from "../../src/storage/db.ts";
import { getAccount, upsertAccount } from "../../src/storage/accounts.ts";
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

test("concurrent credential() calls share one refresh (single-flight)", async () => {
	const { db, secrets } = setup();
	const account = storeAccount(db, secrets, "claude-code", {
		kind: "oauth",
		accessToken: "old",
		refreshToken: "ref",
		expiresAt: NOW + 1000,
		meta: {},
	});
	let calls = 0;
	const fetchImpl: OAuthFetch = async () => {
		calls++;
		await new Promise((r) => setTimeout(r, 10));
		return jsonResponse(200, { access_token: "new", expires_in: 3600 });
	};
	const get = credentialFor({ db, secrets, fetch: fetchImpl, now: () => NOW }, account);
	const [a, b, c] = await Promise.all([get(), get(), get()]);
	assert.equal(calls, 1);
	assert.equal(a, b);
	assert.equal(b, c);
});

test("invalid_grant refresh rejection throws InvalidGrantError", async () => {
	const { db, secrets } = setup();
	const account = storeAccount(db, secrets, "claude-code", {
		kind: "oauth",
		accessToken: "old",
		refreshToken: "dead",
		expiresAt: NOW + 1000,
		meta: {},
	});
	const fetchImpl: OAuthFetch = async () => jsonResponse(400, { error: "invalid_grant" });
	const get = credentialFor({ db, secrets, fetch: fetchImpl, now: () => NOW }, account);
	await assert.rejects(get(), InvalidGrantError);
});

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
