import type { DatabaseSync } from "node:sqlite";
import type { Account } from "../domain/account.ts";
import { credentialFor, type CredentialStoreDeps } from "../credentials/store.ts";
import { directFetch, type UpstreamFetch } from "../net/egress.ts";
import { defaultOAuthFetch, type OAuthFetch } from "../oauth/http.ts";
import { listAccountsByProvider } from "../storage/accounts.ts";
import { getProvider } from "../storage/providers.ts";
import type { SecretBox } from "../storage/secrets.ts";
import { readAntigravityQuota } from "./antigravity.ts";
import { readClaudeCodeQuota } from "./claude-code.ts";
import { CodexQuotaAuthError, readCodexQuota } from "./codex.ts";
import { readOpencodeQuota } from "./opencode.ts";
import { insertQuotaSamples, pruneQuotaSamplesIfDue, QUOTA_RETENTION_MS } from "./store.ts";
import type { QuotaReader, QuotaWindow } from "./types.ts";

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
	now?: () => number;
	// Sampling period; injectable for tests. Default 30 minutes.
	intervalMs?: number;
};

export type SampleFailure = { category: QuotaSampleError["category"]; count: number; at: number };

export type QuotaSampler = {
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

function readerFor(provider: string): ((ctx: Parameters<QuotaReader>[0]) => Promise<QuotaWindow[]>) | null {
	const entry = READERS[provider];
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
	const credentialDeps: CredentialStoreDeps = {
		db: deps.db,
		secrets: deps.secrets,
		fetch: deps.oauthFetch ?? defaultOAuthFetch,
		now,
	};
	// providerId is undefined for a sample of every account.
	let inFlight: { providerId: string | undefined; promise: Promise<QuotaTickResult> } | null = null;
	let lastPrune = 0;
	const failures = new Map<string, SampleFailure>();

	// One account: refresh its credential, read its windows, store them.
	const sampleAccount = async (account: Account): Promise<{ windows: number } | QuotaSampleError> => {
		let category: QuotaSampleError["category"] = "credential";
		let signal: AbortSignal | undefined;
		try {
			const load = credentialFor(credentialDeps, account);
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
			category = "store";
			insertQuotaSamples(deps.db, account.provider, account.id, now(), windows);
			return { windows: windows.length };
		} catch (error) {
			if (error instanceof CodexQuotaAuthError) category = "credential";
			if (category === "read" && signal?.aborted) category = "timeout";
			return { providerId: account.provider, accountId: account.id, category, error: "Quota read failed" };
		}
	};

	const sample = async (providerId: string | undefined): Promise<QuotaTickResult> => {
		try {
			const accounts = quotaAccounts(deps.db, providerId);
			const outcomes = await mapLimit(accounts, SAMPLE_CONCURRENCY, sampleAccount);
			if (providerId === undefined) {
				const active = new Set<string>(accounts.map(a => a.id));
				for (const id of failures.keys()) if (!active.has(id)) failures.delete(id);
			}
			outcomes.forEach((outcome, i) => {
				const id = accounts[i].id;
				if ("error" in outcome) {
					failures.set(id, { category: outcome.category, at: now(), count: (failures.get(id)?.count ?? 0) + 1 });
				} else {
					failures.delete(id);
				}
			});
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
		lastFailure: id => failures.get(id),
		start() {
			const id = setInterval(() => void tick("scheduled"), deps.intervalMs ?? QUOTA_SAMPLE_INTERVAL_MS);
			id.unref?.();
			return () => clearInterval(id);
		},
	};
}
