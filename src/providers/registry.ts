import type { ProviderDefinition } from "../domain/types.ts";
import type { Repo } from "../storage/repo.ts";
import type { AdapterRegistry } from "./adapter.ts";
import { OPENCODE_MODEL_OVERRIDES } from "./builtin-models.ts";
import { createCompatibleAdapter } from "./compatible.ts";
import { createNvidiaAdapter } from "./nvidia.ts";
import {
	createOpencodeAdapter,
	fetchOpencodeGoQuota,
	newOpencodeRequestId,
	newOpencodeSessionId,
	type OpencodeAdapterDeps,
} from "./opencode.ts";
import type { OAuthService } from "../oauth/service.ts";
import { createClaudeCodeAdapter } from "./claude-code.ts";
import { createAntigravityAdapter } from "./antigravity.ts";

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

export type AdapterRegistryDeps = OpencodeAdapterDeps & { oauth: OAuthService };

export function createAdapterRegistry(deps: AdapterRegistryDeps): AdapterRegistry {
	const nvidia = createNvidiaAdapter();
	const compatible = createCompatibleAdapter();
	const opencode = createOpencodeAdapter(deps);
	// Only OpenCode Go exposes a usage endpoint; Zen shares the adapter but
	// has no fetchQuota.
	const opencodeGo: typeof opencode = { ...opencode, fetchQuota: fetchOpencodeGoQuota };
	const claudeCode = createClaudeCodeAdapter(deps.oauth);
	const antigravity = createAntigravityAdapter(deps.oauth);
	return {
		forProvider(p) {
			if (p.kind !== "builtin") return compatible;
			switch (p.id) {
				case "nvidia":
					return nvidia;
				case "opencode-go":
					return opencodeGo;
				case "opencode-zen":
					return opencode;
				case "claude-code":
					return claudeCode;
				case "antigravity":
					return antigravity;
				default:
					return compatible;
			}
		},
	};
}

// Production wiring: one OpenCode session id per Direct process, one request
// id per upstream attempt, OAuth service for the subscription providers.
export function createProductionAdapters(oauth: OAuthService): AdapterRegistry {
	return createAdapterRegistry({
		sessionId: newOpencodeSessionId(),
		newId: newOpencodeRequestId,
		oauth,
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
