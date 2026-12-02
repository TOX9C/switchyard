# Media Model Tools Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Expose NVIDIA image, transcription, speech, and vision models as agent-callable MCP tools through Switchyard.

**Architecture:** Add capability metadata and an optional media operation to the existing request pipeline. NVIDIA's executor adapts hosted image/TTS HTTP APIs and unary gRPC ASR; a stateless MCP JSON-RPC route exposes four tools and uses existing chat JSON for vision.

**Tech Stack:** TypeScript, Fastify, Node.js test runner, `@grpc/grpc-js`, `@grpc/proto-loader`.

**Spec:** `docs/superpowers/specs/2026-12-02-media-model-tools-design.md`

## Global Constraints

- Reuse existing account selection, retries, cooldowns, model switches, and call logs.
- No MCP SDK, media REST routes, media bytes in artifacts, provider/model fallback, or UI redesign.
- Validate MCP input and bound upstream media bodies to 64 MiB.
- Default models are the four IDs pinned in the design; Gemma vision must respect its existing disabled state.

## Review Focus

- Invalid/base64-oversized MCP input returns a tool error without an upstream call (Task 3).
- Disabled media models retain existing no-account behavior (Tasks 1 and 3).
- Binary audio survives without UTF-8 conversion and large bodies abort at the limit (Task 1).
- gRPC auth/function metadata, protobuf field names, cancellation, and error statuses remain correct (Task 2).
- Unknown MCP methods and upstream failures return protocol-correct errors/tool results (Task 3).

---

### Task 1: Media catalog and binary pipeline

**Files:**
- Create: `src/providers/media.ts`, `test/providers/media.test.ts`
- Modify: `src/providers/types.ts`, `src/providers/nvidia.ts`, `src/pipeline/prepare.ts`, `src/pipeline/loop.ts`, `src/pipeline/pipeline.ts`, `src/pipeline/stream.ts`, `src/http/api-providers.ts`
- Test: `test/http/v1.test.ts`, `test/http/api-providers.test.ts`, `test/pipeline/pipeline.test.ts`

**Interfaces:**
- Produces: `MediaOperation = "image-generation" | "speech-to-text" | "text-to-speech"`, `mediaCapabilities(provider, model)`, `mediaModels(provider)`, `Pipeline.handleMedia(input): Promise<MediaOutcome>`, and `readAllBytes(body, signal, limit)`.
- Extends `PipelineInput`, `Prepared`, and `UpstreamCall` with optional `operation?: MediaOperation`.

- [ ] **Step 1: Write failing discovery and binary-pipeline tests.** Assert NVIDIA sync/listing includes flux, parakeet, and magpie with their capabilities; Gemma exposes image-to-text. Assert `handleMedia` returns byte-identical audio, propagates upstream failures, and rejects bodies over a small test limit.
- [ ] **Step 2: Verify RED.** Run `node --test test/providers/media.test.ts test/pipeline/pipeline.test.ts test/http/v1.test.ts test/http/api-providers.test.ts`; expect missing exports/capabilities and absent `handleMedia` failures.
- [ ] **Step 3: Implement the catalog and operation propagation.** Merge supported IDs into NVIDIA discovery without duplicates, expose non-empty capabilities in provider and `/v1/models` responses, and pass `operation` through preparation and attempt execution.
- [ ] **Step 4: Implement bounded binary outcomes.** Add chunk-based `readAllBytes`; make `handleMedia` reuse `runAttempts`, store only `{contentType, byteLength}` in artifacts, and return status/content-type/bytes or the existing client error shape.
- [ ] **Step 5: Verify GREEN.** Re-run the Task 1 command; expect all listed tests to pass.

### Task 2: NVIDIA media wire adapters

**Files:**
- Create: `src/providers/nvidia-asr.ts`, `src/providers/riva_asr.proto`, `test/providers/nvidia-asr.test.ts`
- Modify: `src/providers/apiKey.ts`, `src/providers/nvidia.ts`, `package.json`, `package-lock.json`
- Test: `test/providers/apiKey.test.ts`, `test/providers/nvidia.test.ts`

