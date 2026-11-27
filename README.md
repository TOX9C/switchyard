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
| `SWITCHYARD_SECRET_KEY` | — | **Required.** 32 bytes, base64 or hex; encrypts stored credentials |
| `SWITCHYARD_ALLOWED_HOSTS` | — | Extra allowed Host names besides loopback, comma-separated (for example the Tailscale Serve name) |
| `SWITCHYARD_TAILSCALE_HOST` | — | Single extra allowed Host name, kept for compatibility |
| `SWITCHYARD_UPSTREAM_PROXY` | — | HTTP proxy for all upstream calls |

Docker: `deploy/compose.prod.yml` runs production on `127.0.0.1:20128` against
the existing `switchyard-data` volume; `deploy/compose.dev.yml` runs a
rehearsal copy on `127.0.0.1:20129`. On first start the container entrypoint
reads or generates `switchyard-secret.key` in the data dir and, when it finds
the old `direct.sqlite` plus `secret.key`, imports them once into
`switchyard.db`. `docs/cutover.md` is the step-by-step production cutover and
rollback runbook.

Point a client at `http://127.0.0.1:20128/v1` and use model names such as
`nvidia/moonshotai/kimi-k3.1-pro` or `agy/gemini-3.8-flash-high`.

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
