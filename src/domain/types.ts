export type ClientProtocol = "openai-chat" | "openai-responses" | "anthropic";
export type UpstreamProtocol = ClientProtocol | "antigravity" | "gemini";

export type ProviderDefinition = {
	id: string;
	name: string;
	kind: "builtin" | "openai-compatible" | "openai-responses-compatible" | "anthropic-compatible";
	baseUrl: string;
	defaultUpstreamProtocol: UpstreamProtocol;
};

export type KeyStrategy = "least-used" | "priority" | "fill-first" | "round-robin" | "random";

export type KeyPolicy = {
	strategy: KeyStrategy;
	stickyLimit: number;
	cooldownMs: number;
	retryDelayMs: number;
};

export const DEFAULT_KEY_POLICY: KeyPolicy = {
	strategy: "fill-first",
	stickyLimit: 3,
	cooldownMs: 60_000,
	retryDelayMs: 0,
};

export type Connection = {
	id: string;
	providerId: string;
	label: string;
	keyPolicy: KeyPolicy;
	proxy: "inherit" | "direct" | string;
};

export type Credential = {
	id: string;
	connectionId: string;
	label: string;
	credentialRef: string;
	priority: number;
	enabled: boolean;
};

export type ProviderModel = {
	providerId: string;
	connectionId: string | null;
	model: string;
	upstreamProtocol: UpstreamProtocol | null;
	upstreamBaseUrl: string | null;
	source: "upstream" | "manual";
	enabled: boolean;
};

export type Route = {
	providerId: string;
	connectionId: string | null;
	model: string;
	clientProtocol: ClientProtocol;
	upstreamProtocol: UpstreamProtocol;
};

export type RequestAttempt = {
	route: Route;
	credentialId: string;
	attempt: number;
};

// One key attempt. failed is true for any attempt the key did not complete;
// tokens and generation time are set only for a success.
export type KeyUsageDelta = {
	day: string;
	at: number;
	providerId: string;
	connectionId: string;
	connectionLabel: string;
	credentialId: string;
	credentialLabel: string;
	failed: boolean;
	inputTokens: number | null;
	outputTokens: number | null;
	genMs: number | null;
	genOutputTokens: number | null;
};

export type KeyUsageRow = {
	providerId: string;
	connectionId: string;
	connectionLabel: string;
	credentialId: string;
	credentialLabel: string;
	attempts: number;
	failures: number;
	inputTokens: number;
	outputTokens: number;
	tps: number | null;
	lastUsedAt: number;
};

export type UsageDelta = {
	day: string;
	// Local hour of day (0..23); when present the request also counts in
	// hourly_usage for the traffic chart.
	hour?: number;
	providerId: string;
	connectionId: string;
	providerLabel: string;
	connectionLabel: string;
	model: string;
	clientProtocol: ClientProtocol;
	inputTokens: number | null;
	outputTokens: number | null;
	cachedInputTokens: number | null;
	reasoningTokens: number | null;
	// Timing, null when not measured: total request time, time to first
	// token (streams only), and generation time with the tokens it produced.
	latencyMs?: number | null;
	ttftMs?: number | null;
	genMs?: number | null;
	genOutputTokens?: number | null;
};

export type DailyUsage = {
	day: string;
	providerId: string;
	connectionId: string;
	providerLabel: string;
	connectionLabel: string;
	model: string;
	clientProtocol: ClientProtocol;
	requests: number;
	inputTokens: number;
	outputTokens: number;
	cachedInputTokens: number;
	reasoningTokens: number;
	unknownTokenRequests: number;
};

export type RequestLog = {
	sequence: number;
	requestId: string;
	startedAt: string;
	finishedAt: string | null;
	client: string;
	clientProtocol: ClientProtocol;
	upstreamProtocol: UpstreamProtocol;
	providerId: string;
	connectionId: string;
	credentialLabels: string[];
	attempts: number;
	model: string;
	status: "running" | "success" | "error" | "cancelled";
	httpStatus: number | null;
	latencyMs: number | null;
	tps: number | null;
	inputTokens?: number | null;
	outputTokens?: number | null;
	error: { code: string; message: string; retryAfterMs?: number } | null;
};

export type ProxyConfig = {
	url: string;
	credentialRef: string | null;
};

export type HourlyUsage = {
	hour: number;
	requests: number;
	errors: number;
	inputTokens: number;
	outputTokens: number;
};
