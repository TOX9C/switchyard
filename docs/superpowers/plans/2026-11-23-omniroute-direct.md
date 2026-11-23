# OmniRoute Direct Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build a small standalone personal AI gateway. It routes each request to exactly the provider, connection, and model the client names. It rotates API keys only inside that connection and shows numeric usage plus 200 live log rows.

**Architecture:** One Node 24 process runs Fastify, which serves `/v1/*`, the JSON management API under `/api/*`, and a static Preact bundle. All request translation pivots through OpenAI Chat Completions. Identical client and upstream protocols pass through unchanged. SQLite (`node:sqlite`, synchronous) stores configuration, key state, and daily aggregates. Live logs exist only in a 200-entry in-memory ring that clients receive through EventSource.

**Tech Stack:** Node 24 (native TypeScript type stripping), Fastify 5, `undici` (fetch + `ProxyAgent`), `node:sqlite`, Preact 10, and esbuild. Tests use `node:test`, and `tsc --noEmit` checks types.

**Spec:** `docs/superpowers/specs/2026-11-23-omniroute-direct-design.md` (copied from `.audit/omniroute-direct-design.md` in Task 1). Executors read both.

**Read-only references (never edit, never install dependencies in them):**
- OmniRoute v3.8.54: `/Users/apollo/.t3/scratch/2026-11-22-t3-pstack-poteto-mode-ei-5f68c81e/upstream-omniroute`
- CLIProxyAPI: `/Users/apollo/.t3/scratch/2026-11-22-t3-pstack-poteto-mode-ei-5f68c81e/reference-cliproxyapi`
- Never `git stash` / `git stash pop` anywhere, including inside a worktree or a subagent.

## Global Constraints

- Repository: `/Users/apollo/Documents/omniroute-direct`. No remote. Commits are allowed but pushes are not.
- Production is off-limits. Never stop, restart, exec into, or reconfigure the `omniroute` container. Never mount `omniroute-data` read-write. Never touch `/Users/apollo/Documents/docker/omniroute/`. Development uses port `20129`.
- Never print, log, commit, or echo provider keys, OAuth tokens, proxy passwords, `Authorization` headers, or encryption keys. Never read `/Users/apollo/Documents/docker/omniroute/.admin-password`.
- Route syntax `provider[@connection]/model`. Provider and connection IDs match `^[a-z0-9][a-z0-9-]{0,62}$`. The model is everything after the first `/`.
- Never fall back to another provider, connection, model, or upstream model ID. Key attempts stay inside the selected connection.
- Key strategies: `least-used | priority | fill-first | round-robin | random`. Default is `fill-first`, with `stickyLimit` 3 (1–1000), `cooldownMs` 60_000, and `retryDelayMs` 0. The UI's "Retry delay" options are Auto (60s), 15s, 30s, 1m, 2m, 5m, 10m, 30m, and 1h, and they set `cooldownMs`. Accepted `cooldownMs` is 1_000–21_600_000. The `retryDelayMs` range is 0–30_000.
- An upstream `Retry-After` value (delta-seconds or HTTP date) overrides `cooldownMs` after clamping to 0–21_600_000.
- After 2 consecutive auth failures (401/403), a key becomes `invalid`. A 402 invalidates it immediately. A success resets failures and clears cooldown. Only the Providers UI "Reset key" restores an invalid key.
- After output is committed (the first byte written to the client), no further key attempt is allowed.
- Upstream requests have no timeout after the connection is established. Only client abort ends them. NVIDIA Kimi was measured at a 160 s time to first byte (`docs/spike-findings.md`). Fastify's `requestTimeout`, `connectionTimeout`, and `keepAliveTimeout` must not cut a waiting stream, and undici's `headersTimeout`/`bodyTimeout` are set to 0.
- Credential labels are user-defined and never default to an account email. OAuth credentials default to the connection ID.
- Logs: a 200-entry in-memory ring. Prompts and response bodies are never stored.
- Unknown token counts stay `null`, never `0`. TPS is `output / ((finished - firstToken)/1000)` and stays `null` when the first-token time or output tokens are unknown.
- Day boundaries use the `TZ` env, which defaults to `Asia/Baghdad`.
- Bind: `127.0.0.1` when run on the host. In the container, bind `0.0.0.0`, with Docker publishing only `127.0.0.1:<port>`.
- Allowed `Host` values: `localhost`, `127.0.0.1`, and `[::1]` (any port), plus the comma-separated `DIRECT_ALLOWED_HOSTS` (production value `apollos.tailb76b8b.ts.net`).
- Dependencies are limited to `fastify`, `undici`, and `preact`, with `typescript`, `esbuild`, and `@types/node` as dev dependencies. Adding any other package needs a reason in the commit message.
- Performance targets (Task 15): image ≤ 300 MB, idle RSS ≤ 200 MiB, first-load JS+CSS ≤ 250 KB decoded, startup ≤ 3 s p50/5 runs, added latency ≤ 10 ms p50/7 runs, usage summary ≤ 100 ms p50/7 runs.
- Commit format is `<type>: <description>`, ending with the attribution line from the session reminder.

## Review Focus

1. **Abort during a retry-delay wait.** If the client disconnects while the pipeline waits `retryDelayMs` between key attempts, the wait ends immediately and no further attempt is made. The log shows `cancelled`. *Test: Task 7 `abort during retry delay stops attempts`.*
2. **A huge or past `Retry-After`.** `Retry-After: 99999999` clamps to 21_600_000 ms, and a date in the past yields cooldown 0, not a negative value or NaN. *Test: Task 3 `retry-after clamps`.*
3. **`@` or extra slashes inside the model ID.** `nvidia/org/model@v2` parses as provider `nvidia`, no connection, model `org/model@v2`. *Test: Task 1 `at-sign after first slash belongs to model`.*
4. **Concurrent requests on one connection.** Two requests that start in the same tick under `round-robin` with `stickyLimit` 1 get different keys. Selection must commit synchronously before any `await`. *Test: Task 7 `concurrent selections see each other`.*
5. **An upstream error event before any byte reaches the client.** This is a 200 whose first SSE event is an error. It still counts as retryable because nothing was committed. *Test: Task 7 `error before first byte retries next key`.*

---

### Task 0: Throwaway spike (NVIDIA two keys + Antigravity stream)

Prove the risky mechanics end to end before building production code. Code lives in `spike/` and is deleted in Task 1. Its only deliverable is `docs/spike-findings.md`.

**Files:**
- Create: `spike/server.ts`, `spike/keys.ts`, `spike/antigravity.ts`, `docs/spike-findings.md`

**Interfaces:** none consumed or produced.

