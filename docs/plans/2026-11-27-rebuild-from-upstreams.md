# Switchyard from scratch, built on upstream designs

Branch `t3/rebuild-from-omniroute-cliproxy`. The old code is deleted on this branch and still lives on `main`. This plan builds a new codebase in an empty folder. Nothing from the old `src/`, `ui/` or `test/` is carried over. Kept as reference only: `README.md`, `PRODUCT.md`, `DESIGN.md`, `Dockerfile`, `deploy/`, `docs/`.

## Decisions already made by the owner

- Stack. Node 24, TypeScript, Fastify, `node:sqlite`, Preact dashboard bundled with esbuild.
- Providers. NVIDIA NIM (many keys), Antigravity (OAuth, many accounts), Claude Code (OAuth), amd, OpenCode Go, OpenCode Zen. Exact `provider/model` routing. Never fall back to another provider or model.
- Cooldowns follow CLIProxyAPI. They are kept per account *and per model*, because subscriptions have different limits for different models.
- Logs follow OmniRoute. A live list showing each request's state (pending, streaming, done, failed), TPS, TTFT, duration, tokens, account and request id. Clicking a row opens the detail with the full conversation, the payloads and every attempt.
- Data. The new version has its own clean database. A one-time importer copies accounts, OAuth tokens, usage history and quota history from the old Switchyard database.

## Where each part comes from

| Part | Upstream source | Notes |
| --- | --- | --- |
| Account and per-model state | CLIProxyAPI `sdk/cliproxy/auth` (`Auth`, `ModelState`, `QuotaState`) | Account-level bench for auth and billing failures, model-level bench for quota, not-found and transient failures. |
| Failure table | CLIProxyAPI `conductor_cooldown.go` | Status and error kind map to who is benched and for how long. |
| Account picking | CLIProxyAPI `selector.go` | `Selector` interface, priority tiers, round-robin successor ring, fill-first. Plus Switchyard's own `soonest-reset` strategy. |
| Conversation stickiness | CLIProxyAPI `session_cache.go`, `session/identity.go` | Session id from client headers first, then `prompt_cache_key`, then a conversation hash. Bound to one account, with a rebind policy. |
| Provider executors and OAuth | CLIProxyAPI `internal/runtime/executor`, `internal/auth/{antigravity,claude}` | One executor per provider. Token refresh before expiry. |
| Protocol translation | CLIProxyAPI `internal/translator` | One module per `(from, to)` pair, golden fixtures copied from its tests. |
| Token counting | CLIProxyAPI `usage/accounting.go` | `TokenBreakdown` with non-overlapping buckets and a quality flag. No estimates. |
| Usage rollups | OmniRoute `src/lib/usage` | Daily and hourly rollups by provider, account, model and client protocol. |
| Request logs | OmniRoute `call_logs` table, `callLogArtifacts.ts`, `RequestLoggerV2.tsx`, `RequestLoggerDetail.tsx` | Index row per request, private artifact file per request, live updates. |
| Quota readers | OmniRoute `open-sse/services/*QuotaFetcher.ts` and CLIProxyAPI quota signals | On-demand reads plus a 30-minute sampler for charts. |

Pinned upstream commits: CLIProxyAPI `47f18e4`, OmniRoute `d3f06ea6` (both 2026-11-27, both MIT). Each ported file opens with one line naming its upstream file and commit, so later syncs can diff against it.

## Core data shapes

These are settled before any logic is written. Every PR below builds on them.

