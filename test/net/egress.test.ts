import assert from "node:assert/strict";
import { createServer, request as httpRequest, type Server } from "node:http";
import { connect, type AddressInfo } from "node:net";
import { test, type TestContext } from "node:test";
import WebSocket, { WebSocketServer } from "ws";
import {
	createEgressRouter,
	createProxyConnectAgent,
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
// every target it was asked to reach and any Proxy-Authorization header sent.
async function fakeProxy(t: TestContext): Promise<{ url: string; seen: string[]; auth: Array<string | undefined> }> {
	const seen: string[] = [];
	const auth: Array<string | undefined> = [];
	const server = createServer((req, res) => {
		seen.push(req.url ?? "");
		auth.push(typeof req.headers["proxy-authorization"] === "string" ? req.headers["proxy-authorization"] : undefined);
		const target = new URL(req.url ?? "");
		const upstream = httpRequest(target, { method: req.method, headers: req.headers }, (up) => {
			res.writeHead(up.statusCode ?? 502, up.headers);
			up.pipe(res);
		});
		req.pipe(upstream);
	});
	server.on("connect", (req, socket, head) => {
		seen.push(req.url ?? "");
		auth.push(typeof req.headers["proxy-authorization"] === "string" ? req.headers["proxy-authorization"] : undefined);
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
	return { url: `http://127.0.0.1:${await listen(t, server)}`, seen, auth };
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

test("a custom HTTP proxy route handles fetchFor, oauthFetchFor, and Basic credentials without mihomo", async (t) => {
	const upstream = await fakeUpstream(t);
	const proxy = await fakeProxy(t);
	const parsed = new URL(proxy.url);
	const authedProxyUrl = `http://alice:s%3Aecret@${parsed.host}`;
	const egress = router(
		{ codex: { kind: "proxy", proxyUrl: authedProxyUrl } },
		() => ({ kind: "unavailable", reason: "mihomo off" }),
	);

	assert.equal(egress.proxyFor("codex"), authedProxyUrl);
	const r1 = await egress.fetchFor("codex")(`${upstream}/v1/responses`, init());
	assert.equal(await r1.text(), "hit /v1/responses");
	const r2 = await egress.oauthFetchFor("codex")(`${upstream}/oauth/token`, {
		method: "POST",
		headers: {},
		body: "grant_type=refresh_token",
		signal: AbortSignal.timeout(5_000),
	});
	assert.equal(await r2.text(), "hit /oauth/token");
	assert.equal(proxy.seen.length, 2);
	const expectedAuth = `Basic ${Buffer.from("alice:s:ecret").toString("base64")}`;
	assert.deepEqual(proxy.auth, [expectedAuth, expectedAuth]);
});

test("oauthFetchFor fails fast with EgressUnavailableError when routed through unavailable nodes", async (t) => {
	const upstream = await fakeUpstream(t);
	const egress = router({ codex: { kind: "nodes" } }, () => ({
		kind: "unavailable",
		reason: "mihomo not running",
	}));

	await assert.rejects(
		egress.oauthFetchFor("codex")(`${upstream}/oauth/token`, {
			method: "POST",
			headers: {},
			signal: AbortSignal.timeout(5_000),
		}),
		EgressUnavailableError,
	);
});

test("createProxyConnectAgent tunnels ws WebSocket connections through an HTTP CONNECT proxy", async (t) => {
	const wss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
	t.after(() => wss.close());
	wss.on("connection", (ws) => {
		ws.on("message", (msg) => ws.send(`echo:${msg.toString()}`));
	});
	await new Promise<void>((resolve) => wss.once("listening", resolve));
	const wsPort = (wss.address() as AddressInfo).port;

	const proxy = await fakeProxy(t);
	const authedProxy = `http://bob:pass@${new URL(proxy.url).host}`;
	const agent = createProxyConnectAgent(authedProxy, false);
	const client = new WebSocket(`ws://127.0.0.1:${wsPort}`, { agent });
	t.after(() => client.terminate());

	const reply = await new Promise<string>((resolve, reject) => {
		client.once("open", () => client.send("hello"));
		client.once("message", (data) => resolve(data.toString()));
		client.once("error", reject);
	});
	assert.equal(reply, "echo:hello");
	assert.deepEqual(proxy.seen, [`127.0.0.1:${wsPort}`]);
	assert.deepEqual(proxy.auth, [`Basic ${Buffer.from("bob:pass").toString("base64")}`]);
});

test("direct and proxied connections are reused after several idle seconds", async (t) => {
	const { url: proxyUrl } = await fakeProxy(t);
	const router = createEgressRouter({
		routes: () => new Map<string, EgressRoute>([["proxied", { kind: "proxy", proxyUrl }]]),
		nodes: () => ({ kind: "unavailable", reason: "unused" }),
	});
	await Promise.all(["direct", "proxied"].map(async (provider) => {
		const ports: Array<number | undefined> = [];
		const server = createServer((req, res) => { ports.push(req.socket.remotePort); res.end("ok"); });
		// No Keep-Alive hint, like the real upstreams.
		server.keepAliveTimeout = 0;
		const url = `http://127.0.0.1:${await listen(t, server)}`;
		for (const idleMs of [6_000, 0]) {
			await (await router.fetchFor(provider)(url, { ...init(), signal: AbortSignal.timeout(20_000) })).text();
			await new Promise((resolve) => setTimeout(resolve, idleMs));
		}
		assert.equal(ports.length, 2);
		assert.equal(ports[0], ports[1], provider);
	}));
});

test("only a failed connection through the nodes asks for a node recheck", async (t) => {
	const upstream = await fakeUpstream(t);
	const proxy = await fakeProxy(t);
	let rechecks = 0;
	let nodesUrl = "http://127.0.0.1:1";
	const egress = createEgressRouter({
		routes: () => new Map<string, EgressRoute>([["nvidia", { kind: "nodes" }], ["custom", { kind: "proxy", proxyUrl: "http://127.0.0.1:1" }]]),
		nodes: () => ({ kind: "ready", proxyUrl: nodesUrl }),
		onNodesFailure: () => { rechecks++; },
	});
	await assert.rejects(egress.fetchFor("nvidia")(`${upstream}/a`, init()), /fetch failed/);
	assert.equal(rechecks, 1);
	await assert.rejects(egress.fetchFor("custom")(`${upstream}/a`, init()), /fetch failed/);
	await assert.rejects(egress.fetchFor("codex")("http://127.0.0.1:1/a", init()), /fetch failed/);
	await assert.rejects(egress.fetchFor("nvidia")(`${upstream}/a`, { ...init(), signal: AbortSignal.abort() }));
	nodesUrl = proxy.url;
	assert.equal(await (await egress.fetchFor("nvidia")(`${upstream}/a`, init())).text(), "hit /a");
	assert.equal(rechecks, 1);
});