- [ ] **Step 1:** `git init` the repo. Copy the spec into `docs/superpowers/specs/2026-11-23-omniroute-direct-design.md` and commit `docs: add design and plan`.
- [ ] **Step 2:** Write `spike/server.ts`, a bare `node:http` server on 20129 with one route, `POST /v1/chat/completions`. For `nvidia/<model>`, it round-robins two keys read from env `SPIKE_NVIDIA_KEYS` (comma-separated, supplied by the user through `request_secret` with file delivery and never echoed). On 429 it marks the key cooling for `Retry-After` or 60s and retries the other key. It streams SSE through unchanged.
- [ ] **Step 3:** Add `antigravity/<model>`, which loads one OAuth credential from a file the user exports from OmniRoute's UI (never from the production volume). Refresh it using the flow in `reference-cliproxyapi/internal/auth/antigravity/auth.go`, translate the Chat request to the Antigravity envelope, and translate the stream back to Chat SSE.
- [ ] **Step 4:** Run it and record in `docs/spike-findings.md`:
  - The safe key labels used per request in 6 consecutive NVIDIA calls.
  - A forced-429 run against a local mock that shows cooldown and switching.
  - One Antigravity stream with token counts.
  - TTFT and TPS.
  - Client abort cleanup, confirmed with `lsof -i` showing no lingering upstream socket.
  - RSS of the bare spike process.

  Note any protocol surprise that changes Tasks 5–10.
- [ ] **Step 5:** Commit `chore: spike findings` (findings only; `spike/` is excluded by `.gitignore`).

---

### Task 1: Scaffold, domain types, route parser

**Files:**
- Create: `package.json`, `tsconfig.json`, `.gitignore`, `src/domain/types.ts`, `src/domain/errors.ts`, `src/domain/route.ts`
- Test: `test/domain/route.test.ts`
- Delete: `spike/`

**Interfaces:**
- Produces: every type from spec §Core data model in `src/domain/types.ts`, plus:

```ts
export type KeyStrategy = "least-used" | "priority" | "fill-first" | "round-robin" | "random";
export type ErrorCode =
	| "INVALID_REQUEST" | "ROUTE_REQUIRED" | "INVALID_ROUTE" | "PROVIDER_NOT_FOUND"
	| "CONNECTION_NOT_FOUND" | "CONNECTION_REQUIRED" | "KEYS_UNAVAILABLE"
	| "ALL_KEYS_FAILED" | "UPSTREAM_ERROR" | "UPSTREAM_STREAM_ERROR" | "CLIENT_CLOSED";
export class DirectError extends Error {
	constructor(readonly status: number, readonly code: ErrorCode, message: string,
		readonly detail: { providerId?: string; connectionId?: string; model?: string;
			credentialLabels?: string[]; attempts?: number; upstreamStatus?: number; retryAfterMs?: number } = {});
}
export type ParsedRoute = { providerId: string; connectionId: string | null; model: string };
export function parseRoute(raw: string): ParsedRoute; // throws DirectError
```

- [ ] **Step 1: Write failing tests** in `test/domain/route.test.ts`:
  - `parses provider and slash model`: `parseRoute("nvidia/moonshotai/kimi-k3.1-pro")` deep-equals `{providerId:"nvidia", connectionId:null, model:"moonshotai/kimi-k3.1-pro"}`.
  - `parses explicit connection`: `"antigravity@work/gemini-3.1-pro"` → `connectionId:"work"`.
  - `at-sign after first slash belongs to model`: `"nvidia/org/model@v2"` → `connectionId:null, model:"org/model@v2"`.
  - `bare model is ROUTE_REQUIRED`: `"gpt-5"` throws with `status 400, code "ROUTE_REQUIRED"`.
  - `empty model is INVALID_ROUTE`: `"nvidia/"` → 400 `INVALID_ROUTE`.
  - `bad slug is INVALID_ROUTE`: `"NVIDIA/x"`, `"nv idia/x"`, and `"a@/x"` → 400 `INVALID_ROUTE`.
- [ ] **Step 2:** Run `node --test test/domain/route.test.ts`. Expected: FAIL because the module is not found.
- [ ] **Step 3:** Implement `parseRoute`. Add `package.json` scripts: `test` (`node --test 'test/**/*.test.ts'`), `typecheck` (`tsc --noEmit`), `build:ui`, and `start`. In `tsconfig`, set `"erasableSyntaxOnly": true` and `"allowImportingTsExtensions": true` so files run under native type stripping. Use no enums and no parameter properties; `DirectError` assigns its fields explicitly.
- [ ] **Step 4:** Run `npm test && npm run typecheck`. Expected: PASS.
- [ ] **Step 5:** Commit `feat: domain types and exact route parser`.

---

### Task 2: Storage, secret encryption, repositories

**Files:**
- Create: `src/storage/db.ts`, `src/storage/schema.ts`, `src/storage/secrets.ts`, `src/storage/repo.ts`
- Test: `test/storage/repo.test.ts`, `test/storage/secrets.test.ts`

**Interfaces:**
- Consumes: Task 1 types.
- Produces:

```ts
export function openDb(path: string): DatabaseSync; // WAL, foreign_keys ON, runs schema migrations idempotently
export type SecretBox = { seal(plain: string): string; open(sealed: string): string };
export function loadSecretBox(dataDir: string): SecretBox; // AES-256-GCM, key file `${dataDir}/secret.key` mode 0600, created if absent
export type KeyState = {
	credentialId: string; status: "active" | "warning" | "invalid"; consecutiveFailures: number;
	cooldownUntil: number | null; lastUsedAt: number | null; consecutiveUses: number; backoffLevel: number;
	requests: number; failures: number; inputTokens: number; outputTokens: number;
};
export interface Repo {
	listProviders(): ProviderDefinition[]; upsertProvider(p: ProviderDefinition): void; deleteProvider(id: string): void;
	listConnections(providerId?: string): Connection[]; upsertConnection(c: Connection): void; deleteConnection(id: string): void;
	listCredentials(connectionId: string): Credential[]; upsertCredential(c: Credential, secret?: string): void;
	readSecret(credentialId: string): string; // decrypts; caller never logs it
	listModels(providerId: string): ProviderModel[]; upsertModel(m: ProviderModel): void;
	getKeyState(credentialId: string): KeyState; putKeyState(s: KeyState): void;
	getSetting<T>(key: string): T | null; putSetting<T>(key: string, v: T): void;
	addUsage(d: UsageDelta, requestFailed: boolean): void;
	usageTotals(range: { fromDay: string; toDay: string } | "all"): UsageTotals;
	usageBreakdown(by: "provider" | "model" | "connection" | "clientProtocol", range: { fromDay: string; toDay: string } | "all"): UsageRow[];
}
export function createRepo(db: DatabaseSync, box: SecretBox): Repo;
```