```ts
type ProviderId = Brand<string, "ProviderId">;   // "nvidia", "agy", "claude-code", "amd", "opencode-go", "opencode-zen"
type AccountId  = Brand<string, "AccountId">;
type ModelId    = Brand<string, "ModelId">;

type Account = {
  id: AccountId;
  provider: ProviderId;
  label: string;
  priority: number;                 // lower wins
  enabled: boolean;
  secret: SealedSecret;             // API key or OAuth token set, encrypted at rest
};

type AccountState = {
  accountRetryAfter: number | null; // 401, invalid_grant, 402, 403
  accountReason: "unauthorized" | "payment_required" | null;
  models: ReadonlyMap<ModelId, ModelState>;
};

type ModelState = {
  retryAfter: number | null;
  backoffLevel: number;             // 1 s * 2^n, capped at 30 min
  reason: "quota" | "not_found" | "transient" | "stream_truncated" | null;
  lastError: { status: number | null; summary: string } | null;
};

type TokenBreakdown = {
  quality: "complete" | "inconsistent" | "unclassified";
  total: number;
  input: { total: number; uncached: number; cacheRead: number; cacheWrite: number };
  output: { total: number; nonReasoning: number; reasoning: number };
  unclassified: number;
};

type CallState = "pending" | "streaming" | "done" | "failed" | "cancelled";

type Call = {
  id: string;                        // shown and copyable in the UI
  state: CallState;
  startedAt: number; firstByteAt: number | null; endedAt: number | null;
  client: string; clientProtocol: Protocol;
  provider: ProviderId; model: ModelId;
  accountId: AccountId | null;       // the account that served it
  sticky: "new" | "kept" | "rebound" | null;
  status: number | null; failure: FailureCode | null;
  tokens: TokenBreakdown | null;
  attempts: readonly Attempt[];
};

type Attempt = {
  accountId: AccountId;
  startedAt: number; endedAt: number;
  status: number | null; failure: FailureCode | null;
  benched: { scope: "account" | "model"; until: number } | null;
};
```

## Landing order and dependencies

```
PR1 skeleton ─► PR2 storage ─┬─► PR3 importer
                             ├─► PR4 account state ─► PR5 selector + stickiness ─┐
                             └─► PR6 executors + OAuth ──────────────────────────┤
PR1 ─► PR7 translators ──────────────────────────────────────────────────────────┤
                                                                                 ▼
                                                         PR8 /v1 end to end (first real request)
                                                                                 │
                                         ┌───────────────────┬───────────────────┤
                                         ▼                   ▼                   ▼
                                  PR9 tokens + usage   PR10 call logs      PR11 quota
                                         └─────────┬─────────┘                   │
                                                   ▼                             │
                                       PR12 dashboard shell, Logs, Usage ◄───────┘
                                                   ▼
                                       PR13 Providers, Quotas, Overview, Settings
                                                   ▼
                                       PR14 Docker, rehearsal, cutover
```

- Independent after PR1: PR7. Independent after PR2: PR3, PR4, PR6.
- PR8 waits for PR5, PR6 and PR7. It is the first PR that serves a real request.
- Review-gated (they change how requests route or what the owner sees): PR5, PR8, PR10, PR12, PR13, PR14.
- File ownership. Each PR owns its own folder (`src/<area>/`). Only PR8 edits `src/pipeline/`. Only PR2 creates the schema; later PRs add their tables in their own migration file under `src/storage/migrations/`, so they never edit one shared file.

## Verification rules for every PR

- `npm test` and `npm run typecheck` pass.
- Live box. From PR8 on, run the PR in the rehearsal container (`deploy/compose.dev.yml`, port 20129) with the imported real accounts and drive the scenario named in the PR. Save request ids and screenshots under `docs/verification/<pr>/`.
- Perf box, from PR8 on. Metric is proxy overhead per request (request received to upstream request sent, plus first upstream byte to first client byte), p50 and p95 over 200 requests to one NVIDIA model, and resident memory after the run. The baseline is today's production Switchyard on port 20128, measured once before PR8 and written to `docs/verification/performance.md`. A PR fails if p95 overhead is more than 2 ms above the baseline or RSS is more than 15 MiB above it.

---

## PR1. Skeleton

- [ ] Depends on nothing.
- [ ] Files: `package.json`, `tsconfig.json`, `src/main.ts`, `src/config.ts`, `src/http/server.ts`, `test/` runner setup.
- [ ] Builds. Fastify server on `127.0.0.1:20128` (port from env), `GET /health`, the localhost-and-Tailscale access guard, `node --test` and `tsc --noEmit` scripts.
- [ ] Result. `npm start` serves `/health` and refuses a non-allowed remote address.
- [ ] Unit. Guard allows loopback and the configured Tailscale host and refuses others.
- [ ] Live. `curl` `/health` locally returns 200.

## PR2. Storage and domain types

