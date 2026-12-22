// Opt-in: runs the real mihomo binary when one is on this machine
// (SWITCHYARD_TEST_MIHOMO_BIN, or Clash Verge's bundled core on macOS).
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { createServer as createHttpServer } from "node:http";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createMihomoSupervisor } from "../../src/net/mihomo.ts";
import type { MihomoSupervisor } from "../../src/net/mihomo.ts";
import { readNodes } from "../../src/net/mihomo-status.ts";
import { ProxyAgent, fetch as proxyFetch } from "undici";

const BIN = [process.env.SWITCHYARD_TEST_MIHOMO_BIN, "/Applications/Clash Verge.app/Contents/MacOS/verge-mihomo"].find(
	(p): p is string => p !== undefined && p !== "" && existsSync(p),
);

const SUBSCRIPTION = `proxies:
  - {name: "🇺🇸 dead-a", type: socks5, server: 127.0.0.1, port: 1}
  - {name: "🇺🇸 dead-b 48e0fb8c", type: socks5, server: 127.0.0.1, port: 2}
  - {name: "🇯🇵 dead-c", type: socks5, server: 127.0.0.1, port: 3}
  - {name: "🇺🇸 web", type: http, server: 127.0.0.1, port: 4}
`;

const READY_LIMIT_MS = 5_000;

async function waitForController(sup: MihomoSupervisor): Promise<void> {
	const deadline = Date.now() + READY_LIMIT_MS;
	// This runs a real child process; poll its readiness, not a guessed startup delay.
	while (sup.state().status === "starting" && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 50));
	assert.equal(sup.state().status, "running", JSON.stringify(sup.state()));
}

async function freePort(): Promise<number> {
	const server = createServer();
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const { port } = server.address() as AddressInfo;
	await new Promise<void>((resolve) => server.close(() => resolve()));
	return port;
}

test("real mihomo combines both subscriptions without dropping duplicate names", { skip: BIN === undefined ? "no mihomo binary" : false }, async (t) => {
	const dataDir = mkdtempSync(join(tmpdir(), "switchyard-mihomo-real-"));
	t.after(() => rmSync(dataDir, { recursive: true, force: true }));
	const sub = createHttpServer((_req, res) => res.end(SUBSCRIPTION));
	await new Promise<void>((resolve) => sub.listen(0, "127.0.0.1", resolve));
	t.after(() => sub.close());
	const sup = createMihomoSupervisor({
		dataDir,
		bin: BIN,
		mixedPort: await freePort(),
		controllerPort: await freePort(),
		log: () => {},
	});
	t.after(() => sup.stop());

	await sup.apply({
		subscriptionUrl: `http://127.0.0.1:${(sub.address() as AddressInfo).port}/sub`,
		secondarySubscriptionUrl: `http://127.0.0.1:${(sub.address() as AddressInfo).port}/second`,
		filter: "🇺🇸",
		excludeFilter: "48e0fb8c",
	});
	await waitForController(sup);

	let view = await readNodes(sup.controller);
	const deadline = Date.now() + READY_LIMIT_MS;
	while (view.nodes.length < 2 && Date.now() < deadline) {
		await new Promise((resolve) => setTimeout(resolve, 50));
		view = await readNodes(sup.controller);
	}
	assert.deepEqual(view.nodes.map((n) => n.name).sort(), ["[1] 🇺🇸 dead-a", "[2] 🇺🇸 dead-a"]);
	const autoGroup = await sup.controller("/proxies/switchyard-auto") as { all: string[] };
	assert.deepEqual(autoGroup.all.sort(), ["[1] 🇺🇸 dead-a", "[2] 🇺🇸 dead-a"]);
	const selectGroup = await sup.controller("/proxies/switchyard") as { all: string[]; now: string };
	assert.deepEqual(selectGroup.all.sort(), ["[1] 🇺🇸 dead-a", "[2] 🇺🇸 dead-a", "switchyard-auto"]);
	assert.equal(selectGroup.now, "switchyard-auto");
	assert.equal(view.current, null);

	// Pinning an exact node switches the selector immediately.
	await sup.selectNode("[2] 🇺🇸 dead-a");
	const pinned = await sup.controller("/proxies/switchyard") as { now: string };
	assert.equal(pinned.now, "[2] 🇺🇸 dead-a");
	assert.equal((await readNodes(sup.controller)).current, "[2] 🇺🇸 dead-a");
});

test("real mihomo cannot send traffic direct when the node group is empty", { skip: BIN === undefined ? "no mihomo binary" : false }, async (t) => {
	const dataDir = mkdtempSync(join(tmpdir(), "switchyard-mihomo-closed-"));
	const upstream = createHttpServer((_req, res) => res.end("direct"));
	await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
	const mixedPort = await freePort();
	const sup = createMihomoSupervisor({ dataDir, bin: BIN, mixedPort, controllerPort: await freePort(), log: () => {} });
	const proxy = new ProxyAgent(`http://127.0.0.1:${mixedPort}`);
	t.after(async () => {
		await proxy.destroy();
		await sup.stop();
		upstream.close();
		rmSync(dataDir, { recursive: true, force: true });
	});
	await sup.apply({ subscriptionUrl: `http://127.0.0.1:${await freePort()}/offline`, filter: "does-not-match", excludeFilter: "" });
	await waitForController(sup);
	assert.equal(sup.nodes().kind, "unavailable");
	const url = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`;
	assert.equal(await (await fetch(url)).text(), "direct");
	await assert.rejects(proxyFetch(url, { dispatcher: proxy, signal: AbortSignal.timeout(1_000) }), (error: unknown) => error instanceof TypeError);
});

test("real mihomo restores an old pick from its cache, and Auto replaces it", { skip: BIN === undefined ? "no mihomo binary" : false }, async (t) => {
	const dataDir = mkdtempSync(join(tmpdir(), "switchyard-mihomo-pick-"));
	t.after(() => rmSync(dataDir, { recursive: true, force: true }));
	const sub = createHttpServer((_req, res) => res.end(SUBSCRIPTION));
	await new Promise<void>((resolve) => sub.listen(0, "127.0.0.1", resolve));
	t.after(() => sub.close());
	const sup = createMihomoSupervisor({ dataDir, bin: BIN, mixedPort: await freePort(), controllerPort: await freePort(), log: () => {} });
	t.after(() => sup.stop());
	const settings = { subscriptionUrl: `http://127.0.0.1:${(sub.address() as AddressInfo).port}/sub`, filter: "🇺🇸", excludeFilter: "" };
	const picked = async () => (await sup.controller("/proxies/switchyard") as { now?: string }).now;

	await sup.apply(settings);
	await waitForController(sup);
	const deadline = Date.now() + READY_LIMIT_MS;
	while ((await readNodes(sup.controller)).nodes.length < 3 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 50));
	await sup.selectNode("🇺🇸 dead-a");
	assert.equal(await picked(), "🇺🇸 dead-a");

	await sup.apply({ ...settings, selectedNode: null });
	await waitForController(sup);
	assert.equal(await picked(), "switchyard-auto");
});
