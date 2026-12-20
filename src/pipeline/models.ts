import type { Account } from "../domain/account.ts";
import type { ProviderId } from "../domain/ids.ts";
import { CredentialTimeoutError, credentialFor } from "../credentials/store.ts";
import { EgressUnavailableError } from "../net/egress.ts";
import { OAuthTokenError } from "../oauth/http.ts";
import { mediaCapabilities } from "../providers/media.ts";
import { ModelListingHttpError, type Executor } from "../providers/types.ts";
import { firstEnabledAccount } from "../storage/accounts.ts";
import { getProvider, listProviderModels, listProviders } from "../storage/providers.ts";
import type { PipelineDeps } from "./deps.ts";
import type { ModelListEntry } from "./pipeline.ts";
import { resolveProviderName } from "./prepare.ts";

const CACHE_TTL_MS = 10 * 60_000;
const MAX_CATALOG_AGE_MS = 30 * 60_000;
const TIMEOUT_MS = 30_000;
const CONCURRENCY = 4;

type Source = { provider: ProviderId; revision: string; executor: Executor; accountId: Account["id"]; secret: Account["secret"] };
type Catalog = { source: Source; at: number; entries: ModelListEntry[] };
type Discovery = { source: Source; promise: Promise<Catalog | undefined> };

function sameSource(a: Source, b: Source): boolean {
	return a.revision === b.revision && a.executor === b.executor && a.accountId === b.accountId && a.secret === b.secret;
}

function isTransient(error: unknown): boolean {
	if (error instanceof EgressUnavailableError || error instanceof CredentialTimeoutError ||
		(error instanceof DOMException && error.name === "TimeoutError")) return true;
	if (error instanceof OAuthTokenError && error.oauthError !== null &&
		error.oauthError !== "server_error" && error.oauthError !== "temporarily_unavailable") return false;
	if (!(error instanceof ModelListingHttpError || error instanceof OAuthTokenError)) return false;
	return error.status === 408 || error.status === 429 || (error.status >= 500 && error.status < 600);
}

