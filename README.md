# Switchyard

Switchyard is a local LLM router for coding tools. Give your client one base
URL and a `provider/model` name. Switchyard picks an eligible account for that
model. The dashboard shows which account handled each request, why it retried,
and how many tokens it used.

[TOX9C](https://github.com/TOX9C) maintains Switchyard.
[Report a bug or contribute a change](CONTRIBUTING.md) · [License](#license)

## Run locally

Use Node.js 24 or newer, npm, and a POSIX shell. Keep the dashboard on
loopback. Anyone who can reach it can change settings and use your accounts.

```sh
git clone https://github.com/TOX9C/switchyard.git
cd switchyard
npm ci
npm run build:ui
```

On the first run, generate a key for the local database. Keep a private backup
of `secret.key`. Switchyard needs the same key to read saved credentials after
a restart.

```sh
(umask 077 && set -C && node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))" > secret.key)
```

Start the server with the saved key on each run.

```sh
SWITCHYARD_SECRET_KEY="$(cat secret.key)" npm start
```

Open the [dashboard](http://127.0.0.1:20128/) or check the server in a
second terminal. No provider credentials are required for this check.

```sh
curl -fsS http://127.0.0.1:20128/health
```

You should see `{"ok":true}`. To route a request, open **Providers**, connect
an account you are authorized to use, and select **Sync models**. Use an ID
from [the model list](http://127.0.0.1:20128/v1/models) in your client and
set its base URL to `http://127.0.0.1:20128/v1`.

## What it does

- **One model name, many accounts.** Connect multiple accounts for the same
  provider. Switchyard keeps the requested provider and model on every retry.
- **Cache-friendly stickiness.** Switchyard prefers the same account for each
  session and model. Each routed request renews the 30-minute window
  (configurable under Settings → Routing). The provider controls cache retention.
  A full slot alone never moves the binding. Permissive policies can use
  another key for that request; strict affinity waits for the original key.
- **Routing defaults.** Antigravity and Claude Code prefer the earliest
  fresh reset within the winning priority tier. Unknown reset times follow
  known ones. An exhausted model or shared limit puts an account last, even
  behind accounts with unknown quota. Ties favor the least recently used
  account. Other providers default to round-robin.
- **Account health.** Broken accounts are switched off automatically, you get
  a notification, and they come back on their own once they work again.
- **OAuth credentials.** Inference, model discovery, and quota sampling share
  pending token refresh and Antigravity project discovery for the same saved
  credential. Discovery rechecks the saved version before each Antigravity
  call. A caller deadline or HTTP disconnect stops that caller's wait, not
  the shared work, which has its own 30-second deadline. A request that times
  out waiting for credentials does not bench the model.
  If Codex rejects an OAuth access token with HTTP 401 before expiry, Switchyard
  tries the saved refresh token and retries the HTTP request once. This covers
  inference, model discovery and quota reads. It never replays a started
  stream or WebSocket turn. Codex logins also renew 96 hours before expiry, as
  in CLIProxyAPI. If that early renewal fails, the current token stays in use
  and Switchyard tries again after 30 minutes. If OpenAI has revoked the login
  itself, no renewal can restore it: the whole account is benched, Logs shows
  OpenAI's reason code, and you need to sign in again under Providers → Codex →
  Add account using the same email.
- **Quota management.** Startup, the 30-minute schedule, and manual refresh
  share one sampler; a manual refresh joins a running batch. History is kept
  for 30 days, including samples from disabled or deleted accounts. Current
  capacity, forecasts, and routing signals use enabled providers/accounts and
  windows sampled within two hours that have not reached their reported reset.
  A pool without current contributors remains visible as history, with unknown live capacity.
  When `SWITCHYARD_MANAGEMENT_KEY` is set, Switchyard also exposes the narrow
  `/v0/management/auth-files` and `/v0/management/api-call` contract that T3
  Code's CLIProxy usage-limit source uses. It reports Codex account windows from
  the same live sampler, so proxy-backed Codex threads can receive a reset time
  and arm T3's automatic recovery worker.
- **Usage.** Requests and tokens by provider, model, and account. Logs and
  Usage show the share of input tokens read from cache. Usage divides total
  cache reads by total input tokens for the selected range or group. Cache
  writes count only toward input. A dash means no usable input total.
  The rolling 24-hour report uses finished calls by start time; it excludes cancellations
  and lists pre-account routing rejections separately from account failures.
  Terminal call metadata and both rollups commit together. Log payload eviction
  does not remove the call rows used by this report. USD figures are estimates
  at current configured rates, not billed spend; unknown token rates are omitted
  and surfaced as unpriced.
  A pricing refresh needs at least one usable feed rate before replacing stored feed prices.
  A terminal write failure closes an already-started stream without replaying the upstream request.
- **Retries.** Temporary failures can rotate keys for up to ten minutes.
  The budget caps waits and new attempts, not a generation already underway.
  Disabling a provider or model blocks new attempts, including queued retries.
  A confirmed NVIDIA router queue rejection shares a pause across requests
  for the same model and endpoint revision in this process. It honors
  `Retry-After` and adds jitter without occupying an account slot. Other
  failures retain the normal per-account cooldown policy.

## Configuration

| Variable | Default | Meaning |
| --- | --- | --- |
| `SWITCHYARD_PORT` | `20128` | Listen port |
| `SWITCHYARD_HOST` | `127.0.0.1` | Listen address (`0.0.0.0` in Docker) |
| `SWITCHYARD_DATA_DIR` | `./data` | Directory holding `switchyard.db` |
| `SWITCHYARD_MIHOMO_BIN` | `/usr/local/bin/mihomo` when present, otherwise `mihomo` on `PATH` | Native mihomo binary override |
| `SWITCHYARD_SECRET_KEY` | — | **Required.** 32 bytes, base64 or hex; encrypts stored credentials |
| `SWITCHYARD_MANAGEMENT_KEY` | — | Optional bearer key for T3's CLIProxy-compatible usage-limit source |
| `SWITCHYARD_ALLOWED_HOSTS` | — | Extra allowed Host names besides loopback, comma-separated (for example the Tailscale Serve name) |
| `SWITCHYARD_TAILSCALE_HOST` | — | Single extra allowed Host name, kept for compatibility |

Docker: `deploy/compose.prod.yml` runs production on `127.0.0.1:20128` against
the existing `switchyard-data` volume; `deploy/compose.dev.yml` runs a
rehearsal copy on `127.0.0.1:20129`. The container entrypoint reads or generates
`switchyard-secret.key`, then imports legacy data into a fresh destination or
resumes a pending import. It does not replay into an existing install.
`docs/cutover.md` covers cutover, ambiguous import state, and rollback.

Codex browser sign-in finishes automatically from a browser on the Switchyard
host. Keep the dashboard open while signing in with OpenAI, which redirects to
`http://localhost:1455/auth/callback`. Production Compose needs port 1455 free.
It publishes this port only on host loopback; the listener is also reachable
inside the Compose network. If you need to keep port 1455 for another process,
remove the `1455:1455` mapping and `SWITCHYARD_CODEX_CALLBACK_HOST` to run without
publishing it. From another device,
including over Tailscale, use **Paste the callback URL instead**.

A request for an explicitly disabled model returns `404`, even if the client
still has it in its local catalog.
New API-key providers and endpoint/protocol edits take effect without a
restart. A route change clears cooldowns and discovered models from the old
destination but preserves explicit disables. Use **Sync models** to refresh
the dashboard catalog. In-flight attempts may finish without updating the new
route's cooldowns; queued work on the old route returns `503`. Fixed adapters
such as Codex and Claude Code ignore DB endpoint and protocol overrides.

Cross-protocol Responses adapters reject `previous_response_id` and
`tool_choice.type=allowed_tools` instead of dropping those restrictions.
Send full input for Codex or xAI over HTTP; Codex response IDs can continue a
turn on the same WebSocket. Gemini adapters reject `parallel_tool_calls: false`
when they would otherwise enable tools.

Remote API-key endpoints require HTTPS. HTTP is allowed for loopback,
private and shared network addresses and local names under `.localhost`,
`.local` or `.internal`. Only use HTTP on a network you trust. Enter the
final base URL without credentials, query or fragment. Authenticated HTTP
requests reject redirects. Update incompatible saved endpoints before use.
Provider edits validate and commit together.

Codex OAuth discovery uses the live catalog. A failed manual Sync preserves
saved models. Codex API keys use the bundled list.
Concurrent catalog requests share discovery. Only a typed transient failure or
the 30-second discovery deadline can reuse a catalog for the same executor,
account and sealed credential, for at most 30 minutes after the last success.
Authentication, permanent and unclassified failures discard the old catalog.
Provider, account, and model switches take effect even with cached catalogs.

The Logs dashboard keeps the last complete window if page offsets shift twice
during a refresh. It reconciles live updates and only shows detail for the
selected call. `GET /api/logs?countOnly=true` returns `{ total }` without
loading rows or filter options; it accepts the same filters as the log list.
`GET /api/providers?countOnly=true` returns the number of connected providers.

Codex OAuth import accepts current ChatGPT `auth.json` files with nested
`tokens` and legacy exports with flat token fields. Switchyard uses a valid
`expired` timestamp or the access token's `exp` claim for refresh scheduling,
never `last_refresh`.

### Keep long Astra audio sessions recoverable

Switchyard can checkpoint processed tool audio on a copy of the outgoing
Astra request and retry once after OpenAI rejects the combined audio history.

Set `SWITCHYARD_ASTRA_AUDIO_GUARD=1` in the Switchyard environment to enable it.
The guard applies only to native HTTP Responses requests for
`codex/gpt-6.3-astra`. It preserves user audio, text, and the newest tool
outputs. It never changes the saved conversation.

For a batch of local WAV files, use the resumable review command:

```sh
node scripts/review-audio.ts CHECKPOINT.json 'review task' FILE.wav ...
```

The command batches at 15 minutes, stores only text and file fingerprints, and
resumes from the last completed batch after an interruption.

### Refresh a custom Codex catalog for audio input

With a Codex OAuth account, `GET /v1/models` includes each model's advertised
`input_modalities` when available. Codex clients such as T3 Code use this
metadata to decide whether to send audio. Native Responses requests carry
WAV data URLs in `input_audio` parts, including tool results.

Accounts can advertise audio and still reject a WAV. If Codex returns its
specific HTTP 400 error for unsupported audio, Switchyard tries another
eligible account for the same model when routing permits. It keeps the WAV
intact and skips accounts that rejected audio for the rest of that request.
Pinned WebSocket turns stay on their original account.

If you set `model_catalog_json` in Codex, **Sync models** leaves that file
untouched. With Switchyard running, use Node.js 24 or newer to update your
existing file from the repository root. Pass the path from your configuration.

```sh
node scripts/refresh-codex-modalities.ts ~/.codex/switchyard-models.json
```

The command reads `http://127.0.0.1:20128/v1/models` by default. Pass a
different models URL as the second argument if needed. It replaces only
`input_modalities` for matching `codex/` entries with recognized modalities.
Other settings and unmatched entries stay intact. It cannot add missing
models or infer audio support from the bundled API-key list.

Restart the Codex app-server or relaunch T3 Code and start a new thread.
Check that `model/list` includes `audio` in the model's `inputModalities`.
In Codex Code Mode, emit a tool's WAV data URL with `audio(url)`.

### Codex Responses WebSockets (opt-in)

Set `SWITCHYARD_CODEX_WEBSOCKETS=1` on the server. For Docker, run
`SWITCHYARD_CODEX_WEBSOCKETS=1 docker compose -f deploy/compose.prod.yml up -d`.
The default is off.
Codex connects directly upstream; the NVIDIA node-egress setting does not
affect it.
For a separate Codex CLI 0.174+ profile, add a provider to
`~/.codex/config.toml`:

```toml
[model_providers.switchyard_ws]
name = "Switchyard Codex WebSocket"
base_url = "http://127.0.0.1:20128/v1"
wire_api = "responses"
supports_websockets = true
```

Set `model_provider = "switchyard_ws"` and `model = "codex/gpt-6.2-sol"` in
`~/.codex/switchyard_ws.config.toml` (top-level settings, not `[profiles]`).

Run `codex --profile switchyard_ws`. A socket stays on one Codex model and
account and accepts one active turn. If it loses its upstream connection,
the client must replay full input; Switchyard never sends a continuation to
a different account. Use the existing HTTP profile for non-Codex models.
The current transport does not support multiplexed `stream_id` lanes.

### Settings → Network

Network can route NVIDIA upstream traffic through a shared pool from up to
two trusted Clash subscriptions. Docker includes the official mihomo v1.19.32
binary. For native runs, use v1.19.32 or newer via `PATH` or `SWITCHYARD_MIHOMO_BIN`.

- Each HTTPS URL is sealed in SQLite and independently replaceable or clearable.
  Settings shows only their hostnames. Mihomo uses a private runtime config.
  Use only subscriptions and nodes you trust with NVIDIA request traffic.
- Include and exclude filters are regular expressions matched against node
  names. The include filter defaults to `🇺🇸` for US nodes; an empty include
  filter admits all names. Plain-HTTP and direct entries are always excluded.
  When both feeds are set, `[1]` and `[2]` identify their nodes in the shared pool.
- Only NVIDIA has a node-egress toggle; every other provider stays direct.
  Changes are saved and applied immediately, without restarting Switchyard.
- NVIDIA node routing fails closed: if mihomo, the subscription, or all
  suitable nodes are unavailable, requests fail instead of falling back to a
  direct connection.

- Auto uses the node that reaches NVIDIA fastest, probed every 60 s and again as
  soon as a request cannot get through. A pinned node is never switched for you.
- That probe measures the connection, not how fast a model answers, which depends
  on the node's region. Use the include filter to admit only regions that answer
  quickly. On 2026-12-23 GLM 5.3 Flash started in 1-3 s from Taiwan, California,
  Hong Kong and Australia, and gave no answer from any European node tested.

An NVIDIA stream that stays silent for 5 s is also sent to a second key. The
first answer wins, and the call log lists the other as "Another key answered first".

Mihomo's HTTP proxy and authenticated controller bind only to `127.0.0.1`.
Docker runs Switchyard and mihomo as the unprivileged `node` user and requires
no extra capabilities or privileges; the supplied Compose files publish the
dashboard only on the host loopback.

Switchyard has a **single trusted-operator boundary**: admin access is operator
access. Anyone who can reach the dashboard/API can change Network settings and
use configured accounts. Keep it on loopback or your private Tailscale network;
never expose the API anonymously or to untrusted users.

If you enable Node's environment proxy support on a native install, include
`127.0.0.1` in `NO_PROXY` so gRPC's local CONNECT reaches mihomo.

## Agent media tools (MCP)

Switchyard exposes a stateless MCP endpoint at `http://127.0.0.1:20128/mcp`.
Register it with an MCP-capable agent using a server entry such as:

```json
{ "mcpServers": { "switchyard": { "url": "http://127.0.0.1:20128/mcp" } } }
```

| Tool | Default model | Input |
| --- | --- | --- |
| `generate_image` | `nvidia/black-forest-labs/flux.3-image-klein` | Prompt plus optional dimensions, steps, guidance and seed |
| `speech_to_text` | `nvidia/nvidia/parakeet-ctc-0.6b-asr` | Base64 WAV/PCM/FLAC/OGG/Mulaw/Alaw audio |
| `text_to_speech` | `nvidia/nvidia/magpie-tts-multilingual` | Text plus optional voice, language and sample rate |
| `image_to_text` | `nvidia/google/gemma-3-12b-it` | One base64 image, MIME type and prompt |

Run **Sync models** for NVIDIA to add the media models to the Providers catalog.
Enable `google/gemma-3-12b-it` before using the vision tool. Tools honor model
routing switches and accept only cataloged models with the matching capability.
Base64 audio/image input is limited to 16 MiB and is omitted from call artifacts.

## Call log storage

Call metadata is recorded in SQLite even if a payload is omitted. Payloads are
prepared in the background and may be dropped when the recorder queue is full.
`logs.retentionBytes` caps compressed artifact storage (including failures);
`0` disables artifact storage. The recorder queues background retention at startup
and after committed retention setting changes, even without traffic. Evicting a
payload does not delete call or attempt metadata. Failed calls still have a separate
metadata age limit. Treat stored payloads as sensitive. Diagnostic filtering
cannot remove arbitrary secrets in prompts, tool results or generated text.

## Diagnostics

`GET /api/diagnostics` returns process-local counters. `artifacts` separates
published files, disabled capture, queue drops, worker failures, capture
and publication errors, budget skips and retention evictions. `pipeline`
counts NVIDIA queue rejections and shared waits. Each timing stage reports
its count, total and maximum in milliseconds across providers. Slot waits
and retry pauses count individual waits. Header timing runs from attempt
start through executor return, including credential loading and any buffering
inside the adapter. First client event timing starts at request admission.
Restarting resets these counters and the consecutive sampling failure counts
shown on Quotas. The last successful quota sample remains in SQLite.

## Layout

| Path | What lives there |
| --- | --- |
| `src/` | Fastify server, routing, providers, OAuth, quota, usage, SQLite storage |
| `ui/` | Preact dashboard, bundled with esbuild into `ui/dist` |
| `scripts/import-switchyard/` | One-time importer from the old Switchyard database |
| `deploy/` | Dockerfile assets: compose files and container entrypoint |
| `test/` | `node:test` suites |
| `docs/cutover.md` | Production cutover and rollback runbook |
| `DESIGN.md` | The UI design system |
| `PRODUCT.md` | Who it is for and what success looks like |

## License

Switchyard's original code is available under the [MIT License](LICENSE).
The project includes ports from CLIProxyAPI and OmniRoute, among other
projects. See the [third-party notices](THIRD_PARTY_NOTICES.txt) and
[provider logo license](ui/logos/LICENSE.txt) for the terms that apply to
those materials.
