import type { ProviderAdapter } from "./adapter.ts";
import { createCompatibleAdapter } from "./compatible.ts";

// NVIDIA NIM is plain OpenAI chat completions: bearer auth, model IDs keep
// their vendor prefix (and slashes) verbatim, and GET /models lists them.
export function createNvidiaAdapter(): ProviderAdapter {
	return createCompatibleAdapter();
}
