import type { Dispatcher } from "undici";
import { DirectError } from "../domain/errors.ts";
import type { Connection, Credential, ProviderModel } from "../domain/types.ts";
import type { AdapterRegistry } from "../providers/adapter.ts";
import type { OAuthService } from "../oauth/service.ts";
import { sanitizeMessage } from "../pipeline/sanitize.ts";
import { connectionKey, credentialKey, type Repo } from "../storage/repo.ts";
import type { QuotaFetcher } from "../quota/fetch.ts";
import type { AccountHealth } from "../quota/types.ts";

// Providers whose credentials are OAuth sign-ins rather than API keys. Only
// these are health-checked and auto-disabled.
export const OAUTH_PROVIDER_IDS: ReadonlySet<string> = new Set([
	"antigravity",
	"claude-code",
]);

export function accountDisabledKey(connKey: string): string {
	return `account.disabled.${connKey}`;
}

export function getAccountHealth(repo: Repo, connKey: string): AccountHealth | null {
	const v = repo.getSetting<AccountHealth>(accountDisabledKey(connKey));
	if (
		typeof v !== "object" ||
		v === null ||
		typeof v.reason !== "string" ||
		typeof v.at !== "number"
	) {
		return null;
	}
	return { reason: v.reason, at: v.at, dismissed: v.dismissed === true };
}

export function markUnhealthy(
	repo: Repo,
	connKey: string,
	reason: string,
	now: number,
): void {
	const prev = getAccountHealth(repo, connKey);
	if (prev !== null && prev.reason === reason) return;
	repo.putSetting(accountDisabledKey(connKey), {
		reason,
		at: now,
		dismissed: false,
	} satisfies AccountHealth);
}

export function markHealthy(repo: Repo, connKey: string): void {
	repo.deleteSetting(accountDisabledKey(connKey));
}

// Upserts one row per discovered model id as a connection-specific "upstream"
// record. Returns how many ids were new.
export function storeModelList(
	repo: Repo,
	providerId: string,
	connKey: string,
	ids: readonly string[],
): { added: number; total: number } {
	const unique = [...new Set(ids)];
	const own = repo.listModels(providerId).filter((m) => m.connectionId === connKey);
	const existing = new Set(own.map((m) => m.model));
	// Rows already stored keep their choices. Once the user has hidden any
	// model here, new ones arrive hidden too, so the picked set stays put.
	const exposeNew = own.every((m) => m.enabled);
	let added = 0;
	for (const id of unique) {
		if (existing.has(id)) continue;
		added++;
		repo.upsertModel({
			providerId,
			connectionId: connKey,
			model: id,
			upstreamProtocol: null,
			upstreamBaseUrl: null,
			source: "upstream",
			enabled: exposeNew,
		} satisfies ProviderModel);
	}
	return { added, total: unique.length };
}

export type AccountCheckResult = "healthy" | "unhealthy" | "unknown";

export type AccountCheckDetail = {
	result: AccountCheckResult;
	added: number | null;
	total: number | null;
	error: { status: number; code: string; message: string } | null;
};

export type AccountCheckerDeps = {
	repo: Repo;
	adapters: AdapterRegistry;
	dispatcher: (c: Connection) => Dispatcher | undefined;
	oauth?: OAuthService;
	quota?: QuotaFetcher;
	now: () => number;
	// Settings switch: when it returns false, broken accounts are reported
	// but not turned off. Defaults to on.
	autoDisable?: () => boolean;
};

export type AccountChecker = {
	check(providerId: string, connectionId: string): Promise<AccountCheckResult>;
	checkDetail(
		providerId: string,
		connectionId: string,
	): Promise<AccountCheckDetail>;
	checkAll(): Promise<void>;
};

const UNKNOWN_DETAIL: AccountCheckDetail = {
	result: "unknown",
	added: null,
	total: null,
	error: null,
};

function detail(
	result: AccountCheckResult,
	error: DirectError | null = null,
	added: number | null = null,
	total: number | null = null,
): AccountCheckDetail {
	return {
		result,
		added,
		total,
		error:
			error === null
				? null
				: {
						status: error.status >= 400 && error.status < 600 ? error.status : 502,
						code: error.code,
						message: sanitizeMessage(error.message),
					},
	};
}

// Renewal failures that mean the sign-in itself is broken disable the
// account; transient upstream problems leave state untouched.
function renewalVerdict(e: unknown): { unhealthy: boolean; reason: string } {
	if (e instanceof DirectError) {
		const st = e.detail.upstreamStatus;
		if (st === 400 || st === 401 || st === 403) {
			return { unhealthy: true, reason: `sign-in renewal failed (HTTP ${st})` };
		}
		if (st !== undefined) return { unhealthy: false, reason: "" };
		// DirectError without an upstream status is a local sealed/project
		// problem (unreadable or malformed credential), not a network error.
		return { unhealthy: true, reason: "sign-in renewal failed" };
	}
	return { unhealthy: false, reason: "" };
}

// The upstream explanation without the "provider@connection: " prefix, for a
// notification that already names the account.
function shortReason(e: DirectError): string {
	return sanitizeMessage(e.message).replace(/^[a-z0-9-]+(@[a-z0-9-]+)?:\s*/, "").slice(0, 160);
}

