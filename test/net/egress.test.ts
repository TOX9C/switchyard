import assert from "node:assert/strict";
import { createServer, request as httpRequest, type Server } from "node:http";
import { connect, type AddressInfo } from "node:net";
import { test, type TestContext } from "node:test";
import {
	createEgressRouter,
	EgressUnavailableError,
	type EgressRoute,
	type NodesEndpoint,
} from "../../src/net/egress.ts";

async function listen(t: TestContext, server: Server): Promise<number> {
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	t.after(() => {
		server.closeAllConnections();
		server.close();
	});
	return (server.address() as AddressInfo).port;
}

// Upstream that answers every request with its path.
async function fakeUpstream(t: TestContext): Promise<string> {
	const server = createServer((req, res) => res.end(`hit ${req.url}`));
	return `http://127.0.0.1:${await listen(t, server)}`;
}

// Minimal HTTP proxy (CONNECT tunnels and absolute-URI requests) that records
// every target it was asked to reach.
async function fakeProxy(t: TestContext): Promise<{ url: string; seen: string[] }> {
	const seen: string[] = [];
	const server = createServer((req, res) => {
		seen.push(req.url ?? "");
		const target = new URL(req.url ?? "");
		const upstream = httpRequest(target, { method: req.method, headers: req.headers }, (up) => {
			res.writeHead(up.statusCode ?? 502, up.headers);
			up.pipe(res);
		});
		req.pipe(upstream);
	});
	server.on("connect", (req, socket, head) => {
		seen.push(req.url ?? "");
		const [host, port] = (req.url ?? "").split(":");
		const upstream = connect(Number(port), host, () => {
			socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
			upstream.write(head);
			upstream.pipe(socket);
			socket.pipe(upstream);
		});
		upstream.on("error", () => socket.destroy());
		socket.on("error", () => upstream.destroy());
	});
	return { url: `http://127.0.0.1:${await listen(t, server)}`, seen };
}

const init = () => ({ method: "GET" as const, headers: {}, signal: AbortSignal.timeout(5_000) });

function router(routes: Record<string, EgressRoute>, nodes: () => NodesEndpoint) {
	return createEgressRouter({ routes: () => new Map(Object.entries(routes)), nodes });
}

test("a provider routed through nodes reaches the upstream via the mihomo proxy", async (t) => {
	const upstream = await fakeUpstream(t);
	const proxy = await fakeProxy(t);
	const egress = router({ nvidia: { kind: "nodes" } }, () => ({ kind: "ready", proxyUrl: proxy.url }));

	const res = await egress.fetchFor("nvidia")(`${upstream}/v1/models`, init());

	assert.equal(await res.text(), "hit /v1/models");
	assert.equal(proxy.seen.length, 1);
	assert.match(proxy.seen[0] ?? "", new RegExp(new URL(upstream).port));
});

test("a direct provider never touches the proxy", async (t) => {
	const upstream = await fakeUpstream(t);
	const proxy = await fakeProxy(t);
	const egress = router({ nvidia: { kind: "nodes" }, "opencode-go": { kind: "direct" } }, () => ({
		kind: "ready",
		proxyUrl: proxy.url,
	}));

	assert.equal(await (await egress.fetchFor("opencode-go")(`${upstream}/a`, init())).text(), "hit /a");
	assert.equal(await (await egress.fetchFor("custom")(`${upstream}/b`, init())).text(), "hit /b");
	assert.deepEqual(proxy.seen, []);
});

test("nodes route with mihomo down fails fast instead of going direct", async (t) => {
	const upstream = await fakeUpstream(t);
	const egress = router({ nvidia: { kind: "nodes" } }, () => ({
		kind: "unavailable",
		reason: "mihomo not running (no subscription configured)",
	}));

	const started = Date.now();
	await assert.rejects(egress.fetchFor("nvidia")(`${upstream}/v1/models`, init()), (error: unknown) => {
		assert.ok(error instanceof EgressUnavailableError);
		assert.equal(error.message, "egress nodes unavailable: mihomo not running (no subscription configured)");
		return true;
	});
	assert.ok(Date.now() - started < 1_000);
});

test("the route is read on every call, so a toggle applies without a new fetch", async (t) => {
	const upstream = await fakeUpstream(t);
	const proxy = await fakeProxy(t);
	let routes: Record<string, EgressRoute> = {};
	const egress = createEgressRouter({
		routes: () => new Map(Object.entries(routes)),
		nodes: () => ({ kind: "ready", proxyUrl: proxy.url }),
	});
	const fetchNvidia = egress.fetchFor("nvidia");

	await (await fetchNvidia(`${upstream}/one`, init())).text();
	routes = { nvidia: { kind: "nodes" } };
	await (await fetchNvidia(`${upstream}/two`, init())).text();

	assert.equal(proxy.seen.length, 1);
});
