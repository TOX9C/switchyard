import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { createMihomoSupervisor, type MihomoState, type MihomoSupervisor, type MihomoSupervisorDeps } from "../../src/net/mihomo.ts";

const FAKE = fileURLToPath(new URL("../fixtures/fake-mihomo.mjs", import.meta.url));
const SETTINGS = { subscriptionUrl: "https://sub.example.com/s?token=t", filter: "🇺🇸", excludeFilter: "" };

async function freePort(): Promise<number> {
	const server = createServer();
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const { port } = server.address() as AddressInfo;
	await new Promise<void>((resolve) => server.close(() => resolve()));
	return port;
}

function tempDir(t: TestContext): string {
	const dir = mkdtempSync(join(tmpdir(), "switchyard-mihomo-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	return dir;
}

// A shell wrapper so the fake runs as an executable, like the real binary.
function fakeBin(dir: string): string {
	const bin = join(dir, "fake-mihomo");
	writeFileSync(bin, `#!/bin/sh\nexec "${process.execPath}" "${FAKE}" "$@"\n`);
	chmodSync(bin, 0o755);
	return bin;
}

async function supervisor(t: TestContext, overrides: Partial<MihomoSupervisorDeps> = {}): Promise<{ sup: MihomoSupervisor; dataDir: string }> {
	const dataDir = tempDir(t);
	const sup = createMihomoSupervisor({
		dataDir,
		bin: fakeBin(dataDir),
		mixedPort: await freePort(),
		controllerPort: await freePort(),
		restartDelayMs: { initial: 50, max: 200 },
		log: () => {},
		...overrides,
	});
	t.after(() => sup.stop());
	return { sup, dataDir };
}

async function until(sup: MihomoSupervisor, pred: (s: MihomoState) => boolean, ms = 10_000): Promise<MihomoState> {
	const deadline = Date.now() + ms;
	while (Date.now() < deadline) {
		const s = sup.state();
		if (pred(s)) return s;
		await new Promise((r) => setTimeout(r, 20));
	}
	throw new Error(`timed out; last state ${JSON.stringify(sup.state())}`);
}

const alive = (pid: number): boolean => {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
};

test("off until a subscription is applied, and nodes say why", async (t) => {
	const { sup } = await supervisor(t);
	assert.deepEqual(sup.state(), { status: "off", reason: "no subscription configured" });
	assert.deepEqual(sup.nodes(), { kind: "unavailable", reason: "mihomo not running (no subscription configured)" });
});

test("apply starts mihomo with a private config and reports running once the controller answers", async (t) => {
	const { sup, dataDir } = await supervisor(t);
	await sup.apply(SETTINGS);
	const running = await until(sup, (s) => s.status === "running" && sup.nodes().kind === "ready");
	assert.equal(running.status, "running");
	assert.equal(sup.nodes().kind, "ready");
	assert.deepEqual(await sup.controller("/version"), { version: "fake", path: "/version" });

	const config = join(dataDir, "mihomo", "config.yaml");
	assert.equal(statSync(config).mode & 0o777, 0o600);
	assert.match(readFileSync(config, "utf8"), /url: "https:\/\/sub\.example\.com\/s\?token=t"/);
});

test("a crash is reported, then mihomo is restarted", async (t) => {
	const { sup, dataDir } = await supervisor(t);
	await sup.apply(SETTINGS);
	const first = await until(sup, (s) => s.status === "running");
	writeFileSync(join(dataDir, "mihomo", "crash-once"), "");
	// The marker is read at startup, so restart once by re-applying.
	await sup.apply(SETTINGS);
	const failed = await until(sup, (s) => s.status === "failed");
	assert.match(failed.status === "failed" ? failed.error : "", /mihomo exited \(code 3\)$/);
	const second = await until(sup, (s) => s.status === "running");
	assert.ok(first.status === "running" && second.status === "running" && first.pid !== second.pid);
});

test("stop kills the child and turns egress off", async (t) => {
	const { sup } = await supervisor(t);
	await sup.apply(SETTINGS);
	const running = await until(sup, (s) => s.status === "running");
	const pid = running.status === "running" ? running.pid : -1;
	await sup.stop();
	assert.equal(sup.state().status, "off");
	assert.equal(sup.nodes().kind, "unavailable");
	await new Promise((r) => setTimeout(r, 100));
	assert.equal(alive(pid), false);
});

test("clearing the subscription stops mihomo", async (t) => {
	const { sup, dataDir } = await supervisor(t);
	await sup.apply(SETTINGS);
	await until(sup, (s) => s.status === "running");
	const privateDir = join(dataDir, "mihomo");
	writeFileSync(join(privateDir, "subscription.yaml"), "proxies: []\n");
	await sup.apply(null);
	assert.deepEqual(sup.state(), { status: "off", reason: "no subscription configured" });
	assert.equal(existsSync(join(privateDir, "config.yaml")), false);
	assert.equal(existsSync(join(privateDir, "subscription.yaml")), false);
});

test("a missing binary fails with a clear error and no restart loop", async (t) => {
	const { sup } = await supervisor(t, { bin: "/nonexistent/mihomo" });
	await sup.apply(SETTINGS);
	const failed = await until(sup, (s) => s.status === "failed");
	assert.equal(failed.status === "failed" ? failed.error : "", "mihomo binary not found (/nonexistent/mihomo)");
	assert.deepEqual(sup.nodes(), { kind: "unavailable", reason: "mihomo failed: mihomo binary not found (/nonexistent/mihomo)" });
	await new Promise((r) => setTimeout(r, 300));
	assert.equal(sup.state().status, "failed");
});

test("a new subscription URL drops the cached subscription file", async (t) => {
	const { sup, dataDir } = await supervisor(t);
	await sup.apply(SETTINGS);
	await until(sup, (s) => s.status === "running");
	const cache = join(dataDir, "mihomo", "subscription.yaml");
	writeFileSync(cache, "proxies: []\n");
	await sup.apply({ ...SETTINGS, filter: "JP" });
	assert.ok(existsSync(cache), "same URL keeps the cache");
	await sup.apply({ ...SETTINGS, subscriptionUrl: "https://other.example.com/s" });
	assert.ok(!existsSync(cache), "new URL drops the cache");
});

test("overlapping applies leave only the latest config running", async (t) => {
	const { sup, dataDir } = await supervisor(t);
	await sup.apply(SETTINGS);
	await until(sup, (s) => s.status === "running");
	await Promise.all([sup.apply({ ...SETTINGS, filter: "JP" }), sup.apply(null)]);
	assert.equal(sup.state().status, "off");
	assert.equal(existsSync(join(dataDir, "mihomo", "config.yaml")), false);
});

test("selectNode pins an exact node live without restarting and restores it across restarts", async (t) => {
	const { sup } = await supervisor(t);
	await sup.apply(SETTINGS);
	const running = await until(sup, (s) => s.status === "running" && sup.nodes().kind === "ready");
	assert.equal(running.status, "running");
	const pidBefore = running.pid;
	assert.equal((await sup.readNodes()).current, "test-node");

	await sup.selectNode("second-node");
	assert.equal((await sup.readNodes()).current, "second-node");
	const after = sup.state();
	assert.equal(after.status === "running" ? after.pid : -1, pidBefore);

	await assert.rejects(sup.selectNode("missing-node"));
	assert.equal((await sup.readNodes()).current, "second-node");

	await sup.apply({ ...SETTINGS, selectedNode: "second-node" });
	await until(sup, (s) => s.status === "running" && sup.nodes().kind === "ready");
	assert.equal((await sup.readNodes()).current, "second-node");

	await sup.selectNode(null);
	assert.equal((await sup.readNodes()).current, "test-node");
});

test("refreshSubscriptions replaces both configured Clash providers without restarting mihomo", async (t) => {
	const { sup, dataDir } = await supervisor(t);
	await sup.apply({ ...SETTINGS, secondarySubscriptionUrl: "https://second.example.com/sub" });
	const running = await until(sup, (s) => s.status === "running");
	assert.equal(running.status, "running");
	await sup.refreshSubscriptions();
	assert.equal((await sup.readNodes()).current, "test-node");
	assert.deepEqual(readFileSync(join(dataDir, "mihomo", "refreshes"), "utf8").trim().split("\n"), [
		"/providers/proxies/subscription",
		"/providers/proxies/subscription-secondary",
	]);
	const after = sup.state();
	assert.equal(after.status === "running" ? after.pid : -1, running.pid);
});

test("Auto overrides a node pick that mihomo restored from its own cache", async (t) => {
	const { sup, dataDir } = await supervisor(t);
	mkdirSync(join(dataDir, "mihomo"), { recursive: true });
	writeFileSync(join(dataDir, "mihomo", "cached-pick"), "second-node");
	await sup.apply({ ...SETTINGS, selectedNode: null });
	await until(sup, (s) => s.status === "running" && sup.nodes().kind === "ready");
	assert.equal((await sup.readNodes()).current, "test-node");
});

test("recheckNodes probes the nodes at once, and only once for a burst of failures", async (t) => {
	let clock = 0;
	const { sup, dataDir } = await supervisor(t, { now: () => clock });
	const probes = () => existsSync(join(dataDir, "mihomo", "probes")) ? readFileSync(join(dataDir, "mihomo", "probes"), "utf8").length : 0;
	const probed = async (count: number) => {
		for (let i = 0; i < 200 && probes() < count; i++) await new Promise((r) => setTimeout(r, 10));
		assert.equal(probes(), count);
	};
	sup.recheckNodes(); // not running yet: nothing to probe
	await sup.apply(SETTINGS);
	await until(sup, (s) => s.status === "running");
	for (let i = 0; i < 5; i++) sup.recheckNodes();
	await probed(1);
	clock += 5_000;
	sup.recheckNodes();
	await probed(2);
});

test("Auto is asked again when it still says no node although one is up", async (t) => {
	const { sup, dataDir } = await supervisor(t);
	mkdirSync(join(dataDir, "mihomo"), { recursive: true });
	writeFileSync(join(dataDir, "mihomo", "stale-auto"), "");
	await sup.apply(SETTINGS);
	await until(sup, (s) => s.status === "running");
	const deadline = Date.now() + 2_000;
	while (sup.nodes().kind !== "ready" && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20));
	assert.equal(sup.nodes().kind, "ready");
});
