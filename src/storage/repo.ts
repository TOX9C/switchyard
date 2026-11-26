import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import type { UsageDetailRow } from "../usage/tree.ts";
import {
	DEFAULT_KEY_POLICY,
	type Connection,
	type Credential,
	type ProviderDefinition,
	type ProviderModel,
	type HourlyUsage,
	type KeyUsageDelta,
	type KeyUsageRow,
	type UsageDelta,
} from "../domain/types.ts";
import {
	connectionFrom,
	credentialFrom,
	modelFrom,
	num,
	numOrNull,
	providerFrom,
	rangeClause,
	str,
	USAGE_COLUMNS,
	USAGE_SUMS,
	usageTotalsFrom,
	type Row,
} from "./mappers.ts";

export { DEFAULT_KEY_POLICY };
export type SecretBox = { seal(plain: string): string; open(sealed: string): string };

export type KeyState = {
	credentialId: string;
	status: "active" | "warning" | "invalid";
	consecutiveFailures: number;
	cooldownUntil: number | null;
	lastUsedAt: number | null;
	consecutiveUses: number;
	backoffLevel: number;
	requests: number;
	failures: number;
	inputTokens: number;
	outputTokens: number;
};

export type UsageTotals = {
	requests: number;
	inputTokens: number;
	outputTokens: number;
	cachedInputTokens: number;
	reasoningTokens: number;
	unknownTokenRequests: number;
};

export type UsageRow = UsageTotals & { key: string; label: string };

export interface Repo {
	listProviders(): ProviderDefinition[];
	upsertProvider(p: ProviderDefinition): void;
	deleteProvider(id: string): void;
	listConnections(providerId?: string): Connection[];
	upsertConnection(c: Connection): void;
	deleteConnection(id: string): void;
	listCredentials(connectionId: string): Credential[];
	upsertCredential(c: Credential, secret?: string): void;
	deleteCredential(connectionId: string, credentialId: string): void;
	readSecret(credentialId: string): string;
	listModels(providerId: string): ProviderModel[];
	upsertModel(m: ProviderModel): void;
	getKeyState(credentialId: string): KeyState;
	putKeyState(s: KeyState): void;
	getSetting<T>(key: string): T | null;
	putSetting<T>(key: string, v: T): void;
	putSealedSetting(key: string, plain: string): void;
	readSealedSetting(key: string): string | null;
	deleteSetting(key: string): void;
	addUsage(d: UsageDelta, requestFailed: boolean): void;
	hourlyUsage(day: string): HourlyUsage[];
	addKeyUsage(d: KeyUsageDelta): void;
	keyUsage(range: { fromDay: string; toDay: string } | "all"): KeyUsageRow[];
	addQuotaSamples(connKey: string, at: number, entries: ReadonlyArray<{ poolId: string; fraction: number }>): void;
	quotaSamples(poolId: string, fromAt: number): Array<{ connectionKey: string; at: number; fraction: number }>;
	pruneQuotaSamples(beforeAt: number): void;
	usageDetail(range: { fromDay: string; toDay: string } | "all"): UsageDetailRow[];
	usageTotals(range: { fromDay: string; toDay: string } | "all"): UsageTotals;
	usageBreakdown(
		by: "provider" | "model" | "connection" | "clientProtocol",
		range: { fromDay: string; toDay: string } | "all",
	): UsageRow[];
}

// Connection IDs are unique per provider. The stored primary key is
// `${providerId}/${connectionId}`; the public Connection.id stays the short slug.
// Credential.connectionId and credential keys (`${connectionKey}/${id}`) use the
// stored composite form.
export function connectionKey(providerId: string, connectionId: string): string {
	return `${providerId}/${connectionId}`;
}

export function credentialKey(connectionId: string, credentialId: string): string {
	return `${connectionId}/${credentialId}`;
}

const FRESH_KEY_STATE = {
	status: "active",
	consecutiveFailures: 0,
	cooldownUntil: null,
	lastUsedAt: null,
	consecutiveUses: 0,
	backoffLevel: 0,
	requests: 0,
	failures: 0,
	inputTokens: 0,
	outputTokens: 0,
} as const;

