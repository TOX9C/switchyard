# Switchyard

A personal LLM router. Coding tools such as omp send one OpenAI-style request
with a `provider/model` name. Switchyard picks the account or key that serves it
and shows what happened on a small dashboard.

It is a from-scratch rebuild: routing, cooldown, OAuth, protocol translation and
usage accounting are ported from CLIProxyAPI (Go) and OmniRoute (TypeScript),
both MIT.

## What it does

- **One model name, many accounts.** NVIDIA NIM keys, Antigravity and Claude
  Code OAuth accounts, amd, and OpenCode Go and Zen sit behind `provider/model`.
  Switchyard never falls back to a different provider or model.
- **Cache-friendly stickiness.** A conversation stays on the same account for
  5 minutes (configurable), so the provider's prompt cache keeps working.
- **Soonest-reset-first routing.** Otherwise it picks the account whose quota
  resets soonest, then the one used least recently. Empty accounts go last.
- **Account health.** Broken accounts are switched off automatically, you get
  a notification, and they come back on their own once they work again.
- **Quota management.** Quota is sampled every 30 minutes and kept for 30
  days. Each pool gets a chart of recorded and projected quota, with when it
  runs out, the next reset and the burn rate.
- **Usage.** Requests and tokens by provider, model and account for today,
  this month or all time, with tokens per second, time to first token and
  request time.

## Running it

Requires Node 24 or newer (it runs TypeScript directly, no build step).

```sh
npm install
npm run build:ui      # bundles the dashboard into ui/dist
SWITCHYARD_SECRET_KEY=<32 bytes as base64 or hex> npm start   # http://127.0.0.1:20128
npm test
npm run typecheck
```

| Variable | Default | Meaning |
| --- | --- | --- |
| `SWITCHYARD_PORT` | `20128` | Listen port |
| `SWITCHYARD_HOST` | `127.0.0.1` | Listen address (`0.0.0.0` in Docker) |
| `SWITCHYARD_DATA_DIR` | `./data` | Directory holding `switchyard.db` |
| `SWITCHYARD_MIHOMO_BIN` | `/usr/local/bin/mihomo` when present, otherwise `mihomo` on `PATH` | Native mihomo binary override |
| `SWITCHYARD_SECRET_KEY` | — | **Required.** 32 bytes, base64 or hex; encrypts stored credentials |
| `SWITCHYARD_ALLOWED_HOSTS` | — | Extra allowed Host names besides loopback, comma-separated (for example the Tailscale Serve name) |
| `SWITCHYARD_TAILSCALE_HOST` | — | Single extra allowed Host name, kept for compatibility |

Docker: `deploy/compose.prod.yml` runs production on `127.0.0.1:20128` against
the existing `switchyard-data` volume; `deploy/compose.dev.yml` runs a
rehearsal copy on `127.0.0.1:20129`. On first start the container entrypoint
reads or generates `switchyard-secret.key` in the data dir and, when it finds
the old `direct.sqlite` plus `secret.key`, imports them once into
`switchyard.db`. `docs/cutover.md` is the step-by-step production cutover and
rollback runbook.

Point a client at `http://127.0.0.1:20128/v1` and use model names such as
`nvidia/moonshotai/kimi-k3.1-pro` or `agy/gemini-3.8-flash-high`.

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
