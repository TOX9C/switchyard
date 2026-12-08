import { providerId, type ProviderId } from "../domain/ids.ts";
import { directFetch, type UpstreamFetch } from "../net/egress.ts";
import { createCompatibleExecutor } from "./compatible.ts";
import type { ProviderConfig } from "./config.ts";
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

function isBuiltinApiKeyProvider(id: ProviderId): boolean {
	return (
		id === NVIDIA_PROVIDER_ID ||
		id === providerId("opencode-go") ||
		id === providerId("opencode-zen")
	);
}

// Builds the API-key executors (nvidia, opencode-go, opencode-zen and every
// custom OpenAI-compatible provider row). OAuth providers are supplied by the
// caller through `extra` so this file never has to know about them.
export function createExecutors(
	providers: readonly ProviderConfig[],
	extra: readonly Executor[] = [],
	deps: CreateExecutorsDeps = {},
): ReadonlyMap<ProviderId, Executor> {
	const injected = deps.fetch;
	const fetchFor = injected !== undefined ? () => injected : (deps.fetchFor ?? (() => directFetch));
	const byId = new Map<ProviderId, ProviderConfig>();
	for (const provider of providers) byId.set(provider.id, provider);
	const executors = new Map<ProviderId, Executor>();

	const nvidia = byId.get(NVIDIA_PROVIDER_ID);
	executors.set(
		NVIDIA_PROVIDER_ID,
		createNvidiaExecutor({
			fetchFn: fetchFor(NVIDIA_PROVIDER_ID),
			proxyUrl: () => deps.proxyFor?.(NVIDIA_PROVIDER_ID) ?? null,
			...(nvidia?.baseUrl === null || nvidia?.baseUrl === undefined ? {} : { baseUrl: nvidia.baseUrl }),
			...(nvidia?.defaultProtocol == null ? {} : { defaultProtocol: nvidia.defaultProtocol }),
		}),
	);

	const go = byId.get(OPENCODE_GO_ID);
	executors.set(
		OPENCODE_GO_ID,
		createOpencodeExecutor({
			fetchFn: fetchFor(OPENCODE_GO_ID),
			variant: "go",
			...(go?.baseUrl == null ? {} : { baseUrl: go.baseUrl }),
			...(go?.defaultProtocol == null ? {} : { defaultProtocol: go.defaultProtocol }),
		}),
	);

	const zen = byId.get(OPENCODE_ZEN_ID);
	executors.set(
		OPENCODE_ZEN_ID,
		createOpencodeExecutor({
			fetchFn: fetchFor(OPENCODE_ZEN_ID),
			variant: "zen",
			...(zen?.baseUrl == null ? {} : { baseUrl: zen.baseUrl }),
			...(zen?.defaultProtocol == null ? {} : { defaultProtocol: zen.defaultProtocol }),
		}),
	);

	for (const provider of providers) {
		if (isBuiltinApiKeyProvider(provider.id)) continue;
		if (provider.baseUrl === null) continue;
		executors.set(
			provider.id,
			createCompatibleExecutor({
				provider: provider.id,
				baseUrl: provider.baseUrl,
				...(provider.defaultProtocol === null ? {} : { defaultProtocol: provider.defaultProtocol }),
				fetchFn: fetchFor(provider.id),
			}),
		);
	}

	for (const executor of extra) executors.set(executor.provider, executor);
	return executors;
}
