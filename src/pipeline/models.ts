import type { Account } from "../domain/account.ts";
import type { ProviderId } from "../domain/ids.ts";
import { credentialFor, InvalidGrantError } from "../credentials/store.ts";
import { mediaCapabilities } from "../providers/media.ts";
import type { Executor } from "../providers/types.ts";
import { firstEnabledAccount } from "../storage/accounts.ts";
import { getProvider, listProviderModels } from "../storage/providers.ts";
import type { PipelineDeps } from "./deps.ts";
import type { ModelListEntry } from "./pipeline.ts";
import { resolveProviderName } from "./prepare.ts";

const CACHE_TTL_MS = 10 * 60_000;
const TIMEOUT_MS = 30_000;
const CONCURRENCY = 4;

type Source = { provider: ProviderId; executor: Executor; accountId: Account["id"]; secret: Account["secret"] };
type Catalog = { source: Source; at: number; entries: ModelListEntry[] };
type Discovery = { source: Source; promise: Promise<Catalog | undefined> };

function sameSource(a: Source, b: Source): boolean {
	return a.executor === b.executor && a.accountId === b.accountId && a.secret === b.secret;
}

export function createModelListing(deps: PipelineDeps, now: () => number): () => Promise<ModelListEntry[]> {
	const { db } = deps;
	const cache = new Map<ProviderId, Catalog>();
	const inFlight = new Map<ProviderId, Discovery>();
	const queue: (() => void)[] = [];
	let active = 0;

	function discover(provider: ProviderId, executor: Executor, account: Account): Promise<Catalog | undefined> {
		const source: Source = { provider, executor, accountId: account.id, secret: account.secret };
		const previous = cache.get(provider);
		const cached = previous !== undefined && sameSource(previous.source, source) ? previous : undefined;
		if (cached !== undefined && now() - cached.at < CACHE_TTL_MS) return Promise.resolve(cached);
		const pending = inFlight.get(provider);
		if (pending !== undefined && sameSource(pending.source, source)) return pending.promise;

		const { promise, resolve } = Promise.withResolvers<Catalog | undefined>();
		const job = { source, promise };
		inFlight.set(provider, job);
		const run = async () => {
			active++;
			let result: Catalog | undefined;
			let timer: NodeJS.Timeout | undefined;
			try {
				if (inFlight.get(provider) !== job || !isCurrent(provider, source)) return;
				const controller = new AbortController();
				const deadline = Promise.withResolvers<never>();
				timer = setTimeout(() => {
					const reason = new Error("model discovery timed out");
					controller.abort(reason);
					deadline.reject(reason);
				}, TIMEOUT_MS);
				const loadCredential = credentialFor({
					db, secrets: deps.secrets, fetch: deps.oauthFetch, now,
					onLoaded: (secret) => { source.secret = secret; },
				}, account);
				const credential = async () => {
					controller.signal.throwIfAborted();
					if (!isCurrent(provider, source)) throw new Error("model discovery source changed");
					const value = await loadCredential();
					controller.signal.throwIfAborted();
					return value;
				};
				const ids = await Promise.race([
					Promise.resolve().then(() => executor.listModels({ account, credential, signal: controller.signal })),
					deadline.promise,
				]);
				if (inFlight.get(provider) !== job || !isCurrent(provider, source)) return;
				const at = now();
				const entries = ids.map((id): ModelListEntry => {
					const capabilities = mediaCapabilities(provider, id);
					return {
						id: `${provider}/${id}`, object: "model", created: Math.floor(at / 1000), owned_by: provider,
						...(capabilities.length === 0 ? {} : { capabilities }),
					};
				});
				result = { source, at, entries };
				cache.set(provider, result);
			} catch (error) {
				// A failure is not an empty successful catalog and does not renew its TTL.
				if (error instanceof InvalidGrantError) {
					if (cache.get(provider) === cached) cache.delete(provider);
				} else {
					result = cached;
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

	function enabled(provider: ProviderId): boolean {
		return getProvider(db, provider)?.enabled !== false && resolveProviderName(db, provider) === provider;
	}

	function isCurrent(provider: ProviderId, source: Source): boolean {
		if (deps.executors.get(provider) !== source.executor || !enabled(provider)) return false;
		const account = firstEnabledAccount(db, provider);
		return account?.id === source.accountId && account.secret === source.secret;
	}

	return async () => {
		const requests: Promise<Catalog | undefined>[] = [];
		for (const [provider, executor] of deps.executors) {
			if (!enabled(provider)) continue;
			const account = firstEnabledAccount(db, provider);
			if (account !== null) requests.push(discover(provider, executor, account));
		}
		const out: ModelListEntry[] = [];
		for (const catalog of await Promise.all(requests)) {
			if (catalog === undefined) continue;
			const { source, entries } = catalog;
			const { provider } = source;
			// A switch might change while another provider is still discovering.
			if (!isCurrent(provider, source)) continue;
			const disabled = new Set(listProviderModels(db, provider).filter((m) => !m.enabled).map((m) => `${provider}/${m.model}`));
			for (const entry of entries) if (!disabled.has(entry.id)) out.push(entry);
		}
		return out.sort((a, b) => a.id.localeCompare(b.id));
	};
}