- [ ] Depends on PR1.
- [ ] Files: `src/domain/*.ts`, `src/storage/db.ts`, `src/storage/migrations/001_core.sql`, `src/storage/secrets.ts`, `src/storage/accounts.ts`.
- [ ] Builds. The branded types above. Tables `providers`, `accounts`, `account_state`, `account_model_state`, `settings`. Secrets sealed with a key from env. A migration runner that applies numbered files once.
- [ ] Result. Accounts and per-model state survive a restart.
- [ ] Unit. Round-trip each table. A secret is never stored in clear. Migrations are idempotent.

## PR3. One-time importer from the old Switchyard database

- [ ] Depends on PR2, and on PR9's and PR11's migrations for history tables (the importer gains its usage and quota steps when those land).
- [ ] Files: `scripts/import-switchyard.ts`, `test/import/`.
- [ ] Builds. Reads the old database read-only (schema from `main:src/storage/schema.ts`). Copies providers, connections and credentials into `accounts`, OAuth tokens re-sealed with the new key, `daily_usage`, `key_usage`, `hourly_usage`, `quota_history`. Old usage rows have no cache-write split, so they are imported with `quality = "unclassified"` for the parts that cannot be split.
- [ ] Result. Counts in the new database match the old one, table by table.
- [ ] Unit. Fixture database built from the old schema imports with exact counts. Running twice changes nothing.
- [ ] Live. Import a copy of the production volume. Pass when total requests (397,427 plus anything since) and total input tokens match the old Usage screen.

## PR4. Account state and failure table

- [ ] Depends on PR2.
- [ ] Files: `src/accounts/state.ts`, `src/accounts/classify.ts`, `test/accounts/`.
- [ ] Builds. A pure `classify(outcome) -> { scope, until, reason }` from CLIProxyAPI's table. 401 and `invalid_grant` bench the account 30 min. 402 and 403 bench the account 30 min. 404 benches the model 12 h or `Retry-After`. 429 benches the model for `Retry-After` or exponential 1 s to 30 min. 408 and 5xx bench the model briefly so the next account is tried. `stream_truncated` is a model failure. A success clears that model's state only. A pure `isBlocked(account, state, model, now)`.
- [ ] Result. A 429 on one Antigravity model leaves the same account free for other models.
- [ ] Unit. Table-driven test over every row. Backoff doubles and caps. A success on model A does not clear model B.

## PR5. Selector and conversation stickiness

- [ ] Depends on PR4.
- [ ] Files: `src/routing/selector.ts`, `src/routing/session.ts`, `src/routing/bindings.ts`, `test/routing/`.
- [ ] Builds. `Selector.pick(provider, model, accounts, state, now)` returns the picked account or the earliest retry time with each account's block reason. Filter blocked accounts, then take the lowest priority tier, then apply the strategy. Strategies are `round-robin` (successor ring per `provider:model`), `fill-first`, and `soonest-reset` (the account whose quota window resets soonest, then least recently used), which is the default for Antigravity and Claude Code. Session id order is the Claude Code session header, Codex `session_id`, OpenCode session header, `X-Session-ID`, `prompt_cache_key`, `metadata.user_id`, then a hash of the system prompt and first user message. A binding maps session id to one account for the Settings TTL (default 5 min). `rebindOn` is `any`, `quota` or `never`.
- [ ] Result. A conversation stays on one account. When that account is benched for the model, the conversation moves according to `rebindOn`.
- [ ] Unit. Ring order survives filtered accounts. Priority tiers beat strategy. All blocked returns the earliest retry. Header precedence. Each `rebindOn` value.
- [ ] Perf. `pick` over 168 accounts stays under 0.2 ms p95 (micro-benchmark in the test).
- [ ] Operator review before merge.

## PR6. Provider executors and OAuth

- [ ] Depends on PR2.
- [ ] Files: `src/providers/<provider>.ts` (one per provider), `src/providers/registry.ts`, `src/oauth/antigravity.ts`, `src/oauth/claude.ts`, `src/net/proxy.ts`, `test/providers/`.
- [ ] Builds. Each executor turns a translated request into an upstream HTTP call with the provider's headers, base URL and auth, and returns the raw response or stream. OAuth refresh runs before expiry and writes the new token through PR2's sealed storage. Model lists per provider.
- [ ] Result. Each provider can be called directly from a test harness with a stored account.
- [ ] Unit. Request shape per provider against recorded fixtures. Refresh before expiry. Refresh failure classifies as `invalid_grant`.
- [ ] Live. One direct call per provider with an imported account returns 200.

