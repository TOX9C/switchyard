# Runtime audit fixes implementation plan

> For agentic workers: use subagent-driven development. Work only on your assigned paths.

**Goal:** Fix the six confirmed defects without changing production model or account settings.

**Architecture:** Enforce the stored model switch at the API boundary; keep retry state local to a request; derive rolling usage from retained calls; surface scheduler and UI health without logging payloads. Keep compatibility at the Codex parser and the static HTTP handler.

**Stack:** Node 24, TypeScript, SQLite, Fastify, Preact, Docker Compose.

**Spec:** `docs/superpowers/specs/2026-12-08-runtime-audit-fixes-design.md`

- [ ] Catalog PR: add warm-cache and alias route assertions to `test/http/v1.test.ts`, update the contract in pipeline/MCP tests; enforce model gating in `src/pipeline/loop.ts`, filter cached discovery in `src/pipeline/pipeline.ts` and retain the existing response shapes.
- [ ] Retry: exercise elapsed attempts and saturated key slots in `test/pipeline/retry-wait.test.ts`; use the absolute deadline in `src/pipeline/loop.ts` and bound the capacity wait without aborting active generations.
- [ ] Usage: assert totals, series, and distinct failure categories on an exact-window fixture in `test/usage/query.test.ts`; adapt `src/usage/aggregate.ts`, `src/usage/series.ts`, `src/usage/query.ts`, and the dashboard Usage display. Preserve existing historical daily aggregates.
- [ ] Quota: test a mixed successful/failed periodic cycle and stale status, update `src/quota/sampler.ts`, its startup/API wiring and the dashboard quota display. Diagnostic output contains no upstream payload strings.
- [ ] Import/static PR: add nested and legacy fixture coverage to `test/oauth/codex.test.ts`, and missing assets to `test/http/static.test.ts`; implement in `src/oauth/codex.ts` and `src/http/static.ts`.
- [ ] Verify using targeted Node test files after changes, run the TypeScript check for affected interfaces, and review. Publish three PRs, default branch as base, isolated from one another. After merge/deployment only, check model discovery and dashboard service through both paths.
