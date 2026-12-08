# Automatic Codex Sign-In Implementation Plan

> **For agentic workers:** Use the executing-plans workflow for the dependent callback → status → dashboard chain. Steps use checkbox syntax for tracking.

**Goal:** Import a Codex account after OpenAI approval with no pasted URL on the Switchyard host.

**Architecture:** `src/main.ts` binds a dedicated HTTP server; `src/http/app.ts` passes it to `src/http/api-oauth.ts`, which owns the pending sign-in and account write. The dashboard observes the result via `/api/oauth/codex/poll` and retains the current `/complete` fallback.

**Tech Stack:** Node 24 HTTP, Fastify, Preact, SQLite.

**Spec:** `docs/superpowers/specs/2026-12-08-codex-automatic-sign-in-design.md`

## Global constraints

- No new dependencies or database changes.
- Fixed provider redirect `http://localhost:1455/auth/callback`; production Compose exposes it on host loopback only.
- Manual paste-back still works; sign-in is only complete after the credentials are saved.

## Review focus

- Reject unknown, replayed, expired, or other-provider state without exchanging a code.
- Manual completion and a browser callback cannot both exchange the same code.
- Polling cannot observe completion while exchange or persistence is in progress.
- Direct and container startup keep callback traffic separate from dashboard routes.

## Task 1: Callback and dashboard

- [x] Add HTTP integration tests in `test/http/api-oauth.test.ts` with an ephemeral callback listener, real Codex PKCE and account persistence, and the OpenAI token endpoint replaced by a fixture. Cover pending → authenticated callback → saved account, both paste-back paths, and replay/foreign state rejection.
- [x] Add callback listener lifecycle in `src/main.ts` and `src/http/app.ts`. Extend `src/http/api-oauth.ts` to perform the single-use exchange and report results through the existing poll route. Publish `127.0.0.1:1455:1455` in production Compose.
- [x] Add the waiting and fallback UI in `ui/screens/oauth-box.tsx`, with redirect metadata in `ui/api/types.ts`. Reuse the success handler to reload accounts.
- [x] Verify with `node --test test/http/api-oauth.test.ts test/oauth/codex.test.ts`, `npm run typecheck`, `npm run build:ui`, a dashboard browser walk-through, and rendered Compose port bindings. Capture before and after images.
