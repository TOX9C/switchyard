import type { UpstreamFetch } from "../net/proxy.ts";
import type { Protocol } from "../protocols/types.ts";
import { createApiKeyExecutor } from "./apiKey.ts";
import type { Executor } from "./types.ts";
import type { ProviderId } from "../domain/ids.ts";

// Adapter for user-configured OpenAI-compatible providers (the owner's "amd"
// provider is one). Base URL and default protocol come from the provider row;
// per-model protocol is not supported for custom providers.
export function createCompatibleExecutor(options: {
	provider: ProviderId;
	baseUrl: string;
	defaultProtocol?: Protocol;
	fetchFn: UpstreamFetch;
}): Executor {
	return createApiKeyExecutor({
		provider: options.provider,
		providerBaseUrl: options.baseUrl,
		defaultProtocol: options.defaultProtocol ?? "openai-chat",
		fetchFn: options.fetchFn,
	});
}
