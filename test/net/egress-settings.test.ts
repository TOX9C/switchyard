import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { buildServer } from "../../src/http/server.ts";
import { createEgressSettings, egressRoutes } from "../../src/http/api-egress.ts";
import { buildApp } from "../../src/http/app.ts";
import { createCallRecorder } from "../../src/logs/recorder.ts";
import { createBindingCache } from "../../src/routing/bindings.ts";
import { openDb } from "../../src/storage/db.ts";
import { upsertProvider } from "../../src/storage/providers.ts";
import { loadSecretBox } from "../../src/storage/secrets.ts";
import { createMihomoSupervisor } from "../../src/net/mihomo.ts";
import { createEgressRouter, EgressUnavailableError } from "../../src/net/egress.ts";
import { addAccount } from "../pipeline/helpers.ts";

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

test("per-provider proxy API seals custom credentials, routes any provider, and syncs NVIDIA with Network settings", async (t) => {
	const db = openDb(":memory:");
	const secrets = loadSecretBox({ SWITCHYARD_SECRET_KEY: "cd".repeat(32) });
	const dataDir = mkdtempSync(join(tmpdir(), "switchyard-provider-egress-"));
	const supervisor = createMihomoSupervisor({ dataDir, bin: "/nonexistent/mihomo", log: () => {} });
	const settings = createEgressSettings({ db, secrets, supervisor });
	const egress = createEgressRouter({ routes: settings.routes, nodes: supervisor.nodes });
	const app = await buildApp({
		db,
		secrets,
		executors: new Map(),
		recorder: createCallRecorder({ db, dataDir }),
		bindings: createBindingCache({ ttlMs: () => 300_000 }),
		dataDir,
		network: { settings, supervisor },
		fetchFor: egress.fetchFor,
		oauthFetchFor: egress.oauthFetchFor,
		proxyFor: egress.proxyFor,
	});
	t.after(async () => {
		await app.close();
		await supervisor.stop();
		db.close();
		rmSync(dataDir, { recursive: true, force: true });
	});

	upsertProvider(db, { id: "nvidia", label: "NVIDIA" });
	upsertProvider(db, { id: "codex", label: "Codex" });
	addAccount(db, secrets, { id: "nvidia--1", provider: "nvidia" });
	addAccount(db, secrets, { id: "codex--1", provider: "codex" });

	// Create a custom provider and add a key so it appears in /api/providers.
	const created = await app.inject({
		method: "POST",
		url: "/api/providers",
		payload: { id: "my-custom", label: "My Custom", baseUrl: "https://api.example.test/v1" },
	});
	assert.equal(created.statusCode, 201, created.body);
	assert.deepEqual(created.json().provider.egress, { mode: "direct" });
	addAccount(db, secrets, { id: "my-custom--1", provider: "my-custom" });

	// Set a custom authenticated HTTP proxy on codex.
	const setCodexProxy = await app.inject({
		method: "PATCH",
		url: "/api/providers/codex",
		payload: { egress: { mode: "proxy", proxyUrl: "http://proxyuser:supersecret@proxy.example.test:8080" } },
	});
	assert.equal(setCodexProxy.statusCode, 200, setCodexProxy.body);
	assert.deepEqual(setCodexProxy.json().provider.egress, {
		mode: "proxy",
		proxyUrl: "http://proxy.example.test:8080",
		hasAuth: true,
	});
	assert.doesNotMatch(setCodexProxy.body, /proxyuser|supersecret/);
	const storedRows = db.prepare("SELECT key, value FROM settings").all();
	assert.doesNotMatch(JSON.stringify(storedRows), /proxyuser|supersecret/);
	assert.equal(egress.proxyFor("codex"), "http://proxyuser:supersecret@proxy.example.test:8080");

	// Reloading from SQLite restores the exact same route.
	const reloaded = createEgressSettings({ db, secrets, supervisor });
	assert.deepEqual(reloaded.routes().get("codex"), {
		kind: "proxy",
		proxyUrl: "http://proxyuser:supersecret@proxy.example.test:8080",
	});

	// Route a custom provider through Clash subscription nodes.
	const setCustomNodes = await app.inject({
		method: "PATCH",
		url: "/api/providers/my-custom",
		payload: { egress: { mode: "nodes" } },
	});
	assert.equal(setCustomNodes.statusCode, 200, setCustomNodes.body);
	assert.deepEqual(setCustomNodes.json().provider.egress, { mode: "nodes" });
	assert.throws(() => egress.proxyFor("my-custom"), EgressUnavailableError);

	// NVIDIA nodes toggled via /api/providers/nvidia stays in sync with /api/egress.
	const setNvidiaNodes = await app.inject({
		method: "PATCH",
		url: "/api/providers/nvidia",
		payload: { egress: { mode: "nodes" } },
	});
	assert.equal(setNvidiaNodes.statusCode, 200);
	assert.equal((await app.inject({ method: "GET", url: "/api/egress" })).json().nvidia, true);

	// Switching NVIDIA to custom proxy flips /api/egress nvidia nodes toggle to false.
	const setNvidiaProxy = await app.inject({
		method: "PATCH",
		url: "/api/providers/nvidia",
		payload: { egress: { mode: "proxy", proxyUrl: "https://proxy.nvidia.test:8443" } },
	});
	assert.equal(setNvidiaProxy.statusCode, 200);
	assert.deepEqual(setNvidiaProxy.json().provider.egress, {
		mode: "proxy",
		proxyUrl: "https://proxy.nvidia.test:8443",
		hasAuth: false,
	});
	assert.equal((await app.inject({ method: "GET", url: "/api/egress" })).json().nvidia, false);

	// Toggling nvidia: true via /api/egress switches NVIDIA back to nodes.
	assert.equal((await app.inject({ method: "PATCH", url: "/api/egress", payload: { nvidia: true } })).statusCode, 200);
	const list = (await app.inject({ method: "GET", url: "/api/providers" })).json().providers as Array<{ id: string; egress: unknown }>;
	assert.deepEqual(list.find((p) => p.id === "nvidia")?.egress, { mode: "nodes" });

	// Reject malformed egress patches.
	for (const bad of [
		{ mode: "socks5" },
		{ mode: "proxy" }, // my-custom is currently nodes, not proxy
		{ mode: "proxy", proxyUrl: "socks5://127.0.0.1:1080" },
		{ mode: "proxy", proxyUrl: "http://proxy.example.test:8080/path" },
		{ mode: "direct", proxyUrl: "http://127.0.0.1:8080" },
		{ mode: "direct", extra: true },
	]) {
		const res = await app.inject({ method: "PATCH", url: "/api/providers/my-custom", payload: { egress: bad } });
		assert.equal(res.statusCode, 400, `expected 400 for ${JSON.stringify(bad)}, got ${res.statusCode}: ${res.body}`);
	}

	// Switching codex back to direct clears its proxy.
	const resetCodex = await app.inject({
		method: "PATCH",
		url: "/api/providers/codex",
		payload: { egress: { mode: "direct" } },
	});
	assert.equal(resetCodex.statusCode, 200);
	assert.deepEqual(resetCodex.json().provider.egress, { mode: "direct" });
	assert.equal(egress.proxyFor("codex"), null);

	// Deleting a custom provider cleans up its egress setting and live route.
	const deleted = await app.inject({ method: "DELETE", url: "/api/providers/my-custom" });
	assert.equal(deleted.statusCode, 200);
	assert.equal(settings.routes().has("my-custom"), false);
	assert.equal(db.prepare("SELECT 1 FROM settings WHERE key = ?").get("egress.provider.my-custom"), undefined);
});

