import assert from "node:assert/strict";
import { test } from "node:test";
import { buildServer, isAllowedRequest } from "../../src/http/server.ts";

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

test("isAllowedRequest refuses non-loopback remote addresses", () => {
	const allowedHosts = ["100.64.1.2", "apollo.tail1234.ts.net"];
	assert.equal(
		isAllowedRequest({ ip: "100.64.1.2", host: "100.64.1.2:20128" }, allowedHosts),
		true,
	);
	assert.equal(
		isAllowedRequest({ ip: "100.64.1.3", host: "apollo.tail1234.ts.net" }, allowedHosts),
		false,
	);
	assert.equal(
		isAllowedRequest({ ip: "192.168.1.10", host: "apollo.tail1234.ts.net" }, allowedHosts),
		false,
	);
});
