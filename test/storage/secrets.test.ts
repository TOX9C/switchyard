import assert from "node:assert/strict";
import { test } from "node:test";
import { loadSecretBox } from "../../src/storage/secrets.ts";

const KEY = Buffer.alloc(32, 7).toString("base64");

test("seal and open round-trip", () => {
	const box = loadSecretBox({ SWITCHYARD_SECRET_KEY: KEY });
	const sealed = box.seal("oauth-token-value");
	assert.notEqual(sealed, "oauth-token-value");
	assert.ok(!sealed.includes("oauth-token-value"));
	assert.equal(box.open(sealed), "oauth-token-value");
});

test("open rejects a different key", () => {
	const box = loadSecretBox({ SWITCHYARD_SECRET_KEY: KEY });
	const other = loadSecretBox({ SWITCHYARD_SECRET_KEY: Buffer.alloc(32, 8).toString("base64") });
	const sealed = box.seal("secret");
	assert.throws(() => other.open(sealed));
});

test("loadSecretBox accepts hex keys and fails without a key", () => {
	const hex = Buffer.alloc(32, 9).toString("hex");
	const box = loadSecretBox({ SWITCHYARD_SECRET_KEY: hex });
	const sealed = box.seal("secret");
	assert.equal(box.open(sealed), "secret");
	assert.throws(() => loadSecretBox({}), /SWITCHYARD_SECRET_KEY/);
	assert.throws(() => loadSecretBox({ SWITCHYARD_SECRET_KEY: "short" }), /32 bytes/);
});

test("startup accepts a fresh database and checks the matching key on restore", async () => {
	const { openDb } = await import("../../src/storage/db.ts");
	const { verifyStoredKey } = await import("../../src/storage/secrets.ts");
	using db = openDb(":memory:");
	const box = loadSecretBox({ SWITCHYARD_SECRET_KEY: KEY });
	verifyStoredKey(db, box);
	db.exec("INSERT INTO providers (id, created_at, updated_at) VALUES ('p', 0, 0)");
	db.prepare("INSERT INTO accounts (id, provider_id, label, secret_sealed, created_at, updated_at) VALUES ('a', 'p', 'a', ?, 0, 0)").run(box.seal("fake"));
	verifyStoredKey(db, box);
	assert.throws(() => verifyStoredKey(db, loadSecretBox({ SWITCHYARD_SECRET_KEY: "a".repeat(64) })), /matching/);
});
