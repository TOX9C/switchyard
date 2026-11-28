// Ported from cliproxy/internal/auth/copilot/compat.json @ 47f18e4.
// Per-model CLI compatibility profiles: preferred endpoint, thinking defaults
// and Anthropic beta flags. Account-advertised capabilities from /models are
// not fetched here; the executor uses this table for protocol routing.

export type CopilotCompat = {
	endpoint?: string;
	adaptiveMode?: string;
	defaultMaxTokens?: number;
	defaultEffort?: string;
	defaultBudget?: number;
	defaultVerbosity?: string;
	defaultToolChoice?: string;
	disableSnippy?: boolean;
	maxNonStreamingOutputTokens?: number;
	anthropicBetas?: readonly string[];
};

const COMPAT: Readonly<Record<string, CopilotCompat>> = {
	"claude-fable-5": { endpoint: "/v1/messages", adaptiveMode: "adaptive_only", defaultMaxTokens: 32000, defaultEffort: "medium" },
	"claude-fable-5.1": { endpoint: "/v1/messages", adaptiveMode: "adaptive_only", defaultMaxTokens: 32000, defaultEffort: "medium", anthropicBetas: ["thinking-binding-controls-2026-08-01", "mid-conversation-output-config-2026-07-01"] },
	"claude-fable-5.2": { endpoint: "/v1/messages", adaptiveMode: "adaptive_only", defaultMaxTokens: 48000, defaultEffort: "medium", anthropicBetas: ["thinking-binding-controls-2026-08-01", "mid-conversation-output-config-2026-07-01"] },
	"claude-haiku-4.5": { endpoint: "/v1/messages", defaultMaxTokens: 8192, defaultBudget: 1024 },
	"claude-haiku-5.5": { endpoint: "/v1/messages", adaptiveMode: "adaptive_only", defaultMaxTokens: 128000, defaultEffort: "medium", anthropicBetas: ["thinking-binding-controls-2026-08-01"] },
	"claude-opus-4.8-fast": { endpoint: "/v1/messages", adaptiveMode: "required", defaultMaxTokens: 32000, defaultEffort: "medium" },
	"claude-opus-5": { endpoint: "/v1/messages", adaptiveMode: "required" },
	"claude-opus-5.5": { endpoint: "/v1/messages", adaptiveMode: "adaptive_only", defaultMaxTokens: 48000, defaultEffort: "medium", anthropicBetas: ["thinking-binding-controls-2026-08-01", "mid-conversation-output-config-2026-07-01"] },
	"claude-sonnet-5": { endpoint: "/v1/messages", adaptiveMode: "required", defaultMaxTokens: 64000, defaultEffort: "medium" },
	"claude-sonnet-5.5": { endpoint: "/v1/messages", adaptiveMode: "adaptive_only", defaultMaxTokens: 64000, defaultEffort: "medium", anthropicBetas: ["thinking-binding-controls-2026-08-01", "fallback-credit-2026-07-01"] },
	"gemini-4-argon": { endpoint: "/chat/completions", defaultEffort: "medium", disableSnippy: true, defaultToolChoice: "validated" },
	"gemini-4-carbon": { endpoint: "/chat/completions", defaultEffort: "medium", disableSnippy: true, defaultToolChoice: "validated" },
	"gemini-4-hydrogen": { endpoint: "/chat/completions", defaultEffort: "medium", disableSnippy: true, defaultToolChoice: "validated" },
	"gemini-4-neon": { endpoint: "/chat/completions", defaultEffort: "medium", disableSnippy: true, defaultToolChoice: "validated" },
	"kimi-k3": { endpoint: "/chat/completions", defaultEffort: "high", disableSnippy: true },
	"gpt-5.3-codex": { endpoint: "/responses", defaultEffort: "medium", defaultVerbosity: "low" },
	"gpt-5.6-luna": { endpoint: "/responses", defaultEffort: "medium", defaultVerbosity: "low" },
	"gpt-5.6-sol": { endpoint: "/responses", defaultEffort: "medium", defaultVerbosity: "low" },
	"gpt-6-astra": { endpoint: "/responses", defaultEffort: "medium", defaultVerbosity: "low" },
	"gpt-6-luna": { endpoint: "/responses", defaultEffort: "medium", defaultVerbosity: "low" },
	"gpt-6-sol": { endpoint: "/responses", defaultEffort: "medium", defaultVerbosity: "low" },
	"gpt-6.1-sol": { endpoint: "/responses", defaultEffort: "medium", defaultVerbosity: "low" },
	"gpt-6.1-terra": { endpoint: "/responses", defaultEffort: "medium", defaultVerbosity: "low" },
	"gpt-6.2-astra": { endpoint: "/responses", defaultEffort: "medium", defaultVerbosity: "low" },
	"gpt-6.2-sol": { endpoint: "/responses", defaultEffort: "medium", defaultVerbosity: "low" },
	"grok-4.6": { endpoint: "/responses", defaultEffort: "medium" },
	"grok-4.7": { endpoint: "/responses", defaultEffort: "high" },
	"mai-code-1.1-flash": { endpoint: "/responses", defaultEffort: "medium" },
	"mai-code-2": { endpoint: "/responses", defaultEffort: "medium", defaultVerbosity: "low" },
	"mai-code-2-flash": { endpoint: "/responses", defaultEffort: "medium", defaultVerbosity: "low" },
};

export function copilotCompat(model: string): CopilotCompat {
	return COMPAT[model] ?? {};
}

export function copilotEndpoint(model: string): string {
	return COMPAT[model]?.endpoint ?? "/chat/completions";
}
