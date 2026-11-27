import type { DatabaseSync } from "node:sqlite";
import { providerId, type ProviderId } from "../domain/ids.ts";
import type { Protocol } from "../protocols/types.ts";
import { nullableStringValue, stringValue } from "../storage/rows.ts";

export type ProviderConfig = {
	id: ProviderId;
	baseUrl: string | null;
	defaultProtocol: Protocol | null;
};

const KNOWN_PROTOCOLS: ReadonlySet<string> = new Set([
	"openai-chat",
	"openai-responses",
	"anthropic",
	"gemini",
]);

function protocolOrNull(value: unknown, column: string): Protocol | null {
	const raw = nullableStringValue(value, column);
	if (raw === null) return null;
	if (!KNOWN_PROTOCOLS.has(raw)) throw new Error(`invalid ${column} value: ${raw}`);
	return raw as Protocol;
}

export function providerConfigFromRow(row: Record<string, unknown>): ProviderConfig {
	return {
		id: providerId(stringValue(row.id, "id")),
		baseUrl: nullableStringValue(row.base_url, "base_url"),
		defaultProtocol: protocolOrNull(row.default_protocol, "default_protocol"),
	};
}

export function getProviderConfig(db: DatabaseSync, id: string): ProviderConfig | null {
	const row = db
		.prepare("SELECT id, base_url, default_protocol FROM providers WHERE id = ?")
		.get(providerId(id)) as Record<string, unknown> | undefined;
	return row === undefined ? null : providerConfigFromRow(row);
}

export function listProviderConfigs(db: DatabaseSync): ProviderConfig[] {
	const rows = db
		.prepare("SELECT id, base_url, default_protocol FROM providers ORDER BY id")
		.all() as Record<string, unknown>[];
	return rows.map(providerConfigFromRow);
}
