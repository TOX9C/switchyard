# OmniRoute Direct design

Date: 2026-11-23
Status: Approved by user on 2026-11-23

## Intent

Build a personal AI gateway that keeps the user's actual OmniRoute workflows and removes the rest. The primary goal is a small, fast application. The interface should expose only information and controls that the user needs.

The working name is OmniRoute Direct. The local repository path is `/Users/apollo/Documents/omniroute-direct`. A GitHub remote is deferred until the user requests one.

## Evidence and constraints

The current deployment runs OmniRoute 3.8.54 in Docker. Tailscale Serve already proxies `https://apollos.tailb76b8b.ts.net` to `127.0.0.1:20128`.

The one-run baseline found:

- A 2.42 GB Docker image.
- A 999.5 MiB container memory sample under existing activity.
- About 1.1 GB of application files and 3.9 GB of stored data.
- 3.2 MB of decoded JavaScript and 647 KB of decoded CSS on Home.
- About 165 KB of call logs fetched every three seconds during the observed active period.

The baseline is in `.audit/omniroute-baseline.json`. These measurements are not speedup claims.

The existing SQLite volume must remain on Docker's Linux filesystem. A previous macOS bind mount corrupted the database. Production data and the running container must remain untouched during development.

The Mac uses `Asia/Baghdad` as its local time zone. Daily and monthly boundaries use this zone by default. `TZ` can override it.

The current proxy registry, global proxy, free pool, and subscriptions are empty. The recorded provider traffic is direct.

## Goals

- Preserve exact client-selected provider, connection, and model routing.
- Preserve API-key rotation, cooldowns, retry delays, and least-used, priority, fill-first, round-robin, and random selection inside the chosen connection.
- Support NVIDIA NIM, Claude Code, Antigravity CLI, `amd`, OpenCode Go, and OpenCode Zen.
- Let the user add OpenAI Chat Completions-compatible, OpenAI Responses-compatible, and Anthropic-compatible providers.
- Keep Overview, Providers, Usage, Logs, and Proxy screens.
- Show numeric token usage for today, this month, and all time.
- Show live request metadata without retaining raw request history.
- Use Tailscale as the network access boundary. Remove application API keys and the login screen.
- Keep global and per-connection HTTP and HTTPS outbound proxy configuration.
- Run in a small production container with a small browser payload.
- Preserve a simple rollback to the existing OmniRoute deployment.

## Non-goals

- Combos, aliases, automatic provider or model failover, cross-connection account rotation, load balancing across connections, and model substitution.
- Automatic retries across providers, connections, models, or upstream model IDs. Key rotation and retries remain allowed only inside the client-selected connection under its configured key policy.
- Provider rankings, recommendations, pricing, costs, budgets, and quota automation.
- Charts, heatmaps, trends, evals, and historical analytics.
- Searchable request history and request or response content logging.
- MCP, A2A, plugins, agent memory, gamification, Electron, embedded services, and browser sidecars.
- Teams, public sharing, multi-user roles, and application API keys.
- Free proxy pools, proxy subscriptions, relay deployment, proxy analytics, and SOCKS proxy support.
- Image, audio, embedding, and batch APIs.
- A large provider catalog or a provider marketplace.

New OAuth providers require code changes. The **Add provider** workflow supports only compatible HTTP APIs.

## Anti-goals

The work fails if it produces any of these outcomes:

- The sidebar changes but the production dependency graph remains mostly intact.
- A failed request silently selects another connection, provider, or model. Selecting another eligible key inside the chosen connection is allowed only by its configured key policy.
- Tailscale removal exposes the service on a public or LAN interface without authentication.
- New request logs grow without a fixed bound.
- Historical raw logs move into the new database.
- The existing container or `omniroute-data` volume changes during development.

## Approaches

