// Wire types mirroring src/domain, src/logs/query.ts, src/usage/query.ts,
// src/http/api-quota.ts and the /api/providers|accounts|settings|overview
// contracts. Brand types (ProviderId, AccountId, ...) arrive as plain strings.

export type CallState = "pending" | "streaming" | "done" | "failed" | "cancelled";
export type FailureCode =
	| "upstream_http"
	| "stream_truncated"
	| "network"
	| "no_account"
	| "all_blocked"
	| "bad_request"
	| "unknown_model"
	| "internal";
export type StickyTag = "new" | "kept" | "rebound";
export type TokenQuality = "complete" | "inconsistent" | "unclassified";

export type TokenBreakdown = {
	quality: TokenQuality;
	total: number;
	input: { total: number; uncached: number; cacheRead: number; cacheWrite: number };
	output: { total: number; nonReasoning: number; reasoning: number };
	unclassified: number;
};

export type Attempt = {
	accountId: string;
	accountLabel: string;
	startedAt: number;
	endedAt: number | null;
	status: number | null;
	failure: FailureCode | null;
	errorSummary: string | null;
	benched: { scope: "account" | "model"; until: number; reason: string } | null;
};

export type Call = {
	id: string;
	state: CallState;
	startedAt: number;
	firstByteAt: number | null;
	endedAt: number | null;
	client: string;
	clientProtocol: string;
	stream: boolean;
	provider: string;
	model: string;
	sessionId: string | null;
	accountId: string | null;
	accountLabel: string | null;
	sticky: StickyTag | null;
	status: number | null;
	failure: FailureCode | null;
	errorSummary: string | null;
	tokens: TokenBreakdown | null;
	attempts: readonly Attempt[];
};

export type CallArtifact = {
	clientRequest: unknown;
	attempts: ReadonlyArray<{ upstreamRequest: unknown; upstreamResponse: unknown }>;
	clientResponse: unknown;
};

export type CallListItem = Omit<Call, "attempts"> & {
	attemptCount: number;
	durationMs: number;
	ttftMs: number | null;
	tps: number | null;
	artifactBytes: number | null;
};

export type CallFacets = {
	providers: string[];
	models: string[];
	accounts: { id: string; label: string }[];
	clients: string[];
};

export type CallNeighbor = {
	id: string;
	startedAt: number;
	state: CallState;
	provider: string;
	model: string;
};

export type CallDetail = {
	call: Call;
	artifact: CallArtifact | null;
	artifactState: "none" | "ready" | "missing" | "corrupt";
	artifactBytes: number | null;
	artifactSha256: string | null;
	prev: CallNeighbor | null;
	next: CallNeighbor | null;
};

export type CallRecorderEvent = ({ type: "upsert"; call: Call } | { type: "delete"; ids: string[] }) & { revision: string };

export type UsageRange = "today" | "24h" | "7d" | "30d" | "all";
export type UsageSort = "tokens" | "requests" | "cost" | "name";
export type UsageDir = "asc" | "desc";
export type UsageBucket = "hour" | "day";

export type UsageAggregate = {
	requests: number;
	failures: number;
	input: { total: number; uncached: number; cacheRead: number; cacheWrite: number };
	output: { total: number; nonReasoning: number; reasoning: number };
	unclassified: number;
	inconsistentRequests: number;
	unknownUsageRequests: number;
	tokensPerSecond: number | null;
	meanTtftMs: number | null;
	meanLatencyMs: number | null;
};

export type UsageCost = {
	// Estimated USD; null when no priced model contributed tokens.
	usd: number | null;
	unpricedTokens: number;
};

export type UsageGroup = UsageAggregate & { key: string };

// Nested provider -> "provider/model" -> account breakdown; the UI can
// collapse levels. Account-grain rows surface under an "(all models)" node.
export type UsageGroupNode = UsageAggregate & {
	key: string;
	cost: UsageCost;
	children: UsageGroupNode[];
};

export type UsageSeriesPoint = {
	// Local bucket start: "YYYY-MM-DD" for day, "YYYY-MM-DDTHH:00" for hour.
	at: string;
	requests: number;
	failures: number;
	inputTokens: number;
	outputTokens: number;
};

export type UsageReport = {
	range: UsageRange;
	bucket: UsageBucket;
	fromDay: string | null;
	toDay: string | null;
	totals: UsageAggregate & { cost: UsageCost };
	routingRejections: number | null;
	series: UsageSeriesPoint[];
	groups: UsageGroupNode[];
};

export type QuotaWindowView = {
	pool: string;
	model: string | null;
	usedFraction: number | null;
	remaining: number | null;
	limit: number | null;
	resetAt: number | null;
	at: number;
};

export type QuotaAccountView = {
	sampleFailure?: { category: "credential" | "timeout" | "read" | "store"; count: number; at: number };
	accountId: string;
	providerId: string;
	label: string | null;
	latestAt: number | null;
	windows: QuotaWindowView[];
};

export type PoolAccountProjection = {
	accountId: string;
	usedFraction: number | null;
	burnPerHour: number | null;
	resetAt: number | null;
};

export type PoolProjection = {
	providerId: string;
	pool: string;
	accountCount: number;
	usedFraction: number;
	remainingFraction: number;
	burnPerHour: number | null;
	emptyAt: number | null;
	nextResetAt: number | null;
	periodMs: number | null;
	latestAt: number;
	staleAt: number;
	accounts: PoolAccountProjection[];
};

