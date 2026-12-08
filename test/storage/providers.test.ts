import assert from "node:assert/strict";
import { test } from "node:test";
import { modelId } from "../../src/domain/ids.ts";
import { openDb } from "../../src/storage/db.ts";
import * as providerStorage from "../../src/storage/providers.ts";

function setup() {
	const db = openDb(":memory:");
	providerStorage.upsertProvider(db, { id: "nvidia" }, 1);
	return db;
}

test("provider model sync stores one sorted, de-duplicated catalog enabled by default", () => {
	const db = setup();
	assert.equal(typeof providerStorage.syncProviderModels, "function");

	providerStorage.syncProviderModels(db, "nvidia", [modelId("model/b"), modelId("model/a"), modelId("model/a")], 2);

	assert.deepEqual(providerStorage.listProviderModels(db, "nvidia"), [
		{ model: modelId("model/a"), enabled: true },
		{ model: modelId("model/b"), enabled: true },
	]);
	db.close();
});

test("provider model toggles survive resyncs and unknown models remain enabled", () => {
	const db = setup();
	providerStorage.syncProviderModels(db, "nvidia", [modelId("model/a"), modelId("model/b")], 2);
	assert.equal(typeof providerStorage.setProviderModelEnabled, "function");

	assert.equal(providerStorage.setProviderModelEnabled(db, "nvidia", modelId("model/a"), false, 3), true);
	assert.equal(providerStorage.setProviderModelEnabled(db, "nvidia", modelId("missing"), false, 3), false);
	providerStorage.syncProviderModels(db, "nvidia", [modelId("model/c")], 4);

	assert.deepEqual(providerStorage.listProviderModels(db, "nvidia"), [
		{ model: modelId("model/a"), enabled: false },
		{ model: modelId("model/c"), enabled: true },
	]);
	assert.equal(providerStorage.providerModelEnabled(db, "nvidia", modelId("model/a")), false);
	providerStorage.syncProviderModels(db, "nvidia", [modelId("model/a"), modelId("model/c")], 5);
	assert.equal(providerStorage.providerModelEnabled(db, "nvidia", modelId("model/a")), false);
	assert.equal(providerStorage.providerModelEnabled(db, "nvidia", modelId("never-synced")), true);
	db.close();
});

test("bulk model toggles update only known models in one call", () => {
	const db = setup();
	providerStorage.syncProviderModels(db, "nvidia", [modelId("model/a"), modelId("model/b"), modelId("model/c")], 2);

	assert.equal(providerStorage.setProviderModelsEnabled(db, "nvidia", [modelId("model/a"), modelId("model/c"), modelId("missing")], false, 3), 2);
	assert.deepEqual(providerStorage.listProviderModels(db, "nvidia"), [
		{ model: modelId("model/a"), enabled: false },
		{ model: modelId("model/b"), enabled: true },
		{ model: modelId("model/c"), enabled: false },
	]);
	assert.equal(providerStorage.setProviderModelsEnabled(db, "nvidia", [modelId("missing")], true, 4), 0);
	db.close();
});
