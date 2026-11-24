import type { UpstreamProtocol } from "../domain/types.ts";

// Provider-wide model overrides seeded for the OpenCode builtins. Only models
// whose upstream registry entry declares a non-default target format are
// listed; everything else uses the provider's default openai-chat wire.
// Source: upstream-omniroute open-sse/config/providers/registry/opencode/{go,zen}
// plus the shared OPENCODE_ZEN_GO_SHARED_MODELS entries (qwen3.5-plus,
// qwen3.6-plus -> claude on both surfaces).

export type ModelOverrideSeed = {
	providerId: string;
	model: string;
	upstreamProtocol: UpstreamProtocol;
	upstreamBaseUrl?: string;
};

function seed(
	providerId: string,
	upstreamProtocol: UpstreamProtocol,
	models: string[],
	upstreamBaseUrl?: string,
): ModelOverrideSeed[] {
	return models.map((model) => ({ providerId, model, upstreamProtocol, upstreamBaseUrl }));
}

const OPENCODE_GO_ANTHROPIC = [
	"minimax-m3",
	"minimax-m2.7",
	"minimax-m2.5",
	"qwen3.7-max",
	"qwen3.7-max-high",
	"qwen3.7-max-max",
	"qwen3.7-plus",
	"qwen3.7-plus-high",
	"qwen3.7-plus-max",
	"qwen3.8-max",
	"qwen3.6-plus-high",
	"qwen3.6-plus-max",
	"claude-haiku-5-5",
	"qwen3.8-flash",
	"qwen3.5-plus",
	"qwen3.6-plus",
];

const OPENCODE_GO_RESPONSES = [
	"muse-spark-1.2-contributor",
	"muse-spark-1.2-contributor-minimal",
	"muse-spark-1.2-contributor-low",
	"muse-spark-1.2-contributor-medium",
	"muse-spark-1.2-contributor-high",
	"muse-spark-1.2-contributor-xhigh",
	"muse-spark-1.3-contributor",
	"muse-spark-1.3-contributor-minimal",
	"muse-spark-1.3-contributor-low",
	"muse-spark-1.3-contributor-medium",
	"muse-spark-1.3-contributor-high",
	"muse-spark-1.3-contributor-xhigh",
	"muse-spark-1.3-contributor-max",
	"grok-4.5",
	"grok-4.5-low",
	"grok-4.5-medium",
	"grok-4.5-high",
	"grok-4.6",
	"deepseek-v4-pro",
	"deepseek-v4-flash",
	"deepseek-v4-flash-vision-exp",
	"gpt-5.6-luna",
	"gpt-6-luna",
	"grok-4.7",
];

const OPENCODE_ZEN_RESPONSES = [
	"gpt-5.6-sol",
	"gpt-5.6-terra",
	"gpt-5.6-luna",
	"grok-build-0.1",
	"grok-4.6",
	"muse-spark-1.2",
	"muse-spark-1.2-contributor-free",
	"muse-spark-1.3",
	"muse-spark-1.3-contributor-free",
];

const OPENCODE_SHARED_ANTHROPIC = ["qwen3.5-plus", "qwen3.6-plus"];

// gemini-4-argon is served only on the Go inference host's Gemini wire
// (opencodeFreeTierContract.ts GO_GEMINI_INFERENCE_BASE_URL), keyed by
// x-goog-api-key; the /zen/go/v1 chat host has no route for it.
const OPENCODE_GO_GEMINI_BASE_URL = "https://opencode.ai/inference/go/v1";

export const OPENCODE_MODEL_OVERRIDES: readonly ModelOverrideSeed[] = [
	...seed("opencode-go", "anthropic", OPENCODE_GO_ANTHROPIC),
	...seed("opencode-go", "openai-responses", OPENCODE_GO_RESPONSES),
	...seed("opencode-go", "gemini", ["gemini-4-argon"], OPENCODE_GO_GEMINI_BASE_URL),
	...seed("opencode-zen", "openai-responses", OPENCODE_ZEN_RESPONSES),
	...seed("opencode-zen", "anthropic", OPENCODE_SHARED_ANTHROPIC),
];