export function createRepo(db: DatabaseSync, box: SecretBox): Repo {
	const all = (sql: string, ...params: SQLInputValue[]): Row[] => db.prepare(sql).all(...params);

	return {
		listProviders() {
			return all("SELECT * FROM providers ORDER BY id").map(providerFrom);
		},
		upsertProvider(p) {
			db.prepare(
				`INSERT INTO providers(id, name, kind, base_url, default_upstream_protocol)
				 VALUES(?, ?, ?, ?, ?)
				 ON CONFLICT(id) DO UPDATE SET name=excluded.name, kind=excluded.kind,
				 base_url=excluded.base_url, default_upstream_protocol=excluded.default_upstream_protocol`,
			).run(p.id, p.name, p.kind, p.baseUrl, p.defaultUpstreamProtocol);
		},
		deleteProvider(id) {
			// key_state rows are keyed by `${providerId}/${connectionId}/${credentialId}`;
			// ids are slugs so the prefix LIKE cannot match a sibling provider.
			db.prepare("DELETE FROM key_state WHERE credential_id LIKE ?").run(`${id}/%`);
			db.prepare("DELETE FROM providers WHERE id = ?").run(id);
		},
		listConnections(providerId) {
			const rows =
				providerId === undefined
					? all("SELECT * FROM connections ORDER BY provider_id, connection_id")
					: all(
							"SELECT * FROM connections WHERE provider_id = ? ORDER BY connection_id",
							providerId,
						);
			return rows.map(connectionFrom);
		},
		upsertConnection(c) {
			db.prepare(
				`INSERT INTO connections(id, provider_id, connection_id, label, key_policy, proxy)
				 VALUES(?, ?, ?, ?, ?, ?)
				 ON CONFLICT(id) DO UPDATE SET label=excluded.label, key_policy=excluded.key_policy,
				 proxy=excluded.proxy`,
			).run(
				connectionKey(c.providerId, c.id),
				c.providerId,
				c.id,
				c.label,
				JSON.stringify(c.keyPolicy ?? DEFAULT_KEY_POLICY),
				c.proxy,
			);
		},
		deleteConnection(id) {
			db.prepare("DELETE FROM key_state WHERE credential_id LIKE ?").run(`${id}/%`);
			db.prepare("DELETE FROM connections WHERE id = ?").run(id);
		},
		listCredentials(connectionId) {
			return all(
				"SELECT * FROM credentials WHERE connection_id = ? ORDER BY priority, id",
				connectionId,
			).map(credentialFrom);
		},
		upsertCredential(c, secret) {
			const key = credentialKey(c.connectionId, c.id);
			const setSecret = secret !== undefined ? ", secret=excluded.secret" : "";
			const secretCol = secret !== undefined ? ", secret" : "";
			const secretVal = secret !== undefined ? ", ?" : "";
			db.prepare(
				`INSERT INTO credentials(key, connection_id, id, label, credential_ref, priority, enabled${secretCol})
				 VALUES(?, ?, ?, ?, ?, ?, ?${secretVal})
				 ON CONFLICT(key) DO UPDATE SET label=excluded.label, credential_ref=excluded.credential_ref,
				 priority=excluded.priority, enabled=excluded.enabled${setSecret}`,
			).run(
				...(secret !== undefined
					? [key, c.connectionId, c.id, c.label, c.credentialRef, c.priority, c.enabled ? 1 : 0, box.seal(secret)]
					: [key, c.connectionId, c.id, c.label, c.credentialRef, c.priority, c.enabled ? 1 : 0]),
			);
		},
		deleteCredential(connectionId, credentialId) {
			const key = credentialKey(connectionId, credentialId);
			db.prepare("DELETE FROM key_state WHERE credential_id = ?").run(key);
			db.prepare("DELETE FROM credentials WHERE key = ?").run(key);
		},
		readSecret(credentialId) {
			const row = db.prepare("SELECT secret FROM credentials WHERE key = ?").get(credentialId);
			if (row === undefined || row.secret === null || row.secret === undefined) {
				throw new Error(`No secret stored for credential ${credentialId}`);
			}
			return box.open(String(row.secret));
		},
		listModels(providerId) {
			return all("SELECT * FROM provider_models WHERE provider_id = ? ORDER BY model", providerId).map(
				modelFrom,
			);
		},
		upsertModel(m) {
			db.prepare(
				`INSERT INTO provider_models(provider_id, connection_key, model, upstream_protocol, upstream_base_url, source, enabled)
				 VALUES(?, ?, ?, ?, ?, ?, ?)
				 ON CONFLICT(provider_id, connection_key, model) DO UPDATE SET
				 upstream_protocol=excluded.upstream_protocol, upstream_base_url=excluded.upstream_base_url,
				 source=excluded.source, enabled=excluded.enabled`,
			).run(
				m.providerId,
				m.connectionId ?? "",
				m.model,
				m.upstreamProtocol,
				m.upstreamBaseUrl,
				m.source,
				m.enabled ? 1 : 0,
			);
		},
		getKeyState(credentialId) {
			const row = db.prepare("SELECT * FROM key_state WHERE credential_id = ?").get(credentialId);
			if (row === undefined) return { credentialId, ...FRESH_KEY_STATE };
			return {
				credentialId,
				status: str(row.status) as KeyState["status"],
				consecutiveFailures: num(row.consecutive_failures),
				cooldownUntil: numOrNull(row.cooldown_until),
				lastUsedAt: numOrNull(row.last_used_at),
				consecutiveUses: num(row.consecutive_uses),
				backoffLevel: num(row.backoff_level),
				requests: num(row.requests),
				failures: num(row.failures),
				inputTokens: num(row.input_tokens),
				outputTokens: num(row.output_tokens),
			};
		},
		putKeyState(s) {
			db.prepare(
				`INSERT INTO key_state(credential_id, status, consecutive_failures, cooldown_until,
				 last_used_at, consecutive_uses, backoff_level, requests, failures, input_tokens, output_tokens)
				 VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
				 ON CONFLICT(credential_id) DO UPDATE SET status=excluded.status,
				 consecutive_failures=excluded.consecutive_failures, cooldown_until=excluded.cooldown_until,
				 last_used_at=excluded.last_used_at, consecutive_uses=excluded.consecutive_uses,
				 backoff_level=excluded.backoff_level, requests=excluded.requests, failures=excluded.failures,
				 input_tokens=excluded.input_tokens, output_tokens=excluded.output_tokens`,
			).run(
				s.credentialId,
				s.status,
				s.consecutiveFailures,
				s.cooldownUntil,
				s.lastUsedAt,
				s.consecutiveUses,
				s.backoffLevel,
				s.requests,
				s.failures,
				s.inputTokens,
				s.outputTokens,
			);
		},
		getSetting<T>(key: string) {
			const row = db.prepare("SELECT value FROM settings WHERE key = ?").get(key);
			if (row === undefined) return null;
			return JSON.parse(String(row.value)) as T;
		},
		putSetting(key, v) {
			db.prepare(
				"INSERT INTO settings(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
			).run(key, JSON.stringify(v));
		},
		putSealedSetting(key, plain) {
			db.prepare(
				"INSERT INTO settings(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
			).run(key, box.seal(plain));
		},
		readSealedSetting(key) {
			const row = db.prepare("SELECT value FROM settings WHERE key = ?").get(key);
			if (row === undefined) return null;
			return box.open(String(row.value));
		},
		deleteSetting(key) {
			db.prepare("DELETE FROM settings WHERE key = ?").run(key);
		},
		addUsage(d, requestFailed) {
			if (d.hour !== undefined && Number.isInteger(d.hour) && d.hour >= 0 && d.hour < 24) {
				db.prepare(
					`INSERT INTO hourly_usage(day, hour, requests, errors, input_tokens, output_tokens)
					 VALUES(?, ?, 1, ?, ?, ?)
					 ON CONFLICT(day, hour) DO UPDATE SET
					 requests=requests+1, errors=errors+excluded.errors,
					 input_tokens=input_tokens+excluded.input_tokens,
					 output_tokens=output_tokens+excluded.output_tokens`,
				).run(d.day, d.hour, requestFailed ? 1 : 0, d.inputTokens ?? 0, d.outputTokens ?? 0);
			}
			const unknown = d.inputTokens === null || d.outputTokens === null ? 1 : 0;
			db.prepare(
				`INSERT INTO daily_usage(day, provider_id, connection_id, provider_label, connection_label,
				 model, client_protocol, requests, input_tokens, output_tokens, cached_input_tokens,
				 reasoning_tokens, unknown_token_requests, latency_ms_sum, latency_count,
				 ttft_ms_sum, ttft_count, gen_ms_sum, gen_output_tokens)
				 VALUES(?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
				 ON CONFLICT(day, provider_id, connection_id, model, client_protocol) DO UPDATE SET
				 provider_label=excluded.provider_label, connection_label=excluded.connection_label,
				 requests=requests+1,
				 input_tokens=input_tokens+excluded.input_tokens,
				 output_tokens=output_tokens+excluded.output_tokens,
				 cached_input_tokens=cached_input_tokens+excluded.cached_input_tokens,
				 reasoning_tokens=reasoning_tokens+excluded.reasoning_tokens,
				 unknown_token_requests=unknown_token_requests+excluded.unknown_token_requests,
				 latency_ms_sum=latency_ms_sum+excluded.latency_ms_sum,
				 latency_count=latency_count+excluded.latency_count,
				 ttft_ms_sum=ttft_ms_sum+excluded.ttft_ms_sum,
				 ttft_count=ttft_count+excluded.ttft_count,
				 gen_ms_sum=gen_ms_sum+excluded.gen_ms_sum,
				 gen_output_tokens=gen_output_tokens+excluded.gen_output_tokens`,
			).run(
				d.day,
				d.providerId,
				d.connectionId,
				d.providerLabel,
				d.connectionLabel,
				d.model,
				d.clientProtocol,
				d.inputTokens ?? 0,
				d.outputTokens ?? 0,
				d.cachedInputTokens ?? 0,
				d.reasoningTokens ?? 0,
				unknown,
				...timing(d),
			);
		},
		addKeyUsage(d) {
			const ok = (v: number | null): v is number => v !== null && Number.isFinite(v) && v > 0;
			const gen = !d.failed && ok(d.genMs) && ok(d.genOutputTokens);
			db.prepare(
				`INSERT INTO key_usage(day, provider_id, connection_id, credential_id, connection_label,
				 credential_label, attempts, failures, input_tokens, output_tokens, gen_ms_sum,
				 gen_output_tokens, last_used_at)
				 VALUES(?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?)
				 ON CONFLICT(day, provider_id, connection_id, credential_id) DO UPDATE SET
				 connection_label=excluded.connection_label, credential_label=excluded.credential_label,
				 attempts=attempts+1, failures=failures+excluded.failures,
				 input_tokens=input_tokens+excluded.input_tokens,
				 output_tokens=output_tokens+excluded.output_tokens,
				 gen_ms_sum=gen_ms_sum+excluded.gen_ms_sum,
				 gen_output_tokens=gen_output_tokens+excluded.gen_output_tokens,
				 last_used_at=MAX(last_used_at, excluded.last_used_at)`,
			).run(
				d.day,
				d.providerId,
				d.connectionId,
				d.credentialId,
				d.connectionLabel,
				d.credentialLabel,
				d.failed ? 1 : 0,
				d.failed ? 0 : (d.inputTokens ?? 0),
				d.failed ? 0 : (d.outputTokens ?? 0),
				gen ? Math.round(d.genMs as number) : 0,
				gen ? (d.genOutputTokens as number) : 0,
				Math.round(d.at),
			);
		},
		keyUsage(range) {
			const { where, params } = rangeClause(range);
			return all(
				`SELECT provider_id, connection_id, credential_id, MAX(connection_label) AS connection_label,
				 MAX(credential_label) AS credential_label, SUM(attempts) AS attempts, SUM(failures) AS failures,
				 SUM(input_tokens) AS input_tokens, SUM(output_tokens) AS output_tokens,
				 SUM(gen_ms_sum) AS gen_ms_sum, SUM(gen_output_tokens) AS gen_output_tokens,
				 MAX(last_used_at) AS last_used_at
				 FROM key_usage ${where} GROUP BY provider_id, connection_id, credential_id
				 ORDER BY SUM(attempts) DESC, credential_id`,
				...params,
			).map((r) => {
				const genMs = num(r.gen_ms_sum);
				const genOut = num(r.gen_output_tokens);
				return {
					providerId: str(r.provider_id),
					connectionId: str(r.connection_id),
					connectionLabel: str(r.connection_label),
					credentialId: str(r.credential_id),
					credentialLabel: str(r.credential_label),
					attempts: num(r.attempts),
					failures: num(r.failures),
					inputTokens: num(r.input_tokens),
					outputTokens: num(r.output_tokens),
					tps: genMs > 0 && genOut > 0 ? genOut / (genMs / 1000) : null,
					lastUsedAt: num(r.last_used_at),
				};
			});
		},
		hourlyUsage(day) {
			const rows = db
				.prepare(
					"SELECT hour, requests, errors, input_tokens, output_tokens FROM hourly_usage WHERE day = ?",
				)
				.all(day) as Array<Record<string, number>>;
			const out: HourlyUsage[] = Array.from({ length: 24 }, (_, hour) => ({
				hour,
				requests: 0,
				errors: 0,
				inputTokens: 0,
				outputTokens: 0,
			}));
			for (const r of rows) {
				const h = Number(r.hour);
				if (h >= 0 && h < 24) {
					out[h] = {
						hour: h,
						requests: Number(r.requests),
						errors: Number(r.errors),
						inputTokens: Number(r.input_tokens),
						outputTokens: Number(r.output_tokens),
					};
				}
			}
			return out;
		},
		addQuotaSamples(connKey, at, entries) {
			const ins = db.prepare(
				"INSERT OR REPLACE INTO quota_history(pool_id, connection_key, at, fraction) VALUES(?, ?, ?, ?)",
			);
			for (const e of entries) ins.run(e.poolId, connKey, at, e.fraction);
		},
		quotaSamples(poolId, fromAt) {
			return all(
				"SELECT connection_key, at, fraction FROM quota_history WHERE pool_id = ? AND at >= ? ORDER BY at, connection_key",
				poolId,
				fromAt,
			).map((r) => ({ connectionKey: str(r.connection_key), at: num(r.at), fraction: num(r.fraction) }));
		},
		pruneQuotaSamples(beforeAt) {
			db.prepare("DELETE FROM quota_history WHERE at < ?").run(beforeAt);
		},
		usageDetail(range) {
			const { where, params } = rangeClause(range);
			return all(
				`SELECT provider_id, MAX(provider_label) AS provider_label, connection_id,
				 MAX(connection_label) AS connection_label, model, ${USAGE_SUMS},
				 SUM(latency_ms_sum) AS latency_ms_sum, SUM(latency_count) AS latency_count,
				 SUM(ttft_ms_sum) AS ttft_ms_sum, SUM(ttft_count) AS ttft_count,
				 SUM(gen_ms_sum) AS gen_ms_sum, SUM(gen_output_tokens) AS gen_output_tokens
				 FROM daily_usage ${where} GROUP BY provider_id, connection_id, model`,
				...params,
			).map((r) => ({
				providerId: str(r.provider_id),
				providerLabel: str(r.provider_label),
				connectionId: str(r.connection_id),
				connectionLabel: str(r.connection_label),
				model: str(r.model),
				requests: num(r.requests),
				inputTokens: num(r.input_tokens),
				outputTokens: num(r.output_tokens),
				cachedInputTokens: num(r.cached_input_tokens),
				reasoningTokens: num(r.reasoning_tokens),
				unknownTokenRequests: num(r.unknown_token_requests),
				latencyMsSum: num(r.latency_ms_sum),
				latencyCount: num(r.latency_count),
				ttftMsSum: num(r.ttft_ms_sum),
				ttftCount: num(r.ttft_count),
				genMsSum: num(r.gen_ms_sum),
				genOutputTokens: num(r.gen_output_tokens),
			}));
		},
		usageTotals(range) {
			const { where, params } = rangeClause(range);
			return usageTotalsFrom(all(`SELECT ${USAGE_COLUMNS} FROM daily_usage ${where}`, ...params));
		},
		usageBreakdown(by, range) {
			const dim =
				by === "provider"
					? { key: "provider_id", label: "MAX(provider_label)" }
					: by === "model"
						? { key: "model", label: "model" }
						: by === "connection"
							? { key: "provider_id || '@' || connection_id", label: "MAX(connection_label)" }
							: { key: "client_protocol", label: "client_protocol" };
			const { where, params } = rangeClause(range);
			const rows = all(
				`SELECT ${dim.key} AS bkey, ${dim.label} AS blabel, ${USAGE_SUMS}
				 FROM daily_usage ${where}
				 GROUP BY ${dim.key}
				 ORDER BY (SUM(input_tokens) + SUM(output_tokens)) DESC`,
				...params,
			);
			return rows.map((r) => ({
				key: str(r.bkey),
				label: str(r.blabel),
				...usageTotalsFrom([r]),
			}));
		},
	};
}


// Timing columns for one request: each sum carries its own count so averages
// stay exact; an unmeasured value adds nothing.
function timing(d: UsageDelta): number[] {
	const ok = (v: number | null | undefined): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0;
	const gen = ok(d.genMs) && ok(d.genOutputTokens) && d.genMs > 0 && d.genOutputTokens > 0;
	return [
		ok(d.latencyMs) ? Math.round(d.latencyMs) : 0,
		ok(d.latencyMs) ? 1 : 0,
		ok(d.ttftMs) ? Math.round(d.ttftMs) : 0,
		ok(d.ttftMs) ? 1 : 0,
		gen ? Math.round(d.genMs as number) : 0,
		gen ? Math.round(d.genOutputTokens as number) : 0,
	];
}
