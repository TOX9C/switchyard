import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { refreshCodexModalities } from "../../scripts/refresh-codex-modalities.ts";

test("refresh updates only matching Codex modalities and preserves the custom catalog", async (t) => {
	const dir = await mkdtemp(join(tmpdir(), "switchyard-catalog-"));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const path = join(dir, "models.json");
	const catalog = { models: [
		{ slug: "codex/astra", input_modalities: ["text", "image"], priority: 42 },
		{ slug: "codex/older", input_modalities: ["text", "audio"] },
		{ slug: "codex/unknown", input_modalities: ["text"] },
		{ slug: "other/astra", input_modalities: ["text"] },
	] };
	const original = JSON.stringify(catalog);
	await writeFile(path, original);
	await assert.rejects(refreshCodexModalities(path, { data: [
		{ id: "codex/astra" },
		{ id: "codex/unknown", input_modalities: ["text", "invalid"] },
		{ id: "other/astra", input_modalities: ["audio"] },
	] }), /No matching/);
	assert.equal(await readFile(path, "utf8"), original);

	const live = { data: [
		{ id: "codex/astra", input_modalities: ["text", "image", "audio", "video"] },
		{ id: "codex/older", input_modalities: ["text"] },
		{ id: "codex/new", input_modalities: ["audio"] },
		{ id: "other/astra", input_modalities: ["audio"] },
	] };
	assert.deepEqual(await refreshCodexModalities(path, live), ["codex/astra", "codex/older"]);
	catalog.models[0].input_modalities.push("audio", "video");
	catalog.models[1].input_modalities = ["text"];
	assert.deepEqual(JSON.parse(await readFile(path, "utf8")), catalog);
	assert.deepEqual(await refreshCodexModalities(path, live), []);
});
