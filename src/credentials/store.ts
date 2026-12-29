// Credential unsealing and OAuth refresh for stored accounts. The account
// secret plaintext is JSON of Credential (src/providers/types.ts) sealed with
// src/storage/secrets.ts. Pending refresh and project discovery are shared
// by database, account and sealed credential version.
import type { DatabaseSync } from "node:sqlite";
import { setTimeout as sleep } from "node:timers/promises";
import type { Account } from "../domain/account.ts";
import type { Credential, CredentialLoader } from "../providers/types.ts";
import { hasExternalRefreshOwnership } from "./ownership.ts";
import { clearUnauthorizedState, getAccount } from "../storage/accounts.ts";
import type { SecretBox } from "../storage/secrets.ts";
import { discoverAntigravityProject, ANTIGRAVITY_ENDPOINTS } from "../oauth/antigravity.ts";
import { signInFlow, SIGN_IN_FLOWS } from "../oauth/flows.ts";
import type { OAuthCredential, SignInFlow } from "../oauth/flow.ts";
import { defaultOAuthFetch, OAuthTokenError, type OAuthFetch } from "../oauth/http.ts";

const REFRESH_WINDOW_MS = 5 * 60 * 1000;
// CLIProxyAPI's CodexOuterRefreshLead: OpenAI can drop a 10-day Codex login
// well before its stated expiry.
const CODEX_REFRESH_WINDOW_MS = 96 * 60 * 60 * 1000;
const EARLY_REFRESH_RETRY_MS = 30 * 60 * 1000;
const CREDENTIAL_WORK_TIMEOUT_MS = 30_000;

type LoadedCredential = { credential: OAuthCredential; secret: Account["secret"] };
type Flight = { work: Promise<LoadedCredential>; denial: AbortController };
const inflight = new WeakMap<DatabaseSync, Map<string, Flight>>();
// Earliest next early refresh for an account's saved credential version.
const earlyRetry = new WeakMap<DatabaseSync, Map<string, { secret: Account["secret"]; at: number }>>();

// Codes that mean only a new sign-in helps. Listed so that no other upstream
// text reaches diagnostics.
const REJECTED_GRANT_CODES: ReadonlySet<string> = new Set([
	"invalid_grant", "refresh_token_expired", "refresh_token_reused", "refresh_token_invalidated",
]);

export class InvalidGrantError extends Error {
	readonly accountId: string;
	readonly code: string;

	constructor(accountId: string, code: string, message: string) {
		super(message);
		this.name = "InvalidGrantError";
		this.accountId = accountId;
		this.code = code;
	}
}

export class ExternalCredentialOwnershipError extends InvalidGrantError {
	constructor(accountId: string) {
		super(
			accountId,
			"external_credential_owner",
			`account ${accountId}: Codex credential is owned by another client; sign in through Switchyard to obtain an independent refresh grant`,
		);
		this.name = "ExternalCredentialOwnershipError";
	}
}

export class CredentialTimeoutError extends Error {
	constructor() {
		super("Credential update timed out");
		this.name = "CredentialTimeoutError";
	}
}