`UsageTotals` = `{requests, inputTokens, outputTokens, cachedInputTokens, reasoningTokens, unknownTokenRequests}`. `UsageRow` adds `key` and `label`, sorted by `inputTokens+outputTokens` descending. Connection IDs are unique per provider. The stored connection primary key is `${providerId}/${connectionId}` so route `@work` stays short.

- [ ] **Step 1: Write failing tests.**
  - `secrets round trip and tamper fails`: `open(seal("k"))==="k"`, and flipping one byte of the ciphertext throws.
  - `credential secret is never stored in plaintext`: after `upsertCredential(c,"sk-test-123")`, `SELECT * FROM credentials` rows contain no `"sk-test-123"` substring.
  - `addUsage upserts one row per day/provider/connection/model/protocol`: two deltas with the same key and known tokens 10/5 and 3/null produce one row with `requests 2, inputTokens 13, outputTokens 5, unknownTokenRequests 1`.
  - `null tokens never become zero in totals`: a single all-null delta gives `inputTokens 0, unknownTokenRequests 1`.
  - `breakdown sorts by total tokens`.
  - `openDb is idempotent`: opening the same file twice migrates once (`schema_version` = 1).
- [ ] **Step 2:** Run `node --test test/storage`. Expected: FAIL.
- [ ] **Step 3:** Implement. An unknown-token request (any of input/output `null`) increments `unknownTokenRequests` and adds only the known values. Also create the tables `import_id_map(old_kind, old_id, new_id)` and `meta(key, value)` for Task 13.
- [ ] **Step 4:** Run the tests and typecheck. Expected: PASS.
- [ ] **Step 5:** Commit `feat: sqlite storage, encrypted credentials, daily usage`.

---

### Task 3: Key selection and key-state transitions (pure)

These functions port OmniRoute `src/sse/services/auth.ts:1999-2166` (strategy semantics) and `open-sse/services/apiKeyRotator.ts` (health and cooldown) to key level. OmniRoute treats `priority` and `fill-first` identically, both taking the first eligible key by ascending priority, and Direct keeps that.

**Files:**
- Create: `src/keys/select.ts`, `src/keys/outcome.ts`
- Test: `test/keys/select.test.ts`, `test/keys/outcome.test.ts`

**Interfaces:**
- Consumes: `KeyState` (Task 2), `Credential`, `KeyPolicy` (Task 1).
- Produces:

```ts
export type KeyCandidate = { credential: Credential; state: KeyState };
export type KeySelection =
	| { kind: "selected"; credentialId: string; next: KeyState }
	| { kind: "unavailable"; retryAfterMs: number | null; reasons: Record<string, "disabled" | "invalid" | "cooling" | "attempted"> };
export function selectKey(cands: readonly KeyCandidate[], policy: KeyPolicy,
	ctx: { now: number; attempted: ReadonlySet<string>; random: () => number }): KeySelection;

export type KeyOutcome =
	| { kind: "success"; inputTokens: number | null; outputTokens: number | null }
	| { kind: "rate-limited"; retryAfterMs: number | null }
	| { kind: "auth-failed" } | { kind: "payment-required" }
	| { kind: "server-error" } | { kind: "network-error" } | { kind: "client-error" };
export function classifyStatus(status: number, retryAfterHeader: string | null, now: number): KeyOutcome;
export function parseRetryAfterMs(v: string | null, now: number): number | null; // clamped 0..21_600_000
export function applyOutcome(s: KeyState, o: KeyOutcome, policy: KeyPolicy, now: number): KeyState; // returns new object
export function isRetryable(o: KeyOutcome): boolean; // true for all but success and client-error
```

The selection algorithm (not fully determined by the tests, so it is stated here):
- *Eligible* means the credential is enabled, `status !== "invalid"`, `cooldownUntil` is null or ≤ now, and the ID is not in `attempted`. Base order is priority ascending, then credential ID.
- `fill-first` / `priority`: the first eligible key.
- `least-used`: sort by `backoffLevel` ascending, then never-used keys first (in base order), then `lastUsedAt` ascending.
- `round-robin`, when `attempted` is empty: let `current` be the eligible key with the greatest `lastUsedAt`. If it exists, has `lastUsedAt`, and has `consecutiveUses < stickyLimit`, choose it and use `consecutiveUses+1`. Otherwise choose the `least-used` pick and set `consecutiveUses=1`.
- `round-robin`, when `attempted` is non-empty: use the `least-used` pick.
- `random`: `eligible[Math.floor(random()*n)]`.
- `next` sets `lastUsedAt=now` and `requests+1`.
- `unavailable.retryAfterMs` is the smallest `cooldownUntil-now` among cooling keys, or `null` if none are cooling.

`applyOutcome` rules:
- `success`: `consecutiveFailures→0` (lifetime `failures` is kept for the Providers screen), `status "active"`, `cooldownUntil null`, `backoffLevel 0`, and tokens added when known.
- `rate-limited`: `cooldownUntil = now + (retryAfterMs ?? policy.cooldownMs)`, `backoffLevel+1`, status unchanged.
- `auth-failed`: `consecutiveFailures+1`, `failures+1`, and status becomes `invalid` at ≥2, else `warning`.
- `payment-required`: `invalid`, `failures+1`.
- `server-error` / `network-error`: `failures+1` only.

`classifyStatus` mapping: 401/403 → auth-failed; 402 → payment-required; 429 → rate-limited; 408/500/502/503/504 → server-error; any other 4xx → client-error.

- [ ] **Step 1: Write failing tests** (fixtures: three keys A/B/C with priority 1/2/3, all fresh, `now=1_000_000`):
  - `fill-first picks lowest priority`: A. With A cooling → B.
  - `priority behaves like fill-first`: the same results.
  - `least-used prefers never-used then oldest`: with A used at 10 and B used at 5 (C never used), the pick is C. When all have been used, the pick is B. Raising B's `backoffLevel` to 1 makes the pick A.
  - `round-robin sticks for stickyLimit then rotates`: with `stickyLimit 3`, six sequential selections (each `next` written back) give `A,A,A,B,B,B`.
  - `round-robin inside a retry uses least-used`: with `attempted={A}`, the pick is never A and is the least-used of B/C.
  - `random uses injected source`: `random=()=>0.99` with three eligible keys → C.
  - `attempted keys are never reselected`: with `attempted={A,B,C}`, the result is `unavailable` with reasons all `"attempted"`.
  - `unavailable reports earliest cooldown`: with A cooling until now+5000, B until now+2000, and C invalid → `retryAfterMs 2000`.
  - `disabled and invalid are skipped`.
  - (outcome) `two auth failures invalidate`: after the first, `status "warning"`; after the second, `"invalid"`.
  - `402 invalidates immediately`.
  - `429 uses Retry-After over cooldownMs`: header `"30"` gives `cooldownUntil now+30000`, and a null header gives `now+policy.cooldownMs`.
  - `retry-after clamps`: `"99999999"` → 21_600_000, a past HTTP date → 0, and `"abc"` → null.
  - `success clears cooldown and failures`.
  - `applyOutcome does not mutate input`: the input object is deep-equal before and after (`Object.freeze` input).
  - `classifyStatus table` covers 400, 401, 402, 403, 404, 408, 429, 500, 502, 503, and 504.
