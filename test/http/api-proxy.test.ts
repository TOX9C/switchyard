import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import type { Repo } from "../../src/storage/repo.ts";
import { closeDispatchers, resolveRepoProxy } from "../../src/net/proxy.ts";
import { addConnection, addProvider, startForwardProxy } from "../pipeline/helpers.ts";
import { makeHttpEnv, postJson, putJson, type HttpEnv } from "./helpers.ts";

const GLOBAL_URL = "http://user:s3cr3t-pw@127.0.0.1:8888";
const CONN_URL = "http://cu:hunter2@127.0.0.1:9999";

function seed(repo: Repo): void {
	addProvider(repo, { id: "nvidia", name: "NVIDIA NIM" });
	addConnection(repo, { providerId: "nvidia", id: "work", label: "Work", proxy: "inherit" });
	addConnection(repo, { providerId: "nvidia", id: "home", label: "Home", proxy: "inherit" });
}

async function seededEnv(): Promise<HttpEnv> {
	return makeHttpEnv({ seed });
}

function rawScan(env: HttpEnv): string {
	const settings = env.db.prepare("SELECT * FROM settings").all();
	const connections = env.db.prepare("SELECT * FROM connections").all();
	return JSON.stringify([...settings, ...connections]);
}

test("proxy credentials are sealed at rest", async (t) => {
	const env = await seededEnv();
	t.after(() => env.cleanup());

	const putGlobal = await putJson(env.base, "/api/proxy", {
		global: { url: GLOBAL_URL },
	});
	assert.equal(putGlobal.status, 200);
	const putConn = await putJson(env.base, "/api/proxy/connections/nvidia/work", {
		proxy: CONN_URL,
	});
	assert.equal(putConn.status, 200);

	assert.equal(env.repo.readSealedSetting("proxy.cred.global"), "user:s3cr3t-pw");
	assert.equal(
		env.repo.readSealedSetting("proxy.cred.conn.nvidia/work"),
		"cu:hunter2",
	);

	const blob = rawScan(env);
	for (const secret of ["s3cr3t-pw", "hunter2", "user:s3cr3t-pw", "cu:hunter2"]) {
		assert.ok(!blob.includes(secret), `raw scan leaked ${secret}`);
	}

	const global = env.repo.getSetting<{ url: string; credentialRef: string | null }>(
		"proxy.global",
	);
	assert.ok(global !== null);
	assert.equal(global.url, "http://127.0.0.1:8888/");
	assert.equal(global.credentialRef, "proxy.cred.global");

	const work = env.repo.listConnections("nvidia").find((c) => c.id === "work");
	assert.equal(work?.proxy, "http://127.0.0.1:9999/");
	assert.ok(!work?.proxy.includes("@"));
});

test("get proxy never returns passwords", async (t) => {
	const env = await seededEnv();
	t.after(() => env.cleanup());

	await putJson(env.base, "/api/proxy", { global: { url: GLOBAL_URL } });
	await putJson(env.base, "/api/proxy/connections/nvidia/work", { proxy: CONN_URL });

	const res = await fetch(`${env.base}/api/proxy`);
	assert.equal(res.status, 200);
	const body = (await res.json()) as {
		global: { url: string; hasCredentials: boolean } | null;
		connections: {
			providerId: string;
			connectionId: string;
			label: string;
			proxy: string;
			hasCredentials: boolean;
		}[];
	};
	assert.deepEqual(body.global, {
		url: "http://127.0.0.1:8888/",
		hasCredentials: true,
	});
	assert.equal(body.connections.length, 2);
	const work = body.connections.find((c) => c.connectionId === "work");
	const home = body.connections.find((c) => c.connectionId === "home");
	assert.deepEqual(work, {
		providerId: "nvidia",
		connectionId: "work",
		label: "Work",
		proxy: "http://127.0.0.1:9999/",
		hasCredentials: true,
	});
	assert.deepEqual(home, {
		providerId: "nvidia",
		connectionId: "home",
		label: "Home",
		proxy: "inherit",
		hasCredentials: false,
	});
	const text = JSON.stringify(body);
	for (const secret of ["s3cr3t-pw", "hunter2"]) {
		assert.ok(!text.includes(secret));
	}
});

