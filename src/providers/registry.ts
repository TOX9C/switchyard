import type { DatabaseSync } from "node:sqlite";
import type { ProviderId } from "../domain/ids.ts";
import { parseProviderBaseUrl } from "../net/trusted-url.ts";
import { directFetch, type UpstreamFetch } from "../net/egress.ts";
import { createCompatibleExecutor } from "./compatible.ts";
import { getProviderConfig } from "./config.ts";
import { createNvidiaExecutor, NVIDIA_PROVIDER_ID } from "./nvidia.ts";
import { createOpencodeExecutor, OPENCODE_GO_ID, OPENCODE_ZEN_ID } from "./opencode.ts";
import type { Executor } from "./types.ts";

export type CreateExecutorsDeps = {
	// Per-provider fetch from the egress router (src/net/egress.ts).
	fetchFor?: (provider: ProviderId) => UpstreamFetch;
	proxyFor?: (provider: ProviderId) => string | null;
	// One fetch for every executor; tests inject a stub here.
	fetch?: UpstreamFetch;
};

export type ExecutorRegistry = Pick<ReadonlyMap<ProviderId, Executor>, "get">;

// Resolve only the requested provider. Reuse adapter state within a revision
// (notably OpenCode's fingerprint session), but never after an edit/recreate.
export function createExecutors(
	db: DatabaseSync,
	extra: readonly Executor[] = [],
	deps: CreateExecutorsDeps = {},
): ExecutorRegistry {
	const explicit = new Map(extra.map((executor) => [executor.provider, executor]));
	const cache = new Map<ProviderId, { revision: string | undefined; executor: Executor }>();
	return {
		get(provider) {
			const adapter = explicit.get(provider);
			if (adapter !== undefined) return adapter;
			const config = getProviderConfig(db, provider);
			const cached = cache.get(provider);
			const revision = config?.revision;
			if (cached !== undefined && cached.revision === revision) return cached.executor;
			const baseUrl = parseProviderBaseUrl(config?.baseUrl);
			if (config?.baseUrl != null && baseUrl === undefined) return undefined;
			const defaultProtocol = config?.defaultProtocol ?? undefined;
			const variant = provider === OPENCODE_GO_ID ? "go" : provider === OPENCODE_ZEN_ID ? "zen" : undefined;
			const fetchFn = deps.fetch ?? deps.fetchFor?.(provider) ?? directFetch;
			let executor: Executor;
			if (provider === NVIDIA_PROVIDER_ID) {
				executor = createNvidiaExecutor({ baseUrl, defaultProtocol, fetchFn, proxyUrl: () => deps.proxyFor?.(provider) ?? null });
			} else if (variant !== undefined) {
				executor = createOpencodeExecutor({ variant, baseUrl, defaultProtocol, fetchFn });
			} else if (baseUrl !== undefined) {
				executor = createCompatibleExecutor({ provider, baseUrl, defaultProtocol, fetchFn });
			} else {
				cache.delete(provider);
				return undefined;
			}
			cache.set(provider, { revision, executor });
			return executor;
		},
	};
}