- [ ] **Step 2:** Run the tests. Expected: FAIL.
- [ ] **Step 3:** Implement as specified.
- [ ] **Step 4:** Run the tests and typecheck. Expected: PASS.
- [ ] **Step 5:** Commit `feat: in-connection key selection, cooldowns, key health`.

---

### Task 4: Outbound proxy resolution and dispatchers

**Files:**
- Create: `src/net/proxy.ts`
- Test: `test/net/proxy.test.ts`

**Interfaces:**
- Consumes: `Connection.proxy`, `ProxyConfig`, and `Repo.getSetting("proxy.global")`.
- Produces:

```ts
export type ProxyResolution = { kind: "direct" } | { kind: "proxy"; url: string; authorization: string | null };
export function resolveProxy(conn: Connection, global: ProxyConfig | null, readSecret: (ref: string) => string): ProxyResolution;
export function validateProxyUrl(url: string): void; // throws DirectError 400 unless protocol is http: or https:
export function dispatcherFor(r: ProxyResolution): Dispatcher | undefined; // undici ProxyAgent cached per url+auth; undefined for direct
export function describeProxy(r: ProxyResolution): string; // "direct" or the URL with userinfo stripped
```

Precedence: `conn.proxy === "direct"` returns direct. A URL string uses that URL. `"inherit"` uses the global proxy if set, else direct.

- [ ] **Step 1: Write failing tests.**
  - `inherit uses global`
  - `direct bypasses global`
  - `per-connection url overrides global`
  - `inherit with no global is direct`
  - `socks rejected`: `validateProxyUrl("socks5://h:1")` throws 400.
  - `describeProxy hides credentials`: `http://u:p@h:8080` → `http://h:8080/`.
  - `dispatches through a real local proxy`: start an in-test `node:http` CONNECT/forward proxy and an upstream. `fetch` with `dispatcherFor(...)` reaches the upstream, and the proxy records exactly one request.
- [ ] **Step 2:** Run. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run. Expected: PASS.
- [ ] **Step 5:** Commit `feat: global and per-connection HTTP(S) proxy`.

---

### Task 5: SSE codec and Chat ⇄ Anthropic ⇄ Responses translation

Port leaf translators from OmniRoute `open-sse/translator/` and CLIProxyAPI `internal/translator/` without importing either hub. The pivot is OpenAI Chat.

**Files:**
- Create: `src/protocols/sse.ts`, `src/protocols/chat.ts`, `src/protocols/anthropic.ts`, `src/protocols/responses.ts`, `src/protocols/index.ts`
- Test: `test/protocols/*.test.ts`, with fixtures in `test/fixtures/protocols/` (recorded or hand-written SSE transcripts, no secrets)

**Interfaces:**
- Produces:

```ts
export type SseEvent = { event: string | null; data: string };
export function parseSse(stream: ReadableStream<Uint8Array>, signal: AbortSignal): AsyncIterable<SseEvent>;
export function encodeSse(e: SseEvent): Uint8Array;

export type ChatRequest = Record<string, unknown>;   // OpenAI chat body
export type ChatChunk = Record<string, unknown>;     // OpenAI chat.completion.chunk
export type Usage = { inputTokens: number | null; outputTokens: number | null; cachedInputTokens: number | null; reasoningTokens: number | null };

export interface ProtocolCodec {
	requestToChat(body: unknown): ChatRequest;
	requestFromChat(chat: ChatRequest, model: string): unknown;
	responseToChat(json: unknown): { chat: Record<string, unknown>; usage: Usage };
	responseFromChat(chat: Record<string, unknown>, model: string): unknown;
	streamToChat(): StreamTransform<SseEvent, ChatChunk>;  // upstream events -> chat chunks
	streamFromChat(model: string): StreamTransform<ChatChunk, SseEvent>; // chat chunks -> client events
	errorBody(e: DirectError): unknown;
	extractUsage(event: SseEvent): Usage | null;
}
export type StreamTransform<I, O> = { push(i: I): O[]; end(): O[] };
export const codecs: Record<"openai-chat" | "anthropic" | "openai-responses", ProtocolCodec>;
export function translateRequest(from: ClientProtocol, to: UpstreamProtocol, body: unknown, model: string): unknown; // identity when from === to except model rewrite
```

Behavior that the translators must preserve (spec §Request pipeline):
- Incremental tool-call arguments.
- Reasoning deltas (`reasoning_content` ⇄ Anthropic `thinking` blocks ⇄ Responses `reasoning` items).
- Usage events.
- Terminal error events.
- Any event after `[DONE]` or after Anthropic `message_stop` is dropped.
- Tool-result normalization (Anthropic `tool_result` ⇄ chat `role:"tool"`).

- [ ] **Step 1: Write failing tests.**
  - `parseSse handles split chunks and CRLF`: a fixture fed in 7-byte slices yields the same events as whole-buffer parsing.
  - For each pair (chat⇄anthropic and chat⇄responses), test that a request round trip preserves messages, system, tools, tool_choice, max tokens, temperature, and stream flag (fixture-based deep equality on the fields that map).
  - `anthropic stream to chat keeps tool call deltas in order`: the fixture `anthropic-tool-stream.sse` → chat chunks whose concatenated `function.arguments` equals the fixture's input JSON string.
  - `responses stream to chat keeps reasoning deltas`
  - `chat stream to anthropic emits message_start, content_block_* and message_stop`
  - `events after DONE are dropped`
  - `usage extracted from final event`: anthropic `message_delta.usage.output_tokens`, chat `usage.completion_tokens`, and responses `response.completed.response.usage`.
  - `missing usage stays null`
  - `identity passthrough`: `translateRequest("anthropic","anthropic",body,"m")` deep-equals the body except `model:"m"`.
  - `errorBody shapes`: chat → `{error:{message,type,code}}`, anthropic → `{type:"error",error:{type,message}}`, responses → `{error:{message,code}}`. None include stack traces.
- [ ] **Step 2:** Run. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run. Expected: PASS.
- [ ] **Step 5:** Commit `feat: SSE codec and chat/anthropic/responses translation`.

---

