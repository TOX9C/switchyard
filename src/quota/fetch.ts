import type { Dispatcher } from "undici";
import type { Connection, Credential } from "../domain/types.ts";
import type { AdapterRegistry } from "../providers/adapter.ts";
import { sanitizeMessage } from "../pipeline/sanitize.ts";
import { connectionKey, credentialKey, type Repo } from "../storage/repo.ts";
import type { OAuthService } from "../oauth/service.ts";
import type { QuotaSnapshot } from "./types.ts";
import { poolEntries } from "./pools.ts";
import type { QuotaStore } from "./store.ts";

export type QuotaFetcherDeps = {
	repo: Repo;
	adapters: AdapterRegistry;
	dispatcher: (c: Connection) => Dispatcher | undefined;
	oauth?: OAuthService;
	store: QuotaStore;
	now: () => number;
	minIntervalMs: number;
};

export type QuotaFetcher = {
	refresh(
		providerId: string,
		connectionId: string,
		opts?: { force?: boolean },
	): Promise<QuotaSnapshot | null>;
	refreshAll(): Promise<QuotaSnapshot[]>;
};

// First enabled credential by priority (listCredentials is already ordered).
export function firstEnabledCredential(
	repo: Repo,
	connKey: string,
): Credential | null {
	for (const c of repo.listCredentials(connKey)) {
		if (c.enabled) return c;
	}
	return null;
}

function sanitizeQuotaError(e: unknown, secret: string | null): string {
	const raw = e instanceof Error ? e.message : String(e);
	return sanitizeMessage(raw, secret === null ? [] : [secret]);
}

export function createQuotaFetcher(deps: QuotaFetcherDeps): QuotaFetcher {
	const inflight = new Map<string, Promise<QuotaSnapshot | null>>();

	const fetchOnce = async (
		providerId: string,
		connectionId: string,
	): Promise<QuotaSnapshot | null> => {
		const provider = deps.repo.listProviders().find((p) => p.id === providerId);
		if (provider === undefined) return null;
		const conn = deps.repo
			.listConnections(providerId)
			.find((c) => c.id === connectionId);
		if (conn === undefined) return null;
		const adapter = deps.adapters.forProvider(provider);
		if (typeof adapter.fetchQuota !== "function") return null;
		const connKey = connectionKey(providerId, conn.id);
		const cred = firstEnabledCredential(deps.repo, connKey);
		if (cred === null) return null;

		const credKey = credentialKey(connKey, cred.id);
		let secretValue: string | null = null;
		const secret = () => {
			if (secretValue === null) secretValue = deps.repo.readSecret(credKey);
			return secretValue;
		};
		try {
			const windows = await adapter.fetchQuota({
				provider,
				connection: conn,
				credential: cred,
				baseUrl: provider.baseUrl,
				secret,
				dispatcher: deps.dispatcher(conn),
				signal: new AbortController().signal,
			});
			const snap: QuotaSnapshot = {
				connectionKey: connKey,
				fetchedAt: deps.now(),
				windows,
				error: null,
			};
			deps.store.put(snap);
			recordSamples(deps.repo, connKey, providerId, snap);
			return snap;
		} catch (e) {
			try {
				secret();
			} catch {
				// Unreadable secret: nothing to redact beyond the pattern pass.
			}
			const prev = deps.store.get(connKey);
			const snap: QuotaSnapshot = {
				connectionKey: connKey,
				fetchedAt: deps.now(),
				windows: prev?.windows ?? [],
				error: sanitizeQuotaError(e, secretValue),
			};
			deps.store.put(snap);
			return snap;
		}
	};

	const api: QuotaFetcher = {
		async refresh(providerId, connectionId, opts) {
			const provider = deps.repo
				.listProviders()
				.find((p) => p.id === providerId);
			const conn =
				provider === undefined
					? undefined
					: deps.repo
							.listConnections(providerId)
							.find((c) => c.id === connectionId);
			if (provider === undefined || conn === undefined) return null;
			const connKey = connectionKey(providerId, conn.id);

			const existing = inflight.get(connKey);
			if (existing !== undefined) return existing;

			const cached = deps.store.get(connKey);
			if (
				opts?.force !== true &&
				cached !== null &&
				deps.now() - cached.fetchedAt < deps.minIntervalMs
			) {
				return cached;
			}

			// Eligibility is cheap to re-check inside fetchOnce; the dedupe map
			// must key off the connection even when the snapshot is stale.
			const flight = fetchOnce(providerId, connectionId).finally(() => {
				inflight.delete(connKey);
			});
			inflight.set(connKey, flight);
			return flight;
		},

		async refreshAll() {
			const jobs: Promise<QuotaSnapshot | null>[] = [];
			for (const p of deps.repo.listProviders()) {
				for (const c of deps.repo.listConnections(p.id)) {
					jobs.push(api.refresh(p.id, c.id));
				}
			}
			const snaps = await Promise.all(jobs);
			return snaps.filter((s): s is QuotaSnapshot => s !== null);
		},
	};
	return api;
}

const HISTORY_MS = 30 * 24 * 3_600_000;
let lastPrune = 0;

// Each successful fetch becomes one history sample per pool the account
// feeds; history older than 30 days is pruned at most once an hour.
function recordSamples(repo: Repo, connKey: string, providerId: string, snap: QuotaSnapshot): void {
	try {
		const entries = poolEntries(providerId, snap.windows).map((e) => ({ poolId: e.poolId, fraction: e.fraction }));
		if (entries.length > 0) repo.addQuotaSamples(connKey, snap.fetchedAt, entries);
		if (snap.fetchedAt - lastPrune > 3_600_000) {
			lastPrune = snap.fetchedAt;
			repo.pruneQuotaSamples(snap.fetchedAt - HISTORY_MS);
		}
	} catch {
		// History is best-effort; a write failure never fails the quota read.
	}
}