## PR7. Translators and streams

- [ ] Depends on PR1.
- [ ] Files: `src/protocols/<from>-<to>/{request,response,stream}.ts`, `src/protocols/registry.ts`, `src/protocols/sse.ts`, `test/fixtures/protocols/`, `test/protocols/`.
- [ ] Builds. Client protocols: OpenAI chat, OpenAI Responses, Anthropic Messages, Gemini. Upstream protocols as each provider needs. Golden fixtures copied from CLIProxyAPI's translator tests and replayed byte for byte. A stream that ends without its terminal frame (`[DONE]`, `message_stop`, `response.completed`, Gemini `finishReason`) yields `stream_truncated`. Usage blocks are passed through raw for PR9.
- [ ] Result. Tool calls, reasoning and images survive every supported pair.
- [ ] Unit. Every fixture pair round-trips. Truncation is detected for each protocol. Record the fixture gaps for Antigravity and OpenCode payloads in `docs/verification/pr7/gaps.md`.

## PR8. `/v1` end to end

- [ ] Depends on PR5, PR6, PR7.
- [ ] Files: `src/pipeline/*.ts`, `src/http/v1.ts`, `test/pipeline/`.
- [ ] Builds. `/v1/chat/completions`, `/v1/responses`, `/v1/messages`, Gemini routes and `/v1/models`. Parse `provider/model`, resolve session, pick an account, translate, execute, classify the outcome, bench per PR4, retry on the next account, stream back. Retry a stream that drops before any content. Emit one event per call state change for PR10.
- [ ] Result. omp and other tools work through the new server.
- [ ] Unit. Retry moves to the next account. A model bench does not block other models. Cancel from the client stops the upstream call.
- [ ] Live. Run omp on `nvidia/*` and `agy/*` with a tool-calling task, and a 10-turn conversation on `agy/*`. Pass when the tasks finish, all 10 turns share one account, and turns 2 to 10 report cache-read tokens above zero.
- [ ] Perf box per the shared rule.
- [ ] Operator review before merge.

## PR9. Token accounting and usage rollups

- [ ] Depends on PR8.
- [ ] Files: `src/usage/accounting.ts`, `src/usage/rollup.ts`, `src/storage/migrations/002_usage.sql`, `src/http/api-usage.ts`, `test/usage/`.
- [ ] Builds. `TokenBreakdown` per CLIProxyAPI. OpenAI chat and Responses count cache inside input and reasoning inside output. Anthropic counts cache read and write beside input. Gemini and Antigravity count thoughts beside output. Missing usage stays missing. Daily rollups by provider, account, model and client protocol, plus hourly totals, with TPS, TTFT and latency sums. Usage API for today, month and all time.
- [ ] Result. Usage numbers match each provider's raw `usage` block.
- [ ] Unit. Golden usage blocks from CLIProxyAPI tests produce the expected breakdown. The breakdown invariants hold for every fixture.
- [ ] Live. One request per provider. Pass when the stored breakdown equals the raw usage block shown in that call's log detail.

## PR10. Call logs

- [ ] Depends on PR8, PR9.
- [ ] Files: `src/logs/calls.ts`, `src/logs/artifacts.ts`, `src/logs/live.ts`, `src/storage/migrations/003_calls.sql`, `src/http/api-logs.ts`, `test/logs/`.
- [ ] Builds. A `calls` row and `call_attempts` rows per the `Call` shape, written at start and updated on each state change. A live feed (server-sent events) pushes changes to the dashboard. One artifact file per call at `/data/calls/YYYY-MM-DD/<id>.json.zst`, mode 0600, holding the client request, the upstream request and response for each attempt, and the client response. Secrets are redacted. 512 KB cap per section with an omitted marker. Retention by days and total size in Settings, with failed calls kept longest. Filters by state, provider, model, account, client and text. Sort by time, duration, TPS and tokens. Previous and next call in the same conversation.
- [ ] Result. The Logs screen can show a running request as it streams, and every past request's full conversation and payloads.
- [ ] Unit. Redaction of `authorization`, `x-api-key`, `x-goog-api-key` and OAuth tokens. Size cap. Retention removes oldest first and keeps failures longest. State transitions are ordered.
- [ ] Live. Send one success and one failure (an unknown model). Pass when both appear in the feed while running, both details show every section, and `zstdcat` of each artifact contains no stored key prefix.
- [ ] Perf box. Artifact writes happen after the call ends and stay within the shared threshold.
- [ ] Operator review before merge.

