import type { DatabaseSync } from "node:sqlite";
import type { Account } from "../domain/account.ts";
import { CredentialTimeoutError, credentialFor, type CredentialStoreDeps } from "../credentials/store.ts";
import { directFetch, type UpstreamFetch } from "../net/egress.ts";
import { defaultOAuthFetch, OAuthTokenError, type OAuthFetch } from "../oauth/http.ts";
import { getAccount, listAccountsByProvider } from "../storage/accounts.ts";
import { getProvider } from "../storage/providers.ts";
import type { SecretBox } from "../storage/secrets.ts";
import { readAntigravityQuota } from "./antigravity.ts";
import { readClaudeCodeQuota } from "./claude-code.ts";
import { readCodexQuota } from "./codex.ts";
import { readOpencodeQuota } from "./opencode.ts";
import { insertQuotaSamples, pruneQuotaSamplesIfDue, QUOTA_RETENTION_MS } from "./store.ts";
import { QuotaHttpError, type QuotaReader, type QuotaWindow } from "./types.ts";

export const QUOTA_SAMPLE_INTERVAL_MS = 30 * 60_000;

const READ_TIMEOUT_MS = 30_000;
// Accounts read at once. Each read waits on a token refresh and an upstream
// round trip, so reading them one after another made "Sample now" take the
// sum of every account's latency.
const SAMPLE_CONCURRENCY = 6;

// Runs fn over items with at most `limit` in flight; results keep item order.
async function mapLimit<T, R>(items: readonly T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
	const results: R[] = new Array(items.length);
	let next = 0;
	const worker = async () => {
		while (next < items.length) {
			const i = next++;
			results[i] = await fn(items[i]!);
		}
	};
	await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
	return results;
}

type ReaderEntry = { reader: QuotaReader } | { opencode: true };

// provider_id -> quota reader. "agy" is the alias of antigravity
// (provider_alias.agy); OpenCode Zen shares the Go usage endpoint upstream.
const READERS: Readonly<Record<string, ReaderEntry>> = {
	antigravity: { reader: readAntigravityQuota },
	agy: { reader: readAntigravityQuota },
	"claude-code": { reader: readClaudeCodeQuota },
	codex: { reader: readCodexQuota },
	"opencode-go": { opencode: true },
	"opencode-zen": { opencode: true },
};

export type QuotaSamplerDeps = {
	db: DatabaseSync;
	secrets: SecretBox;
	// Per-provider fetch from the egress router (src/net/egress.ts).
	fetchFor?: (provider: string) => UpstreamFetch;
	// One fetch for every quota read; tests inject a stub here.
	fetch?: UpstreamFetch;
	// Fetch used by credentialFor for OAuth token refreshes.
	oauthFetch?: OAuthFetch;
	// Per-provider OAuth fetch from the egress router (src/net/egress.ts).
	oauthFetchFor?: (provider: string) => OAuthFetch;
	now?: () => number;
	// Sampling period; injectable for tests. Default 30 minutes.
	intervalMs?: number;
};

export type SampleFailure = { category: QuotaSampleError["category"]; count: number; at: number };

export type QuotaCheck = { status: "quota" | "empty" | "denied" | "limited" | QuotaSampleError["category"]; at: number };
type Outcome = { windows: number } | QuotaSampleError;

export type QuotaSampler = {
	checkAccount(account: Account): Promise<QuotaCheck | undefined>;
	lastCheck(account: Account): QuotaCheck | undefined;
	lastFailure?(accountId: string): SampleFailure | undefined;
	// providerId limits a manual sample to that provider's accounts; omitted
	// samples every quota account.
	tick(source?: "scheduled", providerId?: string): Promise<QuotaTickResult>;
	start(): () => void;
};

export type QuotaSampleError = {
	providerId: string;
	accountId: string;
	category: "credential" | "timeout" | "read" | "store";
	error: string;
};

export type QuotaTickResult = {
	status: "completed" | "busy" | "failed";
	joined?: true;
	accounts: number;
	windows: number;
	errors: QuotaSampleError[];
};

export function hasQuotaReader(provider: string): boolean {
	return Object.hasOwn(READERS, provider);
}

function readerFor(provider: string): ((ctx: Parameters<QuotaReader>[0]) => Promise<QuotaWindow[]>) | null {
	const entry = hasQuotaReader(provider) ? READERS[provider] : undefined;
	if (entry === undefined) return null;
	if ("reader" in entry) return entry.reader;
	return (ctx) => readOpencodeQuota(ctx, provider);
}

export function quotaAccounts(db: DatabaseSync, providerId?: string): Account[] {
	const providers = providerId === undefined ? Object.keys(READERS) : Object.keys(READERS).filter((p) => p === providerId);
	return providers.flatMap((provider) => getProvider(db, provider)?.enabled
		? listAccountsByProvider(db, provider).filter((account) => account.enabled) : []);
}

