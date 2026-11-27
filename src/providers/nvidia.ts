import { providerId } from "../domain/ids.ts";
import type { UpstreamFetch } from "../net/proxy.ts";
import type { Protocol } from "../protocols/types.ts";
import { createApiKeyExecutor } from "./apiKey.ts";
import type { Executor } from "./types.ts";

export const NVIDIA_PROVIDER_ID = providerId("nvidia");
export const NVIDIA_BASE_URL = "https://integrate.api.nvidia.com/v1";

// NVIDIA NIM is plain OpenAI chat completions: Bearer auth, model IDs keep
// their vendor prefix verbatim, and GET /models lists them.
export function createNvidiaExecutor(options: {
	fetchFn: UpstreamFetch;
	baseUrl?: string;
	defaultProtocol?: Protocol;
}): Executor {
	return createApiKeyExecutor({
		provider: NVIDIA_PROVIDER_ID,
		providerBaseUrl: options.baseUrl ?? NVIDIA_BASE_URL,
		defaultProtocol: options.defaultProtocol ?? "openai-chat",
		fetchFn: options.fetchFn,
	});
}
