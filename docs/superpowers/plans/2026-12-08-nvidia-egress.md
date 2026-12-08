# NVIDIA Subscription Egress Implementation Plan

**Goal:** Route only NVIDIA through subscription nodes without Clash Verge.

**Architecture:** Use the existing Undici provider router and mihomo supervisor. Compose the supervisor and persisted settings at server startup; expose a redacted Network API to the existing Settings dashboard.

**Spec:** `docs/superpowers/specs/2026-12-08-nvidia-egress-design.md`

- [x] Recover provider routing, supervisor, config, and existing tests from `ab0d1e7` through `6feb3af`.
- [x] Add a Network API test for encryption/redaction, invalid updates, restart persistence and live route updates; wire the API and lifecycle in `src/main.ts` and `src/http/app.ts`.
- [x] Exercise fail-closed routing with the real core. Ship the pinned binary in `Dockerfile` and document the trusted operator boundary.
- [x] Add the Network Settings section. Verify the Settings screen, node probes, and NVIDIA model sync on a loopback-only container without replacing production.

Rehearsal: the US-only filter had no healthy candidates. Clearing it exposed 17 non-HTTP nodes, with 13 healthy on the manual probe. Switchyard's model sync returned HTTP 200 and stored 35 NVIDIA entries. The production container was not changed.