// listModels failures: definite client-side rejection statuses disable the
// account; everything else is treated as transient.
function listingVerdict(e: unknown): { unhealthy: boolean; reason: string } {
	if (e instanceof DirectError) {
		const st = e.detail.upstreamStatus ?? (e.status < 500 ? e.status : null);
		if (st === 400 || st === 401 || st === 403 || st === 404) {
			const why = shortReason(e);
			return {
				unhealthy: true,
				reason: /failed \(HTTP \d+\)$/.test(why) || why === ""
					? `model listing failed (HTTP ${st})`
					: `${why} (HTTP ${st})`,
			};
		}
	}
	return { unhealthy: false, reason: "" };
}

export function createAccountChecker(deps: AccountCheckerDeps): AccountChecker {
	const disable = (connKey: string, reason: string, now: number) => {
		if (deps.autoDisable === undefined || deps.autoDisable()) {
			markUnhealthy(deps.repo, connKey, reason, now);
		}
	};
	const checkDetail = async (
		providerId: string,
		connectionId: string,
	): Promise<AccountCheckDetail> => {
		if (!OAUTH_PROVIDER_IDS.has(providerId)) return { ...UNKNOWN_DETAIL };
		const provider = deps.repo.listProviders().find((p) => p.id === providerId);
		const conn = deps.repo
			.listConnections(providerId)
			.find((c) => c.id === connectionId);
		if (provider === undefined || conn === undefined) return { ...UNKNOWN_DETAIL };
		const connKey = connectionKey(providerId, conn.id);
		const oauth = deps.oauth;
		if (oauth === undefined) return { ...UNKNOWN_DETAIL };

		const cred: Credential | undefined = deps.repo
			.listCredentials(connKey)
			.find((c) => c.enabled);
		if (cred === undefined) {
			const reason = "no enabled credential";
			disable(connKey, reason, deps.now());
			return detail("unhealthy");
		}

		try {
			await oauth.accessToken(conn, cred);
		} catch (e) {
			const v = renewalVerdict(e);
			const err = e instanceof DirectError ? e : null;
			if (!v.unhealthy) return detail("unknown", err);
			disable(connKey, v.reason, deps.now());
			return detail("unhealthy", err);
		}

		const adapter = deps.adapters.forProvider(provider);
		if (typeof adapter.listModels !== "function") {
			markHealthy(deps.repo, connKey);
			return detail("healthy");
		}

		let ids: string[];
		try {
			ids = await adapter.listModels({
				provider,
				baseUrl: provider.baseUrl,
				secret: () => deps.repo.readSecret(credentialKey(connKey, cred.id)),
				dispatcher: deps.dispatcher(conn),
				signal: new AbortController().signal,
				connection: conn,
				credential: cred,
			});
		} catch (e) {
			const v = listingVerdict(e);
			const err = e instanceof DirectError ? e : null;
			if (!v.unhealthy) return detail("unknown", err);
			disable(connKey, v.reason, deps.now());
			return detail("unhealthy", err);
		}
		if (ids.length === 0) {
			disable(connKey, "upstream returned an empty model list", deps.now());
			return detail("unhealthy");
		}

		const { added, total } = storeModelList(deps.repo, providerId, connKey, ids);
		markHealthy(deps.repo, connKey);
		if (deps.quota !== undefined) {
			void deps.quota
				.refresh(providerId, connectionId, { force: true })
				.catch(() => {});
		}
		return detail("healthy", null, added, total);
	};

	return {
		check: (providerId, connectionId) =>
			checkDetail(providerId, connectionId).then((d) => d.result),
		checkDetail,
		async checkAll() {
			for (const p of deps.repo.listProviders()) {
				if (!OAUTH_PROVIDER_IDS.has(p.id)) continue;
				for (const c of deps.repo.listConnections(p.id)) {
					try {
						await checkDetail(p.id, c.id);
					} catch {
						// A failed check never blocks the remaining accounts.
					}
				}
			}
		},
	};
}

// Pipeline hooks: auth failures trigger a deduped health re-check; rate
// limits refresh that connection's quota snapshot. Both are fire-and-forget.
export function createAccountHooks(deps: {
	checker?: AccountChecker;
	fetcher?: QuotaFetcher;
}): {
	onAccountAuthFailed?: (providerId: string, connectionId: string) => void;
	onRateLimited?: (providerId: string, connectionId: string) => void;
} {
	const inflight = new Set<string>();
	return {
		onAccountAuthFailed:
			deps.checker === undefined
				? undefined
				: (providerId, connectionId) => {
						const key = connectionKey(providerId, connectionId);
						if (inflight.has(key)) return;
						inflight.add(key);
						void deps
							.checker!.check(providerId, connectionId)
							.catch(() => {})
							.finally(() => inflight.delete(key));
					},
		onRateLimited:
			deps.fetcher === undefined
				? undefined
				: (providerId, connectionId) => {
						void deps
							.fetcher!.refresh(providerId, connectionId, { force: true })
							.catch(() => {});
					},
	};
}
