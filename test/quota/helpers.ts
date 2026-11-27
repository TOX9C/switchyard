import type { DatabaseSync } from "node:sqlite";
import { createAccount, type Account } from "../../src/domain/account.ts";
import { upsertAccount as upsertAccountRow } from "../../src/storage/accounts.ts";
import { upsertProvider } from "../../src/storage/providers.ts";

export function upsertProviderForTest(db: DatabaseSync, id: string): void {
	upsertProvider(db, { id });
}

export function upsertAccount(
	db: DatabaseSync,
	input: {
		id: string;
		provider: string;
		label: string;
		priority?: number;
		enabled?: boolean;
		secret: string;
	},
): Account {
	const account = createAccount(input);
	return upsertAccountRow(db, account);
}