## PR11. Quota

- [ ] Depends on PR6.
- [ ] Files: `src/quota/<provider>.ts`, `src/quota/sampler.ts`, `src/storage/migrations/004_quota.sql`, `src/http/api-quota.ts`, `test/quota/`.
- [ ] Builds. On-demand quota reads for Antigravity (per account per model, plus weekly and session group limits), Claude Code (5-hour and 7-day) and OpenCode Go windows. A 30-minute sampler kept for 30 days. Projection of when each pool runs out, next reset and burn rate. Reset times feed PR5's `soonest-reset` strategy.
- [ ] Result. Each pool has recorded and projected quota.
- [ ] Unit. Parsers against recorded responses. Projection math.
- [ ] Live. Pass when every imported Antigravity account shows per-model quota matching the Antigravity app.

## PR12. Dashboard shell, Logs and Usage

- [ ] Depends on PR9, PR10.
- [ ] Files: `ui/` (new), `scripts/build-ui.ts`, `src/http/static.ts`.
- [ ] Builds. Preact shell with the sidebar and the six screens from `PRODUCT.md`, styled from `DESIGN.md`. Logs follows OmniRoute's request logger. A live table with state, time, provider, model, account, client, tokens, TPS, TTFT, duration and the sticky tag. Filter chips for all, failed and running. Clicking a row opens a detail with an Overview tab (id with copy button, timings, tokens breakdown, attempts with their bench decisions) and a Payloads tab (conversation view plus raw sections, each collapsible and copyable), with previous and next in the conversation. Usage shows requests and the full token breakdown by provider, model and account, and labels imported history.
- [ ] Result. The owner can watch a request run and open any past request's conversation.
- [ ] Unit. Formatting of tokens, TPS, durations and unknown values (unknown shows as unknown, never zero).
- [ ] Live. Screenshots at laptop and phone width while a request streams, and of a failed request's detail.
- [ ] Perf. JS plus CSS stays under 250 KB.
- [ ] Operator review before merge.

## PR13. Providers, Quotas, Overview and Settings screens

- [ ] Depends on PR11, PR12.
- [ ] Files: `ui/screens/{providers,quotas,overview,settings}.tsx`, `src/http/api-{providers,accounts,settings,oauth}.ts`.
- [ ] Builds. Providers lists accounts folded by provider, each with its per-model bench state and reason, enable and disable, priority, and OAuth sign-in. Quotas shows the per-pool charts. Overview puts broken accounts, failed requests and exhausted quotas first. Settings holds strategy per provider, stickiness TTL, `rebindOn`, log retention and the upstream proxy.
- [ ] Result. The three problems the owner named (routing, logs, streams) are visible without searching.
- [ ] Live. Bench one Antigravity model by hitting its limit. Pass when Providers shows that model benched on that account with the right reason and time, and other models on the same account show active.
- [ ] Operator review before merge.

## PR14. Docker, rehearsal and cutover

- [ ] Depends on PR13.
- [ ] Files: `Dockerfile`, `deploy/compose.dev.yml`, `deploy/compose.prod.yml`, `docs/cutover.md`, `README.md`.
- [ ] Builds. Image build, the importer run on first start against the old volume, rehearsal on 20129 beside production on 20128, then the swap.
- [ ] Result. Production runs the new version with the old history and accounts.
- [ ] Live. A full day of normal use on the rehearsal port first. Pass when no call fails that would have succeeded on the old version (compare failure counts per provider for the same day).
- [ ] Perf. Image size and idle RSS recorded next to the old 264 MB and about 50 MiB.
- [ ] Operator approval before the production swap.

## Still unproven

- Whether CLIProxyAPI's translator fixtures cover the exact Antigravity and OpenCode payloads Switchyard sees. PR7 records the gaps first.
- Whether OmniRoute's quota readers still match today's Antigravity and Claude Code endpoints. PR11 checks against live responses.
- The perf thresholds are guesses until the baseline is measured before PR8.
