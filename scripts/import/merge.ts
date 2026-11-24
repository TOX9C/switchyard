import type { SQLOutputValue } from "node:sqlite";
import { connectionKey, type Repo } from "../../src/storage/repo.ts";
import type { KeyPolicy, ProviderDefinition } from "../../src/domain/types.ts";
import { num, str, strOrNull } from "../../src/storage/mappers.ts";
import { decryptProviderSpecificData, type SourceDecrypt } from "./decrypt.ts";
import { credentialBase } from "./map.ts";

type Row = Record<string, SQLOutputValue>;

export type MergedMapping = {
	sourceConnectionId: string;
	providerId: string;
	connectionId: string;
	providerLabel: string;
	connectionLabel: string;
};

// OmniRoute rotates API keys across provider_connections rows, while
// Direct rotates credentials inside one connection. All active source
// rows of one mapped provider therefore merge into a single `main`
// connection: rows ordered by source priority (ties: created_at, id),
// each row's api_key plus extraApiKeys entries becoming ordered
// credentials.
export function importMergedApiKeyGroup(
	repo: Repo,
	rows: Row[],
	providerId: string,
	def: ProviderDefinition,
	keyPolicy: KeyPolicy,
	dec: SourceDecrypt,
): { mappings: MergedMapping[]; credentials: number } {
	const connKey = connectionKey(providerId, "main");
	repo.upsertConnection({
		id: "main",
		providerId,
		label: def.name,
		keyPolicy,
		proxy: "inherit",
	});
	const sorted = [...rows].sort(
		(a, b) =>
			num(a.priority) - num(b.priority) ||
			str(a.created_at).localeCompare(str(b.created_at)) ||
			str(a.id).localeCompare(str(b.id)),
	);
	const used = new Set<string>();
	const claim = (candidate: string): string => {
		let id = candidate;
		for (let i = 2; used.has(id); i++) id = `${candidate}-${i}`.slice(0, 63);
		used.add(id);
		return id;
	};
	const mappings: MergedMapping[] = [];
	let credentials = 0;
	for (const c of sorted) {
		const cid = str(c.id);
		const label = str(c.name) || cid;
		const where = `connection "${label}" (${cid})`;
		const psd = decryptProviderSpecificData(
			strOrNull(c.provider_specific_data),
			dec,
			where,
		);
		const keys: string[] = [];
		const primary = dec(strOrNull(c.api_key), `${where} api_key`);
		if (typeof primary === "string" && primary !== "") keys.push(primary);
		const extra = psd.extraApiKeys;
		if (Array.isArray(extra)) {
			for (const entry of extra) {
				if (typeof entry === "string" && entry !== "") keys.push(entry);
			}
		}
		if (keys.length > 0) {
			const base = credentialBase(strOrNull(c.name), credentials + 1, used);
			keys.forEach((secret, i) => {
				const id = i === 0 ? claim(base) : claim(`${base}-x${i}`);
				credentials += 1;
				repo.upsertCredential(
					{
						id,
						connectionId: connKey,
						label: id,
						credentialRef: "api-key",
						priority: credentials,
						enabled: true,
					},
					secret,
				);
			});
		}
		mappings.push({
			sourceConnectionId: cid,
			providerId,
			connectionId: "main",
			providerLabel: def.name,
			connectionLabel: def.name,
		});
	}
	return { mappings, credentials };
}
