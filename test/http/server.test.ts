import assert from "node:assert/strict";
import { test } from "node:test";
import { loadConfig } from "../../src/config.ts";
import { buildServer, checkRequest, MAX_BODY_BYTES, MAX_CONFIGURABLE_BODY_BYTES } from "../../src/http/server.ts";
import { SOCKET_PAYLOAD_LIMIT } from "../../src/providers/codex-socket.ts";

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

test("JSON bodies above the old 64 MiB cap are accepted by default", async () => {
	assert.equal(MAX_BODY_BYTES, 256 * 1024 * 1024);
	assert.equal(SOCKET_PAYLOAD_LIMIT, MAX_BODY_BYTES);
	const app = buildServer();
	app.post("/echo-size", async (request) => {
		const body = request.body as { audio: string };
		return { chars: body.audio.length };
	});
	const chars = 66 * 1024 * 1024;
	const payload = `{"audio":"${"a".repeat(chars)}"}`;
	const response = await app.inject({
		method: "POST",
		url: "/echo-size",
		headers: { host: "127.0.0.1:20128", "content-type": "application/json" },
		payload,
	});
	assert.equal(response.statusCode, 200);
	assert.deepEqual(response.json(), { chars });
	await app.close();
});

test("bodies exceeding bodyLimit return 413 and log a warning", async (t) => {
	const warnings: string[] = [];
	const origWarn = console.warn;
	console.warn = (...args: unknown[]) => {
		warnings.push(args.map(String).join(" "));
	};
	t.after(() => {
		console.warn = origWarn;
	});
	const app = buildServer({ bodyLimit: 1024 });
	t.after(() => app.close());
	app.post("/v1/responses", async () => ({ ok: true }));
	const payload = JSON.stringify({ data: "x".repeat(2048) });
	const response = await app.inject({
		method: "POST",
		url: "/v1/responses",
		headers: {
			host: "127.0.0.1:20128",
			"content-type": "application/json",
			"content-length": String(Buffer.byteLength(payload)),
		},
		payload,
	});
	assert.equal(response.statusCode, 413);
	assert.equal(response.json().code, "FST_ERR_CTP_BODY_TOO_LARGE");
	assert.equal(warnings.length, 1);
	assert.match(warnings[0] ?? "", /413 body too large on POST \/v1\/responses/);
	assert.match(warnings[0] ?? "", /limit=1024/);
});

test("loadConfig parses SWITCHYARD_MAX_BODY_BYTES with bounds", () => {
	assert.equal(loadConfig({}).maxBodyBytes, MAX_BODY_BYTES);
	assert.equal(loadConfig({ SWITCHYARD_MAX_BODY_BYTES: "134217728" }).maxBodyBytes, 134217728);
	assert.throws(() => loadConfig({ SWITCHYARD_MAX_BODY_BYTES: "0" }), /SWITCHYARD_MAX_BODY_BYTES/);
	assert.throws(
		() => loadConfig({ SWITCHYARD_MAX_BODY_BYTES: String(MAX_CONFIGURABLE_BODY_BYTES + 1) }),
		/SWITCHYARD_MAX_BODY_BYTES/,
	);
	assert.throws(() => loadConfig({ SWITCHYARD_MAX_BODY_BYTES: "not-a-number" }), /SWITCHYARD_MAX_BODY_BYTES/);
});