export function createQuotaSampler(deps: QuotaSamplerDeps): QuotaSampler {
	const now = deps.now ?? (() => Date.now());
	const injected = deps.fetch;
	const fetchFor = injected !== undefined ? () => injected : (deps.fetchFor ?? (() => directFetch));
	const credentialDepsFor = (provider: string): CredentialStoreDeps => ({
		db: deps.db,
		secrets: deps.secrets,
		fetch: deps.oauthFetch ?? deps.oauthFetchFor?.(provider) ?? defaultOAuthFetch,
		now,
	});
	// providerId is undefined for a sample of every account.
	let inFlight: { providerId: string | undefined; promise: Promise<QuotaTickResult> } | null = null;
	let lastPrune = 0;
	const checks = new Map<string, { secret: Account["secret"]; check: QuotaCheck; failure?: SampleFailure }>();
	const pending = new Map<string, Promise<Outcome>>();
	const lastCheck = (account: Account) => {
		const saved = checks.get(account.id);
		return saved?.secret === account.secret ? saved.check : undefined;
	};

	// One account: refresh its credential, read its windows, store them.
	const readAccount = async (account: Account): Promise<Outcome> => {
		let secret = account.secret;
		const current = () => {
			const stored = getAccount(deps.db, account.id);
			return stored?.enabled && stored.provider === account.provider && stored.secret === secret &&
				getProvider(deps.db, account.provider)?.enabled;
		};
		let outcome: Outcome;
		let detail: "denied" | "limited" | undefined;
		let category: QuotaSampleError["category"] = "credential";
		let signal: AbortSignal | undefined;
		try {
			const load = credentialFor({ ...credentialDepsFor(account.provider), onVersion: value => { secret = value; } }, account);
			const credential = await load();
			const reader = readerFor(account.provider);
			if (reader === null) return { windows: 0 };
			category = "read";
			signal = AbortSignal.timeout(READ_TIMEOUT_MS);
			const windows = await reader({
				account, credential, fetch: fetchFor(account.provider), signal,
				async loadCredential(reason) {
					category = "credential";
					const updated = await load(reason);
					category = "read";
					return updated;
				},
			});
			if (!current()) throw new Error("Account changed during quota check");
			category = "store";
			insertQuotaSamples(deps.db, account.provider, account.id, now(), windows);
			outcome = { windows: windows.length };
		} catch (error) {
			const code = error instanceof QuotaHttpError || error instanceof OAuthTokenError ? error.status : undefined;
			if (code === 401) category = "credential";
			if (code === 403 || code === 429) {
				category = "read";
				detail = code === 403 ? "denied" : "limited";
			}
			if (code !== undefined && code >= 500) category = "read";
			if (signal?.aborted || error instanceof CredentialTimeoutError) category = "timeout";
			outcome = { providerId: account.provider, accountId: account.id, category, error: "Quota read failed" };
		}
		if (current()) {
			const at = now();
			const previous = checks.get(account.id);
			const count = previous?.secret === secret ? previous.failure?.count ?? 0 : 0;
			const failure = "error" in outcome ? { category: outcome.category, count: count + 1, at } : undefined;
			const status = "error" in outcome ? detail ?? outcome.category : outcome.windows ? "quota" : "empty";
			checks.set(account.id, { secret, check: { status, at }, failure });
		}
		return outcome;
	};

	// A key test and a scheduled sample can overlap. Record one outcome per read.
	const sampleAccount = (account: Account): Promise<Outcome> => {
		const key = JSON.stringify([account.id, account.secret]);
		const existing = pending.get(key);
		if (existing) return existing;
		const work = readAccount(account).finally(() => pending.delete(key));
		pending.set(key, work);
		return work;
	};

	const sample = async (providerId: string | undefined): Promise<QuotaTickResult> => {
		try {
			const accounts = quotaAccounts(deps.db, providerId);
			const outcomes = await mapLimit(accounts, SAMPLE_CONCURRENCY, sampleAccount);
			if (providerId === undefined) {
				const active = new Set<string>(accounts.map(a => a.id));
				for (const id of checks.keys()) if (!active.has(id)) checks.delete(id);
			}
			const errors = outcomes.filter((o): o is QuotaSampleError => "error" in o);
			const windows = outcomes.reduce((n, o) => n + ("windows" in o ? o.windows : 0), 0);
			lastPrune = pruneQuotaSamplesIfDue(deps.db, now(), lastPrune);
			return { status: "completed", accounts: accounts.length, windows, errors };
		} catch {
			return { status: "failed", accounts: 0, windows: 0, errors: [] };
		}
	};

	const run = async (providerId: string | undefined): Promise<QuotaTickResult> => {
		const promise = sample(providerId);
		inFlight = { providerId, promise };
		try {
			return await promise;
		} finally {
			inFlight = null;
		}
	};

	// A manual tick joins an in-flight sample that covers its provider, and
	// otherwise waits for it to finish before sampling its own.
	const manual = async (providerId: string | undefined): Promise<QuotaTickResult> => {
		while (inFlight !== null) {
			const current = inFlight;
			if (current.providerId === undefined || current.providerId === providerId) {
				return { ...await current.promise, joined: true };
			}
			await current.promise;
		}
		return run(providerId);
	};

	const tick: QuotaSampler["tick"] = async (source, providerId) => {
		let result: QuotaTickResult;
		if (source !== "scheduled") result = await manual(providerId);
		else if (inFlight !== null) result = { status: "busy", accounts: 0, windows: 0, errors: [] };
		else result = await run(undefined);
		if (source === "scheduled" || result.status === "failed") {
			console.info(JSON.stringify({
				event: "quota_sample", status: result.status, accounts: result.accounts,
				windows: result.windows, failures: result.errors,
			}));
		}
		return result;
	};

	return {
		tick,
		lastCheck,
		lastFailure(id) {
			const saved = checks.get(id);
			return saved?.failure && getAccount(deps.db, id)?.secret === saved.secret ? saved.failure : undefined;
		},
		async checkAccount(account) {
			await sampleAccount(account);
			const current = getAccount(deps.db, account.id);
			return current?.enabled && getProvider(deps.db, current.provider)?.enabled ? lastCheck(current) : undefined;
		},
		start() {
			const id = setInterval(() => void tick("scheduled"), deps.intervalMs ?? QUOTA_SAMPLE_INTERVAL_MS);
			id.unref?.();
			return () => clearInterval(id);
		},
	};
}
