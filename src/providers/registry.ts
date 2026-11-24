import { DirectError } from "../domain/errors.ts";
import type { ProviderDefinition } from "../domain/types.ts";
import type { Repo } from "../storage/repo.ts";
import type { AdapterRegistry, ProviderAdapter } from "./adapter.ts";
import { OPENCODE_MODEL_OVERRIDES } from "./builtin-models.ts";
import { createCompatibleAdapter } from "./compatible.ts";
import { createNvidiaAdapter } from "./nvidia.ts";
import {
	createOpencodeAdapter,
	newOpencodeRequestId,
	newOpencodeSessionId,
	type OpencodeAdapterDeps,
} from "./opencode.ts";

export const BUILTIN_PROVIDERS: readonly ProviderDefinition[] = [
	{
		id: "nvidia",
		name: "NVIDIA NIM",
		kind: "builtin",
		baseUrl: "https://integrate.api.nvidia.com/v1",
		defaultUpstreamProtocol: "openai-chat",
	},
	{
		id: "claude-code",
		name: "Claude Code",
		kind: "builtin",
		baseUrl: "https://api.anthropic.com/v1",
		defaultUpstreamProtocol: "anthropic",
	},
	{
		id: "antigravity",
		name: "Antigravity",
		kind: "builtin",
		baseUrl: "https://daily-cloudcode-pa.googleapis.com",
		defaultUpstreamProtocol: "antigravity",
	},
	{
		id: "opencode-go",
		name: "OpenCode Go",
		kind: "builtin",
		baseUrl: "https://opencode.ai/zen/go/v1",
		defaultUpstreamProtocol: "openai-chat",
	},
	{
		id: "opencode-zen",
		name: "OpenCode Zen",
		kind: "builtin",
		baseUrl: "https://opencode.ai/zen/v1",
		defaultUpstreamProtocol: "openai-chat",
	},
];

// claude-code and antigravity are OAuth providers; Task 10 registers real
// adapters. Until then any request through them fails explicitly.
const oauthPendingAdapter: ProviderAdapter = {
	prepareRequest() {
		return Promise.reject(
			new DirectError(501, "UPSTREAM_ERROR", "OAuth adapter not built yet"),
		);
	},
};

export function createAdapterRegistry(deps: OpencodeAdapterDeps): AdapterRegistry {
	const nvidia = createNvidiaAdapter();
	const compatible = createCompatibleAdapter();
	const opencode = createOpencodeAdapter(deps);
	return {
		forProvider(p) {
			if (p.kind !== "builtin") return compatible;
			switch (p.id) {
				case "nvidia":
					return nvidia;
				case "opencode-go":
				case "opencode-zen":
					return opencode;
				case "claude-code":
				case "antigravity":
					return oauthPendingAdapter;
				default:
					return compatible;
			}
		},
	};
}

// Production wiring: one OpenCode session id per Direct process, one request
// id per upstream attempt.
export function createProductionAdapters(): AdapterRegistry {
	return createAdapterRegistry({
		sessionId: newOpencodeSessionId(),
		newId: newOpencodeRequestId,
	});
}

// Seeds the builtin provider rows and the OpenCode per-model protocol/host
// overrides as provider-wide ProviderModel rows. Idempotent via upserts.
export function seedBuiltinModels(repo: Repo): void {
	for (const p of BUILTIN_PROVIDERS) repo.upsertProvider(p);
	for (const m of OPENCODE_MODEL_OVERRIDES) {
		repo.upsertModel({
			providerId: m.providerId,
			connectionId: null,
			model: m.model,
			upstreamProtocol: m.upstreamProtocol,
			upstreamBaseUrl: m.upstreamBaseUrl ?? null,
			source: "manual",
			enabled: true,
		});
	}
}
