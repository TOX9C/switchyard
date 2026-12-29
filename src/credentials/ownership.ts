import type { DatabaseSync } from "node:sqlite";
import type { SecretBox } from "../storage/secrets.ts";
import { withTransaction } from "../storage/db.ts";

// A Codex refresh grant must have one owner. A token imported from another
// Codex client remains usable for its current access-token lifetime, but it
// must not be refreshed by Switchyard until the account completes a fresh
// browser sign-in here.
export const CODEX_REFRESH_OWNER_KEY = "refresh_owner";
export const SWITCHYARD_REFRESH_OWNER = "switchyard";
export const EXTERNAL_REFRESH_OWNER = "external";

type JsonRecord = Record<string, unknown>;

function isRecord(value: unknown): value is JsonRecord {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function hasExternalRefreshOwnership(meta: Readonly<Record<string, string>>): boolean {
	return meta[CODEX_REFRESH_OWNER_KEY] === EXTERNAL_REFRESH_OWNER;
}

// Existing databases predate refresh ownership metadata. Mark their Codex
// OAuth rows as externally owned before serving traffic so a stale imported
// auth.json copy can never be refreshed by this process.
export function markLegacyCodexCredentialsExternal(
	db: DatabaseSync,
	secrets: SecretBox,
	now: number = Date.now(),
): number {
	return withTransaction(db, () => {
		const rows = db.prepare(`
			SELECT id, secret_sealed
			FROM accounts
			WHERE provider_id = 'codex'
		`).all() as Array<{ id: string; secret_sealed: string }>;
		let changed = 0;
		for (const row of rows) {
			let data: unknown;
			try {
				data = JSON.parse(secrets.open(row.secret_sealed));
			} catch {
				continue;
			}
			if (!isRecord(data) || data.kind !== "oauth" || typeof data.refreshToken !== "string" || data.refreshToken === "") continue;
			const meta = isRecord(data.meta) ? data.meta : {};
			if (typeof meta[CODEX_REFRESH_OWNER_KEY] === "string" && meta[CODEX_REFRESH_OWNER_KEY] !== "") continue;
			const next = {
				...data,
				meta: { ...meta, [CODEX_REFRESH_OWNER_KEY]: EXTERNAL_REFRESH_OWNER },
			};
			const sealed = secrets.seal(JSON.stringify(next));
			const result = db.prepare(`
				UPDATE accounts
				SET secret_sealed = ?, updated_at = ?
				WHERE id = ? AND secret_sealed = ?
			`).run(sealed, now, row.id, row.secret_sealed);
			if (Number(result.changes) === 1) changed++;
		}
		return changed;
	});
}
