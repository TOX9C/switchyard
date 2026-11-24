import { test } from "node:test";
import assert from "node:assert/strict";
import type { Repo } from "../../src/storage/repo.ts";
import { addConnection, addProvider } from "../pipeline/helpers.ts";
import { makeHttpEnv, postJson } from "./helpers.ts";

function seedRoutableNoKeys(repo: Repo) {
	addProvider(repo, { id: "nvidia" });
	addConnection(repo, { providerId: "nvidia", id: "main" });
}

test("rejects unknown host", async (t) => {
	const env = await makeHttpEnv();
	t.after(() => env.cleanup());
	for (const path of ["/v1/models", "/api/overview", "/"]) {
		const res = await env.app.inject({
			method: "GET",
			url: path,
			headers: { host: "evil.example" },
		});
		assert.equal(res.statusCode, 421, path);
		assert.equal(res.json().error.code, "MISDIRECTED_HOST");
	}
});

test("allows tailnet host from env", async (t) => {
	const env = await makeHttpEnv({ allowedHosts: ["apollo.tail1234.ts.net"] });
	t.after(() => env.cleanup());
	const ok = await env.app.inject({
		method: "GET",
		url: "/v1/models",
		headers: { host: "apollo.tail1234.ts.net" },
	});
	assert.equal(ok.statusCode, 200);
	const bad = await env.app.inject({
		method: "GET",
		url: "/v1/models",
		headers: { host: "other.tail1234.ts.net" },
	});
	assert.equal(bad.statusCode, 421);
});

test("rejects cross-site mutation", async (t) => {
	const env = await makeHttpEnv();
	t.after(() => env.cleanup());
	const body = { model: "x/y/z" };

	const fetchSite = await env.app.inject({
		method: "POST",
		url: "/v1/chat/completions",
		headers: {
			"content-type": "application/json",
			"sec-fetch-site": "cross-site",
		},
		payload: body,
	});
	assert.equal(fetchSite.statusCode, 403);

	const origin = await env.app.inject({
		method: "POST",
		url: "/v1/chat/completions",
		headers: {
			"content-type": "application/json",
			origin: "https://evil.example",
		},
		payload: body,
	});
	assert.equal(origin.statusCode, 403);

	// CLI clients send neither header: the guard lets the request through to
	// normal validation (provider x does not exist -> 404).
	const cli = await env.app.inject({
		method: "POST",
		url: "/v1/chat/completions",
		headers: { "content-type": "application/json" },
		payload: body,
	});
	assert.equal(cli.statusCode, 404);
	assert.equal(cli.json().error.code, "PROVIDER_NOT_FOUND");

	// Safe methods are never blocked by fetch metadata.
	const get = await env.app.inject({
		method: "GET",
		url: "/v1/models",
		headers: { "sec-fetch-site": "cross-site", origin: "https://evil.example" },
	});
	assert.equal(get.statusCode, 200);
});

test("v1 also rejects cross-site", async (t) => {
	const env = await makeHttpEnv();
	t.after(() => env.cleanup());
	for (const path of ["/v1/responses", "/v1/messages"]) {
		const res = await postJson(env.base, path, { model: "x/y/z" }, {
			"sec-fetch-site": "cross-site",
		});
		assert.equal(res.status, 403, path);
	}
});

test("authorization header ignored and never logged", async (t) => {
	const env = await makeHttpEnv();
	t.after(() => env.cleanup());
	const res = await postJson(
		env.base,
		"/v1/chat/completions",
		{ model: "not-a-route" },
		{ authorization: "Bearer CLIENT-TOKEN-XYZ" },
	);
	assert.equal(res.status, 400);
	const text = await res.text();
	assert.ok(!text.includes("CLIENT-TOKEN-XYZ"));
	assert.ok(!JSON.stringify(env.logs.snapshot()).includes("CLIENT-TOKEN-XYZ"));
});

test("forwarded-for trusted only from loopback", async (t) => {
	const env = await makeHttpEnv({ seed: seedRoutableNoKeys });
	t.after(() => env.cleanup());

	// A routed request with no eligible keys still produces a log row, which is
	// where the client label lands.
	const withFwd = await postJson(
		env.base,
		"/v1/chat/completions",
		{ model: "nvidia@main/m", messages: [] },
		{ "x-forwarded-for": "100.64.0.9, 10.1.2.3" },
	);
	assert.equal(withFwd.status, 503);

	const plain = await postJson(env.base, "/v1/chat/completions", {
		model: "nvidia@main/m",
		messages: [],
	});
	assert.equal(plain.status, 503);

	const clients = env.logs.snapshot().map((e) => e.client).sort();
	assert.deepEqual(clients, ["100.64.0.9", "local"]);
});