| Approach | Assessment |
| --- | --- |
| Prune the upstream application | Rejected. The direct request path and provider registry retain broad dependencies. The runtime remains large and upstream merges remain difficult. |
| New shell with imported upstream modules | Rejected. This reduces the UI but keeps broad executor, database, cache, and fallback dependencies. |
| Standalone direct proxy | Selected. It has the smallest runtime and the clearest behavior. The cost is owning protocol compatibility and selectively porting future provider fixes. |

The existing OmniRoute checkout remains a read-only reference. OmniRoute Direct is a new repository, not a long-lived pruned branch of the upstream application.

CLIProxyAPI is also a read-only reference, not the application base. Adopt its proven OAuth, protocol translation, streaming terminal-error, per-credential proxy, and direct-bypass behavior where it fits this design. Reject its credential pools across routes, alias pools, cross-credential failover, remote catalog services, body logging, management extras, and broad dependency graph. OmniRoute remains the reference for the requested provider definitions, key-selection policies, OpenCode model behavior, TPS, and historical migration.

## Core data model

The domain uses explicit records instead of scattered provider conditionals.

```ts
type ClientProtocol = "openai-chat" | "openai-responses" | "anthropic";
type UpstreamProtocol = ClientProtocol | "antigravity" | "gemini";

type ProviderDefinition = {
	id: string;
	name: string;
	kind: "builtin" | "openai-compatible" | "openai-responses-compatible" | "anthropic-compatible";
	baseUrl: string;
	defaultUpstreamProtocol: UpstreamProtocol;
};

type KeyPolicy = {
	strategy: "least-used" | "priority" | "fill-first" | "round-robin" | "random";
	stickyLimit: number; // round-robin batch size, OmniRoute default 3
	cooldownMs: number; // OmniRoute "Retry delay": rate-limit cooldown when upstream gives no Retry-After
	retryDelayMs: number; // pause before the next key attempt inside one request, default 0
};

type Connection = {
	id: string;
	providerId: string;
	label: string;
	keyPolicy: KeyPolicy;
	proxy: "inherit" | "direct" | string;
};

type Credential = {
	id: string;
	connectionId: string;
	label: string;
	credentialRef: string;
	priority: number;
	enabled: boolean;
};

type ProviderModel = {
	providerId: string;
	connectionId: string | null;
	model: string;
	upstreamProtocol: UpstreamProtocol | null;
	upstreamBaseUrl: string | null;
	source: "upstream" | "manual";
	enabled: boolean;
};

type Route = {
	providerId: string;
	connectionId: string | null;
	model: string;
	clientProtocol: ClientProtocol;
	upstreamProtocol: UpstreamProtocol;
};

type RequestAttempt = {
	route: Route;
	credentialId: string;
	attempt: number;
};

type UsageDelta = {
	day: string;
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
};

type DailyUsage = {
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

type RequestLog = {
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
	error: { code: string; message: string; retryAfterMs?: number } | null;
};

type ProxyConfig = {
	url: string;
	credentialRef: string | null;
};
```

Unknown token counts remain unknown. They never become fabricated zeros. `unknownTokenRequests` records their frequency. Token columns in `DailyUsage` sum only known values.

A static registry defines the built-in providers. SQLite stores user-defined compatible providers, connections, credentials, and key policies. OpenCode Go and OpenCode Zen share an adapter with different endpoints. `amd` uses the compatible-provider adapter.

A connection is the client-selected routing boundary. It can contain one or more API keys. Its key policy may rotate among those keys, place failed keys on cooldown, and wait for the configured retry delay before another eligible key attempt. It never expands the request into another connection, provider, or model. NVIDIA NIM preserves the existing least-used, priority, fill-first, round-robin, random, retry-delay, and cooldown behavior.

Each provider adapter has only the operations it needs:

```ts
interface ProviderAdapter {
	prepareRequest(attempt: RequestAttempt, input: unknown): Promise<Request>;
	translateResponse(response: Response, attempt: RequestAttempt): Promise<Response>;
	refreshCredentials?(connection: Connection, credential: Credential): Promise<void>;
	listModels?(connection: Connection): Promise<string[]>;
}
```

