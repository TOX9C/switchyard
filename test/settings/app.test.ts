import { test } from "node:test";
import assert from "node:assert/strict";
import {
	DEFAULT_APP_SETTINGS,
	parseAppSettingsPatch,
	readAppSettings,
	writeAppSettings,
} from "../../src/settings/app.ts";
import { createAffinityStore } from "../../src/routing/affinity.ts";
import { makeRepoEnv } from "../pipeline/helpers.ts";

test("app settings default when nothing is stored", () => {
	const env = makeRepoEnv();
	try {
		assert.deepEqual(readAppSettings(env.repo), DEFAULT_APP_SETTINGS);
		assert.equal(DEFAULT_APP_SETTINGS.affinityMinutes, 5);
		assert.equal(DEFAULT_APP_SETTINGS.quotaAwareRouting, true);
		assert.equal(DEFAULT_APP_SETTINGS.autoDisableAccounts, true);
		assert.equal(DEFAULT_APP_SETTINGS.startupChecks, true);
		assert.equal(DEFAULT_APP_SETTINGS.accountOrder, "soonest-reset");
		assert.equal(DEFAULT_APP_SETTINGS.quotaSampleMinutes, 30);
	} finally {
		env.cleanup();
	}
});

test("a partial write merges and persists; stored junk falls back to defaults", () => {
	const env = makeRepoEnv();
	try {
		const next = writeAppSettings(env.repo, { affinityMinutes: 30, quotaAwareRouting: false });
		assert.equal(next.affinityMinutes, 30);
		assert.equal(readAppSettings(env.repo).quotaAwareRouting, false);
		assert.equal(readAppSettings(env.repo).startupChecks, true);
		env.repo.putSetting("app.settings", { affinityMinutes: "lots", defaultKeyStrategy: "nope" });
		const r = readAppSettings(env.repo);
		assert.equal(r.affinityMinutes, 5);
		assert.equal(r.defaultKeyStrategy, DEFAULT_APP_SETTINGS.defaultKeyStrategy);
	} finally {
		env.cleanup();
	}
});

test("patch validation rejects bad values and unknown keys", () => {
	assert.deepEqual(parseAppSettingsPatch({ affinityMinutes: 0 }), { ok: true, value: { affinityMinutes: 0 } });
	assert.equal(parseAppSettingsPatch({ affinityMinutes: 241 }).ok, false);
	assert.equal(parseAppSettingsPatch({ affinityMinutes: 1.5 }).ok, false);
	assert.equal(parseAppSettingsPatch({ defaultKeyStrategy: "fastest" }).ok, false);
	assert.equal(parseAppSettingsPatch({ autoDisableAccounts: "yes" }).ok, false);
	assert.equal(parseAppSettingsPatch({ colour: "red" }).ok, false);
	assert.equal(parseAppSettingsPatch([]).ok, false);
	assert.deepEqual(parseAppSettingsPatch({ defaultKeyStrategy: "least-used" }), {
		ok: true,
		value: { defaultKeyStrategy: "least-used" },
	});
});

test("affinity store reads its time-to-live on every bind", () => {
	let now = 0;
	let ttl = 60_000;
	const store = createAffinityStore({ ttlMs: () => ttl, maxEntries: 10, now: () => now });
	store.bind("a", "c1");
	ttl = 1_000;
	store.bind("b", "c2");
	now = 2_000;
	assert.equal(store.get("a"), "c1");
	assert.equal(store.get("b"), null);
});

test("account order and quota sampling validate", () => {
	assert.equal(parseAppSettingsPatch({ accountOrder: "least-recent" }).ok, true);
	assert.equal(parseAppSettingsPatch({ accountOrder: "random" }).ok, false);
	assert.equal(parseAppSettingsPatch({ quotaSampleMinutes: 0 }).ok, true);
	assert.equal(parseAppSettingsPatch({ quotaSampleMinutes: 3 }).ok, false);
	assert.equal(parseAppSettingsPatch({ quotaSampleMinutes: 1441 }).ok, false);
});
