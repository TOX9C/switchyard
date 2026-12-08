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

export type QuotaSampler = {
	tick(source?: "scheduled"): Promise<QuotaTickResult>;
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

export function quotaAccounts(db: DatabaseSync): Account[] {
	return Object.keys(READERS).flatMap((provider) => listAccountsByProvider(db, provider).filter((account) => account.enabled));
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
	let inFlight: Promise<QuotaTickResult> | null = null;
	let lastPrune = 0;

	const sample = async (): Promise<QuotaTickResult> => {
		const result: QuotaTickResult = { status: "completed", accounts: 0, windows: 0, errors: [] };
		try {
			for (const account of quotaAccounts(deps.db)) {
				result.accounts += 1;
				let category: QuotaSampleError["category"] = "credential";
				let signal: AbortSignal | undefined;
				try {
					const credential = await credentialFor(credentialDeps, account)();
					const reader = readerFor(account.provider);
					if (reader === null) continue;
					category = "read";
					signal = AbortSignal.timeout(READ_TIMEOUT_MS);
					const windows = await reader({ account, credential, fetch: fetchFor(account.provider), signal });
					category = "store";
					insertQuotaSamples(deps.db, account.provider, account.id, now(), windows);
					result.windows += windows.length;
				} catch {
					if (category === "read" && signal?.aborted) category = "timeout";
					result.errors.push({ providerId: account.provider, accountId: account.id, category, error: "Quota read failed" });
				}
			}
			lastPrune = pruneQuotaSamplesIfDue(deps.db, now(), lastPrune);
		} catch {
			result.status = "failed";
		}
		return result;
	};

	const tick: QuotaSampler["tick"] = async (source) => {
		if (inFlight !== null && source !== "scheduled") return { ...await inFlight, joined: true };
		let result: QuotaTickResult;
		if (inFlight !== null) {
			result = { status: "busy", accounts: 0, windows: 0, errors: [] };
		} else {
			inFlight = sample();
			try {
				result = await inFlight;
			} finally {
				inFlight = null;
			}
		}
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
		start() {
			const id = setInterval(() => void tick("scheduled"), deps.intervalMs ?? QUOTA_SAMPLE_INTERVAL_MS);
			id.unref?.();
			return () => clearInterval(id);
		},
	};
}
