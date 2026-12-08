import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { buildServer } from "../../src/http/server.ts";
import { createEgressSettings, egressRoutes } from "../../src/http/api-egress.ts";
import { openDb } from "../../src/storage/db.ts";
import { loadSecretBox } from "../../src/storage/secrets.ts";
import { createMihomoSupervisor } from "../../src/net/mihomo.ts";
import { createEgressRouter, EgressUnavailableError } from "../../src/net/egress.ts";

const URL = "https://subscription.example.test/clash?token=private-test-token";
const JAPAN_URL = "https://japan.example.test/clash?token=private-japan-token";

test("Network settings seal the URL and affect existing NVIDIA fetches without a restart", async (t) => {
	const db = openDb(":memory:");
	const secrets = loadSecretBox({ SWITCHYARD_SECRET_KEY: "ab".repeat(32) });
	const dataDir = mkdtempSync(join(tmpdir(), "switchyard-egress-settings-"));
	const supervisor = createMihomoSupervisor({ dataDir, bin: "/nonexistent/mihomo", log: () => {} });
	const settings = createEgressSettings({ db, secrets, supervisor });
	const app = buildServer();
	await app.register(egressRoutes(settings, supervisor));
	t.after(async () => {
		await app.close();
		await supervisor.stop();
		db.close();
		rmSync(dataDir, { recursive: true, force: true });
	});
	const request = (method: "GET" | "PATCH", payload?: object) => app.inject({ method, url: "/api/egress", ...(payload === undefined ? {} : { payload }) });
	const fetchNvidia = createEgressRouter({ routes: settings.routes, nodes: supervisor.nodes }).fetchFor("nvidia");

	const saved = await request("PATCH", { subscriptionUrl: URL, secondarySubscriptionUrl: JAPAN_URL, nvidia: true, excludeFilter: "skip-me" });
	assert.equal(saved.statusCode, 200, saved.body);
	const status = await request("GET");
	assert.equal(status.json().subscriptionHost, "subscription.example.test");
	assert.equal(status.json().secondarySubscriptionHost, "japan.example.test");
	assert.equal(status.json().nvidia, true);
	assert.doesNotMatch(saved.body + status.body, /private-test-token|private-japan-token/);
	const stored = db.prepare("SELECT value FROM settings").all();
	assert.doesNotMatch(JSON.stringify(stored), /private-test-token|private-japan-token/);
	assert.deepEqual([...createEgressSettings({ db, secrets, supervisor }).routes().keys()], ["nvidia"]);
	assert.equal(createEgressSettings({ db, secrets, supervisor }).view().secondarySubscriptionHost, "japan.example.test");
	await assert.rejects(fetchNvidia("https://integrate.api.nvidia.com/v1/models", { method: "GET", headers: {}, signal: AbortSignal.timeout(1_000) }), EgressUnavailableError);

	for (const bad of [{ nvidia: false, filter: "[" }, { subscriptionUrl: "http://example.test/clash" }, { subscriptionUrl: "https://name:secret@example.test/clash" }, { routes: ["codex"] }]) {
		assert.equal((await request("PATCH", bad)).statusCode, 400);
	}
	assert.deepEqual([...settings.routes().keys()], ["nvidia"]);
	assert.equal((await app.inject({ method: "POST", url: "/api/egress/test" })).statusCode, 503);
	const primaryCleared = await request("PATCH", { subscriptionUrl: null });
	assert.equal(primaryCleared.json().subscriptionHost, null);
	assert.equal(primaryCleared.json().secondarySubscriptionHost, "japan.example.test");
	const cleared = await request("PATCH", { secondarySubscriptionUrl: null });
	assert.equal(cleared.json().subscriptionHost, null);
	assert.equal(cleared.json().nvidia, true);
	assert.equal(cleared.json().state.status, "off");
	await assert.rejects(fetchNvidia("https://integrate.api.nvidia.com/v1/models", { method: "GET", headers: {}, signal: AbortSignal.timeout(1_000) }), EgressUnavailableError);
	assert.equal((await request("PATCH", { nvidia: false })).statusCode, 200);
	assert.equal(settings.routes().size, 0);
});