async function freePort(): Promise<number> {
	const server = createServer();
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const { port } = server.address() as AddressInfo;
	await new Promise<void>((resolve) => server.close(() => resolve()));
	return port;
}

test("PATCH /api/egress switches selectedNode live, persists it, rejects missing nodes, and resets on new subscription", async (t) => {
	const db = openDb(":memory:");
	const secrets = loadSecretBox({ SWITCHYARD_SECRET_KEY: "ef".repeat(32) });
	const dataDir = mkdtempSync(join(tmpdir(), "switchyard-select-node-"));
	const fakeScript = fileURLToPath(new globalThis.URL("../fixtures/fake-mihomo.mjs", import.meta.url));
	const fakeBin = join(dataDir, "fake-mihomo");
	writeFileSync(fakeBin, `#!/bin/sh\nexec "${process.execPath}" "${fakeScript}" "$@"\n`);
	chmodSync(fakeBin, 0o755);
	const supervisor = createMihomoSupervisor({
		dataDir,
		bin: fakeBin,
		mixedPort: await freePort(),
		controllerPort: await freePort(),
		log: () => {},
	});
	const settings = createEgressSettings({ db, secrets, supervisor });
	const app = buildServer();
	await app.register(egressRoutes(settings, supervisor));
	t.after(async () => {
		await app.close();
		await supervisor.stop();
		db.close();
		rmSync(dataDir, { recursive: true, force: true });
	});

	assert.equal((await app.inject({ method: "PATCH", url: "/api/egress", payload: { subscriptionUrl: URL } })).statusCode, 200);
	const deadline = Date.now() + 10_000;
	while (supervisor.state().status !== "running" && Date.now() < deadline) {
		await new Promise((r) => setTimeout(r, 25));
	}
	const initialState = supervisor.state();
	assert.equal(initialState.status, "running");
	const pidBefore = initialState.pid;
	const refreshed = await app.inject({ method: "POST", url: "/api/egress/refresh" });
	assert.equal(refreshed.statusCode, 200, refreshed.body);
	assert.equal(refreshed.json().nodes.length, 2);
	const afterRefresh = supervisor.state();
	assert.equal(afterRefresh.status === "running" ? afterRefresh.pid : -1, pidBefore);

	// Default is Auto (selectedNode: null, current: fastest node "test-node").
	const before = (await app.inject({ method: "GET", url: "/api/egress" })).json();
	assert.equal(before.selectedNode, null);
	assert.equal(before.current, "test-node");

	// Pin "second-node" live without restarting mihomo.
	const pinned = await app.inject({ method: "PATCH", url: "/api/egress", payload: { selectedNode: "second-node" } });
	assert.equal(pinned.statusCode, 200, pinned.body);
	assert.equal(pinned.json().selectedNode, "second-node");
	assert.equal(pinned.json().current, "second-node");
	const stateAfter = supervisor.state();
	assert.equal(stateAfter.status === "running" ? stateAfter.pid : -1, pidBefore);
	assert.equal(createEgressSettings({ db, secrets, supervisor }).view().selectedNode, "second-node");

	// Unknown node returns 400 and leaves "second-node" pinned.
	const missing = await app.inject({ method: "PATCH", url: "/api/egress", payload: { selectedNode: "no-such-node" } });
	assert.equal(missing.statusCode, 400);
	assert.equal((await app.inject({ method: "GET", url: "/api/egress" })).json().selectedNode, "second-node");

	// Empty string rejected with 400.
	assert.equal((await app.inject({ method: "PATCH", url: "/api/egress", payload: { selectedNode: "" } })).statusCode, 400);

	// Switching back to null restores Auto.
	const auto = await app.inject({ method: "PATCH", url: "/api/egress", payload: { selectedNode: null } });
	assert.equal(auto.statusCode, 200);
	assert.equal(auto.json().selectedNode, null);
	assert.equal(auto.json().current, "test-node");

	// Re-pinning and then replacing the subscription URL resets selectedNode to null.
	assert.equal((await app.inject({ method: "PATCH", url: "/api/egress", payload: { selectedNode: "second-node" } })).statusCode, 200);
	const replaced = await app.inject({ method: "PATCH", url: "/api/egress", payload: { subscriptionUrl: JAPAN_URL } });
	assert.equal(replaced.statusCode, 200);
	assert.equal(replaced.json().selectedNode, null);
});
