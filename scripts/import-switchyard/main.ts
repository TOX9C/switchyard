import { createDecipheriv } from "node:crypto";
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { providerId } from "../../src/domain/ids.ts";
import { createAccount, type Account } from "../../src/domain/account.ts";
import type { Credential } from "../../src/providers/types.ts";
import { openDb } from "../../src/storage/db.ts";
import { getAccount, upsertAccount } from "../../src/storage/accounts.ts";
import { getProvider, upsertProvider } from "../../src/storage/providers.ts";
import { loadSecretBox, type SecretBox } from "../../src/storage/secrets.ts";
import { getSetting, putSetting } from "../../src/storage/settings.ts";
import { importLogs, type LogImportCounts } from "./logs.ts";
import { importQuotaHistory, type QuotaImportCounts } from "./quota.ts";
import { importUsage, type UsageImportCounts } from "./usage.ts";

// One-time importer: old Switchyard SQLite -> new Switchyard data dir.
// Old secret format (main:src/storage/secrets.ts): "v1:<iv>:<tag>:<ct>" with
// base64 parts, AES-256-GCM, 32-byte key that lived in <dataDir>/secret.key.
// OLD_SECRET_KEY accepts that key as 64 hex chars or base64/base64url.

// Providers dropped on import: the owner's custom "amd" OpenAI-compatible
// endpoint is gone, so neither its provider row/config nor its accounts are
// carried over. Usage history rows are still imported verbatim.
export const DROPPED_PROVIDERS: ReadonlySet<string> = new Set(["amd"]);

const OLD_VERSION = "v1";
const OLD_KEY_BYTES = 32;
const OLD_IV_BYTES = 12;

type OldBox = { open(sealed: string): string };

function decodeOldKey(raw: string | undefined): Buffer {
	if (raw === undefined || raw.trim() === "") {
		throw new Error("OLD_SECRET_KEY is required (32 bytes as hex or base64)");
	}
	const value = raw.trim();
	let key: Buffer;
	if (/^[0-9a-fA-F]{64}$/.test(value)) {
		key = Buffer.from(value, "hex");
	} else {
		const normalized = value.replace(/-/g, "+").replace(/_/g, "/");
		if (!/^[A-Za-z0-9+/]+={0,2}$/.test(normalized)) {
			throw new Error("OLD_SECRET_KEY must be 32 bytes encoded as hex or base64");
		}
		key = Buffer.from(normalized, "base64");
	}
	if (key.length !== OLD_KEY_BYTES) {
		throw new Error("OLD_SECRET_KEY must decode to 32 bytes");
	}
	return key;
}

function openOldSecret(key: Buffer, sealed: string): string {
	const parts = sealed.split(":");
	if (parts.length !== 4 || parts[0] !== OLD_VERSION) {
		throw new Error("unrecognized old sealed secret format");
	}
	const iv = Buffer.from(parts[1] ?? "", "base64");
	const tag = Buffer.from(parts[2] ?? "", "base64");
	const ciphertext = Buffer.from(parts[3] ?? "", "base64");
	if (iv.length !== OLD_IV_BYTES || tag.length !== 16 || ciphertext.length === 0) {
		throw new Error("invalid old sealed secret parts");
	}
	const decipher = createDecipheriv("aes-256-gcm", key, iv);
	decipher.setAuthTag(tag);
	return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
}