export type CredentialStoreDeps = {
	db: DatabaseSync;
	secrets: SecretBox;
	fetch?: OAuthFetch;
	now?: () => number;
	// Version used by this caller, updated if shared work reseals the credential.
	onVersion?: (secret: Account["secret"]) => void;
	// Catalogs cannot reuse stale data once denial headers arrive, even if the token error body stalls.
	failOnAuthHeaders?: boolean;
	// Injectable for tests that exercise Antigravity project discovery polling.
	sleep?: (ms: number) => Promise<void>;
	// Flow registry override for tests; defaults to SIGN_IN_FLOWS.
	flows?: readonly SignInFlow[];
};

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function parseCredential(raw: string, accountId: string): Credential {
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

function sealCredential(secrets: SecretBox, credential: Credential): Account["secret"] {
	return secrets.seal(JSON.stringify(credential));
}

function needsRefresh(credential: OAuthCredential, now: number): boolean {
	return credential.expiresAt !== null &&
		(credential.expiresAt <= now || (!!credential.refreshToken && credential.expiresAt - now < REFRESH_WINDOW_MS));
}

// A Codex login renewed well ahead of expiry, while its token still works.
function wantsEarlyRefresh(db: DatabaseSync, account: Account, credential: OAuthCredential, now: number): boolean {
	if (account.provider !== "codex" || !credential.refreshToken || credential.expiresAt === null) return false;
	if (credential.expiresAt - now >= CODEX_REFRESH_WINDOW_MS) return false;
	const retry = earlyRetry.get(db)?.get(account.id);
	return retry?.secret !== account.secret || now >= retry.at;
}

function postponeEarlyRefresh(db: DatabaseSync, account: Account, secret: Account["secret"], now: number): void {
	const retries = earlyRetry.get(db) ?? new Map();
	earlyRetry.set(db, retries.set(account.id, { secret, at: now + EARLY_REFRESH_RETRY_MS }));
}

function needsProject(account: Account, credential: OAuthCredential): boolean {
	return (account.provider === "antigravity" || account.provider === "agy") && !credential.meta["project_id"]?.trim();
}

function requireCurrent(db: DatabaseSync, account: Account, secret = account.secret): void {
	const current = getAccount(db, account.id);
	if (!current?.enabled || current.provider !== account.provider || current.secret !== secret) {
		throw new Error("Account changed during credential refresh");
	}
}

function currentCredential(db: DatabaseSync, secrets: SecretBox, account: Account): { secret: Account["secret"]; credential: Credential } {
	const current = getAccount(db, account.id);
	if (!current?.enabled || current.provider !== account.provider) {
		throw new Error("Account changed during credential refresh");
	}
	return { secret: current.secret, credential: parseCredential(secrets.open(current.secret), current.id) };
}

function waitFor<T>(work: Promise<T>, signal?: AbortSignal): Promise<T> {
	if (signal === undefined) return work;
	const stopped = Promise.withResolvers<never>();
	const abort = () => stopped.reject(signal.reason);
	if (signal.aborted) abort();
	else signal.addEventListener("abort", abort, { once: true });
	return Promise.race([work, stopped.promise]).finally(() => signal.removeEventListener("abort", abort));
}

async function refreshCredential(
	deps: CredentialStoreDeps,
	account: Account,
	credential: OAuthCredential,
	now: number,
	fetch: OAuthFetch,
): Promise<OAuthCredential> {
	if (!credential.refreshToken) throw new Error(`account ${account.id}: OAuth credential has no refresh token`);
	const flow = signInFlow(account.provider, deps.flows ?? SIGN_IN_FLOWS);
	if (flow === null) throw new Error(`account ${account.id}: no OAuth refresh flow for provider ${account.provider}`);
	try {
		return await flow.refresh({ fetch, now: () => now }, credential);
	} catch (error) {
		if (error instanceof OAuthTokenError) {
			const known = error.oauthError !== null && REJECTED_GRANT_CODES.has(error.oauthError);
			// Like the Codex client, treat any 401 from OpenAI's token endpoint as final.
			if (known || (account.provider === "codex" && error.status === 401)) {
				throw new InvalidGrantError(account.id, known ? error.oauthError! : "HTTP 401", `account ${account.id}: ${error.message}`);
			}
		}
		throw error;
	}
}

async function updateCredential(
	deps: CredentialStoreDeps,
	account: Account,
	credential: OAuthCredential,
	now: () => number,
	refreshAt: number | null,
	signal: AbortSignal,
	denial: AbortController,
): Promise<LoadedCredential> {
	const fetchImpl = deps.fetch ?? defaultOAuthFetch;
	const fetch: OAuthFetch = async (url, init) => {
		signal.throwIfAborted();
		const response = await fetchImpl(url, { ...init, signal: init.signal ? AbortSignal.any([init.signal, signal]) : signal });
		if ((response.status === 401 || response.status === 403) && !signal.aborted) {
			denial.abort(new OAuthTokenError(response.status, null, `Credential authorization returned HTTP ${response.status}`));
		}
		return response;
	};
	if (refreshAt !== null) {
		credential = await refreshCredential(deps, account, credential, refreshAt, fetch);
		signal.throwIfAborted();
	}
	if (needsProject(account, credential)) {
		const projectId = await discoverAntigravityProject(credential.accessToken, ANTIGRAVITY_ENDPOINTS, {
			fetch: (url, init) => {
				requireCurrent(deps.db, account);
				return fetch(url, init);
			},
			sleep: deps.sleep ?? ((ms) => sleep(ms, undefined, { signal })),
		});
		credential = { ...credential, meta: { ...credential.meta, project_id: projectId } };
	}
	// A transport or injected flow may settle after the deadline fires.
	signal.throwIfAborted();
	const secret = sealCredential(deps.secrets, credential);
	const result = deps.db.prepare(`UPDATE accounts SET secret_sealed = ?, updated_at = ?
		WHERE id = ? AND provider_id = ? AND enabled = 1 AND secret_sealed = ?`)
		.run(secret, now(), account.id, account.provider, account.secret);
	if (result.changes === 0) throw new Error("Account changed during credential refresh");
	if (account.provider === "codex") {
		clearUnauthorizedState(deps.db, account.id);
		// A token issued with under 96 hours to run must not renew on every request.
		postponeEarlyRefresh(deps.db, account, secret, now());
	}
	return { credential, secret };
}

export function credentialFor(deps: CredentialStoreDeps, account: Account, signal?: AbortSignal): CredentialLoader {
	const { db, secrets, now = Date.now, onVersion, failOnAuthHeaders } = deps;
	let issuedVersion: Account["secret"] | undefined;
	return async (reason) => {
		signal?.throwIfAborted();
		const stored = getAccount(db, account.id);
		if (!stored?.enabled || stored.provider !== account.provider) throw new Error("Account is unavailable");
		// A delayed rejection must never rotate or bench a replacement sign-in.
		if (reason === "unauthorized" && stored.secret !== issuedVersion) {
			throw new Error("Account changed after the request was sent");
		}
		issuedVersion = stored.secret;
		onVersion?.(stored.secret);
		let pending = inflight.get(db);
		const key = pending === undefined ? undefined : JSON.stringify([stored.id, stored.provider, stored.secret]);
		let flight = key === undefined ? undefined : pending?.get(key);
		const credential = parseCredential(secrets.open(stored.secret), stored.id);
		if (credential.kind !== "oauth") return credential;
		const refreshAt = now();
		const required = reason === "unauthorized" || needsRefresh(credential, refreshAt) || needsProject(stored, credential);
		const refresh = reason === "unauthorized" || needsRefresh(credential, refreshAt) ||
			wantsEarlyRefresh(db, stored, credential, refreshAt);
		if (stored.provider === "codex" && credential.refreshToken && refresh && hasExternalRefreshOwnership(credential.meta)) {
			throw new ExternalCredentialOwnershipError(stored.id);
		}
		if (flight === undefined) {
			if (!refresh && !needsProject(stored, credential)) return credential;
			if (pending === undefined) {
				pending = new Map();
				inflight.set(db, pending);
			}
			const versionKey = key ?? JSON.stringify([stored.id, stored.provider, stored.secret]);
			const flights = pending;
			// The flight owns its deadline; callers can only stop their own wait.
			const deadline = new AbortController();
			const denial = new AbortController();
			const timer = setTimeout(() => deadline.abort(new CredentialTimeoutError()), CREDENTIAL_WORK_TIMEOUT_MS);
			const update = updateCredential(deps, stored, credential, now, refresh ? refreshAt : null, deadline.signal, denial);
			const work = waitFor(update, deadline.signal).finally(() => {
				clearTimeout(timer);
				flights.delete(versionKey);
				if (flights.size === 0) inflight.delete(db);
			});
			flight = { work, denial };
			flights.set(versionKey, flight);
		}
		const waitSignal = !failOnAuthHeaders ? signal : signal === undefined ? flight.denial.signal
			: AbortSignal.any([signal, flight.denial.signal]);
		let loaded: LoadedCredential;
		// Revalidate after waiting on both success and failure, including invalid_grant.
		try {
			loaded = await waitFor(flight.work, waitSignal);
		} catch (error) {
			signal?.throwIfAborted();
			const current = currentCredential(db, secrets, stored);
			if (current.secret !== stored.secret && error instanceof InvalidGrantError) {
				issuedVersion = current.secret;
				onVersion?.(current.secret);
				return current.credential;
			}
			// The stored token still works, so a failed early renewal can wait.
			if (required) throw error;
			postponeEarlyRefresh(db, stored, stored.secret, now());
			return credential;
		}
		signal?.throwIfAborted();
		const current = currentCredential(db, secrets, stored);
		if (current.secret !== loaded.secret) {
			issuedVersion = current.secret;
			onVersion?.(current.secret);
			return current.credential;
		}
		issuedVersion = current.secret;
		onVersion?.(current.secret);
		return loaded.credential;
	};
}
