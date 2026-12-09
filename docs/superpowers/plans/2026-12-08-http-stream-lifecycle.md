# HTTP stream lifecycle implementation plan

**Goal:** Bound HTTP SSE buffering and post-header inference stalls without changing healthy output.

**Spec:** `docs/superpowers/specs/2026-12-08-http-stream-lifecycle-design.md`. Execute inline; no subagents or production traffic.

- [ ] Add loopback `/v1` tests with a corked real response: producer pauses, then queued output resumes in order with `[DONE]`; client close while blocked cancels upstream.
- [ ] Add local fixtures for JSON/media that make progress beyond the header deadline and for bodies that stall after a partial chunk; assert recovery on a second account and cancellation of the first body.
- [ ] Extend log SSE coverage for queued delivery, overflow disconnect, and `app.close()` with an open subscriber.
- [ ] Teach the HTTP sink to wait for writable drain. Keep the pump pull-driven, pause upstream idle accounting during writes, and cancel unfinished reads on exit. Leave WebSocket transport and inference classifications alone.
- [ ] Verify provider adapters pass cancellation through. Make the Devin Connect-to-SSE adapter pull-driven, with a local fixture for an unread response.
- [ ] Give successful non-stream attempts a refreshable post-header idle timer; keep non-2xx and first-event deadlines intact. Bound log backlog and remove listeners/heartbeats on close, error, overflow or `preClose`.
- [ ] Self-review timer disposal, early abort, frame ordering, and Codex pinning. Run the focused HTTP, pipeline, log and egress tests, commit, then open a T3 PR to `main` with evidence. No merge, deploy or watch.
