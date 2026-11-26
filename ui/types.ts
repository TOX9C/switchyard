export type KeyStrategy =
	| "least-used"
	| "priority"
	| "fill-first"
	| "round-robin"
	| "random";

export type KeyPolicy = {
	strategy: KeyStrategy;
	stickyLimit: number;
	cooldownMs: number;
	retryDelayMs: number;
};

export type ProviderDefinition = {
	id: string;
	name: string;
	kind:
		| "builtin"
		| "openai-compatible"
		| "openai-responses-compatible"
		| "anthropic-compatible";
	baseUrl: string;
	defaultUpstreamProtocol: string;
	builtin?: boolean;
};

export type ConnectionView = {
	id: string;
	label: string;
	keyPolicy: KeyPolicy;
	proxy: string;
	credentialCount: number;
	enabledCredentialCount: number;
	disabled: { reason: string; at: number } | null;
};

export type ProviderView = ProviderDefinition & { connections: ConnectionView[] };

export type CredentialView = {
	id: string;
	label: string;
	priority: number;
	enabled: boolean;
	state: {
		status: "active" | "warning" | "invalid";
		cooldownUntil: number | null;
		consecutiveFailures: number;
		requests: number;
		failures: number;
		inputTokens: number;
		outputTokens: number;
		lastUsedAt: number | null;
	};
};

export type ProviderModel = {
	providerId: string;
	connectionId: string | null;
	model: string;
	upstreamProtocol: string | null;
	upstreamBaseUrl: string | null;
	source: "upstream" | "manual";
	enabled: boolean;
};

export type UsageTotals = {
	requests: number;
	inputTokens: number;
	outputTokens: number;
	cachedInputTokens: number;
	reasoningTokens: number;
	unknownTokenRequests: number;
};

export type UsageRow = UsageTotals & { key: string; label: string };

export type LogAttempt = {
	credentialLabel: string;
	outcome: string;
	httpStatus: number | null;
	cooldownUntil: number | null;
	waitedMs: number;
};

export type LogEntry = {
	sequence: number;
	requestId: string;
	startedAt: string;
	finishedAt: string | null;
	client: string;
	clientProtocol: string;
	upstreamProtocol: string;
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
	attemptDetails: LogAttempt[];
};

// A finished request as the archive lists it: the key that served it, no
// attempt details or conversation.
export type LogRow = Omit<LogEntry, "attemptDetails" | "credentialLabels"> & {
	credentialLabel: string | null;
	bodyBytes: number;
};

export type LogFacets = { providers: string[]; models: string[]; keys: string[]; clients: string[] };

export type KeyUsage = {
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

export type Overview = {
	today: UsageTotals;
	providers: number;
	recent: LogEntry[];
};

export type ProxyGlobal = { url: string; hasCredentials: boolean } | null;

export type ProxyConnection = {
	providerId: string;
	connectionId: string;
	label: string;
	proxy: string;
	hasCredentials: boolean;
};

export type ProxyView = {
	global: ProxyGlobal;
	connections: ProxyConnection[];
};

export type ProxyTestResult = {
	ok: boolean;
	route: string;
	status: number | null;
	error: string | null;
};

export type OAuthBegin = { authorizeUrl: string; state: string };

export type Notification = {
	id: string;
	providerId: string;
	connectionId: string;
	label: string;
	reason: string;
	at: number;
	dismissed: boolean;
};

export type QuotaWindow = {
	scope: string;
	label: string;
	fractionLeft: number;
	resetAt: number | null;
	kind?: "limit" | "model";
	group?: string;
};

export type QuotaAccount = {
	providerId: string;
	connectionId: string;
	label: string;
	fetchedAt: number;
	windows: QuotaWindow[];
	error: string | null;
};

export type HourlyUsage = {
	hour: number;
	requests: number;
	errors: number;
	inputTokens: number;
	outputTokens: number;
};

export type AppSettings = {
	affinityMinutes: number;
	quotaAwareRouting: boolean;
	defaultKeyStrategy: KeyStrategy;
	autoDisableAccounts: boolean;
	startupChecks: boolean;
	accountOrder: "soonest-reset" | "least-recent";
	quotaSampleMinutes: number;
};

export type UsageStats = {
	requests: number;
	inputTokens: number;
	outputTokens: number;
	cachedInputTokens: number;
	reasoningTokens: number;
	unknownTokenRequests: number;
	avgLatencyMs: number | null;
	avgTtftMs: number | null;
	tps: number | null;
};

export type UsageAccountNode = { connectionId: string; label: string; stats: UsageStats };
export type UsageModelNode = { model: string; stats: UsageStats; accounts: UsageAccountNode[] };
export type UsageProviderNode = { id: string; label: string; stats: UsageStats; models: UsageModelNode[] };
export type UsageTree = { total: UsageStats; providers: UsageProviderNode[] };

export type PoolAccountView = {
	connectionKey: string;
	label: string;
	fraction: number;
	resetAt: number | null;
	periodMs: number | null;
	burnPerHour: number | null;
};

export type PoolView = {
	id: string;
	label: string;
	providerId: string;
	accountCount: number;
	capacity: number;
	remaining: number;
	burnPerHour: number | null;
	poolEmptyAt: number | null;
	firstEmpty: { at: number; connectionKey: string } | null;
	nextReset: { at: number; add: number } | null;
	recorded: Array<[number, number]>;
	projected: Array<[number, number]>;
	resets: Array<{ at: number; add: number }>;
	accounts: PoolAccountView[];
};

export type PoolsResponse = { now: number; from: number; to: number; pools: PoolView[] };
