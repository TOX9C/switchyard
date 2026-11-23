import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadSecretBox } from "../../src/storage/secrets.ts";

function tempDir(prefix: string): string {
	return mkdtempSync(join(tmpdir(), prefix));
}

test("secrets round trip and tamper fails", () => {
	const dir = tempDir("od-secrets-");
	try {
		const box = loadSecretBox(dir);
		const sealed = box.seal("k");
		assert.equal(box.open(sealed), "k");

		const parts = sealed.split(":");
		assert.equal(parts.length, 4);
		assert.equal(parts[0], "v1");
		const ct = Buffer.from(parts[3] as string, "base64");
		ct[0] = (ct[0] as number) ^ 0xff;
		parts[3] = ct.toString("base64");
		assert.throws(() => box.open(parts.join(":")));
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("key file is created mode 0600 and reused", () => {
	const dir = tempDir("od-secrets-");
	try {
		const box = loadSecretBox(dir);
		const mode = statSync(join(dir, "secret.key")).mode & 0o777;
		assert.equal(mode, 0o600);

		const sealed = box.seal("persisted");
		const box2 = loadSecretBox(dir);
		assert.equal(box2.open(sealed), "persisted");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("key file of wrong length is rejected", () => {
	const dir = tempDir("od-secrets-");
	try {
		writeFileSync(join(dir, "secret.key"), Buffer.alloc(16), { mode: 0o600 });
		assert.throws(() => loadSecretBox(dir), /exactly 32 bytes/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
