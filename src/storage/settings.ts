import type { DatabaseSync } from "node:sqlite";
import { stringValue } from "./rows.ts";

export function getSetting<T>(db: DatabaseSync, key: string): T | null {
	if (key.trim() === "") throw new Error("setting key must be a non-empty string");
	const row = db.prepare("SELECT value FROM settings WHERE key = ?").get(key) as Record<string, unknown> | undefined;
	if (row === undefined) return null;
	return JSON.parse(stringValue(row.value, "value")) as T;
}

export function putSetting<T>(db: DatabaseSync, key: string, value: T, now: number = Date.now()): void {
	if (key.trim() === "") throw new Error("setting key must be a non-empty string");
	const encoded = JSON.stringify(value);
	if (encoded === undefined) throw new Error("setting value must be JSON serializable");
	db.prepare(`
		INSERT INTO settings (key, value, updated_at)
		VALUES (?, ?, ?)
		ON CONFLICT(key) DO UPDATE SET
			value = excluded.value,
			updated_at = excluded.updated_at
	`).run(key, encoded, now);
}