**Interfaces:**
- Consumes: `UpstreamCall.operation` and `ExecuteContext` from Task 1.
- Produces: NVIDIA execution for all three media operations and `recognizeSpeech(call, ctx): Promise<UpstreamResponse>`.

- [ ] **Step 1: Write failing adapter tests.** Cover `/genai/black-forest-labs/flux.3-image-klein` with bearer auth and no JSON `model` field; Magpie's exact NVCF URL and multipart fields; ASR function-id/auth metadata, WAV sample-rate inference, transcript extraction, cancellation, and gRPC-to-HTTP error mapping.
- [ ] **Step 2: Verify RED.** Run `node --test test/providers/apiKey.test.ts test/providers/nvidia.test.ts test/providers/nvidia-asr.test.ts`; expect media routing/adapter failures.
- [ ] **Step 3: Implement HTTP operation hooks.** Add optional route/body encoding hooks to the API-key executor and NVIDIA image/TTS adapters. Preserve all existing chat paths and headers.
- [ ] **Step 4: Implement unary Riva ASR.** Install the two gRPC packages, vendor the minimal wire-compatible `nvidia.riva.asr.RivaSpeechRecognition/Recognize` contract with source attribution, use TLS plus authorization/function-id metadata, and map service errors into upstream responses.
- [ ] **Step 5: Verify GREEN.** Re-run the Task 2 command; expect all listed tests to pass.

### Task 3: MCP tools

**Files:**
- Create: `src/http/mcp.ts`, `test/http/mcp.test.ts`
- Modify: `src/http/app.ts`, `README.md`

**Interfaces:**
- Consumes: `Pipeline.handleJson`, `Pipeline.handleMedia`, and capability catalog from Tasks 1–2.
- Produces: stateless `POST /mcp` supporting `initialize`, `notifications/initialized`, `ping`, `tools/list`, and `tools/call`.

- [ ] **Step 1: Write failing MCP tests.** Cover initialize and four-tool discovery; image/audio/text result content for each tool; exact default upstream requests; invalid model, prompt, base64, and oversized input; unknown methods; upstream `isError` results; and disabled-model behavior.
- [ ] **Step 2: Verify RED.** Run `node --test test/http/mcp.test.ts`; expect 404 because `/mcp` is not registered.
- [ ] **Step 3: Implement the MCP route and four tools.** Use JSON-RPC 2.0 and MCP protocol `2025-03-26`; declare JSON schemas and runtime validation. Implement exactly the input contracts in the design's Builder calls section: one generated image, one input audio/image, fixed LINEAR_PCM TTS output, and catalog-checked model overrides. ASR goes through `handleMedia`; vision alone uses `handleJson` with an `image_url` data URL.
- [ ] **Step 4: Document configuration.** Add the localhost MCP URL, tool names, default models, and Gemma enablement note to README.
- [ ] **Step 5: Verify GREEN.** Re-run `node --test test/http/mcp.test.ts`; expect all MCP tests to pass.

### Task 4: Verify, review, and deliver

**Files:**
- Update only files with review findings or verification evidence.

- [ ] **Step 1: Run final checks.** After the last code edit, run `npm test` and `npm run typecheck`; expect both to pass with no warnings.
- [ ] **Step 2: Exercise MCP directly.** Run the app against a temporary database and fake upstreams, then call initialize, tools/list, and representative tool calls over real HTTP. Record the commands/results; do not claim hosted generation without a real upstream response.
- [ ] **Step 3: Review the branch.** Request correctness, security, and test review; fix in-scope findings and re-run the affected checks plus final checks after the last edit.
- [ ] **Step 4: Commit and open a linked PR.** Include the design, plan, source, proto attribution, tests, README, and exact verification evidence.
