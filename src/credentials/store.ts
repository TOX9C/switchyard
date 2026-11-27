// Credential unsealing and OAuth refresh for stored accounts. The account
// secret plaintext is JSON of Credential (src/providers/types.ts) sealed with
// src/storage/secrets.ts. Refreshes run single-flight per account so
// concurrent requests share one token refresh; a refresh rejected with
// invalid_grant throws InvalidGrantError.
import type { DatabaseSync } from "node:sqlite";
import type { Account } from "../domain/account.ts";
import { createAccount } from "../domain/account.ts";
import type { Credential } from "../providers/types.ts";
import { getAccount, upsertAccount } from "../storage/accounts.ts";
import type { SecretBox } from "../storage/secrets.ts";
import { ANTIGRAVITY_ENDPOINTS, discoverAntigravityProject, refreshAntigravityToken } from "../oauth/antigravity.ts";
import { CLAUDE_ENDPOINTS, refreshClaudeCode } from "../oauth/claude.ts";
import { OAuthTokenError, type OAuthFetch } from "../oauth/http.ts";

const REFRESH_WINDOW_MS = 5 * 60 * 1000;
const DEFAULT_EXPIRES_IN_S = 3600;

export class InvalidGrantError extends Error {
	readonly accountId: string;

	constructor(accountId: string, message = "OAuth refresh rejected with invalid_grant") {
		super(message);
		this.name = "InvalidGrantError";
		this.accountId = accountId;
	}
}

export type CredentialStoreDeps = {
	db: DatabaseSync;
	secrets: SecretBox;
	fetch?: OAuthFetch;
	now?: () => number;
	// Injectable for tests that exercise Antigravity project discovery polling.
	sleep?: (ms: number) => Promise<void>;
};

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseCredential(raw: string, accountId: string): Credential {
	let data: unknown;
	try {
		data = JSON.parse(raw);
	} catch {
		throw new Error(`account ${accountId}: sealed secret is not valid credential JSON`);
	}
	if (!isRecord(data)) throw new Error(`account ${accountId}: sealed secret is not a credential object`);
	if (data.kind === "api-key" && typeof data.key === "string" && data.key !== "") {
		return { kind: "api-key", key: data.key };
	}
	if (data.kind === "oauth" && typeof data.accessToken === "string" && data.accessToken !== "") {
		const meta: Record<string, string> = {};
		if (isRecord(data.meta)) {
			for (const [key, value] of Object.entries(data.meta)) {
				if (typeof value === "string") meta[key] = value;
			}
		}
		return {
			kind: "oauth",
			accessToken: data.accessToken,
			refreshToken: typeof data.refreshToken === "string" ? data.refreshToken : null,
			expiresAt: typeof data.expiresAt === "number" ? data.expiresAt : null,
			meta,
		};
	}
	throw new Error(`account ${accountId}: sealed secret is not a usable credential`);
}

function sealCredential(secrets: SecretBox, credential: Credential): string {
	return secrets.seal(JSON.stringify(credential));
}

function isAntigravity(provider: string): boolean {
	return provider === "antigravity" || provider === "agy";
}

function needsRefresh(credential: Credential, now: number): boolean {
	return (
		credential.kind === "oauth" &&
		credential.expiresAt !== null &&
		credential.expiresAt - now < REFRESH_WINDOW_MS
	);
}

async function refreshCredential(
	deps: CredentialStoreDeps,
	account: Account,
	credential: Extract<Credential, { kind: "oauth" }>,
	now: number,
): Promise<Credential> {
	const refreshToken = credential.refreshToken;
	if (refreshToken === null || refreshToken === "") {
		throw new Error(`account ${account.id}: OAuth credential has no refresh token`);
	}
	const fetchImpl = deps.fetch;
	try {
		if (isAntigravity(account.provider)) {
			const token = await refreshAntigravityToken(fetchImpl ?? defaultFetch(), ANTIGRAVITY_ENDPOINTS, {
				refreshToken,
			});
			return {
				kind: "oauth",
				accessToken: token.accessToken,
				refreshToken: token.refreshToken ?? refreshToken,
				expiresAt: now + token.expiresIn * 1000,
				meta: { ...credential.meta },
			};
		}
		if (account.provider === "claude-code") {
			const token = await refreshClaudeCode(fetchImpl ?? defaultFetch(), CLAUDE_ENDPOINTS, {
				refreshToken,
			});
			return {
				kind: "oauth",
				accessToken: token.accessToken,
				refreshToken: token.refreshToken ?? refreshToken,
				expiresAt: now + token.expiresIn * 1000,
				meta: { ...credential.meta },
			};
		}
		throw new Error(`account ${account.id}: no OAuth refresh flow for provider ${account.provider}`);
	} catch (error) {
		if (error instanceof OAuthTokenError && error.oauthError === "invalid_grant") {
			throw new InvalidGrantError(account.id, `account ${account.id}: ${error.message}`);
		}
		throw error;
	}
}

// Antigravity executors need a Google Cloud project id. When the sealed
// credential lacks one, discover it once and persist it with the credential.
async function ensureProjectId(
	deps: CredentialStoreDeps,
	account: Account,
	credential: Credential,
): Promise<Credential> {
	if (!isAntigravity(account.provider) || credential.kind !== "oauth") return credential;
	const projectId = credential.meta["project_id"];
	if (typeof projectId === "string" && projectId.trim() !== "") return credential;
	const discovered = await discoverAntigravityProject(
		credential.accessToken,
		ANTIGRAVITY_ENDPOINTS,
		{ fetch: deps.fetch, sleep: deps.sleep },
	);
	return {
		...credential,
		meta: { ...credential.meta, project_id: discovered },
	};
}

function defaultFetch() {
	// Lazy so tests can run without a global fetch stub.
	return (url: string, init: Parameters<OAuthFetch>[1]) => fetch(url, init);
}

export function credentialFor(deps: CredentialStoreDeps, account: Account): () => Promise<Credential> {
	const inflight = new Map<string, Promise<Credential>>();
	const now = deps.now ?? (() => Date.now());

	const load = async (): Promise<Credential> => {
		const stored = getAccount(deps.db, account.id) ?? account;
		let credential = parseCredential(deps.secrets.open(stored.secret), stored.id);
		let changed = false;

		if (needsRefresh(credential, now())) {
			credential = await refreshCredential(deps, stored, credential as Extract<Credential, { kind: "oauth" }>, now());
			changed = true;
		}
		const ensured = await ensureProjectId(deps, stored, credential);
		if (ensured !== credential) {
			credential = ensured;
			changed = true;
		}
		if (changed) {
			const next = createAccount({
				...stored,
				secret: sealCredential(deps.secrets, credential),
			});
			upsertAccount(deps.db, next);
		}
		return credential;
	};

	return () => {
		const key = account.id;
		const existing = inflight.get(key);
		if (existing !== undefined) return existing;
		const promise = load().finally(() => {
			inflight.delete(key);
		});
		inflight.set(key, promise);
		return promise;
	};
}