## Exact route selection

Route strings use this form:

```text
provider[@connection]/model
```

Examples:

```text
nvidia/moonshotai/kimi-k3.1-pro
antigravity@work/gemini-3.1-pro
opencode-go/claude-sonnet-5
```

The parser splits the provider and connection from the first slash. The remainder is the model ID, including any slashes.

A bare model receives HTTP 400 with `ROUTE_REQUIRED`. A missing connection receives HTTP 404. Multiple eligible connections without `@connection` receive HTTP 409 with `CONNECTION_REQUIRED`. There is no default connection and no rotation across connections. After the route selects a connection, that connection's key policy can select and rotate its own credentials. If every eligible key is cooling down or has failed, the request returns an explicit keys-unavailable error instead of leaving the selected route.

## Model discovery

`GET /v1/models` returns complete route strings, not bare upstream model IDs. A provider with one enabled connection exposes `provider/model`. A provider with multiple enabled connections exposes only `provider@connection/model` variants. Disabled models and connections are excluded.

`ProviderModel` stores discovered and manually entered models. A null `connectionId` makes a manual model available to every connection in that provider. A connection-specific entry overrides the provider-wide upstream protocol when necessary.

Providers with `listModels` can refresh their discovered models on demand. The app does not run a background catalog sync. Providers without `listModels` use manual entries. The provider UI supports adding, disabling, and refreshing models.

Clients can submit an explicit route that is not listed. The route uses the provider's default upstream protocol unless a matching `ProviderModel` specifies an override. This preserves passthrough models without requiring a catalog update. The app does not silently add unknown models to the catalog after a request.

OpenCode model records preserve model-specific upstream protocol and base-URL overrides. This includes models that require Responses, Anthropic, or Gemini upstream endpoints. `gemini-4-argon` uses the Google wire format at OpenCode's separate inference host, so a single provider-wide protocol and base URL are insufficient. OpenCode request fingerprints and session identifiers are preserved without logging their values.

## Request pipeline

The only provider request path is:

```text
validate -> parse exact route -> select explicit connection
-> select an eligible key under that connection's policy
-> refresh OAuth when required -> prepare request
-> make one upstream attempt -> translate and observe response
-> apply key cooldown or retry-delay rules when configured
-> update daily and per-key usage -> publish the final log
```

A request can make multiple key attempts only inside the selected connection and only under its configured policy. A retry never changes the connection, provider, model, or upstream model ID. Once response output is committed to the client, another key attempt is prohibited. Cooldown and retry-delay behavior uses OmniRoute's existing semantics as the compatibility reference.

The server supports:

- `GET /v1/models`
- `POST /v1/chat/completions`
- `POST /v1/responses`
- `POST /v1/messages`

Every client endpoint works with every configured provider. `clientProtocol` identifies the inbound API. `upstreamProtocol` identifies the provider API selected by the model record or provider default. The request adapter performs the required conversion between those two protocols.

The proxy supports streaming responses, tool calls, and reasoning fields where each provider supports them. Streaming translators preserve incremental tool calls, reasoning deltas, usage events, and terminal errors. It preserves abort signals and closes upstream streams when a client disconnects.

Usage aggregates record `clientProtocol`. Request logs record both `clientProtocol` and `upstreamProtocol`. The Logs table displays the client protocol. The detail view includes the upstream protocol.

Provider errors return sanitized actionable messages. The response identifies the attempted provider, connection, model, key labels, attempt count, and upstream status. Key labels are safe user-defined identifiers, never secret values. No other route is attempted. When all eligible keys fail or cool down, the error says so explicitly.

