import assert from "node:assert/strict";
import { test } from "node:test";
import { buildServer, checkRequest } from "../../src/http/server.ts";

test("health returns ok", async () => {
	const app = buildServer();
	const response = await app.inject({
		method: "GET",
		url: "/health",
		headers: { host: "127.0.0.1:20128" },
	});
	assert.equal(response.statusCode, 200);
	assert.deepEqual(response.json(), { ok: true });
	await app.close();
});

test("guard allows loopback and configured tailscale host", async () => {
	const app = buildServer({ allowedHosts: ["apollo.tail1234.ts.net"] });
	for (const host of ["localhost:20128", "127.0.0.1:20128", "[::1]:20128", "apollo.tail1234.ts.net"]) {
		const response = await app.inject({ method: "GET", url: "/health", headers: { host } });
		assert.equal(response.statusCode, 200, host);
	}
	await app.close();
});

test("guard refuses other hosts", async () => {
	const app = buildServer({ allowedHosts: ["apollo.tail1234.ts.net"] });
	for (const host of ["evil.example", "other.tail1234.ts.net", "apollo.tail1234.ts.net.evil.example"]) {
		const response = await app.inject({ method: "GET", url: "/health", headers: { host } });
		assert.equal(response.statusCode, 421, host);
		assert.equal(response.json().error.code, "MISDIRECTED_HOST");
	}
	await app.close();
});

test("the source address does not matter: Docker forwards every request from its gateway", () => {
	const allowed = ["apollo.tail1234.ts.net"];
	const get = (host: string) => checkRequest({ method: "GET", host, fetchSite: undefined, origin: undefined }, allowed);
	assert.equal(get("127.0.0.1:20128"), "ok");
	assert.equal(get("apollo.tail1234.ts.net"), "ok");
	assert.equal(get("192.168.215.1:20128"), "misdirected");
});

test("cross-site browser writes are refused, same-origin and non-browser writes pass", () => {
	const allowed = ["apollo.tail1234.ts.net"];
	const post = (fetchSite: string | undefined, origin: string | undefined) =>
		checkRequest({ method: "POST", host: "127.0.0.1:20128", fetchSite, origin }, allowed);
	assert.equal(post(undefined, undefined), "ok");
	assert.equal(post("same-origin", "http://127.0.0.1:20128"), "ok");
	assert.equal(post("cross-site", "https://evil.example"), "cross-site");
	assert.equal(post(undefined, "https://evil.example"), "cross-site");
	assert.equal(post("same-site", "https://apollo.tail1234.ts.net"), "cross-site");
	assert.equal(post(undefined, "https://apollo.tail1234.ts.net"), "ok");
});

test("JSON bodies above Fastify's 1 MiB default are accepted", async () => {
	const app = buildServer();
	app.post("/echo-size", async (request) => ({ bytes: JSON.stringify(request.body).length }));
	const payload = JSON.stringify({ messages: [{ role: "user", content: "x".repeat(5 * 1024 * 1024) }] });
	const response = await app.inject({
		method: "POST",
		url: "/echo-size",
		headers: { host: "127.0.0.1:20128", "content-type": "application/json" },
		payload,
	});
	assert.equal(response.statusCode, 200);
	await app.close();
});
