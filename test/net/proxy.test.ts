import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import net from "node:net";
import type { AddressInfo } from "node:net";
import { fetch } from "undici";
import {
	describeProxy,
	dispatcherFor,
	closeDispatchers,
	resolveProxy,
	resolveRepoProxy,
	validateProxyUrl,
	type ProxyResolution,
} from "../../src/net/proxy.ts";
import { DirectError } from "../../src/domain/errors.ts";
import { DEFAULT_KEY_POLICY, type Connection, type ProxyConfig } from "../../src/domain/types.ts";
import { makeRepoEnv, startForwardProxy } from "../pipeline/helpers.ts";

function conn(proxy: Connection["proxy"]): Connection {
	return {
		id: "work",
		providerId: "nvidia",
		label: "Work",
		keyPolicy: DEFAULT_KEY_POLICY,
		proxy,
	};
}

const GLOBAL: ProxyConfig = { url: "http://global-host:3128", credentialRef: null };
const NO_SECRET = () => {
	throw new Error("readSecret must not be called");
};

test("inherit uses global", () => {
	const refs: string[] = [];
	const r = resolveProxy(
		conn("inherit"),
		{ url: "http://global-host:3128", credentialRef: "proxy-secret" },
		(ref) => {
			refs.push(ref);
			return "alice:s3cret";
		},
	);
	assert.deepEqual(refs, ["proxy-secret"]);
	assert.deepEqual(r, {
		kind: "proxy",
		url: "http://global-host:3128/",
		authorization: `Basic ${Buffer.from("alice:s3cret", "utf8").toString("base64")}`,
	});
});

test("direct bypasses global", () => {
	const r = resolveProxy(conn("direct"), GLOBAL, NO_SECRET);
	assert.deepEqual(r, { kind: "direct" });
});

test("per-connection url overrides global", () => {
	const r = resolveProxy(conn("http://cu:cp@conn-host:9000"), GLOBAL, NO_SECRET);
	assert.deepEqual(r, {
		kind: "proxy",
		url: "http://conn-host:9000/",
		authorization: `Basic ${Buffer.from("cu:cp", "utf8").toString("base64")}`,
	});
});

test("inherit with no global is direct", () => {
	const r = resolveProxy(conn("inherit"), null, NO_SECRET);
	assert.deepEqual(r, { kind: "direct" });
});

test("socks rejected", () => {
	for (const bad of ["socks5://h:1", "socks5h://h:1", "ftp://h:1", "not a url", ""]) {
		assert.throws(
			() => validateProxyUrl(bad),
			(e) => e instanceof DirectError && e.status === 400 && e.code === "INVALID_REQUEST",
			bad,
		);
	}
	assert.throws(
		() => resolveProxy(conn("socks5://h:1"), null, NO_SECRET),
		(e) => e instanceof DirectError && e.status === 400,
	);
});

test("describeProxy hides credentials", () => {
	assert.equal(describeProxy({ kind: "direct" }), "direct");
	const described = describeProxy({
		kind: "proxy",
		url: "http://u:p@h:8080",
		authorization: "Basic eA==",
	});
	assert.equal(described, "http://h:8080/");
	assert.ok(!described.includes("u:p"));
});

