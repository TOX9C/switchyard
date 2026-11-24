import { test } from "node:test";
import assert from "node:assert/strict";
import { get } from "node:http";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { makeHttpEnv } from "./helpers.ts";

function makeUiDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "od-ui-"));
	mkdirSync(join(dir, "assets"), { recursive: true });
	writeFileSync(join(dir, "index.html"), "<!doctype html><title>od</title>");
	writeFileSync(join(dir, "assets", "app.js"), "console.log(1)");
	writeFileSync(join(dir, "secret.txt"), "ui-root-secret");
	return dir;
}

// fetch() normalizes dot segments before they hit the wire, so traversal
// probes go through a raw request that preserves the path.
function rawGet(port: number, path: string): Promise<{ status: number; body: string }> {
	return new Promise((resolve, reject) => {
		const req = get({ host: "127.0.0.1", port, path }, (res) => {
			const chunks: Buffer[] = [];
			res.on("data", (c: Buffer) => chunks.push(c));
			res.on("end", () =>
				resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString() }),
			);
		});
		req.on("error", reject);
	});
}

test("static ui serves index and assets, rejects path traversal", async (t) => {
	const uiDir = makeUiDir();
	t.after(() => rmSync(uiDir, { recursive: true, force: true }));
	const env = await makeHttpEnv({ uiDir });
	t.after(() => env.cleanup());

	const index = await fetch(`${env.base}/`);
	assert.equal(index.status, 200);
	assert.match(index.headers.get("content-type") ?? "", /text\/html/);
	assert.equal(index.headers.get("cache-control"), "no-cache");
	assert.ok((await index.text()).includes("od"));

	const asset = await fetch(`${env.base}/assets/app.js`);
	assert.equal(asset.status, 200);
	assert.equal(
		asset.headers.get("cache-control"),
		"public, max-age=31536000, immutable",
	);
	assert.equal(await asset.text(), "console.log(1)");

	// Traversal that escapes dist/ui must not serve anything, even when the
	// target file exists.
	const outside = join(env.dir, "direct.sqlite");
	const rel = relative(uiDir, outside);
	const trav = await rawGet(env.port, `/assets/${rel}`);
	assert.equal(trav.status, 404);
	assert.ok(!trav.body.includes("SQLite"));

	const trav2 = await rawGet(env.port, "/assets/../../etc/passwd");
	assert.equal(trav2.status, 404);

	const missing = await fetch(`${env.base}/assets/nope.js`);
	assert.equal(missing.status, 404);
});

test("static ui absent returns 404 json", async (t) => {
	const empty = mkdtempSync(join(tmpdir(), "od-ui-empty-"));
	t.after(() => rmSync(empty, { recursive: true, force: true }));
	const env = await makeHttpEnv({ uiDir: empty });
	t.after(() => env.cleanup());
	const res = await fetch(`${env.base}/`);
	assert.equal(res.status, 404);
	assert.match(res.headers.get("content-type") ?? "", /json/);
});
