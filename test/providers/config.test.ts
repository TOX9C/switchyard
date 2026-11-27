import assert from "node:assert/strict";
import { test } from "node:test";
import { openDb } from "../../src/storage/db.ts";
import { upsertProvider } from "../../src/storage/providers.ts";
import { getProviderConfig, listProviderConfigs } from "../../src/providers/config.ts";

test("provider config reader returns base_url and default_protocol", () => {
	const db = openDb(":memory:");
	upsertProvider(db, { id: "amd", label: "AMD" }, 1000);
	upsertProvider(db, { id: "nvidia", label: "NVIDIA" }, 1000);
	db.prepare("UPDATE providers SET base_url = ?, default_protocol = ? WHERE id = ?").run(
		"https://amd.example.com/v1",
		"anthropic",
		"amd",
	);

	const amd = getProviderConfig(db, "amd");
	assert.ok(amd);
	assert.equal(amd.baseUrl, "https://amd.example.com/v1");
	assert.equal(amd.defaultProtocol, "anthropic");

	const nvidia = getProviderConfig(db, "nvidia");
	assert.ok(nvidia);
	assert.equal(nvidia.baseUrl, null);
	assert.equal(nvidia.defaultProtocol, null);

	assert.equal(getProviderConfig(db, "missing"), null);
	assert.deepEqual(
		listProviderConfigs(db).map((p) => p.id),
		["amd", "nvidia"],
	);
});

test("provider config reader rejects unknown protocols", () => {
	const db = openDb(":memory:");
	upsertProvider(db, { id: "bad", label: "Bad" }, 1000);
	db.prepare("UPDATE providers SET default_protocol = ? WHERE id = ?").run("xml-rpc", "bad");
	assert.throws(() => getProviderConfig(db, "bad"), /default_protocol/);
});
