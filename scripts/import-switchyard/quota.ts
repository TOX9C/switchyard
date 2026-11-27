import type { DatabaseSync } from "node:sqlite";
import { accountIdFor, DROPPED_PROVIDERS, type OldCredentialRow } from "./main.ts";

// One-time copy of the old quota_history table into quota_samples.
// Old rows are per connection pool with `fraction` = fraction left (0..1);
// new samples store used_fraction = 1 - fraction. connection_key is the old
// `${providerId}/${connectionId}` composite, which equals connections.id.
// Each connection's quota was read through its first enabled credential, so
// history maps onto that credential's new account id.

export type QuotaImportCounts = {
	total: number;
	inserted: number;
	skippedNoAccount: number;
};

type OldQuotaRow = {
	poolId: string;
	connectionKey: string;
	at: number;
	fraction: number;
};

function tableExists(db: DatabaseSync, name: string): boolean {
	return (
		db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) !== undefined
	);
}

// connection_key ("provider/conn") -> new account id, or null when the
// connection or its first enabled credential cannot be mapped.
function accountIdForConnection(oldDb: DatabaseSync, connectionKey: string): string | null {
	const slash = connectionKey.indexOf("/");
	if (slash === -1) return null;
	const providerId = connectionKey.slice(0, slash);
	const connectionId = connectionKey.slice(slash + 1);
	const credentials = oldDb
		.prepare(
			`SELECT c.key AS credentialKey, c.id AS credentialId, c.label AS credentialLabel,
			        c.credential_ref AS credentialRef, c.priority, c.enabled, c.secret,
			        conn.id AS connectionKey, conn.provider_id AS providerId,
			        conn.connection_id AS connectionId, conn.label AS connectionLabel
			 FROM credentials c
			 JOIN connections conn ON conn.id = c.connection_id
			 WHERE conn.provider_id = ? AND conn.connection_id = ?
			 ORDER BY c.priority, c.id`,
		)
		.all(providerId, connectionId) as unknown as OldCredentialRow[];
	for (const row of credentials) {
		if (row.enabled !== 1 || row.secret === null) continue;
		return accountIdFor(row);
	}
	return null;
}

export function importQuotaHistory(oldDb: DatabaseSync, newDb: DatabaseSync): QuotaImportCounts {
	const counts: QuotaImportCounts = { total: 0, inserted: 0, skippedNoAccount: 0 };
	if (!tableExists(oldDb, "quota_history") || !tableExists(newDb, "quota_samples")) {
		return counts;
	}
	const rows = oldDb
		.prepare("SELECT pool_id AS poolId, connection_key AS connectionKey, at, fraction FROM quota_history ORDER BY at")
		.all() as unknown as OldQuotaRow[];
	const accountCache = new Map<string, string | null>();
	const insert = newDb.prepare(`
		INSERT OR IGNORE INTO quota_samples
			(at, provider_id, account_id, pool, model, used_fraction, remaining, "limit", reset_at)
		VALUES (?, ?, ?, ?, '', ?, ?, NULL, NULL)
	`);
	for (const row of rows) {
		counts.total += 1;
		const providerPart = row.connectionKey.slice(0, row.connectionKey.indexOf("/"));
		// Dropped providers (amd) have no accounts, so their samples would be
		// orphaned; count them with the other unmappable rows.
		if (DROPPED_PROVIDERS.has(providerPart)) {
			counts.skippedNoAccount += 1;
			continue;
		}
		let account = accountCache.get(row.connectionKey);
		if (account === undefined) {
			account = accountIdForConnection(oldDb, row.connectionKey);
			accountCache.set(row.connectionKey, account);
		}
		if (account === null) {
			counts.skippedNoAccount += 1;
			continue;
		}
		const providerId = row.connectionKey.slice(0, row.connectionKey.indexOf("/"));
		const fraction = Math.min(1, Math.max(0, row.fraction));
		const result = insert.run(row.at, providerId, account, row.poolId, 1 - fraction, fraction);
		counts.inserted += Number(result.changes);
	}
	return counts;
}
