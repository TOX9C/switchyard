# Codex Responses WebSocket implementation plan

Spec: `docs/superpowers/specs/2026-12-08-codex-websocket-design.md`.

1. Add a real loopback client/upstream test in `test/http/codex-websocket.test.ts`. Capture upstream frames and socket count for two turns, including the incremental input and previous ID. Test loss/invalid continuation, disabled mode, and Origin rejection.
2. Add `ws` for authenticated client handshakes and RFC 6455 server upgrades. Wire an opt-in Responses route to `Pipeline.handleStream`, so logging, model gating and usage stay shared. Drive the Codex executor with a connection-scoped transport function; retain the existing HTTP request shape.
3. Pin selected account after upstream accepts the first turn; reject unavailable pinned accounts instead of picking a new one for a delta. Keep retries bounded and never replay a dispatched socket turn. Normalize terminal frames and close on transport loss so the client can replay full context on another socket or through HTTP.
4. Run the targeted HTTP/Codex/pipeline regressions and TypeScript check, request code/security reviews, then publish the PR. Leave the deployed profile and feature flag unchanged.
