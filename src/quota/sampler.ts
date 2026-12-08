import type { DatabaseSync } from "node:sqlite";
import type { Account } from "../domain/account.ts";
import { credentialFor, type CredentialStoreDeps } from "../credentials/store.ts";
import { directFetch, type UpstreamFetch } from "../net/egress.ts";
import { defaultOAuthFetch, type OAuthFetch } from "../oauth/http.ts";
import { listAccountsByProvider } from "../storage/accounts.ts";
import type { SecretBox } from "../storage/secrets.ts";
import { readAntigravityQuota } from "./antigravity.ts";
import { readClaudeCodeQuota } from "./claude-code.ts";
import { readCodexQuota } from "./codex.ts";
import { readOpencodeQuota } from "./opencode.ts";
import { insertQuotaSamples, pruneQuotaSamplesIfDue, QUOTA_RETENTION_MS } from "./store.ts";
import type { QuotaReader, QuotaWindow } from "./types.ts";

export const QUOTA_SAMPLE_INTERVAL_MS = 30 * 60_000;

const READ_TIMEOUT_MS = 30_000;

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

export type QuotaSampleError = { accountId: string; error: string };

export type QuotaTickResult = {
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

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

export function createQuotaSampler(deps: QuotaSamplerDeps): {
	tick(): Promise<QuotaTickResult>;
	start(): () => void;
} {
	const now = deps.now ?? (() => Date.now());
	const injected = deps.fetch;
	const fetchFor = injected !== undefined ? () => injected : (deps.fetchFor ?? (() => directFetch));
	const credentialDeps: CredentialStoreDeps = {
		db: deps.db,
		secrets: deps.secrets,
		fetch: deps.oauthFetch ?? defaultOAuthFetch,
		now,
	};
	let running = false;
	let lastPrune = 0;

	const sampleAccount = async (account: Account): Promise<{ windows: number; error: string | null }> => {
		const getCredential = credentialFor(credentialDeps, account);
		const credential = await getCredential();
		const reader = readerFor(account.provider);
		if (reader === null) return { windows: 0, error: null };
		const signal = AbortSignal.timeout(READ_TIMEOUT_MS);
		const windows = await reader({ account, credential, fetch: fetchFor(account.provider), signal });
		const at = now();
		insertQuotaSamples(deps.db, account.provider, account.id, at, windows);
		return { windows: windows.length, error: null };
	};

	const tick = async (): Promise<QuotaTickResult> => {
		const result: QuotaTickResult = { accounts: 0, windows: 0, errors: [] };
		if (running) return result;
		running = true;
		try {
			for (const provider of Object.keys(READERS)) {
				for (const account of listAccountsByProvider(deps.db, provider)) {
					if (!account.enabled) continue;
					result.accounts += 1;
					try {
						const sampled = await sampleAccount(account);
						result.windows += sampled.windows;
					} catch (error) {
						result.errors.push({ accountId: account.id, error: errorMessage(error) });
					}
				}
			}
			lastPrune = pruneQuotaSamplesIfDue(deps.db, now(), lastPrune);
		} finally {
			running = false;
		}
		return result;
	};

	return {
		tick,
		start() {
			const id = setInterval(() => void tick(), deps.intervalMs ?? QUOTA_SAMPLE_INTERVAL_MS);
			id.unref?.();
			return () => clearInterval(id);
		},
	};
}
