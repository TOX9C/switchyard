import type { ProviderAdapter } from "./adapter.ts";
import { createGenericAdapter } from "./adapter.ts";

// NVIDIA NIM is plain OpenAI chat completions: bearer auth, model IDs keep
// their vendor prefix (and slashes) verbatim. No provider-specific headers.
export function createNvidiaAdapter(): ProviderAdapter {
	return createGenericAdapter();
}
