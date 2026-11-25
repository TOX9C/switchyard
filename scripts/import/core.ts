import type { DatabaseSync } from "node:sqlite";
import type { SQLOutputValue } from "node:sqlite";
import { connectionKey, type Repo } from "../../src/storage/repo.ts";
import { BUILTIN_PROVIDERS, seedBuiltinModels } from "../../src/providers/registry.ts";
import { localDay, localHour } from "../../src/usage/day.ts";
import { num, str, strOrNull } from "../../src/storage/mappers.ts";
import type { ProviderDefinition, UsageDelta } from "../../src/domain/types.ts";
import type { SourceDecrypt } from "./decrypt.ts";
import { decryptProviderSpecificData } from "./decrypt.ts";
import {
	OAUTH_PROVIDER_IDS,
	clientProtocolFor,
	connectionSlug,
	keyPolicyFor,
	normalizeBaseUrl,
	resolveSourceProvider,
} from "./map.ts";
import { importMergedApiKeyGroup } from "./merge.ts";
import { importOauthCredential } from "./oauth.ts";

type Row = Record<string, SQLOutputValue>;

export type ImportCounts = {
	connections: Map<string, number>;
	sourceConnections: Map<string, number>;
	credentials: Map<string, number>;
	merged: Set<string>;
	requests: Map<string, number>;
};

export type ImportResult = {
	error: string | null;
	source: { requests: number; input: number; output: number; cached: number; reasoning: number };
	counts: ImportCounts;
	notes: string[];
};

function tableExists(db: DatabaseSync, name: string): boolean {
	return (
		db
			.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?")
			.get(name) !== undefined
	);
}

function sourceSetting(db: DatabaseSync, key: string): unknown {
	for (const [table, where] of [
		["key_value", "namespace='settings'"],
		["settings", "1=1"],
	] as const) {
		if (!tableExists(db, table)) continue;
		const row = db
			.prepare(`SELECT value FROM ${table} WHERE ${where} AND key=?`)
			.get(key);
		if (row === undefined) continue;
		try {
			return JSON.parse(str(row.value));
		} catch {
			return null;
		}
	}
	return null;
}

