import type { DatabaseSync } from "node:sqlite";
import type { ProviderId } from "../domain/ids.ts";
import type { Protocol } from "../protocols/types.ts";
import { getProvider, type ProviderRecord } from "../storage/providers.ts";
import { getSetting } from "../storage/settings.ts";

export type ProviderConfig = {
	id: ProviderId;
	baseUrl: string | null;
	defaultProtocol: Protocol | null;
	revision: string;
};

export const KNOWN_PROTOCOLS: ReadonlySet<string> = new Set([
	"openai-chat",
	"openai-responses",
	"anthropic",
	"gemini",
]);

type LegacyConfig = { baseUrl?: unknown; protocol?: unknown };

export function effectiveProviderConfig(db: DatabaseSync, record: ProviderRecord): ProviderConfig {
	let { baseUrl, defaultProtocol } = record;
	if (defaultProtocol !== null && !KNOWN_PROTOCOLS.has(defaultProtocol)) {
		throw new Error(`invalid default_protocol value: ${defaultProtocol}`);
	}
	// Imported providers keep their endpoint in settings until the row defines it.
	if (baseUrl === null) {
		const legacy = getSetting<LegacyConfig>(db, `provider_config.${record.id}`);
		if (legacy !== null && typeof legacy === "object") {
			if (typeof legacy.baseUrl === "string" && legacy.baseUrl.trim() !== "") baseUrl = legacy.baseUrl;
			if (defaultProtocol === null && typeof legacy.protocol === "string" && KNOWN_PROTOCOLS.has(legacy.protocol)) {
				defaultProtocol = legacy.protocol;
			}
		}
	}
	return { id: record.id, baseUrl, defaultProtocol: defaultProtocol as Protocol | null, revision: record.configRevision };
}

export function getProviderConfig(db: DatabaseSync, id: string): ProviderConfig | null {
	const record = getProvider(db, id);
	return record === null ? null : effectiveProviderConfig(db, record);
}
