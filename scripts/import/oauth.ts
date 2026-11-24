import type { SQLOutputValue } from "node:sqlite";
import type { Repo } from "../../src/storage/repo.ts";
import { strOrNull } from "../../src/storage/mappers.ts";
import type { SourceDecrypt } from "./decrypt.ts";
import { parseExpiresAt } from "./map.ts";

type Row = Record<string, SQLOutputValue>;

// One OAuth source row -> one Direct connection's single `oauth`
// credential holding the sealed token JSON. Antigravity rows without a
// project id still import; the adapter reports "no project" until the
// user signs in again, so a stdout note is recorded per connection.
export function importOauthCredential(
	repo: Repo,
	c: Row,
	providerId: string,
	slug: string,
	connKey: string,
	label: string,
	psd: Record<string, unknown>,
	dec: SourceDecrypt,
	notes: string[],
): void {
	const where = `connection "${label}"`;
	const accessToken = String(dec(strOrNull(c.access_token), `${where} access_token`) ?? "");
	const refreshToken = String(dec(strOrNull(c.refresh_token), `${where} refresh_token`) ?? "");
	const psdProject = typeof psd.projectId === "string" ? psd.projectId : null;
	const projectId = strOrNull(c.project_id) ?? (providerId === "antigravity" ? psdProject : null);
	if (providerId === "antigravity" && projectId === null) {
		notes.push(`note: antigravity@${slug} has no project id; sign in again after import`);
	}
	repo.upsertCredential(
		{
			id: "oauth",
			connectionId: connKey,
			label: slug,
			credentialRef: "oauth",
			priority: 1,
			enabled: true,
		},
		JSON.stringify({
			accessToken,
			refreshToken,
			expiresAt: parseExpiresAt(c.token_expires_at, c.expires_at),
			projectId,
		}),
	);
}
