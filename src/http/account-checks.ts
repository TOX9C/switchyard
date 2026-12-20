import type { Account } from "../domain/account.ts";
import { credentialFor, CredentialTimeoutError, InvalidGrantError } from "../credentials/store.ts";
import { OAuthTokenError } from "../oauth/http.ts";
import type { PipelineDeps } from "../pipeline/deps.ts";
import { directFetch, type UpstreamFetch } from "../net/egress.ts";
import { createApiKeyExecutor } from "../providers/apiKey.ts";
import { CODEX_API_BASE_URL } from "../providers/codex.ts";
import { ModelListingHttpError } from "../providers/types.ts";
import { hasQuotaReader, type QuotaCheck, type QuotaSampler } from "../quota/sampler.ts";
import { getAccount } from "../storage/accounts.ts";
import { getProvider } from "../storage/providers.ts";

export type AccountCheck = {
	at: number;
	status: QuotaCheck["status"] | "models" | "unsupported" | "unavailable";
};

export type CheckDeps = Pick<PipelineDeps, "db" | "secrets" | "executors" | "oauthFetch" | "oauthFetchFor" | "now"> & {
	upstreamFetch?: UpstreamFetch;
	fetchFor?: (provider: string) => UpstreamFetch;
	sampler: Partial<Pick<QuotaSampler, "lastCheck" | "checkAccount">>;
};

// Keep diagnostics scoped to the credential and provider configuration that
// produced them. Never return an upstream response body or exception message.
export function accountChecks(deps: CheckDeps) {
	const now = deps.now ?? Date.now;
	const results = new Map<string, { secret: Account["secret"]; revision: string; check: AccountCheck }>();
	const latest = (account: Account): AccountCheck | undefined => {
		if (!account.enabled) return undefined;
		const cached = results.get(account.id);
		if (cached && cached.secret === account.secret && getProvider(deps.db, account.provider)?.configRevision === cached.revision) {
			return cached.check;
		}
		results.delete(account.id);
		const check = deps.sampler.lastCheck?.(account);
		if (check?.status === "empty" && account.provider === "codex" && isApiKey(account)) return undefined;
		return check;
	};

	function isApiKey(account: Account): boolean {
		try {
			return JSON.parse(deps.secrets.open(account.secret)).kind === "api-key";
		} catch {
			return false;
		}
	}

	async function test(account: Account, revision: string, client: AbortSignal): Promise<AccountCheck | undefined> {
		// Codex API keys have neither subscription windows nor live discovery
		// through the Codex executor. Probe their configured API's model list.
		const apiKey = account.provider === "codex" && isApiKey(account);
		if (!apiKey && hasQuotaReader(account.provider)) return deps.sampler.checkAccount?.(account);
		const executor = apiKey ? createApiKeyExecutor({
			provider: account.provider, providerBaseUrl: CODEX_API_BASE_URL,
			defaultProtocol: "openai-responses", fetchFn: deps.upstreamFetch ?? deps.fetchFor?.(account.provider) ?? directFetch,
		}) : deps.executors.get(account.provider);
		const signal = AbortSignal.any([client, AbortSignal.timeout(30_000)]);
		let secret = account.secret;
		const current = () => {
			const stored = getAccount(deps.db, account.id);
			const provider = getProvider(deps.db, account.provider);
			return stored?.enabled && stored.provider === account.provider && stored.secret === secret &&
				provider?.enabled && provider.configRevision === revision;
		};
		const load = credentialFor({
			db: deps.db, secrets: deps.secrets, fetch: deps.oauthFetch ?? deps.oauthFetchFor?.(account.provider), now,
			onVersion: value => { secret = value; },
		}, account, signal);
		let used = false;
		let status: AccountCheck["status"] = "unsupported";
		try {
			const models = await executor?.listModels({
				account, signal,
				async credential(reason) {
					if (!current()) throw new Error("Account changed");
					const value = await load(reason);
					signal.throwIfAborted();
					if (!current()) throw new Error("Account changed");
					used = true;
					return value;
				},
			}, { liveOnly: true });
			// Embedded catalogs (e.g. Kimi) prove nothing about this account.
			if (used && models) status = models.length ? "models" : "unavailable";
		} catch (error) {
			const code = error instanceof ModelListingHttpError || error instanceof OAuthTokenError ? error.status : undefined;
			if (signal.aborted || error instanceof CredentialTimeoutError) status = "timeout";
			else if (code === 401 || error instanceof InvalidGrantError) status = "credential";
			else if (code === 403) status = "denied";
			else if (code === 429) status = "limited";
			else status = "unavailable";
		}
		if (client.aborted || !current()) return undefined;
		const check = { status, at: now() };
		results.set(account.id, { secret, revision, check });
		return check;
	}

	return { latest, test, forget: (id: string) => results.delete(id) };
}
