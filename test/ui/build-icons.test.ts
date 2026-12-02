import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

const root = join(import.meta.dirname, "../..");
const dist = join(root, "ui/dist");

function pngSize(name: string): [number, number] {
	const png = readFileSync(join(dist, name));
	assert.equal(png.subarray(1, 4).toString(), "PNG", `${name} is a PNG`);
	return [png.readUInt32BE(16), png.readUInt32BE(20)];
}

test("UI build emits website and mobile home-screen icons", () => {
	execFileSync(process.execPath, [join(root, "scripts/build-ui.ts")], { stdio: "pipe" });
	const html = readFileSync(join(dist, "index.html"), "utf8");
	assert.match(html, /<link rel="icon" href="\/favicon\.svg" type="image\/svg\+xml" \/>/);
	assert.match(html, /<link rel="apple-touch-icon" href="\/apple-touch-icon\.png" \/>/);
	assert.match(html, /<link rel="manifest" href="\/site\.webmanifest" \/>/);

	const manifest = JSON.parse(readFileSync(join(dist, "site.webmanifest"), "utf8"));
	assert.equal(manifest.name, "Switchyard");
	assert.deepEqual(manifest.display, "standalone");
	assert.deepEqual(pngSize("favicon-32.png"), [32, 32]);
	assert.deepEqual(pngSize("apple-touch-icon.png"), [180, 180]);
	assert.deepEqual(pngSize("icon-192.png"), [192, 192]);
	assert.deepEqual(pngSize("icon-512.png"), [512, 512]);
});
