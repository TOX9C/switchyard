# Product

<!-- impeccable:product-schema 1 -->

## Platform

web

## Users

One person: the owner, a developer who runs coding agents (omp and other tools) all day. They open the dashboard on a laptop browser while coding, and sometimes on a phone over Tailscale, to check whether something is broken, whether an account or model is running out of quota, how much they are using, and how fast models respond.

## Product Purpose

Switchyard (formerly OmniRoute Direct) is a personal, single-user LLM router running in Docker on the owner's Mac. It forwards requests from coding tools to NVIDIA NIM, Antigravity, amd, OpenCode Go/Zen and Claude Code using the owner's own API keys and OAuth accounts. Success: requests keep flowing without the owner thinking about which key or account serves them, and when something needs attention the dashboard shows it at a glance.

## Positioning

Exact routing with no provider or model fallback; rotation and cooldown only among one provider's own keys and accounts, with five-minute conversation stickiness so prompt caches stay warm. Small and fast compared with the OmniRoute it replaces (264 MB image, ~50 MiB RAM).

## Operating Context

- Clients call `provider/model` (e.g. `nvidia/moonshotai/kimi-k3`, `agy/gemini-3.8-flash-high`) on the OpenAI-compatible `/v1` API.
- NVIDIA has one connection with 168 keys; Antigravity has 8 OAuth accounts; amd, OpenCode Go and OpenCode Zen have one key each; Claude Code is not signed in yet.
- No app login or API keys; access is limited to localhost and the owner's Tailscale host.
- Screens: Overview, Providers, Quotas, Usage, Logs, Settings (proxy lives in Settings).

## Capabilities and Constraints

- Usage is stored per day (provider, account, model, protocol) and per hour; logs keep the last 200 requests live.
- Quotas are read on demand: Antigravity per account per model plus group weekly/session limits, Claude Code 5-hour/7-day, OpenCode Go windows. No background polling.
- Broken OAuth accounts are turned off automatically and come back when a check passes.
- UI is Preact bundled with esbuild, no external fonts or network assets, total JS+CSS well under 250 KB.

## Evidence on Hand

Real usage history imported from OmniRoute (397,427 requests, 18.4B input tokens). No testimonials, customers or marketing claims exist or should be invented.

## Product Principles

1. Problems first: broken accounts, failed requests and exhausted quotas must be visible without searching.
2. Dense but calm: one person reads this many times a day; scanning beats decoration.
3. Everything collapses: each provider has separate folded Keys and Models sections with meaningful summaries. Models sync once through the provider's shared endpoint, and each routing switch applies to every key; sync failures stay beside the model catalog.
4. Numbers are honest: show unknown as unknown, never as zero.

## Accessibility & Inclusion

No product-specific requirement beyond readable contrast on a dark screen and full keyboard use.
