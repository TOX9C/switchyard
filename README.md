# Switchyard

A personal LLM router. Coding tools such as omp send one OpenAI-style request
with a `provider/model` name. Switchyard picks the account or key that serves it
and shows what happened on a small dashboard.

It started as a fork of OmniRoute, cut down to what one person needs.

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

Requires Node 24 or newer.

```sh
npm install
npm run build:ui
npm start            # http://127.0.0.1:20128
npm test
npm run typecheck
```

Docker: `deploy/compose.dev.yml` runs a rehearsal copy on port 20129, and
`deploy/compose.prod.yml` runs production on 20128. `docs/cutover.md` covers
moving over from OmniRoute.

Point a client at `http://127.0.0.1:20128/v1` and use model names such as
`nvidia/moonshotai/kimi-k3.1-pro` or `agy/gemini-3.8-flash-high`.

## Layout

| Path | What lives there |
| --- | --- |
| `src/` | Fastify server, routing, providers, OAuth, quota, usage, SQLite storage |
| `ui/` | Preact dashboard, bundled with esbuild |
| `test/` | `node:test` suites |
| `DESIGN.md` | The UI design system |
| `PRODUCT.md` | Who it is for and what success looks like |