test("bulk proxy edit sets every connection of a provider", async (t) => {
	const env = await seededEnv();
	t.after(() => env.cleanup());

	const res = await postJson(env.base, "/api/proxy/bulk", {
		providerId: "nvidia",
		proxy: "http://bu:lk-pw@127.0.0.1:7777",
	});
	assert.equal(res.status, 200);
	assert.deepEqual(await res.json(), { updated: 2 });

	for (const id of ["work", "home"]) {
		assert.equal(
			env.repo.readSealedSetting(`proxy.cred.conn.nvidia/${id}`),
			"bu:lk-pw",
		);
	}
	const blob = rawScan(env);
	assert.ok(!blob.includes("lk-pw"));

	const list = await (await fetch(`${env.base}/api/proxy`)).json() as {
		connections: { connectionId: string; proxy: string; hasCredentials: boolean }[];
	};
	for (const c of list.connections) {
		assert.equal(c.proxy, "http://127.0.0.1:7777/");
		assert.equal(c.hasCredentials, true);
	}

	const direct = await postJson(env.base, "/api/proxy/bulk", {
		providerId: "nvidia",
		proxy: "direct",
	});
	assert.deepEqual(await direct.json(), { updated: 2 });
	assert.equal(env.repo.readSealedSetting("proxy.cred.conn.nvidia/work"), null);
	assert.equal(env.repo.readSealedSetting("proxy.cred.conn.nvidia/home"), null);
});

test("switching to direct deletes sealed proxy credentials", async (t) => {
	const env = await seededEnv();
	t.after(() => env.cleanup());

	await putJson(env.base, "/api/proxy/connections/nvidia/work", { proxy: CONN_URL });
	await putJson(env.base, "/api/proxy/connections/nvidia/home", { proxy: CONN_URL });
	assert.notEqual(env.repo.readSealedSetting("proxy.cred.conn.nvidia/work"), null);

	const toDirect = await putJson(env.base, "/api/proxy/connections/nvidia/work", {
		proxy: "direct",
	});
	assert.equal(toDirect.status, 200);
	assert.equal(env.repo.readSealedSetting("proxy.cred.conn.nvidia/work"), null);

	const toInherit = await putJson(env.base, "/api/proxy/connections/nvidia/home", {
		proxy: "inherit",
	});
	assert.equal(toInherit.status, 200);
	assert.equal(env.repo.readSealedSetting("proxy.cred.conn.nvidia/home"), null);

	const list = (await (await fetch(`${env.base}/api/proxy`)).json()) as {
		connections: { connectionId: string; proxy: string; hasCredentials: boolean }[];
	};
	for (const c of list.connections) {
		assert.equal(c.hasCredentials, false);
	}
});

test("socks proxy is rejected", async (t) => {
	const env = await seededEnv();
	t.after(() => env.cleanup());

	for (const bad of ["socks5://h:1", "socks5h://h:1", "ftp://h:1", "not a url"]) {
		const g = await putJson(env.base, "/api/proxy", { global: { url: bad } });
		assert.equal(g.status, 400, bad);
		const c = await putJson(env.base, "/api/proxy/connections/nvidia/work", {
			proxy: bad,
		});
		assert.equal(c.status, 400, bad);
		const b = await postJson(env.base, "/api/proxy/bulk", {
			providerId: "nvidia",
			proxy: bad,
		});
		assert.equal(b.status, 400, bad);
	}
	assert.equal(env.repo.getSetting("proxy.global"), null);
});

test("malformed proxy userinfo encoding is a 400", async (t) => {
	const env = await seededEnv();
	t.after(() => env.cleanup());

	const res = await putJson(env.base, "/api/proxy", {
		global: { url: "http://u:%E0%A4%A@h:8080" },
	});
	assert.equal(res.status, 400);
	const body = (await res.json()) as { error: { code: string } };
	assert.equal(body.error.code, "INVALID_REQUEST");
});

test("unknown connection is a 404", async (t) => {
	const env = await seededEnv();
	t.after(() => env.cleanup());

	const res = await putJson(env.base, "/api/proxy/connections/nvidia/nope", {
		proxy: "direct",
	});
	assert.equal(res.status, 404);
});

