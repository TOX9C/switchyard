import { randomUUID } from "node:crypto";
import { readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { isDeepStrictEqual } from "node:util";
import { isRecord } from "../src/providers/codex-wire.ts";

export async function refreshCodexModalities(path: string, listing: unknown): Promise<string[]> {
	if (!isRecord(listing) || !Array.isArray(listing.data)) throw new Error("Expected a /v1/models response");
	const inputs = new Map<string, string[]>();
	for (const entry of listing.data) {
		if (!isRecord(entry) || typeof entry.id !== "string" || !entry.id.startsWith("codex/")) continue;
		const values = entry.input_modalities;
		if (Array.isArray(values) && values.length && values.every(v => v === "text" || v === "image" || v === "audio" || v === "video")) {
			inputs.set(entry.id, values);
		}
	}

	const file = await realpath(path);
	const catalog: unknown = JSON.parse(await readFile(file, "utf8"));
	if (!isRecord(catalog) || !Array.isArray(catalog.models)) throw new Error("Expected a Codex model catalog");
	const changed: string[] = [];
	let matched = false;
	for (const model of catalog.models) {
		if (!isRecord(model) || typeof model.slug !== "string") throw new Error("Invalid Codex model entry");
		const values = inputs.get(model.slug);
		if (!values) continue;
		matched = true;
		if (isDeepStrictEqual(model.input_modalities, values)) continue;
		model.input_modalities = values;
		changed.push(model.slug);
	}
	if (!matched) throw new Error("No matching Codex input modalities. Check the Switchyard version and OAuth account.");
	if (!changed.length) return changed;

	const temp = `${file}.${randomUUID()}.tmp`;
	try {
		await writeFile(temp, JSON.stringify(catalog, null, 2) + "\n", { flag: "wx", mode: 0o600 });
		await rename(temp, file);
	} finally {
		await rm(temp, { force: true });
	}
	return changed;
}

if (import.meta.main) {
	const [, , path, url = "http://127.0.0.1:20128/v1/models"] = process.argv;
	if (!path) throw new Error("Usage: node scripts/refresh-codex-modalities.ts <catalog.json> [models-url]");
	const response = await fetch(url, { signal: AbortSignal.timeout(60_000) });
	if (!response.ok) throw new Error(`Model listing failed with HTTP ${response.status}`);
	const changed = await refreshCodexModalities(path, await response.json());
	process.stdout.write(changed.length ? `Updated ${changed.join(", ")}\n` : "Matching modalities already current.\n");
}
