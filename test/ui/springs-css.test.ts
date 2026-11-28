import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { renderSpringsCss } from "../../scripts/gen-springs.ts";

test("ui/css/springs.css matches the spring generator", () => {
	const onDisk = readFileSync(new URL("../../ui/css/springs.css", import.meta.url), "utf8");
	assert.equal(onDisk, renderSpringsCss(), "run npm run gen:springs");
});