export type QuotaSnapshot = {
	now: number;
	accounts: QuotaAccountView[];
	pools: PoolProjection[];
};

export type QuotaRefreshResult = QuotaSnapshot & {
	ok: boolean;
	status: "completed" | "busy" | "failed";
	joined: boolean;
	windows: number;
	errors: { providerId: string; accountId: string; category: "credential" | "timeout" | "read" | "store"; error: string }[];
	accountsSampled: number;
};

// ---- Management APIs: mirrors src/http/api-*.ts exactly ----

export type ProviderEgressView =
	| { mode: "direct" }
	| { mode: "nodes" }
	| { mode: "proxy"; proxyUrl: string; hasAuth: boolean };

export type ProviderEgressPatch =
	| { mode: "direct" }
	| { mode: "nodes" }
	| { mode: "proxy"; proxyUrl?: string };

export type ProviderView = {
	id: string;
	label: string;
	enabled: boolean;
	custom: boolean;
	oauthCapable: boolean;
	aliases: string[];
	baseUrl: string | null;
	defaultProtocol: string | null;
	strategy: string;
	// In-flight requests allowed per key; 0 means unlimited.
	maxConcurrent: number;
	egress: ProviderEgressView;
	availableModels: Array<{ model: string; enabled: boolean }>;
	accounts: { total: number; enabled: number; benched: number; broken: number };
};

export type CredentialView =
	| { kind: "api-key"; keyTail: string }
	| { kind: "oauth"; email: string | null; expiresAt: number | null; requiresReauth?: boolean }
	| { kind: "unknown" };

export type AccountBench = { reason: string | null; until: number; active: boolean };

export type ModelBench = {
	model: string;
	reason: string | null;
	until: number | null;
	active: boolean;
	lastError: { status: number | null; summary: string } | null;
};

export type AccountCheck = {
	at: number;
	status: "quota" | "models" | "empty" | "credential" | "denied" | "limited" | "read" | "store" | "timeout" | "unavailable" | "unsupported";
};

export type AccountView = {
	check?: AccountCheck;
	id: string;
	provider: string;
	label: string;
	priority: number;
	enabled: boolean;
	credential: CredentialView;
	bench: AccountBench | null;
	models: ModelBench[];
	lastUsedAt: number | null;
};

export type ProvidersResponse = { providers: ProviderView[] };
export type ProviderResponse = { provider: ProviderView };
export type AccountsResponse = { accounts: AccountView[] };
export type AccountResponse = { account: AccountView };
export type DeletedResponse = { deleted: true };
export type ClearedResponse = { cleared: true };
export type ModelClearedResponse = { cleared: boolean };
export type SettingsResponse = Record<string, unknown>;

export type OverviewBenchEntry = {
	accountId: string;
	provider: string;
	label: string;
	reason: string | null;
	until: number;
};

export type OverviewModelBenchEntry = OverviewBenchEntry & { model: string };

export type OverviewFailedCall = {
	id: string;
	startedAt: number;
	provider: string;
	model: string;
	accountLabel: string | null;
	status: number | null;
	failure: string | null;
	errorSummary: string | null;
};

export type OverviewExhaustedPool = {
	providerId: string;
	accountId: string;
	accountLabel: string | null;
	pool: string;
	model: string | null;
	usedFraction: number | null;
	remaining: number | null;
	resetAt: number | null;
	at: number;
};

export type OverviewResponse = {
	generatedAt: number;
	accounts: {
		broken: OverviewBenchEntry[];
		benched: OverviewBenchEntry[];
		modelBenches: OverviewModelBenchEntry[];
	};
	failedCalls: {
		lastHour: number;
		latest: OverviewFailedCall[];
	};
	exhaustedPools: OverviewExhaustedPool[];
	today: {
		requests: number;
		failures: number;
		inputTokens: number;
		outputTokens: number;
		totalTokens: number;
	};
};

// Mirrors src/oauth/flow.ts SignInStart.
export type SignInStart =
	| { kind: "redirect"; authUrl: string; pasteBack: boolean; autoComplete?: true }
	| { kind: "device"; verificationUri: string; userCode: string; intervalMs: number; expiresAt: number };

export type OAuthStartResponse = { state: string; start: SignInStart };
export type OAuthCompleteResponse = {
	provider: string;
	accountId: string;
	label: string;
	email: string | null;
};
export type OAuthPollResponse =
	| { status: "pending" }
	| { status: "done"; accountId: string; label: string; email: string | null };
export type OAuthImportResponse = { accountId: string; label: string; email: string | null };

// Mirrors src/providers/catalog.ts CatalogEntry.
export type CatalogAuthMethod = "oauth" | "device-code" | "token-import" | "api-key";

export type CatalogEntry = {
	id: string;
	name: string;
	logo: string;
	group: "subscription" | "api-key" | "custom";
	methods: CatalogAuthMethod[];
	description: string;
	baseUrl?: string;
	protocol?: string;
	keyUrl?: string;
};

export type CatalogResponse = { entries: CatalogEntry[] };
export type CatalogKeysResponse = {
	provider: string;
	added: number;
	skipped: number;
	accounts: { id: string; label: string }[];
};
export type CustomProviderResponse = {
	provider: { id: string; name: string; baseUrl: string; protocol: string };
	added: number;
	skipped: number;
	accounts: { id: string; label: string }[];
};