test("dispatches through a real local proxy", async (t) => {
	let proxyHits = 0;

	const upstream = http.createServer((_req, res) => {
		res.writeHead(200, { "content-type": "text/plain" });
		res.end("upstream-ok");
	});
	await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
	const upstreamPort = (upstream.address() as AddressInfo).port;

	const proxy = http.createServer((req, res) => {
		proxyHits += 1;
		const target = new URL(req.url ?? "");
		const forward = http.request(
			{
				host: target.hostname,
				port: target.port,
				path: `${target.pathname}${target.search}`,
				method: req.method,
				headers: req.headers,
			},
			(proxyRes) => {
				res.writeHead(proxyRes.statusCode ?? 502, proxyRes.headers);
				proxyRes.pipe(res);
			},
		);
		forward.on("error", () => {
			res.writeHead(502);
			res.end();
		});
		req.pipe(forward);
	});
	proxy.on("connect", (req, clientSocket, head) => {
		proxyHits += 1;
		const [host, port] = (req.url ?? "").split(":");
		const upstreamSocket = net.connect(Number(port), host, () => {
			clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
			if (head.length > 0) upstreamSocket.write(head);
			upstreamSocket.pipe(clientSocket);
			clientSocket.pipe(upstreamSocket);
		});
		upstreamSocket.on("error", () => clientSocket.destroy());
	});
	await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
	const proxyPort = (proxy.address() as AddressInfo).port;

	t.after(async () => {
		await closeDispatchers();
		proxy.closeAllConnections();
		upstream.closeAllConnections();
		await new Promise((resolve) => proxy.close(resolve));
		await new Promise((resolve) => upstream.close(resolve));
	});

	const resolution: ProxyResolution = {
		kind: "proxy",
		url: `http://127.0.0.1:${proxyPort}`,
		authorization: null,
	};
	const dispatcher = dispatcherFor(resolution);
	assert.ok(dispatcher);
	assert.equal(dispatcherFor(resolution), dispatcher, "agents are cached per resolution");

	const res = await fetch(`http://127.0.0.1:${upstreamPort}/hello`, { dispatcher });
	assert.equal(res.status, 200);
	assert.equal(await res.text(), "upstream-ok");
	assert.equal(proxyHits, 1);
});

test("proxied request authenticates with sealed per-connection credentials", async (t) => {
	const env = makeRepoEnv();
	t.after(() => {
		env.cleanup();
	});

	const expectedAuth = `Basic ${Buffer.from("user:s3cr3t-pw", "utf8").toString("base64")}`;
	const proxy = await startForwardProxy({ expectAuth: expectedAuth });
	const upstream = http.createServer((_req, res) => {
		res.writeHead(200, { "content-type": "text/plain" });
		res.end("upstream-ok");
	});
	await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
	const upstreamPort = (upstream.address() as AddressInfo).port;

	t.after(async () => {
		await closeDispatchers();
		await proxy.close();
		upstream.closeAllConnections();
		await new Promise((resolve) => upstream.close(resolve));
	});

	env.repo.putSealedSetting("proxy.cred.conn.nvidia/work", "user:s3cr3t-pw");
	const c = conn(`http://127.0.0.1:${proxy.port}`);

	const resolution = resolveRepoProxy(env.repo, c);
	assert.equal(resolution.kind, "proxy");
	const res = await fetch(`http://127.0.0.1:${upstreamPort}/hello`, {
		dispatcher: dispatcherFor(resolution),
	});
	assert.equal(res.status, 200);
	assert.equal(await res.text(), "upstream-ok");
	assert.ok(proxy.seenAuth.includes(expectedAuth));

	env.repo.putSealedSetting("proxy.cred.conn.nvidia/work", "user:wrong-pw");
	const bad = resolveRepoProxy(env.repo, c);
	// undici tunnels through CONNECT, so a proxy 407 rejects the fetch.
	await assert.rejects(
		fetch(`http://127.0.0.1:${upstreamPort}/hello`, {
			dispatcher: dispatcherFor(bad),
		}),
		(err: unknown) => {
			let cur: unknown = err;
			while (cur instanceof Error) {
				if (cur.message.includes("407")) return true;
				cur = cur.cause;
			}
			return false;
		},
	);
});

test("malformed userinfo encoding is a 400, not a crash", () => {
	const conn = { id: "c", providerId: "p", label: "c", keyPolicy: { strategy: "fill-first" as const, stickyLimit: 3, cooldownMs: 60_000, retryDelayMs: 0 }, proxy: "http://u:%E0%A4%A@h:8080" };
	assert.throws(
		() => resolveProxy(conn, null, () => ""),
		(err: unknown) => err instanceof DirectError && err.status === 400 && !String(err.message).includes("%E0"),
	);
});
