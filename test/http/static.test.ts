import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { test } from "node:test";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../../src/http/app.ts";
import { createCallRecorder } from "../../src/logs/recorder.ts";
import { createBindingCache } from "../../src/routing/bindings.ts";
import { openDb } from "../../src/storage/db.ts";
import { loadSecretBox } from "../../src/storage/secrets.ts";
import { TEST_SECRET_ENV } from "../pipeline/helpers.ts";

async function makeApp(t: TestContext): Promise<{ app: FastifyInstance }> {
	const dir = mkdtempSync(join(tmpdir(), "switchyard-static-app-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const uiDir = join(dir, "ui");
	mkdirSync(join(uiDir, "assets"), { recursive: true });
	writeFileSync(join(uiDir, "index.html"), "<!doctype html><title>ui</title>");
	writeFileSync(join(uiDir, "assets", "app.abc123.js"), "console.log(1)");
	writeFileSync(join(uiDir, "assets", "site.css"), "body{}");
	writeFileSync(join(uiDir, "assets", "ui.woff2"), "font fixture");
	writeFileSync(join(uiDir, "assets", "blob"), "asset fixture");
	writeFileSync(join(uiDir, "site.webmanifest"), '{"name":"Switchyard"}');
	const db = openDb(join(dir, "switchyard.sqlite"));
	t.after(() => db.close());
	const dataDir = join(dir, "data");
	const app = await buildApp({
		db,
		secrets: loadSecretBox(TEST_SECRET_ENV),
		dataDir,
		uiDir,
		executors: new Map(),
		recorder: createCallRecorder({ db, dataDir }),
		bindings: createBindingCache({ ttlMs: () => 300_000 }),
	});
	t.after(() => app.close());
	return { app };
}

test("static plugin serves index, assets and SPA fallback", async (t) => {
	const { app } = await makeApp(t);
	const index = await app.inject({ method: "GET", url: "/" });
	assert.equal(index.statusCode, 200);
	assert.match(index.headers["content-type"] as string, /text\/html/);
	assert.equal(index.headers["cache-control"], "no-cache");
	assert.match(index.body, /<title>ui<\/title>/);

	const js = await app.inject({ method: "GET", url: "/assets/app.abc123.js" });
	assert.equal(js.statusCode, 200);
	assert.match(js.headers["content-type"] as string, /javascript/);
	assert.equal(js.headers["cache-control"], "public, max-age=31536000, immutable");
	assert.equal(js.body, "console.log(1)");

	for (const [url, type, body] of [
		["/assets/site.css", "text/css; charset=utf-8", "body{}"],
		["/assets/ui.woff2", "font/woff2", "font fixture"],
		["/assets/blob", "application/octet-stream", "asset fixture"],
	] as const) {
		const asset = await app.inject({ method: "GET", url });
		assert.equal(asset.statusCode, 200);
		assert.equal(asset.headers["content-type"], type);
		assert.equal(asset.headers["cache-control"], "public, max-age=31536000, immutable");
		assert.equal(asset.body, body);
	}

	const manifest = await app.inject({ method: "GET", url: "/site.webmanifest" });
	assert.equal(manifest.statusCode, 200);
	assert.match(manifest.headers["content-type"] as string, /manifest\+json/);
	assert.equal(manifest.headers["cache-control"], "no-cache");

	const spa = await app.inject({ method: "GET", url: "/some/deep/route.v2" });
	assert.equal(spa.statusCode, 200);
	assert.match(spa.headers["content-type"] as string, /text\/html/);
	assert.equal(spa.headers["cache-control"], "no-cache");
	assert.match(spa.body, /<title>ui<\/title>/);
});

test("static plugin returns 404 instead of HTML for missing assets", async (t) => {
	const { app } = await makeApp(t);
	for (const url of [
		"/missing.js",
		"/missing%2Emjs?v=1",
		"/missing.CSS",
		"/missing.woff",
		"/missing.woff2",
		"/missing.ttf",
		"/missing.otf",
		"/assets/missing",
		"/assets/missing.bin",
		"/assets/",
	]) {
		const res = await app.inject({ method: "GET", url });
		assert.equal(res.statusCode, 404, url);
		assert.match(res.headers["content-type"] as string, /application\/json/, url);
	}
});

test("static plugin never shadows /api, /v1 or /health", async (t) => {
	const { app } = await makeApp(t);
	for (const url of ["/api/nope", "/v1/nope", "/health"]) {
		const res = await app.inject({ method: "GET", url });
		assert.doesNotMatch(res.body, /<title>ui<\/title>/, url);
		assert.doesNotMatch(res.headers["content-type"] as string, /text\/html/, url);
	}
	for (const url of ["/api/nope", "/v1/nope"]) {
		const res = await app.inject({ method: "GET", url });
		assert.equal(res.statusCode, 404, url);
	}
	const api = await app.inject({ method: "GET", url: "/api/logs" });
	assert.equal(api.statusCode, 200);
	assert.match(api.headers["content-type"] as string, /application\/json/);
});