### Task 6: Gemini and Antigravity upstream codecs

**Files:**
- Create: `src/protocols/gemini.ts`, `src/protocols/antigravity.ts`
- Modify: `src/protocols/index.ts` (register the upstream-only codecs)
- Test: `test/protocols/gemini.test.ts`, `test/protocols/antigravity.test.ts`

**Interfaces:**
- Consumes: `ProtocolCodec` and `StreamTransform` (Task 5).
- Produces: `upstreamCodecs: Record<"gemini" | "antigravity", Omit<ProtocolCodec, "errorBody">>`. `antigravity` wraps the Gemini body in the envelope (`project`, `model`, `request`, `userAgent`, `requestId`) that `reference-cliproxyapi` and the OmniRoute `open-sse/executors/antigravity.ts` executor use. **Do not** port that executor's model fallback chains.

- [ ] **Step 1: Write failing tests.**
  - `chat to gemini maps system, tools, and tool results`
  - `gemini stream to chat keeps functionCall and thought parts`
  - `gemini usageMetadata maps to Usage`: prompt → input, candidates → output, cachedContent → cached, thoughts → reasoning.
  - `antigravity envelope wraps and unwraps`: the request carries `model` exactly as given, with no substitution.
  - `antigravity never rewrites model`: a model ID absent from any list still goes out unchanged.
- [ ] **Step 2:** Run. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run. Expected: PASS.
- [ ] **Step 5:** Commit `feat: gemini and antigravity upstream codecs`.

---

### Task 7: Execution pipeline (key attempts, commit rule, abort, errors)

**Files:**
- Create: `src/pipeline/resolve.ts`, `src/pipeline/execute.ts`, `src/pipeline/sink.ts`
- Test: `test/pipeline/resolve.test.ts`, `test/pipeline/execute.test.ts` (local mock upstream on an ephemeral port)

**Interfaces:**
- Consumes: Tasks 1–6.
- Produces:

```ts
export type ResolvedRoute = Route & { connection: Connection; provider: ProviderDefinition; upstreamBaseUrl: string };
export function resolveRoute(parsed: ParsedRoute, clientProtocol: ClientProtocol, repo: Repo): ResolvedRoute;
// PROVIDER_NOT_FOUND 404; CONNECTION_NOT_FOUND 404; CONNECTION_REQUIRED 409 when >1 enabled connection and none named.
// Model record lookup: connection-specific > provider-wide (connectionId null) > provider default protocol/baseUrl.

export interface ClientSink {
	readonly committed: boolean;
	start(status: number, headers: Record<string, string>): void; // sets committed on first write, not on start
	write(chunk: Uint8Array): void;
	end(): void;
}
export type AttemptRecord = { credentialLabel: string; outcome: KeyOutcome["kind"]; httpStatus: number | null; cooldownUntil: number | null; waitedMs: number };
export type PipelineDeps = {
	repo: Repo; adapters: AdapterRegistry; now: () => number; random: () => number;
	sleep: (ms: number, signal: AbortSignal) => Promise<void>; // rejects on abort
	logs: LogStore; usage: (d: UsageDelta, failed: boolean) => void;
};
export async function executeRequest(req: {
	requestId: string; client: string; route: ResolvedRoute; body: unknown; stream: boolean; signal: AbortSignal; sink: ClientSink;
}, deps: PipelineDeps): Promise<void>; // never throws to caller; writes error body via sink when not committed
```

The loop, which the tests pin down:

```text
attempted = {}
loop:
  sel = selectKey(cands(fresh from repo), policy, {now, attempted, random})   // synchronous, write sel.next before any await
  if unavailable: if attempts == 0 -> KEYS_UNAVAILABLE 503 (+Retry-After header when retryAfterMs) else ALL_KEYS_FAILED
  attempted.add(id); call adapter; classify
  if success or not retryable or sink.committed: finish
  persist applyOutcome; if attempts > 0 and retryDelayMs > 0: await sleep(retryDelayMs, signal)
```

`ALL_KEYS_FAILED` returns HTTP 429 when the last outcome was rate-limited, otherwise 502. Its detail lists every attempted key label and `upstreamStatus`. In streaming, the pipeline reads upstream events until the first translated client event exists. Only then does it call `sink.start`/`write`. Upstream errors before that point are retryable. After that point, an error becomes a terminal stream error event in the client protocol, logged `error`, with no retry.

- [ ] **Step 1: Write failing tests** (mock upstream scripted per key: `status`, `headers`, `body`, or `sse[]`):
  - `exact route only`: with two providers configured, a request to `a/x` never contacts provider `b` (the mock for `b` asserts zero hits), even when all of `a`'s keys return 500.
  - `rotates to next key on 429 and cools the first`: key A → 429 `Retry-After: 30`, key B → 200. The client gets 200. A's `cooldownUntil = now+30000`. The log `attempts` has 2 entries labelled A and B.
  - `all keys cooling returns KEYS_UNAVAILABLE`: 503, code `KEYS_UNAVAILABLE`, `Retry-After` header in seconds rounded up, zero upstream hits.
  - `all keys fail returns ALL_KEYS_FAILED with labels`: A 500, B 502 → 502 with `credentialLabels ["A","B"]` and `attempts 2`.
  - `400 is not retried`: A 400 → client 400, and B gets zero hits.
  - `retry delay waits between attempts`: with `retryDelayMs 2000` and a fake `sleep`, it is called once with 2000.
  - `abort during retry delay stops attempts`: aborting inside `sleep` leaves B with zero hits and the log status `cancelled`.
  - `error before first byte retries next key`: A streams 200, then an immediate error event. B succeeds, and the client receives only B's stream.
  - `no retry after first byte`: A streams one content delta and then disconnects. The client gets the delta, then a terminal error event. B gets zero hits.
  - `concurrent selections see each other`: with `round-robin`, `stickyLimit 1`, and two requests started without awaiting in between, the first upstream hit for each request uses a different key.
  - `client abort closes upstream`: abort mid-stream, then the mock observes socket close within 1 s.
  - `CONNECTION_REQUIRED before any upstream call`: with two enabled connections and no `@`, the result is 409 with zero hits.
  - `unknown model passes through with provider default protocol`
  - `model record overrides protocol and base URL`: model `gemini-4-argon` with `upstreamProtocol "gemini"` and `upstreamBaseUrl` pointing at mock 2 → mock 2 receives a Gemini-shaped body.
  - `error messages are sanitized`: an upstream body containing `"Bearer sk-live-xyz"` never appears verbatim in the client response or the log.