function loadOldBox(env: NodeJS.ProcessEnv): OldBox {
	const key = decodeOldKey(env.OLD_SECRET_KEY);
	return { open: (sealed) => openOldSecret(key, sealed) };
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

// Old sealed payloads: api-key credentials store the raw key; oauth
// credentials store JSON {accessToken, refreshToken, expiresAt, projectId}.
// Anything else string-shaped in the payload (e.g. email) is kept in meta.
// Executors read snake_case meta keys (src/providers/antigravity.ts).
const META_KEYS: Readonly<Record<string, string>> = { projectId: "project_id", baseUrl: "base_url" };

function toCredential(plain: string, credentialRef: string): Credential {
	let parsed: unknown;
	try {
		parsed = JSON.parse(plain);
	} catch {
		parsed = undefined;
	}
	const looksOAuth =
		credentialRef === "oauth" ||
		(isRecord(parsed) && typeof parsed.accessToken === "string");
	if (!looksOAuth || !isRecord(parsed) || typeof parsed.accessToken !== "string") {
		return { kind: "api-key", key: plain };
	}
	const meta: Record<string, string> = {};
	for (const [k, v] of Object.entries(parsed)) {
		if (k !== "accessToken" && k !== "refreshToken" && k !== "expiresAt" && typeof v === "string" && v !== "") {
			meta[META_KEYS[k] ?? k] = v;
		}
	}
	const refresh = typeof parsed.refreshToken === "string" && parsed.refreshToken !== "" ? parsed.refreshToken : null;
	const expires = typeof parsed.expiresAt === "number" ? parsed.expiresAt : null;
	return { kind: "oauth", accessToken: parsed.accessToken, refreshToken: refresh, expiresAt: expires, meta };
}

function credentialJson(credential: Credential): string {
	return JSON.stringify(credential);
}

type OldProvider = {
	id: string;
	name: string;
	kind: string;
	baseUrl: string;
	defaultUpstreamProtocol: string;
};

export type OldCredentialRow = {
	credentialKey: string;
	credentialId: string;
	credentialLabel: string;
	credentialRef: string;
	priority: number;
	enabled: number;
	secret: string | null;
	connectionKey: string;
	providerId: string;
	connectionId: string;
	connectionLabel: string;
};

export function accountIdFor(row: OldCredentialRow): string {
	const clean = (value: string) => value.replace(/[^a-z0-9-]+/g, "-").replace(/^-|-$/g, "");
	return `${clean(row.providerId)}--${clean(row.connectionId)}--${clean(row.credentialId)}`;
}

function accountLabelFor(row: OldCredentialRow): string {
	const label = row.credentialLabel.trim() !== "" ? row.credentialLabel : row.connectionLabel;
	return label.trim() !== "" ? label : `${row.providerId}/${row.connectionId}`;
}

function providerConfigFor(p: OldProvider): Record<string, unknown> | null {
	if (p.kind === "builtin") return null;
	return { kind: p.kind, baseUrl: p.baseUrl, protocol: p.defaultUpstreamProtocol };
}

function setSettingIfChanged(db: DatabaseSync, key: string, value: unknown): boolean {
	const existing = getSetting<unknown>(db, key);
	if (existing !== null && JSON.stringify(existing) === JSON.stringify(value)) return false;
	putSetting(db, key, value);
	return true;
}

export type ImportCounts = {
	providers: { total: number; inserted: number; unchanged: number; skipped: number };
	accounts: { total: number; inserted: number; unchanged: number; skippedNoSecret: number; skippedProvider: number };
	quota: QuotaImportCounts;
	settings: { written: number };
	usage: UsageImportCounts;
	logs: LogImportCounts;
};

export async function runImport(options: {
	fromDb: string;
	toDir: string;
	fromLogs?: string;
	env?: NodeJS.ProcessEnv;
}): Promise<ImportCounts> {
	const env = options.env ?? process.env;
	const oldBox = loadOldBox(env);
	const newBox = loadSecretBox(env);

	const logsPath = options.fromLogs ?? join(dirname(options.fromDb), "logs.sqlite");
	const oldDb = new DatabaseSync(options.fromDb, { readOnly: true });
	const logsDb = existsSync(logsPath) ? new DatabaseSync(logsPath, { readOnly: true }) : null;
	const newDb = openDb(resolve(options.toDir, "switchyard.db"));
	const now = Date.now();

	const counts: ImportCounts = {
		providers: { total: 0, inserted: 0, unchanged: 0, skipped: 0 },
		accounts: { total: 0, inserted: 0, unchanged: 0, skippedNoSecret: 0, skippedProvider: 0 },
		quota: { total: 0, inserted: 0, skippedNoAccount: 0 },
		settings: { written: 0 },
		usage: { dailyUsageRows: 0, accountUsageRows: 0, hourlyUsageRows: 0 },
		logs: { total: 0, inserted: 0, unchanged: 0, skippedAmd: 0, skippedInvalid: 0, artifactErrors: 0, missing: logsDb === null },
	};

	try {
		const providers = oldDb
			.prepare(
				`SELECT id, name, kind, base_url AS baseUrl, default_upstream_protocol AS defaultUpstreamProtocol
				 FROM providers ORDER BY id`,
			)
			.all() as unknown as OldProvider[];

		const credentialRows = oldDb
			.prepare(
				`SELECT c.key AS credentialKey, c.id AS credentialId, c.label AS credentialLabel,
				        c.credential_ref AS credentialRef, c.priority, c.enabled, c.secret,
				        conn.id AS connectionKey, conn.provider_id AS providerId,
				        conn.connection_id AS connectionId, conn.label AS connectionLabel
				 FROM credentials c
				 JOIN connections conn ON conn.id = c.connection_id
				 ORDER BY c.key`,
			)
			.all() as unknown as OldCredentialRow[];

		newDb.exec("BEGIN IMMEDIATE");
		try {
			for (const p of providers) {
				counts.providers.total += 1;
				if (DROPPED_PROVIDERS.has(p.id)) {
					counts.providers.skipped += 1;
					continue;
				}
				const existing = getProvider(newDb, p.id);
				if (existing !== null && existing.label === p.name && existing.enabled) {
					counts.providers.unchanged += 1;
				} else {
					upsertProvider(newDb, { id: p.id, label: p.name, enabled: true }, now);
					counts.providers.inserted += 1;
				}
				const config = providerConfigFor(p);
				if (config !== null && setSettingIfChanged(newDb, `provider_config.${p.id}`, config)) {
					counts.settings.written += 1;
				}
			}
			if (providers.some((p) => p.id === "antigravity")) {
				if (setSettingIfChanged(newDb, "provider_alias.agy", "antigravity")) {
					counts.settings.written += 1;
				}
			}

			for (const row of credentialRows) {
				counts.accounts.total += 1;
				if (DROPPED_PROVIDERS.has(row.providerId)) {
					counts.accounts.skippedProvider += 1;
					continue;
				}
				if (row.secret === null) {
					counts.accounts.skippedNoSecret += 1;
					continue;
				}
				const plain = credentialJson(toCredential(oldBox.open(row.secret), row.credentialRef));
				const id = accountIdFor(row);
				const existing = getAccount(newDb, id);
				const desired: Account = createAccount({
					id,
					provider: providerId(row.providerId),
					label: accountLabelFor(row),
					// Flat priority (migration 006): the old per-credential
					// ordering is dropped so every account shares one tier.
					priority: 1,
					enabled: row.enabled === 1,
					secret: newBox.seal(plain),
				});
				if (
					existing !== null &&
					existing.provider === desired.provider &&
					existing.label === desired.label &&
					existing.priority === desired.priority &&
					existing.enabled === desired.enabled &&
					newBox.open(existing.secret) === plain
				) {
					counts.accounts.unchanged += 1;
					continue;
				}
				upsertAccount(newDb, desired, now);
				counts.accounts.inserted += 1;
			}

			counts.quota = importQuotaHistory(oldDb, newDb);
			counts.usage = importUsage(oldDb, newDb);
			if (logsDb !== null) {
				counts.logs = await importLogs({ oldDb, newDb, logsDb, dataDir: options.toDir });
			}
			newDb.exec("COMMIT");
		} catch (error) {
			newDb.exec("ROLLBACK");
			throw error;
		}
	} finally {
		oldDb.close();
		logsDb?.close();
		newDb.close();
	}
	return counts;
}

function parseArgs(argv: string[]): { fromDb: string; toDir: string; fromLogs?: string } {
	const args = new Map<string, string>();
	for (let i = 0; i < argv.length; i += 2) {
		const flag = argv[i];
		const value = argv[i + 1];
		if (flag === undefined || value === undefined || !flag.startsWith("--")) {
			throw new Error("usage: node scripts/import-switchyard/main.ts --from <old.db> [--logs <logs.sqlite>] --to <new data dir>");
		}
		args.set(flag.slice(2), value);
	}
	const fromDb = args.get("from");
	const toDir = args.get("to");
	if (fromDb === undefined || toDir === undefined) {
		throw new Error("usage: node scripts/import-switchyard/main.ts --from <old.db> [--logs <logs.sqlite>] --to <new data dir>");
	}
	const fromLogs = args.get("logs");
	return { fromDb: resolve(fromDb), toDir: resolve(toDir), fromLogs: fromLogs === undefined ? undefined : resolve(fromLogs) };
}

function printSummary(counts: ImportCounts): void {
	console.log("import-switchyard summary");
	console.log(
		`  providers: ${counts.providers.total} total, ${counts.providers.inserted} written, ${counts.providers.unchanged} unchanged, ${counts.providers.skipped} skipped`,
	);
	console.log(
		`  accounts:  ${counts.accounts.total} total, ${counts.accounts.inserted} written, ${counts.accounts.unchanged} unchanged, ${counts.accounts.skippedNoSecret} skipped (no secret), ${counts.accounts.skippedProvider} skipped (dropped provider)`,
	);
	console.log(
		`  quota:     ${counts.quota.total} total, ${counts.quota.inserted} written, ${counts.quota.skippedNoAccount} skipped (no account)`,
	);
	console.log(`  settings:  ${counts.settings.written} written`);
	console.log(
		`  usage:     ${counts.usage.dailyUsageRows} daily_usage rows, ${counts.usage.accountUsageRows} account rows, ${counts.usage.hourlyUsageRows} hourly_usage rows`,
	);
	if (counts.logs.missing) {
		console.log("  logs:     skipped (logs.sqlite not found)");
	} else {
		console.log(
			`  logs:     ${counts.logs.total} total, ${counts.logs.inserted} written, ${counts.logs.unchanged} unchanged, ${counts.logs.skippedAmd} skipped (amd), ${counts.logs.skippedInvalid} skipped (invalid), ${counts.logs.artifactErrors} artifact errors`,
		);
	}
}

const invoked = process.argv[1] !== undefined
	? resolve(process.argv[1]) === fileURLToPath(import.meta.url)
	: false;
if (invoked) {
	try {
		const { fromDb, toDir, fromLogs } = parseArgs(process.argv.slice(2));
		printSummary(await runImport({ fromDb, toDir, fromLogs }));
	} catch (error) {
		console.error(error instanceof Error ? error.message : error);
		process.exitCode = 1;
	}
}