Leaf translators and token accounting can be ported from OmniRoute and CLIProxyAPI. The translator hub and its unrelated caches and database dependencies must not be imported. Preserve Claude Code's required client identity and current OAuth token endpoint, Antigravity reasoning replay, OpenCode's session fingerprints, tool-result normalization, unknown token counts, post-`[DONE]` event dropping, and terminal stream-error handling.

Multi-turn reasoning compatibility uses a bounded, expiring session cache containing only provider-required reasoning fields. It is operational compatibility state, not request history. It does not retain prompts or final response text and does not appear in Logs.

## Access and security

Tailscale Serve remains the only remote entry point. The production container publishes only `127.0.0.1:20128:20128`. Tailscale ACLs control tailnet access. The app does not bind to a LAN or public interface.

There is no application login or API key management. Local processes on the Mac can also use the loopback endpoint. Clients that require an API key field can use any placeholder. The server ignores the `Authorization` value and never logs it.

The server accepts only configured hostnames, including the Tailscale hostname and loopback hosts. Management mutations reject cross-site browser origins and unexpected `Sec-Fetch-Site` values. This protects the unauthenticated loopback service from browser-based cross-site requests and DNS rebinding.

The server trusts forwarding headers only from the loopback Tailscale Serve proxy. Log `client` shows the tailnet IP when Serve supplies it and `local` otherwise. This replaces the earlier API key column.

Provider and proxy credentials remain encrypted at rest. OAuth client credentials use the upstream public-credential resolution pattern. Logs contain metadata only. Prompts, responses, access tokens, proxy passwords, and authorization headers are never logged.

## Outbound proxy behavior

`undici` replaces the earlier native-fetch proposal because the proxy requirement needs a supported dispatcher.

The Proxy screen supports:

- One global HTTP or HTTPS proxy URL with optional credentials.
- A per-connection override that inherits the global proxy, connects directly, or uses another HTTP or HTTPS proxy.
- A provider action that applies one setting to all of its connections. This is a bulk edit, not a third stored setting.
- A connection test that reports the attempted route and sanitized error.

Connection settings override the global setting. `direct` bypasses the global proxy. No background health checks or traffic metering run.

## Storage

`node:sqlite` stores `direct.sqlite` in WAL mode on a named Docker volume. The production image does not include the old database.

The database stores:

- Provider definitions, connections, credentials, key policies, and `ProviderModel` records.
- Encrypted credentials.
- Per-key counters needed by the selection strategies, plus cooldown state.
- Global and per-connection proxy settings.
- Compact `DailyUsage` rows.
- An `ImportIdMap` that maps old provider and connection IDs to new public IDs.
- A schema version and import metadata.

Each completed request upserts one daily aggregate row and updates the selected key's usage counters in a transaction. Failed and cancelled requests increment `requests` and `unknownTokenRequests` when token data is absent. Key-selection counters use the same definitions as the current OmniRoute strategy being ported.

The server keeps only the latest 200 `RequestLog` entries in memory. Each entry has a monotonic sequence number. The log API returns an initial snapshot and then EventSource updates. It never polls the database for live logs.

Historical imports write daily aggregates only. Existing raw call logs and request content do not move into `direct.sqlite`.

Import covers all historical usage, including unsupported and deleted providers. Supported providers map to their new public IDs. Other providers use `legacy/<old-provider-id>`. Deleted or unsupported connections use `legacy-connection/<old-connection-id>`. `ImportIdMap` preserves the mapping. These legacy IDs report usage but cannot create routes.

`providerLabel` and `connectionLabel` preserve readable names in daily aggregates. `DailyUsage` does not require a matching configured provider or connection. Reconciliation compares all imported totals with the source and then reports routable and legacy-only subsets. No historical usage is dropped because its provider is no longer configured.

## Interface

The primary navigation contains **Overview**, **Providers**, **Usage**, **Logs**, and **Proxy**. There is no API Keys screen.

### Overview