// Runs the whole import inside one transaction on the target database.
// Returns {error} on failure (transaction rolled back); never throws for
// expected decrypt/parse failures — callers turn error into exit 1.
export function importAll(
	src: DatabaseSync,
	work: DatabaseSync,
	repo: Repo,
	dec: SourceDecrypt,
	tz: string,
): ImportResult {
	const empty = { requests: 0, input: 0, output: 0, cached: 0, reasoning: 0 };
	const source = { ...empty };
	const counts: ImportCounts = {
		connections: new Map(),
		sourceConnections: new Map(),
		credentials: new Map(),
		merged: new Set(),
		requests: new Map(),
	};
	const notes: string[] = [];

	const nodes: Row[] = tableExists(src, "provider_nodes")
		? (src.prepare("SELECT id, name, base_url FROM provider_nodes").all() as Row[])
		: [];
	// Only the node named "amd" maps to Direct's amd provider; other custom
	// nodes (and their base URLs) stay legacy.
	const amdNodes = nodes.filter((n) => str(n.name).toLowerCase() === "amd");
	const amdNodeFor = (provider: string): Row | undefined =>
		amdNodes.find((n) => str(n.id) === provider) ??
		(provider.toLowerCase() === "amd" ? amdNodes[0] : undefined);

	const amdDefs = new Map<string, ProviderDefinition>();
	const amdDefFor = (node: Row): ProviderDefinition => {
		const key = str(node.id);
		let def = amdDefs.get(key);
		if (def === undefined) {
			def = {
				id: "amd",
				name: str(node.name) || "amd",
				kind: "openai-compatible",
				baseUrl: normalizeBaseUrl(strOrNull(node.base_url)),
				defaultUpstreamProtocol: "openai-chat",
			};
			amdDefs.set(key, def);
		}
		return def;
	};
	let amdProvider: ProviderDefinition | null = null;
	const resolveProvider = (provider: string): { def: ProviderDefinition | null; id: string } => {
		const direct = resolveSourceProvider(provider);
		if (direct !== null) {
			return { def: BUILTIN_PROVIDERS.find((p) => p.id === direct) ?? null, id: direct };
		}
		const node = amdNodeFor(provider);
		if (node !== undefined) {
			amdProvider ??= amdDefFor(node);
			return { def: amdProvider, id: "amd" };
		}
		return { def: null, id: `legacy/${provider}` };
	};

	const providerStrategies = sourceSetting(src, "providerStrategies");
	const resilience = sourceSetting(src, "resilienceSettings");
	const resilienceRecord =
		resilience !== null && typeof resilience === "object" && !Array.isArray(resilience)
			? (resilience as Record<string, unknown>)
			: {};
	const quotaOverrides = resilienceRecord.providerQuotaOverrides;

	const insMap = work.prepare(
		"INSERT OR IGNORE INTO import_id_map(old_kind, old_id, new_id) VALUES(?, ?, ?)",
	);
	const connMap = new Map<
		string,
		{ providerId: string; connectionId: string; providerLabel: string; connectionLabel: string }
	>();
	const usedSlugs = new Map<string, Set<string>>();
	const providerValues = new Set<string>();
	const connectionValues = new Set<string>();

	try {
		work.exec("BEGIN");
		seedBuiltinModels(repo);

		const conns = src.prepare("SELECT * FROM provider_connections").all() as Row[];
		const mergedGroups = new Map<
			string,
			{ def: ProviderDefinition; rows: Row[]; providers: Set<string> }
		>();
		for (const c of conns) {
			const provider = str(c.provider);
			providerValues.add(provider);
			const cid = str(c.id);
			connectionValues.add(cid);
			if (num(c.is_active) === 0) continue;
			const { def, id: providerId } = resolveProvider(provider);
			if (def === null) continue; // unsupported provider: usage only, no connection
			repo.upsertProvider(def);
			counts.sourceConnections.set(
				provider,
				(counts.sourceConnections.get(provider) ?? 0) + 1,
			);
			if (OAUTH_PROVIDER_IDS.has(providerId)) {
				const used = usedSlugs.get(providerId) ?? new Set<string>();
				usedSlugs.set(providerId, used);
				const slug = connectionSlug(strOrNull(c.name), used);
				used.add(slug);
				const keyPolicy = keyPolicyFor(providerStrategies, quotaOverrides, [
					provider,
					providerId,
				]);
				const connKey = connectionKey(providerId, slug);
				repo.upsertConnection({
					id: slug,
					providerId,
					label: str(c.name) || slug,
					keyPolicy,
					proxy: "inherit",
				});
				connMap.set(cid, {
					providerId,
					connectionId: slug,
					providerLabel: def.name,
					connectionLabel: str(c.name) || cid,
				});
				counts.connections.set(providerId, (counts.connections.get(providerId) ?? 0) + 1);
				counts.credentials.set(providerId, (counts.credentials.get(providerId) ?? 0) + 1);
				const label = str(c.name) || cid;
				const psd = decryptProviderSpecificData(
					strOrNull(c.provider_specific_data),
					dec,
					`connection "${label}" (${cid})`,
				);
				importOauthCredential(repo, c, providerId, slug, connKey, label, psd, dec, notes);
			} else {
				let group = mergedGroups.get(providerId);
				if (group === undefined) {
					group = { def, rows: [], providers: new Set() };
					mergedGroups.set(providerId, group);
				}
				group.rows.push(c);
				group.providers.add(provider);
			}
		}
		for (const [providerId, group] of mergedGroups) {
			const keyPolicy = keyPolicyFor(providerStrategies, quotaOverrides, [
				...group.providers,
				providerId,
			]);
			const { mappings, credentials } = importMergedApiKeyGroup(
				repo,
				group.rows,
				providerId,
				group.def,
				keyPolicy,
				dec,
			);
			for (const m of mappings) connMap.set(m.sourceConnectionId, m);
			counts.connections.set(providerId, 1);
			counts.credentials.set(providerId, credentials);
			counts.merged.add(providerId);
		}

		const uhCols = new Set(
			(src.prepare("PRAGMA table_info(usage_history)").all() as Row[]).map((r) => str(r.name)),
		);
		const endpointCol = uhCols.has("endpoint") ? "endpoint" : "NULL AS endpoint";
		const latencyCol = uhCols.has("latency_ms") ? "latency_ms" : "NULL AS latency_ms";
		const ttftCol = uhCols.has("ttft_ms") ? "ttft_ms" : "NULL AS ttft_ms";
		const rows = src
			.prepare(
				`SELECT provider, model, connection_id, tokens_input, tokens_output,
				 tokens_cache_read, tokens_reasoning, success, ${endpointCol}, timestamp,
				 ${latencyCol}, ${ttftCol}
				 FROM usage_history`,
			)
			.all() as Row[];

		for (const r of rows) {
			const provider = str(r.provider);
			providerValues.add(provider);
			const oldConn = strOrNull(r.connection_id);
			if (oldConn !== null) connectionValues.add(oldConn);
			const failed = num(r.success) === 0;
			const input = num(r.tokens_input);
			const output = num(r.tokens_output);
			const unknown = failed && input === 0 && output === 0;
			source.requests += 1;
			source.input += unknown ? 0 : input;
			source.output += unknown ? 0 : output;
			source.cached += unknown || r.tokens_cache_read === null ? 0 : num(r.tokens_cache_read);
			source.reasoning += unknown || r.tokens_reasoning === null ? 0 : num(r.tokens_reasoning);

			const ts = Date.parse(str(r.timestamp));
			if (Number.isNaN(ts)) continue; // dropped row: reconciliation reports the mismatch
			const mapped = oldConn !== null ? connMap.get(oldConn) : undefined;
			let providerId: string;
			let connectionId: string;
			let providerLabel: string;
			let connectionLabel: string;
			if (mapped !== undefined) {
				providerId = mapped.providerId;
				connectionId = mapped.connectionId;
				providerLabel = mapped.providerLabel;
				connectionLabel = mapped.connectionLabel;
			} else {
				const resolved = resolveProvider(provider);
				providerId = resolved.id;
				if (resolved.def !== null && counts.merged.has(providerId)) {
					// The provider's source rows merged into one `main`
					// connection, so unknown connection ids stay routable.
					connectionId = "main";
					providerLabel = resolved.def.name;
					connectionLabel = resolved.def.name;
				} else {
					connectionId = `legacy-connection/${oldConn ?? ""}`;
					providerLabel = resolved.def?.name ?? provider;
					connectionLabel = oldConn ?? "";
				}
			}
			// OmniRoute stores 0 for "not measured"; only positive values count.
			const latency = num(r.latency_ms) > 0 && !failed ? num(r.latency_ms) : null;
			const ttft = num(r.ttft_ms) > 0 && !failed ? num(r.ttft_ms) : null;
			const gen = latency !== null && ttft !== null && latency > ttft && output > 0 ? latency - ttft : null;
			const delta: UsageDelta = {
				day: localDay(ts, tz),
				hour: localHour(ts, tz),
				latencyMs: latency,
				ttftMs: ttft,
				genMs: gen,
				genOutputTokens: gen === null ? null : output,
				providerId,
				connectionId,
				providerLabel,
				connectionLabel,
				model: str(r.model),
				clientProtocol: clientProtocolFor(strOrNull(r.endpoint)),
				inputTokens: unknown ? null : input,
				outputTokens: unknown ? null : output,
				cachedInputTokens:
					unknown || r.tokens_cache_read === null ? null : num(r.tokens_cache_read),
				reasoningTokens:
					unknown || r.tokens_reasoning === null ? null : num(r.tokens_reasoning),
			};
			repo.addUsage(delta, failed);
			counts.requests.set(providerId, (counts.requests.get(providerId) ?? 0) + 1);
		}

		for (const p of providerValues) {
			insMap.run("provider", p, resolveProvider(p).id);
		}
		for (const cid of connectionValues) {
			const hit = connMap.get(cid);
			insMap.run(
				"connection",
				cid,
				hit !== undefined ? connectionKey(hit.providerId, hit.connectionId) : `legacy-connection/${cid}`,
			);
		}

		work.exec("COMMIT");
		return { error: null, source, counts, notes };
	} catch (e) {
		try {
			work.exec("ROLLBACK");
		} catch {
			// transaction already gone
		}
		return { error: e instanceof Error ? e.message : String(e), source, counts, notes };
	}
}
