import { DirectError } from "../domain/errors.ts";
import type { Credential } from "../domain/types.ts";
import { credentialKey, type Repo } from "../storage/repo.ts";

// Sealed credential payload. Only ever stored via repo.upsertCredential and
// read via repo.readSecret; never contains the account email.
export type SealedOAuth = {
	accessToken: string;
	refreshToken: string;
	expiresAt: number;
	projectId: string | null;
};

export function readSealedOAuth(repo: Repo, credential: Credential): SealedOAuth {
	const key = credentialKey(credential.connectionId, credential.id);
	let parsed: unknown;
	try {
		parsed = JSON.parse(repo.readSecret(key));
	} catch {
		throw new DirectError(500, "UPSTREAM_ERROR", `oauth credential ${key} is unreadable`);
	}
	const s = parsed as Partial<SealedOAuth>;
	if (
		typeof s.accessToken !== "string" ||
		typeof s.refreshToken !== "string" ||
		typeof s.expiresAt !== "number"
	) {
		throw new DirectError(500, "UPSTREAM_ERROR", `oauth credential ${key} is malformed`);
	}
	return {
		accessToken: s.accessToken,
		refreshToken: s.refreshToken,
		expiresAt: s.expiresAt,
		projectId: typeof s.projectId === "string" ? s.projectId : null,
	};
}

export function writeSealedOAuth(
	repo: Repo,
	credential: Credential,
	sealed: SealedOAuth,
): void {
	repo.upsertCredential(credential, JSON.stringify(sealed));
}
