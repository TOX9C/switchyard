# Sync Model Result Feedback Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make Sync models report how many new models were added or confirm that the catalog is already current.

**Architecture:** Add a pure formatter beside the Providers screen's existing model helpers. The screen will await the existing sync endpoint, format the before/after catalogs, and reuse the current toast and reload flow.

**Tech Stack:** TypeScript, Preact, Node.js built-in test runner.

**Spec:** `docs/superpowers/specs/2026-12-01-sync-model-feedback-design.md`

## Global Constraints

- No backend/API changes, new dependencies, persistent status, or removal-reporting UI.
- Preserve existing loading, error, and provider-reload behavior.
- Exact copy: `N new model(s) added · M total` or `Models up to date · M total`.

## Review Focus

- Reordered catalogs must report no additions; test with the same IDs in a different order.
- Removed-only changes must report no additions; test that the returned total still updates.
- Duplicate IDs must not inflate the added count; test a repeated new ID.
- Empty catalogs must produce `Models up to date · 0 total`; test the empty input.
- Sync failures must not show success; retain the existing `run` error path and verify its unchanged call structure.

---

### Task 1: Format sync results

**Files:**
- Modify: `test/ui/providers-model.test.ts`
- Modify: `ui/screens/providers-model.ts`

**Interfaces:**
- Produces: `syncModelsMessage(before: readonly { model: string }[], after: readonly { model: string }[]): string`.

- [ ] **Step 1: Write failing tests**

Import `syncModelsMessage` and cover: two additions (`2 new models added · 4 total`), one addition (`1 new model added · 2 total`), unchanged/reordered input (`Models up to date · 2 total`), removed-only input (`Models up to date · 1 total`), duplicate new IDs counted once, and empty input (`Models up to date · 0 total`).

- [ ] **Step 2: Verify RED**

Run: `node --test test/ui/providers-model.test.ts`
Expected: failure because `syncModelsMessage` is not exported.

- [ ] **Step 3: Implement the formatter**

Add `syncModelsMessage` near `filterModels`. Use sets of model IDs so order and duplicates do not affect the added count; use `after.length` for total and singular wording only for one addition.

- [ ] **Step 4: Verify GREEN**

Run: `node --test test/ui/providers-model.test.ts`
Expected: all tests pass.

### Task 2: Wire the screen and deliver visual evidence

**Files:**
- Modify: `ui/screens/providers.tsx`
- Create: screenshot artifacts under `docs/screenshots/`.

**Interfaces:**
- Consumes: `syncModelsMessage` from Task 1 and `syncProviderModels(id): Promise<ProviderResponse>`.

- [ ] **Step 1: Replace the generic sync success message**

Add a `syncModels` function in `ProviderModels` that awaits `syncProviderModels`, calls `toast(syncModelsMessage(p.availableModels, response.provider.availableModels))`, and pass it to the existing `run` without a static `done` string. Keep all other button behavior unchanged.

- [ ] **Step 2: Verify static checks and focused tests**

Run: `npm run typecheck` and `node --test test/ui/providers-model.test.ts` using the project's Node 24 installation.
Expected: both commands exit successfully.

- [ ] **Step 3: Verify the browser flow and capture images**

Open the Providers screen, expand Models, and sync. Capture the up-to-date toast and an added-model result using a controlled UI fixture only if the live provider has no newly added model. Label any fixture capture in the PR description.

- [ ] **Step 4: Review, commit, and open the PR**

Run the requested code review, address in-scope findings, commit the design, plan, source, tests, and screenshots, then create and link the PR with verification and screenshots in its body.