test("proxy test reaches provider directly and through sealed credentials", async (t) => {
	const upstream = http.createServer((_req, res) => {
		res.writeHead(200, { "content-type": "text/plain" });
		res.end("ok");
	});
	await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
	const upstreamPort = (upstream.address() as AddressInfo).port;
	const upstreamUrl = `http://127.0.0.1:${upstreamPort}`;

	const expectedAuth = `Basic ${Buffer.from("user:s3cr3t-pw", "utf8").toString("base64")}`;
	const proxy = await startForwardProxy({ expectAuth: expectedAuth });
	t.after(async () => {
		await closeDispatchers();
		await proxy.close();
		upstream.closeAllConnections();
		await new Promise((resolve) => upstream.close(resolve));
	});

	const env = await makeHttpEnv({
		seed: (repo) => {
			seed(repo);
			repo.upsertProvider({
				id: "nvidia",
				name: "NVIDIA NIM",
				kind: "openai-compatible",
				baseUrl: upstreamUrl,
				defaultUpstreamProtocol: "openai-chat",
			});
		},
	});
	t.after(() => env.cleanup());

	const direct = await postJson(env.base, "/api/proxy/test", {
		providerId: "nvidia",
		connectionId: "work",
	});
	assert.equal(direct.status, 200);
	const directBody = (await direct.json()) as {
		ok: boolean;
		route: string;
		status: number | null;
		error: string | null;
	};
	assert.deepEqual(directBody, { ok: true, route: "direct", status: 200, error: null });

	const viaProxy = await putJson(env.base, "/api/proxy/connections/nvidia/work", {
		proxy: `http://user:s3cr3t-pw@127.0.0.1:${proxy.port}`,
	});
	assert.equal(viaProxy.status, 200);

	const proxied = await postJson(env.base, "/api/proxy/test", {
		providerId: "nvidia",
		connectionId: "work",
	});
	assert.equal(proxied.status, 200);
	const proxiedBody = (await proxied.json()) as typeof directBody;
	assert.equal(proxiedBody.ok, true);
	assert.equal(proxiedBody.status, 200);
	assert.equal(proxiedBody.error, null);
	assert.equal(proxiedBody.route, `http://127.0.0.1:${proxy.port}/`);
	assert.ok(!proxiedBody.route.includes("s3cr3t"));
	assert.ok(proxy.seenAuth.includes(expectedAuth));

	const missing = await postJson(env.base, "/api/proxy/test", {
		providerId: "nvidia",
		connectionId: "nope",
	});
	assert.equal(missing.status, 404);
});

test("cross-site guard applies to proxy mutations", async (t) => {
	const env = await seededEnv();
	t.after(() => env.cleanup());

	const mutations: [string, unknown][] = [
		["PUT", "/api/proxy"],
		["PUT", "/api/proxy/connections/nvidia/work"],
		["POST", "/api/proxy/bulk"],
		["POST", "/api/proxy/test"],
	];
	for (const [method, path] of mutations) {
		const res = await fetch(`${env.base}${path}`, {
			method,
			headers: {
				"content-type": "application/json",
				"sec-fetch-site": "cross-site",
			},
			body: JSON.stringify({}),
		});
		assert.equal(res.status, 403, `${method} ${path}`);
		const evil = await fetch(`${env.base}${path}`, {
			method,
			headers: {
				"content-type": "application/json",
				origin: "https://evil.example",
			},
			body: JSON.stringify({}),
		});
		assert.equal(evil.status, 403, `${method} ${path} origin`);
	}

	const ok = await putJson(env.base, "/api/proxy", { global: null });
	assert.equal(ok.status, 200);
	const get = await fetch(`${env.base}/api/proxy`, {
		headers: { "sec-fetch-site": "cross-site" },
	});
	assert.equal(get.status, 200);
});

test("changing a connection proxy elsewhere never reuses the old sealed password", async (t) => {
	const env = await seededEnv();
	t.after(() => env.cleanup());
	const ref = "proxy.cred.conn.nvidia/work";
	const work = () => env.repo.listConnections("nvidia").find((c) => c.id === "work")!;

	await putJson(env.base, "/api/proxy/connections/nvidia/work", { proxy: CONN_URL });
	assert.notEqual(env.repo.readSealedSetting(ref), null);

	// A label-only edit keeps the proxy and its sealed credentials.
	const relabel = await putJson(env.base, "/api/providers/nvidia/connections/work", { label: "Work 2" });
	assert.equal(relabel.status, 200);
	assert.notEqual(env.repo.readSealedSetting(ref), null);

	// Pointing the connection at a different proxy drops the old password.
	const moved = await putJson(env.base, "/api/providers/nvidia/connections/work", {
		proxy: "http://127.0.0.1:7777",
	});
	assert.equal(moved.status, 200);
	assert.equal(env.repo.readSealedSetting(ref), null);
	const r = resolveRepoProxy(env.repo, work());
	assert.equal(r.kind, "proxy");
	assert.equal(r.kind === "proxy" ? r.authorization : "x", null);

	// Deleting a connection removes its sealed proxy credentials too.
	await putJson(env.base, "/api/proxy/connections/nvidia/home", { proxy: CONN_URL });
	const del = await fetch(`${env.base}/api/providers/nvidia/connections/home`, { method: "DELETE" });
	assert.equal(del.status, 200);
	assert.equal(env.repo.readSealedSetting("proxy.cred.conn.nvidia/home"), null);
});
