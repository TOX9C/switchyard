import assert from "node:assert/strict";
import { test } from "node:test";
import { createAccount } from "../../src/domain/account.ts";
import { EXTERNAL_REFRESH_OWNER, CODEX_REFRESH_OWNER_KEY, markLegacyCodexCredentialsExternal, SWITCHYARD_REFRESH_OWNER } from "../../src/credentials/ownership.ts";
import { getAccount, upsertAccount } from "../../src/storage/accounts.ts";
import { openDb } from "../../src/storage/db.ts";
import { upsertProvider } from "../../src/storage/providers.ts";
import { loadSecretBox } from "../../src/storage/secrets.ts";

test("legacy Codex OAuth credentials are marked external exactly once", () => {
	const db = openDb(":memory:");
	const secrets = loadSecretBox({ SWITCHYARD_SECRET_KEY: Buffer.alloc(32, 12).toString("base64") });
	upsertProvider(db, { id: "codex" }, 1);
	const legacy = createAccount({
		id: "codex-legacy",
		provider: "codex",
		label: "legacy",
		secret: secrets.seal(JSON.stringify({ kind: "oauth", accessToken: "old", refreshToken: "old-ref", expiresAt: 1, meta: { email: "legacy@example.com" } })),
	});
	const owned = createAccount({
		id: "codex-owned",
		provider: "codex",
		label: "owned",
		secret: secrets.seal(JSON.stringify({ kind: "oauth", accessToken: "new", refreshToken: "new-ref", expiresAt: 2, meta: { [CODEX_REFRESH_OWNER_KEY]: SWITCHYARD_REFRESH_OWNER } })),
	});
	upsertAccount(db, legacy, 1);
	upsertAccount(db, owned, 1);

	assert.equal(markLegacyCodexCredentialsExternal(db, secrets, 10), 1);
	assert.equal(markLegacyCodexCredentialsExternal(db, secrets, 11), 0);

	const migrated = getAccount(db, legacy.id);
	assert.ok(migrated);
	const migratedCredential = JSON.parse(secrets.open(migrated.secret));
	assert.equal(migratedCredential.refreshToken, "old-ref");
	assert.equal(migratedCredential.meta[CODEX_REFRESH_OWNER_KEY], EXTERNAL_REFRESH_OWNER);

	const stillOwned = getAccount(db, owned.id);
	assert.ok(stillOwned);
	const ownedCredential = JSON.parse(secrets.open(stillOwned.secret));
	assert.equal(ownedCredential.meta[CODEX_REFRESH_OWNER_KEY], SWITCHYARD_REFRESH_OWNER);
	db.close();
});