- [ ] **Step 2:** Run. Expected: FAIL.
- [ ] **Step 3:** Implement. `AdapterRegistry` is the Task 9 interface. For this task, use a generic test adapter that maps `UpstreamProtocol` to `${baseUrl}/chat/completions`, `/messages`, `/responses`, or the Gemini path, with bearer auth. Task 9 replaces it with the real adapters.
- [ ] **Step 4:** Run. Expected: PASS.
- [ ] **Step 5:** Commit `feat: exact-route pipeline with in-connection key attempts`.

---

### Task 8: Usage accounting, TPS, live log ring

**Files:**
- Create: `src/usage/tps.ts`, `src/usage/day.ts`, `src/logs/store.ts`
- Modify: `src/pipeline/execute.ts` (record `firstTokenAt`, publish log upserts, call `usage`)
- Test: `test/usage/*.test.ts`, `test/logs/store.test.ts`

**Interfaces:**
- Produces:

```ts
export function localDay(epochMs: number, tz: string): string; // YYYY-MM-DD
export function computeTps(outputTokens: number | null, startedAt: number, firstTokenAt: number | null, finishedAt: number): number | null;
export type LogEntry = RequestLog & { attemptDetails: AttemptRecord[] };
export interface LogStore {
	begin(e: Omit<LogEntry, "sequence">): number; update(sequence: number, patch: Partial<LogEntry>): void;
	snapshot(): LogEntry[]; subscribe(fn: (e: LogEntry) => void): () => void;
}
export function createLogStore(capacity: number): LogStore; // capacity 200 in production
```

- [ ] **Step 1: Write failing tests.**
  - `localDay uses Asia/Baghdad`: `Date.UTC(2026,10,23,21,30)` → `"2026-11-24"`.
  - `tps excludes ttft`: 100 tokens, start 0, first token 1000, finish 3000 → 50.
  - `tps null without first token`
  - `tps null with unknown or zero output`
  - `ring keeps last 200 in sequence order`: after 250 `begin` calls, `snapshot().length===200` and the first sequence is 51.
  - `sequence is monotonic across updates`
  - `subscribers get begin and update`
  - `pipeline writes one usage delta per request, including failures`: a failed request yields `requests+1` and `unknownTokenRequests+1`.
  - `log entries never contain body text`: scan `JSON.stringify(snapshot())` after a request whose prompt is `"SECRET-PROMPT-MARKER"`. The marker is absent.
- [ ] **Step 2:** Run. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run. Expected: PASS.
- [ ] **Step 5:** Commit `feat: daily usage, TPS, bounded live log ring`.

---

### Task 9: Provider adapters (NVIDIA, compatible, OpenCode Go/Zen)

**Files:**
- Create: `src/providers/registry.ts`, `src/providers/adapter.ts`, `src/providers/compatible.ts`, `src/providers/nvidia.ts`, `src/providers/opencode.ts`
- Test: `test/providers/*.test.ts`

**Interfaces:**
- Consumes: the spec `ProviderAdapter` shape and `RequestAttempt`.
- Produces:

```ts
export type AdapterRegistry = { forProvider(p: ProviderDefinition): ProviderAdapter };
export const BUILTIN_PROVIDERS: readonly ProviderDefinition[]; // nvidia, claude-code, antigravity, opencode-go, opencode-zen
export function createAdapterRegistry(deps: { secret: (credentialId: string) => string; dispatcher: (c: Connection) => Dispatcher | undefined }): AdapterRegistry;
```

Task 10 extends `createAdapterRegistry` deps with `oauth: OAuthService` and registers the `claude-code` and `antigravity` adapters. Until then those providers resolve to a `DirectError 501 "OAuth adapter not built yet"`.

Source references:
- Base URLs, headers, and model lists come from OmniRoute `open-sse/config/providers/registry/{nvidia,opencode/go,opencode/zen}/index.ts`.
- OpenCode fingerprint headers come from `open-sse/utils/opencodeHeaders.ts`. Generate a session ID per Direct process and a request ID per attempt. Never log either value.
- The OpenCode per-model protocol and host table, including `gemini-4-argon` → `gemini` at its separate host, is seeded into `ProviderModel` rows rather than hard-coded in the adapter.
- `amd` and user-added providers use `compatible.ts` with kind `openai-compatible`, `openai-responses-compatible`, or `anthropic-compatible`. These map to the paths `/chat/completions`, `/responses`, and `/messages`, with `x-api-key` plus `anthropic-version` for Anthropic.

- [ ] **Step 1: Write failing tests.**
  - `nvidia keeps slash model id verbatim`
  - `compatible kinds hit the right path and auth header`
  - `opencode adds fingerprint headers without logging them`: the request headers contain them, and the log ring has no header values.
  - `opencode model table seeds protocol overrides`: after `seedBuiltinModels(repo)`, a lookup for `opencode-go`/`gemini-4-argon` has `upstreamProtocol "gemini"` and a non-null `upstreamBaseUrl`.
  - `listModels returns route-ready ids` for compatible providers via mock `/models`.
- [ ] **Step 2:** Run. Expected: FAIL.
- [ ] **Step 3:** Implement. Replace the Task 7 test adapter in production wiring.
- [ ] **Step 4:** Run all tests. Expected: PASS.
- [ ] **Step 5:** Commit `feat: nvidia, compatible, and opencode adapters`.

---

### Task 10: OAuth (Claude Code, Antigravity) and reasoning cache

**Files:**
- Create: `src/oauth/service.ts`, `src/oauth/claude.ts`, `src/oauth/antigravity.ts`, `src/oauth/public-clients.ts`, `src/providers/claude-code.ts`, `src/providers/antigravity.ts`, `src/reasoning/cache.ts`
- Modify: `src/providers/registry.ts` (add the `oauth` dep and register both OAuth adapters)
- Test: `test/oauth/*.test.ts`, `test/reasoning/cache.test.ts`

**Interfaces:**
- Produces:

```ts
export interface OAuthService {
	accessToken(connection: Connection, credential: Credential): Promise<string>; // refreshes when expiring within 5 min; single-flight per credential
	beginLogin(providerId: "claude-code" | "antigravity", connectionId: string): { authorizeUrl: string; state: string };
	completeLogin(state: string, codeOrCallbackUrl: string): Promise<void>; // stores sealed tokens
}
export interface ReasoningCache { put(sessionKey: string, fields: unknown): void; get(sessionKey: string): unknown | null }
export function createReasoningCache(opts: { maxEntries: 500; ttlMs: 3_600_000; now: () => number }): ReasoningCache;
```

Source references:
- Copy the public OAuth client IDs, scopes, and endpoints from `reference-cliproxyapi/internal/auth/claude/anthropic_auth.go` and `.../antigravity/auth.go`. The Claude token endpoint is `https://platform.claude.com/v1/oauth/token`.
- Copy the required Claude Code client identity headers and system preamble from OmniRoute `open-sse/config/providers/registry/claude/index.ts`.
- Each OAuth connection holds exactly one credential.
- Login is manual paste: the UI shows the authorize URL, and the user pastes the callback URL or code back. No callback server is used.

