import { mkdirSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";

const DEFAULT_MIGRATIONS_DIR = fileURLToPath(new URL("./migrations/", import.meta.url));

export function withTransaction<T>(db: DatabaseSync, fn: () => T): T {
	db.exec("BEGIN IMMEDIATE");
	try {
		const result = fn();
		db.exec("COMMIT");
		return result;
	} catch (error) {
		db.exec("ROLLBACK");
		throw error;
	}
}

function appliedMigrations(db: DatabaseSync): Set<string> {
	const rows = db.prepare("SELECT name FROM schema_migrations").all() as Record<string, unknown>[];
	return new Set(rows.map((row) => String(row.name)));
}

export function migrate(db: DatabaseSync, migrationsDir: string = DEFAULT_MIGRATIONS_DIR): void {
	db.exec(`
		CREATE TABLE IF NOT EXISTS schema_migrations (
			name TEXT PRIMARY KEY,
			applied_at INTEGER NOT NULL
		)
	`);
	const applied = appliedMigrations(db);
	const files = readdirSync(migrationsDir, { withFileTypes: true })
		.filter((entry) => entry.isFile() && entry.name.endsWith(".sql"))
		.map((entry) => entry.name)
		.sort();
	for (const file of files) {
		if (applied.has(file)) continue;
		const sql = readFileSync(join(migrationsDir, file), "utf8");
		withTransaction(db, () => {
			db.exec(sql);
			db.prepare("INSERT INTO schema_migrations (name, applied_at) VALUES (?, ?)").run(file, Date.now());
		});
	}
}

export type OpenDbOptions = {
	migrationsDir?: string;
};

export function openDb(path: string, options: OpenDbOptions = {}): DatabaseSync {
	if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
	const db = new DatabaseSync(path);
	db.exec(`
		PRAGMA journal_mode = WAL;
		PRAGMA foreign_keys = ON;
		PRAGMA busy_timeout = 5000;
	`);
	migrate(db, options.migrationsDir);
	return db;
}