```text
Today
12.4M tokens       184 requests       2 active

Providers
6 configured       1 needs attention

Recent requests
Time   Provider / model             Status    Latency   TPS
10:42  nvidia / kimi-k3.1-pro       200       38.2 s    41.8
10:41  antigravity@work / gemini-3.1-pro    error     1.4 s     n/a
```

Overview shows only current totals, provider health, and recent requests. It has no promotions, setup cards, host metrics, or charts.

### Providers

```text
Providers                         Add compatible provider

NVIDIA NIM       1 connection     Ready
Claude Code      1 connection     Ready
Antigravity      6 connections    2 need attention
amd              1 connection     Ready
OpenCode Go      1 connection     Ready
OpenCode Zen     1 connection     Ready
```

Each provider expands into connections, models, credentials, key policy, and proxy assignment. The credential view shows safe key labels, priority, enabled state, cooldown state, and numeric usage. It never reveals saved secrets. The key-policy controls preserve least-used, priority, fill-first, round-robin, random, retry delay, and cooldown settings. The user can test a connection without hiding errors; the result identifies every key attempted within that connection.

**Add compatible provider** asks for a name, protocol, base URL, and one or more credentials. It creates a normal provider record without adding a provider catalog.

### Usage

```text
                 Today        This month       All time
Total tokens     12.4M        286.1M           18.4B
Input            11.9M        271.2M           17.8B
Output           498K         14.9M            612M
Requests         184          4,206            71,276
Unknown usage    2            19               143

By provider          By model          By connection
[compact numeric tables, no charts]
```

The tables sort by total tokens. They use the same daily aggregate data. There are no date-range charts or analytics tabs.

### Logs

```text
Live                                            Pause

Time   Client   Protocol   Provider / model   Status   Latency   TPS
10:42  local    responses  nvidia / kimi...   200      38.2 s    41.8
10:41  tailnet  messages   antigravity@work / gem...  error    1.4 s     n/a
```

Logs update through EventSource. A row opens sanitized error details, timing metadata, safe key labels, attempt count, cooldown results, and retry-delay events. It never exposes a credential. **Pause** stops visual updates without discarding server events. The view has a fixed 200-row bound.

### Proxy

The page contains one global proxy form and a compact table of connection overrides. Each provider row can apply one setting to all of its connections. There are no proxy tabs.

## Visual direction

The design library supplied the Agentic Infrastructure and Cyber-Noir references. Their monochrome palette, geometric type, and functional contrast guide the interface. Their marketing layouts and decorative artwork do not apply.

The interface uses near-black surfaces, off-white text, muted gray metadata, and white as the only accent. Errors use text and icons rather than a new accent hue. Numbers use a monospace font. Labels and headings use a local geometric sans stack. No external fonts or images are required.

The interface is static. It has no ambient glow, dither texture, animation library, glass effects, or decorative gradients. Spacing and dividers replace most cards. Tables collapse into labeled rows on narrow screens.

## Performance targets

These are acceptance targets, not claims about the unbuilt app.

- Production image size is at most 300 MB uncompressed.
- Idle container RSS is at most 200 MiB after warm-up with no provider calls.
- Decoded first-load JavaScript and CSS total at most 250 KB.
- Ready-to-serve startup takes at most three seconds at p50 in five runs.
- The idle dashboard makes no periodic API requests. An open EventSource stream is allowed.
- Proxy-added latency is at most 10 ms at p50 against a local mock upstream in seven alternating runs.
- Usage summary queries take at most 100 ms at p50 against imported production aggregates in seven runs.

Every performance report includes run count, range, errors, host load, and the measured artifact. Any target adjustment requires a measured explanation and user approval.

## Migration and rollback