export function createModelListing(deps: PipelineDeps, now: () => number): (signal?: AbortSignal) => Promise<ModelListEntry[]> {
	const { db } = deps;
	const cache = new Map<ProviderId, Catalog>();
	const inFlight = new Map<ProviderId, Discovery>();
	const queue: (() => void)[] = [];
	let active = 0;

	function discover(provider: ProviderId, revision: string, executor: Executor, account: Account): Promise<Catalog | undefined> {
		const source: Source = { provider, revision, executor, accountId: account.id, secret: account.secret };
		const previous = cache.get(provider);
		const cached = previous !== undefined && sameSource(previous.source, source) ? previous : undefined;
		if (cached === undefined && previous !== undefined) cache.delete(provider);
		if (cached !== undefined && now() - cached.at < CACHE_TTL_MS) return Promise.resolve(cached);
		const pending = inFlight.get(provider);
		if (pending !== undefined && sameSource(pending.source, source)) return pending.promise;

		const { promise, resolve } = Promise.withResolvers<Catalog | undefined>();
		const job = { source, promise };
		inFlight.set(provider, job);
		const run = async () => {
			active++;
			let result: Catalog | undefined;
			const controller = new AbortController();
			let timer: NodeJS.Timeout | undefined;
			try {
				if (inFlight.get(provider) !== job || !isCurrent(provider, source)) return;
				const deadline = Promise.withResolvers<never>();
				timer = setTimeout(() => {
					const reason = new DOMException("Model discovery timed out", "TimeoutError");
					controller.abort(reason);
					deadline.reject(reason);
				}, TIMEOUT_MS);
				const loadCredential = credentialFor({
					db, secrets: deps.secrets, fetch: deps.oauthFetch ?? deps.oauthFetchFor?.(account.provider), now,
					failOnAuthHeaders: true,
					onVersion: (secret) => { source.secret = secret; },
				}, account, controller.signal);
				const credential = async (reason?: "unauthorized") => {
					controller.signal.throwIfAborted();
					if (!isCurrent(provider, source)) throw new Error("model discovery source changed");
					const value = await loadCredential(reason);
					controller.signal.throwIfAborted();
					if (!isCurrent(provider, source)) throw new Error("model discovery source changed");
					return value;
				};
				const models = await Promise.race([
					Promise.resolve().then(() => executor.listModels({ account, credential, signal: controller.signal })),
					deadline.promise,
				]);
				if (inFlight.get(provider) !== job || !isCurrent(provider, source)) return;
				const at = now();
				const entries = models.map((model): ModelListEntry => {
					const id = typeof model === "string" ? model : model.id;
					const capabilities = mediaCapabilities(provider, id);
					return {
						id: `${provider}/${id}`, object: "model", created: Math.floor(at / 1000), owned_by: provider,
						...(typeof model === "string" ? {} : { input_modalities: model.inputModalities }),
						...(capabilities.length === 0 ? {} : { capabilities }),
					};
				});
				result = { source, at, entries };
				cache.set(provider, result);
			} catch (error) {
				// Only a current discovery can reuse or invalidate its own prior entry.
				if (cached !== undefined && inFlight.get(provider) === job && cache.get(provider) === cached) {
					if (isTransient(error) && isCurrent(provider, source) && sameSource(cached.source, source) &&
						now() - cached.at < MAX_CATALOG_AGE_MS) result = cached;
					else cache.delete(provider);
				}
			} finally {
				clearTimeout(timer);
				if (inFlight.get(provider) === job) inFlight.delete(provider);
				resolve(result);
				active--;
				queue.shift()?.();
			}
		};
		if (active < CONCURRENCY) void run();
		else queue.push(() => void run());
		return promise;
	}

	function isCurrent(provider: ProviderId, source: Source): boolean {
		const record = getProvider(db, provider);
		if (!record?.enabled || record.configRevision !== source.revision ||
			deps.executors.get(provider) !== source.executor || resolveProviderName(db, provider) !== provider) return false;
		const account = firstEnabledAccount(db, provider);
		return account?.id === source.accountId && account.secret === source.secret;
	}

	return async (signal) => {
		signal?.throwIfAborted();
		const requests: Promise<Catalog | undefined>[] = [];
		const providers = listProviders(db);
		const providerIds = new Set(providers.map(({ id }) => id));
		for (const id of cache.keys()) if (!providerIds.has(id)) cache.delete(id);
		for (const { id: provider, configRevision, enabled: providerEnabled } of providers) {
			if (!providerEnabled || resolveProviderName(db, provider) !== provider) continue;
			const executor = deps.executors.get(provider);
			if (executor === undefined) continue;
			const account = firstEnabledAccount(db, provider);
			if (account !== null) requests.push(discover(provider, configRevision, executor, account));
		}
		const out: ModelListEntry[] = [];
		const pending = Promise.all(requests);
		let catalogs: (Catalog | undefined)[];
		if (signal === undefined) catalogs = await pending;
		else {
			const stopped = Promise.withResolvers<never>();
			const abort = () => stopped.reject(signal.reason);
			if (signal.aborted) abort();
			else signal.addEventListener("abort", abort, { once: true });
			try {
				catalogs = await Promise.race([pending, stopped.promise]);
				signal.throwIfAborted();
			} finally {
				signal.removeEventListener("abort", abort);
			}
		}
		for (const catalog of catalogs) {
			if (catalog === undefined) continue;
			const { source, entries } = catalog;
			const { provider } = source;
			// A switch might change while another provider is still discovering.
			if (!isCurrent(provider, source) || cache.get(provider) !== catalog || now() - catalog.at >= MAX_CATALOG_AGE_MS) continue;
			const disabled = new Set(listProviderModels(db, provider).filter((m) => !m.enabled).map((m) => `${provider}/${m.model}`));
			for (const entry of entries) if (!disabled.has(entry.id)) out.push(entry);
		}
		return out.sort((a, b) => a.id.localeCompare(b.id));
	};
}