- [ ] **Step 1: Write failing tests** (mock token endpoint):
  - `refresh single-flight`: 5 concurrent `accessToken` calls on an expiring token trigger 1 refresh request, and all 5 resolve to the new token.
  - `refresh failure is explicit`: a 400 from the token endpoint makes the request fail with `UPSTREAM_ERROR` naming the connection, and the token is never in the message.
  - `claude request carries required identity headers`
  - `reasoning cache expires and is bounded`: after TTL, `get` returns null, and the 501st insert evicts the oldest.
  - `reasoning cache never stores message text`: put the full assistant message, and only the `thinking`/signature fields remain.
- [ ] **Step 2:** Run. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run. Expected: PASS.
- [ ] **Step 5:** Commit `feat: claude code and antigravity oauth with reasoning cache`.

---

### Task 11: HTTP server, guards, management API, EventSource

**Files:**
- Create: `src/http/server.ts`, `src/http/guards.ts`, `src/http/v1.ts`, `src/http/api.ts`, `src/main.ts`
- Test: `test/http/*.test.ts` (Fastify `inject` + one real-socket SSE test)

**Interfaces:**
- Produces: `buildServer(deps): FastifyInstance` and `main()`, which reads env `PORT` (default 20128), `HOST`, `DATA_DIR`, `TZ`, and `DIRECT_ALLOWED_HOSTS`.
- Management API (JSON, all under `/api`):
  - `GET /overview`
  - `GET|POST|PUT|DELETE /providers[/:id]`
  - `.../connections[/:cid]`
  - `.../credentials[/:kid]` (POST/PUT accept `secret`; GET never returns it)
  - `POST .../credentials/:kid/reset`
  - `POST .../connections/:cid/test`
  - `POST .../models/refresh`
  - `GET /usage?range=today|month|all&by=provider|model|connection|clientProtocol`
  - `GET /logs/stream` (EventSource)
  - `GET|PUT /proxy`
  - `POST /proxy/bulk` with `{providerId, proxy}`
  - `POST /oauth/:provider/begin`
  - `POST /oauth/complete`

- [ ] **Step 1: Write failing tests.**
  - `rejects unknown host`: `Host: evil.example` → 421 on every path.
  - `allows tailnet host from env`
  - `rejects cross-site mutation`: `POST /api/providers` with `Sec-Fetch-Site: cross-site` → 403. With `Origin: https://evil.example` → 403. With no such headers (CLI) → accepted.
  - `v1 also rejects cross-site`
  - `authorization header ignored and never logged`
  - `models list returns route strings`: one connection → `nvidia/m`. Two connections → only `antigravity@a/m` and `antigravity@b/m`. Disabled ones are absent.
  - `credential GET never includes secret`
  - `connection test reports every key attempted`
  - `logs stream sends snapshot then updates`: over a real socket, the first event is `snapshot` with N rows, then an `upsert` after a request.
  - `forwarded-for trusted only from loopback`: the `client` field shows the tailnet IP from `X-Forwarded-For` when the remote address is `127.0.0.1`, and `local` when the header is absent.
  - `bulk proxy edit sets every connection of a provider`
  - `rejects non-JSON content type on v1`: 415.
  - `proxy credentials are sealed at rest`: `PUT /api/proxy` with `http://user:pass@h:8080`, and a per-connection override with userinfo. Raw table scans show neither `pass` nor `user:pass`. The stored URL has no userinfo, and the credential is sealed under `credentialRef` (global) or a sealed per-connection ref. `resolveProxy` gains an optional per-connection ref lookup so the proxied request still authenticates.
- [ ] **Step 2:** Run. Expected: FAIL.
- [ ] **Step 3:** Implement. Serve `dist/ui/` statically with `Cache-Control: no-cache` for `index.html` and immutable caching for hashed assets.
- [ ] **Step 4:** Run. Expected: PASS. Then run `PORT=20129 DATA_DIR=$(mktemp -d) npm start` and `curl -s 127.0.0.1:20129/v1/models`, which returns `{"object":"list","data":[]}`.
- [ ] **Step 5:** Commit `feat: http server, host and origin guards, management api`.

---

### Task 12: UI (Overview, Providers, Usage, Logs, Proxy)

**Files:**
- Create: `ui/index.html`, `ui/main.tsx`, `ui/api.ts`, `ui/styles.css`, `ui/screens/{Overview,Providers,Usage,Logs,Proxy}.tsx`, `ui/format.ts`, `scripts/build-ui.ts`
- Test: `test/ui/format.test.ts`, plus a browser check

**Interfaces:**
- Consumes: the Task 11 management API.
- Produces: `dist/ui/` from `npm run build:ui` (esbuild, minified, Preact `h`/`Fragment` JSX).

Visual direction comes from spec §Visual direction:
- Near-black surface, off-white text, muted gray metadata, white as the only accent.
- Errors use text and icons, not a new hue.
- Monospace numbers and a local geometric sans stack.
- No external fonts, images, animation libraries, gradients, or glass effects.
- Spacing and dividers instead of cards.
- Tables collapse into labeled rows below 640px.
- Hash routing with no router dependency.

- [ ] **Step 1: Write failing tests** for `ui/format.ts`:
  - `formatTokens(12_400_000)==="12.4M"`, `formatTokens(18_400_000_000)==="18.4B"`, `formatTokens(498_000)==="498K"`, and `formatTokens(null)==="n/a"`.
  - `formatLatency(38_200)==="38.2 s"`
  - `formatTps(null)==="n/a"`
- [ ] **Step 2:** Run. Expected: FAIL.
- [ ] **Step 3:** Implement the five screens with exactly the content in spec §Interface:
  - **Providers:** connection, credential, and key-policy controls (strategy select, sticky limit shown only for round-robin, "Retry delay" select bound to `cooldownMs`, and "Pause between key attempts" bound to `retryDelayMs`), per-key label, priority, enabled, status, cooldown remaining, requests, tokens, and **Reset key**. It also has **Test connection** showing each attempted key, the OAuth paste flow, and **Add compatible provider**.
  - **Logs:** an EventSource client with **Pause** that buffers events and does not drop them, a 200-row bound, and a detail drawer with attempts.
  - No `setInterval` polling anywhere.