1. Create a scratch volume and a separate development container on `127.0.0.1:20129`.
2. Use a one-off helper container with the source volume mounted read-only and the scratch volume mounted read-write. Create a consistent SQLite backup with the SQLite backup API.
3. Import provider records and credentials from the backup. Re-encrypt them with the new installation's key. Do not print secrets.
4. Aggregate historical usage by local day, provider, connection, model, and protocol. Reconcile imported totals with read-only queries against the source.
5. Verify the development app and compare baseline measurements.
6. Ask for approval before cutover. Stop the old writer and take a final backup.
7. Rerun the full idempotent import into a fresh `direct-cutover.sqlite`. Do not apply a delta to the rehearsal database. Reconcile the final totals, discard development-only test data, and atomically rename the final database to `direct.sqlite` in the production Direct volume.
8. Start OmniRoute Direct on port 20128. Keep the Tailscale Serve rule unchanged. Keep the old image and volume for rollback.

Rollback stops OmniRoute Direct and starts the preserved OmniRoute container. It returns OmniRoute to its exact pre-cutover state. Usage, provider changes, credentials, and proxy changes created after Direct starts remain only in the Direct volume. A reverse export is not part of the first version.

## Verification

Automated tests cover:

- Exact route parsing, including slash-containing model IDs and explicit connections.
- Least-used, priority, fill-first, round-robin, and random key selection, cooldowns, retry delays, and per-key counters.
- Key attempts remaining inside the selected connection, all-keys-unavailable errors, and no key retry after client output begins.
- Model enumeration, manual models, unknown passthrough models, and model-specific upstream protocol and base-URL selection.
- Every supported client and upstream protocol conversion, including incremental streaming events.
- Request headers, bodies, streamed events, token extraction, and sanitized errors.
- OAuth refresh, concurrent refresh single-flight, and credential updates.
- Client aborts, upstream timeouts, and stream cleanup.
- Daily aggregate upserts, unknown token accounting, and local day boundaries.
- The 200-entry log bound, sequence ordering, EventSource updates, and pause behavior.
- HTTP proxy dispatch, per-connection overrides, provider-wide bulk edits, and direct bypasses.
- Host validation, cross-site management rejection, and forwarding-header trust.
- Import totals, legacy ID mapping, credential round trips, and idempotent re-import against a copied database.
- Final cutover import replacement and pre-cutover rollback semantics.

Live verification covers all six built-in providers with streaming and non-streaming calls. Include tools and reasoning where supported. Complete Claude and Antigravity OAuth flows and forced refreshes. Verify NVIDIA key rotation, cooldown, and retry delay using safe key labels in Logs. Verify invalid models and exhausted key pools produce explicit errors without leaving the selected route, and ambiguous connections fail before any upstream attempt.

Add one OpenAI Chat Completions-compatible provider, one OpenAI Responses-compatible provider, and one Anthropic-compatible provider through the UI. Test global and per-connection HTTP proxies with a local proxy.

Verify every screen in a real browser at desktop and phone widths. Compare Usage values with SQL. Confirm that Logs update without polling and stop at 200 rows.

Verify the Tailscale URL through the existing Serve rule. If a second tailnet device is unavailable, mark cross-device and ACL verification as not tested.

## Delivery boundaries

The first implementation unit is a throwaway spike for one NVIDIA stream with two keys and one Antigravity stream. It proves key rotation, cooldown, retry delay, OAuth, response translation, token accounting, TPS, explicit errors, and abort cleanup. It also measures the minimal server and browser shell before the full implementation.

The production implementation proceeds in verifiable units: core domain and storage, direct request path, provider adapters, live logs and usage, UI, proxy support, import rehearsal, and cutover preparation.

Each unit ends with focused tests and a real-artifact check. Production remains untouched until the user approves cutover.

## Builder discretion

The builder can choose file layout, package versions, test helpers, migration filenames, component structure, and minor spacing. The builder can simplify the design when the behavior stays unchanged.

The builder must not change the provider scope, exact-route boundary, in-connection key-selection and cooldown behavior, Tailscale boundary, compatible-provider workflow, proxy protocol scope, retention model, or performance targets without user approval.
