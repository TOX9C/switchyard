# Task 0 spike findings

Date: 2026-11-24. The spike code lived in `spike/` (gitignored), and Task 1 deletes it. Every check below ran against real providers on `127.0.0.1:20129`, unless marked mock.

## Results

| Check | Result |
| --- | --- |
| Mock suite (rotation, 429 cooldown, keys unavailable, pre-commit retry, post-commit terminal error, abort, Antigravity translation, no key leak) | 10/10 pass, rerun by the parent |
| NVIDIA rotation, 6 sequential requests, 2 keys | key-1, key-2, key-1, key-2, key-1, key-2 |
| NVIDIA 410 (retired model `meta/llama-3.1-8b-instruct`) | Passed through as a client error, other key not tried |
| NVIDIA `moonshotai/kimi-k3.1-pro`, direct to NVIDIA without the spike | HTTP 200, TTFB 162.8 s, total 164.8 s |
| Same model through the spike, 2 concurrent streams | Different keys (key-2, key-1), TTFB 160.2 s and 159.2 s, 200 output tokens each, TPS 28.1 and 10.3 (TTFT excluded) |
| Antigravity OAuth manual-paste login | Credential written with mode 0600, project ID discovered |
| Antigravity `gemini-3-flash` stream | HTTP 200, TTFB 0.67 s, 7 output tokens, usage present |
| Antigravity `gemini-3.1-pro` | Upstream 404 returned explicitly, no model substitution |
| Client abort during the NVIDIA first-byte wait | Log 499, 0 established upstream sockets 2 s later |
| Spike RSS | 91 MB idle at start, 64 MB after traffic |

Not exercised live:
- A real NVIDIA 429. There was no safe way to force one, so the mock suite covers it.
- A forced Antigravity token refresh, because the token was fresh. Task 10 covers it with mocks, and Task 14 covers it live.

## Changes to the production plan

1. **There must be no first-byte timeout under 10 minutes.** NVIDIA Kimi currently takes about 160 s before its first byte, so any upstream or client-facing idle timeout below that kills valid requests. The CLIProxyAPI rule applies: no timeouts after the upstream connection is established, except client abort.
2. **Credential labels must not default to account email.** The spike labelled the Antigravity credential with the Google email, and that email reached the log. Production labels are user-defined, with the connection ID as the default.
3. **Upstream error bodies were echoed verbatim.** Task 7's sanitization test stands, and production returns a short sanitized message plus the status.
4. **The Antigravity model list must come from the account, not a static list.** `gemini-3.1-pro` returned 404 for this account. Task 10's `listModels` should use the account's `fetchAvailableModels` response.
5. **Antigravity protocol details (from the spike's NOTES):**
   - Requests use the `v1internal` envelope (`model`, `project`, `requestType`, `requestId`, `request.sessionId`, nested Gemini `request`).
   - `safetySettings` is stripped, and `toolConfig` moves inside `request`.
   - The project ID is discovered at login and sent on every call.
   - Generation uses `daily-cloudcode-pa`, while `cloudcode-pa` is used only for bootstrap.
   - Reasoning arrives as `thought: true` parts, and `thoughtsTokenCount` maps to reasoning tokens.
   - The session ID should be stable per conversation rather than per request.
6. **NVIDIA streams `reasoning_content` deltas before `content`.** The final usage chunk carries `completion_tokens_details.reasoning_tokens`. The chat codec must keep both.
