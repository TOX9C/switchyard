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
import { readNodes } from "../../src/net/mihomo-status.ts";

const BIN = [process.env.SWITCHYARD_TEST_MIHOMO_BIN, "/Applications/Clash Verge.app/Contents/MacOS/verge-mihomo"].find(
	(p): p is string => p !== undefined && p !== "" && existsSync(p),
);

const SUBSCRIPTION = `proxies:
  - {name: "🇺🇸 dead-a", type: socks5, server: 127.0.0.1, port: 1}
  - {name: "🇺🇸 dead-b 48e0fb8c", type: socks5, server: 127.0.0.1, port: 2}
  - {name: "🇯🇵 dead-c", type: socks5, server: 127.0.0.1, port: 3}
  - {name: "🇺🇸 web", type: http, server: 127.0.0.1, port: 4}
`;

async function freePort(): Promise<number> {
	const server = createServer();
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const { port } = server.address() as AddressInfo;
	await new Promise<void>((resolve) => server.close(() => resolve()));
	return port;
}

test("real mihomo loads the subscription through the filters and its controller answers", { skip: BIN === undefined ? "no mihomo binary" : false }, async (t) => {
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
		filter: "🇺🇸",
		excludeFilter: "48e0fb8c",
	});
	const deadline = Date.now() + 15_000;
	while (sup.state().status !== "running" && Date.now() < deadline) await new Promise((r) => setTimeout(r, 100));
	assert.equal(sup.state().status, "running", JSON.stringify(sup.state()));

	const view = await readNodes((path, ms) => sup.controller(path, ms));
	assert.deepEqual(view.nodes.map((n) => n.name), ["🇺🇸 dead-a"]);
	assert.equal(view.current, null);
});