- [ ] **Step 4:** Run `npm test && npm run build:ui`. Start the dev server on 20129 with a temporary `DATA_DIR`, then use T3 `preview_*` tools at 1280×800 and 390×844 to:
  - Add a compatible provider pointing at a local mock with two keys.
  - Send 3 requests and watch Logs update live.
  - Confirm that Usage numbers match `sqlite3` totals.
  - Pause Logs, send 2 requests, unpause, and see both.
  - Confirm with `preview_evaluate` (performance entries over 30 s idle) that no periodic `fetch` occurs.

  Save `preview_snapshot` artifacts with `save: true` for each screen at both widths. Record the decoded size of the `dist/ui` JS+CSS, which must be ≤ 250 KB.
- [ ] **Step 5:** Commit `feat: five-screen ui`.

---

### Task 13: Historical import and reconciliation

**Files:**
- Create: `scripts/import/omniroute.ts`, `scripts/import/map.ts`
- Test: `test/import/omniroute.test.ts` (a synthetic fixture DB built in-test with OmniRoute's `usage_history` and `provider_connections` columns)

**Interfaces:**
- Consumes: `Repo`, `SecretBox`, and OmniRoute's decryption scheme for `provider_connections` (read it in `upstream-omniroute/src/lib/db/` and copy only the decrypt routine).
- Produces: the CLI `node scripts/import/omniroute.ts --source <backup.sqlite> --target <direct.sqlite> --source-secret-file <path> [--dry-run]`. It prints a reconciliation table (source vs. imported totals for requests, input, output, cached, and reasoning; routable vs. legacy subsets) and exits non-zero on any mismatch.

Mapping:
- **Usage.** Read `usage_history` (`provider, model, connection_id, tokens_input, tokens_output, tokens_cache_read, tokens_reasoning, success, endpoint, timestamp`). Aggregate by `localDay(timestamp)`, mapped provider, mapped connection, model, and client protocol from `endpoint` (`/v1/messages` → anthropic, `/v1/responses` → openai-responses, else openai-chat).
- **Unsupported providers** map to `legacy/<old>`, and missing connections to `legacy-connection/<old>`, both recorded in `import_id_map`.
- **Credentials.** For supported providers (`nvidia`, `claude`→`claude-code`, `antigravity`, `amd` custom node, `opencode-go`, `opencode-zen`), import credentials. The primary key plus `providerSpecificData.extraApiKeys[]` become separate `Credential` rows labelled `key-1..n` in the same connection, re-sealed with the Direct key. Never print a decrypted value.
- **Key policy.** Import provider key policy from the source `settings` `providerStrategies[provider].fallbackStrategy`/`stickyRoundRobinLimit`, plus `providerQuotaOverrides[provider].rateLimitCooldownSeconds` → `cooldownMs`, when present.
- **Idempotence.** The import writes into an empty target only. Re-running on a non-empty target fails, and the operator deletes and re-imports.

- [ ] **Step 1: Write failing tests.**
  - `totals reconcile exactly`
  - `unsupported provider maps to legacy id and stays non-routable`: the import does not appear in `/v1/models`.
  - `extra api keys become credentials in one connection`
  - `secrets never printed`: capture stdout/stderr and confirm that none of the fixture key strings appear.
  - `refuses non-empty target`
  - `day boundary uses TZ`
- [ ] **Step 2:** Run. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run. Expected: PASS.
- [ ] **Step 5:** Commit `feat: idempotent omniroute history and credential import`.

---

### Task 14: Container, rehearsal on a copied volume, live provider checks

**Files:**
- Create: `Dockerfile` (multi-stage, `node:24-alpine`, prod deps only, non-root, `HEALTHCHECK` on `/api/overview`), `.dockerignore`, `deploy/compose.dev.yml` (port `127.0.0.1:20129:20128`, volume `omniroute-direct-dev`), `deploy/rehearse.sh`
- Test: `docs/verification/rehearsal.md` (evidence log)

- [ ] **Step 1:** Write `deploy/rehearse.sh`:
  - Create the scratch volume `omniroute-direct-rehearsal`.
  - Run a one-off `alpine` + `sqlite` helper container with `omniroute-data` mounted **`:ro`** and the scratch volume read-write.
  - Back up with `sqlite3 <src> ".backup /scratch/source.sqlite"`.
  - Run the Task 13 import into `/scratch/direct.sqlite` inside a Direct image container.

  The script refuses to run if any mount of `omniroute-data` lacks `:ro` (it greps its own compose/run arguments). Before running, confirm with `docker inspect omniroute` that the production container is untouched (`State.StartedAt` is unchanged before and after).
- [ ] **Step 2:** Run the rehearsal and paste the reconciliation table into `docs/verification/rehearsal.md`.
- [ ] **Step 3:** Start the dev container on 20129 against the rehearsal database. Run live checks and record each with the command, status, and safe key labels from Logs:
  - All six built-in providers, streaming and non-streaming, with tools and reasoning where supported.
  - Claude and Antigravity forced refresh.
  - NVIDIA rotation across 6 requests.
  - A forced cooldown, by setting one NVIDIA key's `cooldownUntil` through the API test hook or a mock key.
  - An invalid model and an exhausted key pool, both returning explicit errors with no other route contacted.
  - An ambiguous Antigravity connection → 409 before any upstream call.
  - Three compatible providers added through the UI.
  - Global and per-connection proxy through a local `node:http` proxy.
- [ ] **Step 4:** Verify the Tailscale URL is **not** touched yet: production stays on 20128.
- [ ] **Step 5:** Commit `chore: container and rehearsal evidence`.

---

### Task 15: Performance measurement and cutover runbook (not executed)

**Files:**
- Create: `scripts/bench/latency.ts`, `scripts/bench/startup.ts`, `scripts/bench/usage-query.ts`, `docs/verification/performance.md`, `docs/cutover.md`

- [ ] **Step 1:** Measure every target in Global Constraints. For each, record run count, values, range, errors, host load (`uptime`), and the artifact measured.
  - **Image:** `docker image inspect` size.
  - **RSS:** `docker stats --no-stream` after 2 min idle.
  - **Startup:** 5 runs, container start → first 200 on `/api/overview`.
  - **Added latency:** 7 alternating runs of mock upstream direct vs. via Direct, p50 of the difference.
  - **Usage query:** 7 runs against the rehearsal database.
  - **UI bytes:** decoded JS+CSS from the Task 12 measurement.

  A target that misses gets a measured explanation in the report. Do not change the target.
- [ ] **Step 2:** Write `docs/cutover.md` from spec §Migration and rollback steps 6–8. It covers the exact commands, a fresh full import into `direct-cutover.sqlite`, an atomic rename, a start on 20128, the unchanged Tailscale Serve rule, and the rollback commands. Mark it **"requires explicit user approval; not run by any task."**
- [ ] **Step 3:** Commit `docs: performance report and cutover runbook`.
- [ ] **Step 4:** Stop. Report to the user with the performance table and ask for cutover approval separately.
