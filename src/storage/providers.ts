import type { DatabaseSync } from "node:sqlite";
import { providerId, type ProviderId } from "../domain/ids.ts";
import { booleanValue, nullableStringValue, numberValue, stringValue } from "./rows.ts";

export type ProviderRecord = {
	id: ProviderId;
	label: string;
	enabled: boolean;
	baseUrl: string | null;
	defaultProtocol: string | null;
	createdAt: number;
	updatedAt: number;
};

export type ProviderInput = {
	id: string;
	label?: string;
	enabled?: boolean;
};

export type ProviderConfigPatch = {
	baseUrl?: string | null;
	defaultProtocol?: string | null;
};

type Row = Record<string, unknown>;

function providerFromRow(row: Row): ProviderRecord {
	return {
		id: providerId(stringValue(row.id, "id")),
		label: nullableStringValue(row.label, "label") ?? "",
		enabled: booleanValue(row.enabled, "enabled"),
		baseUrl: nullableStringValue(row.base_url, "base_url"),
		defaultProtocol: nullableStringValue(row.default_protocol, "default_protocol"),
		createdAt: numberValue(row.created_at, "created_at"),
		updatedAt: numberValue(row.updated_at, "updated_at"),
	};
}

export function getProvider(db: DatabaseSync, id: string): ProviderRecord | null {
	const row = db.prepare("SELECT * FROM providers WHERE id = ?").get(providerId(id)) as Row | undefined;
	return row === undefined ? null : providerFromRow(row);
}

export function listProviders(db: DatabaseSync): ProviderRecord[] {
	const rows = db.prepare("SELECT * FROM providers ORDER BY id").all() as Row[];
	return rows.map(providerFromRow);
}

export function upsertProvider(db: DatabaseSync, input: ProviderInput, now: number = Date.now()): ProviderRecord {
	const id = providerId(input.id);
	const label = input.label ?? "";
	const enabled = input.enabled ?? true;
	if (typeof label !== "string") throw new Error("provider label must be a string");
	db.prepare(`
		INSERT INTO providers (id, label, enabled, created_at, updated_at)
		VALUES (?, ?, ?, ?, ?)
		ON CONFLICT(id) DO UPDATE SET
			label = excluded.label,
			enabled = excluded.enabled,
			updated_at = excluded.updated_at
	`).run(id, label, enabled ? 1 : 0, now, now);
	const provider = getProvider(db, id);
	if (provider === null) throw new Error("provider upsert failed");
	return provider;
}

// Partial update of the endpoint columns; undefined leaves a column alone.
export function updateProviderConfig(
	db: DatabaseSync,
	id: string,
	patch: ProviderConfigPatch,
	now: number = Date.now(),
): ProviderRecord | null {
	const sets: string[] = [];
	const params: Array<string | number | null> = [];
	if (patch.baseUrl !== undefined) {
		sets.push("base_url = ?");
		params.push(patch.baseUrl);
	}
	if (patch.defaultProtocol !== undefined) {
		sets.push("default_protocol = ?");
		params.push(patch.defaultProtocol);
	}
	if (sets.length === 0) return getProvider(db, id);
	sets.push("updated_at = ?");
	params.push(now, providerId(id));
	const result = db.prepare(`UPDATE providers SET ${sets.join(", ")} WHERE id = ?`).run(...params);
	if (Number(result.changes) === 0) return null;
	return getProvider(db, id);
}

export function deleteProvider(db: DatabaseSync, id: string): boolean {
	const result = db.prepare("DELETE FROM providers WHERE id = ?").run(providerId(id));
	return Number(result.changes) > 0;
}
